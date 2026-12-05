import copy
import io
import json
from pathlib import Path
import tarfile
import tempfile
import threading
import unittest
from unittest.mock import patch

from engine import Updater, prepare_context, replacement_config, version


def source_archive(files):
    output=io.BytesIO()
    with tarfile.open(fileobj=output,mode='w:gz') as archive:
        for name,content in files.items():
            entry=tarfile.TarInfo(name)
            if content is None:
                entry.type=tarfile.SYMTYPE
                entry.linkname='/outside'
                archive.addfile(entry)
            else:
                body=content.encode()
                entry.size=len(body)
                archive.addfile(entry,io.BytesIO(body))
    output.seek(0)
    return output


APP={'Id':'a'*64,'Name':'/fixture-gatyusha-1','Image':'sha256:previous','State':{'Running':True},
 'Config':{'Image':'previous:1','Env':['GATYUSHA_DB_HOST=postgres','GATYUSHA_DB_NAME=gatyusha','GATYUSHA_DB_USER=gatyusha'],
 'Labels':{'com.docker.compose.project':'fixture','io.gatyusha.managed-updates':'1','io.gatyusha.variant':'core','org.opencontainers.image.version':'0.2.0'}},
 'HostConfig':{'Binds':['fixture_runtime:/var/lib/gatyusha'],'PortBindings':{'18887/tcp':[{'HostIp':'127.0.0.1','HostPort':'18887'}]}},
 'Mounts':[{'Type':'volume','Name':'fixture_runtime','Destination':'/var/lib/gatyusha'}],
 'NetworkSettings':{'Networks':{'fixture_default':{'Aliases':['gatyusha','a'*12],'IPAddress':'172.20.0.4'}}}}
DATABASE={'Id':'db','Config':{'Env':['POSTGRES_USER=gatyusha','POSTGRES_DB=gatyusha']}}


class FakeDocker:
    def __init__(self):self.calls=[]
    def containers(self,project,service):
        assert project=='fixture'
        return [copy.deepcopy(APP if service=='gatyusha' else DATABASE)]
    def call(self,method,path,body=None):
        self.calls.append((method,path,body))
        if path.startswith('/images/'):return {'Config':{}}
        if path.startswith('/containers/create'):return {'Id':'new'}
        if path.endswith('/json'):return copy.deepcopy(APP)


class FakeGitHub:
    def latest(self,force=False):return {'tag_name':'v0.2.1','html_url':'https://github.com/moyunseclab/Gatyusha/releases/tag/v0.2.1'}
    def source(self,release,target,cancelled):Path(target).touch();return 'b'*40


class EngineTests(unittest.TestCase):
    def make_updater(self,root):
        workspace=Path(root)/'workspace';workspace.mkdir()
        (workspace/'.env').write_text('POSTGRES_PASSWORD=local-fixture\nGATYUSHA_IMAGE=previous:1\nGATYUSHA_PORT=18887\n')
        updater=Updater('fixture',docker=FakeDocker(),github=FakeGitHub(),control=Path(root)/'control',backups=Path(root)/'backups',workspace=workspace,recover=False)
        updater.job={'id':'1'*24,'target':'v0.2.1','current':'0.2.0'}
        return updater

    def test_versions_and_archive_validation(self):
        self.assertGreater(version('v0.10.0'),version('0.2.9'))
        for value in ['../latest','v01.2.3','v1.2.3-beta']:
            with self.assertRaises(ValueError):version(value)
        files={'root/Dockerfile':'FROM fixture','root/pihost/package.json':'{"version":"0.2.1"}'}
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'context.tar'
            prepare_context(source_archive(files),target,'v0.2.1')
            with tarfile.open(target) as archive:self.assertEqual(archive.getnames(),['Dockerfile','pihost/package.json'])
            for bad in [{'root/../escape':'bad'},{'root/link':None},{'root/pihost/package.json':'{"version":"0.2.0"}'}]:
                with self.assertRaises(ValueError):prepare_context(source_archive(bad),target,'v0.2.1')

    def test_replacement_preserves_project_ports_runtime_and_network_aliases(self):
        before=copy.deepcopy(APP)
        after=replacement_config(APP,'managed:v0.2.1')
        self.assertEqual(after['Image'],'managed:v0.2.1')
        self.assertEqual(after['HostConfig'],APP['HostConfig'])
        self.assertEqual(after['NetworkingConfig']['EndpointsConfig']['fixture_default']['Aliases'],['gatyusha'])
        self.assertEqual(APP,before)
        defaults={'Env':['DEFAULT=new'],'Labels':{'org.opencontainers.image.version':'0.2.1'}}
        after=replacement_config(APP,'managed:v0.2.1',defaults,{'Env':['DEFAULT=old']})
        self.assertIn('DEFAULT=new',after['Env'])
        self.assertIn('GATYUSHA_DB_USER=gatyusha',after['Env'])
        self.assertEqual(after['Labels']['org.opencontainers.image.version'],'0.2.1')

    def test_backup_must_finish_before_replacement_and_environment_switch(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);events=[];checks=iter([False,True])
            updater.build=lambda *args:events.append('build')
            updater.prepare=lambda app:next(checks)
            updater.backup=lambda *args:events.append('backup')
            updater.healthy=lambda *args,**kwargs:True
            original=updater.update_environment
            updater.update_environment=lambda image:(events.append('environment'),original(image))
            with patch('engine.time.sleep'):
                updater.run(copy.deepcopy(APP),updater.github.latest())
            self.assertEqual(updater.job['phase'],'completed')
            self.assertEqual(events,['build','backup','environment'])
            self.assertIn('POSTGRES_PASSWORD=local-fixture',(updater.workspace/'.env').read_text())
            self.assertIn('GATYUSHA_IMAGE=gatyusha-update-fixture:v0.2.1-',(updater.workspace/'.env').read_text())
            self.assertEqual((updater.backups/updater.job['id']/'environment').read_text().splitlines()[1],'GATYUSHA_IMAGE=previous:1')

    def test_download_failure_and_cancellation_never_stop_the_application(self):
        for cancel in [False,True]:
            with tempfile.TemporaryDirectory() as root:
                updater=self.make_updater(root)
                if cancel:updater.cancelled.set()
                else:updater.github.source=lambda *args:(_ for _ in ()).throw(RuntimeError('network failed'))
                updater.run(copy.deepcopy(APP),updater.github.latest())
                self.assertEqual(updater.job['phase'],'cancelled' if cancel else 'failed')
                self.assertFalse(updater.docker.calls)

    def test_failure_after_stop_invokes_recovery_and_preserves_the_actual_error(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root);restored=[]
            updater.build=lambda *args:None
            updater.prepare=lambda app:True
            updater.backup=lambda *args:(_ for _ in ()).throw(RuntimeError('disk full'))
            updater.restore=lambda directory:restored.append(directory)
            updater.run(copy.deepcopy(APP),updater.github.latest())
            self.assertEqual(updater.job['phase'],'rolled_back')
            self.assertIn('disk full',updater.job['error'])
            self.assertEqual(len(restored),1)
            self.assertFalse(any('/containers/create' in path for _,path,_ in updater.docker.calls))

    def test_external_database_and_concurrent_updates_are_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            updater=self.make_updater(root)
            app=copy.deepcopy(APP);app['Config']['Env'].append('GATYUSHA_CONFIG=/custom/config.json')
            with self.assertRaisesRegex(RuntimeError,'external database'):updater.preflight(app)
            custom=copy.deepcopy(APP);custom['Config']['Labels']['com.docker.compose.project.environment_file']='/project/custom.env'
            with self.assertRaisesRegex(RuntimeError,'Custom Compose'):updater.preflight(custom)
            updater.state('building')
            with self.assertRaisesRegex(RuntimeError,'already in progress'):updater.start('v0.2.1')


if __name__=='__main__':unittest.main()
