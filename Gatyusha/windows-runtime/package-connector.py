#!/usr/bin/env python3
"""Validate and package the published Windows connector before deployment."""
import pathlib
import struct
import zipfile

root = pathlib.Path(__file__).resolve().parent
source = root / 'dist' / 'connector'
names = ['Gatyusha.Windows.exe', '启动连接器.cmd', '清除旧实例并启动.cmd', 'README.md', 'ffmpeg.exe', 'FFMPEG-LICENSE.txt', 'FFMPEG-NOTICE.txt', 'enable-desktop-persistence.ps1']
for name in names:
    if not (source / name).is_file():
        raise SystemExit('Required connector file missing: ' + name)
with (source / names[0]).open('rb') as executable:
    if executable.read(2) != b'MZ':
        raise SystemExit('Connector is not a Windows executable')
    executable.seek(0x3c)
    offset = struct.unpack('<I', executable.read(4))[0]
    executable.seek(offset)
    if executable.read(6) != b'PE\0\0\x64\x86':
        raise SystemExit('Connector must be a Windows x64 executable')
target = root / 'dist' / 'gatyusha-windows-connector.zip'
temporary = target.with_suffix('.zip.tmp')
try:
    with zipfile.ZipFile(temporary, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for name in names:
            archive.write(source / name, name)
    with zipfile.ZipFile(temporary) as archive:
        if archive.testzip() is not None:
            raise SystemExit('Connector archive failed its CRC check')
    temporary.replace(target)
finally:
    temporary.unlink(missing_ok=True)
print(f'{target.name}: {target.stat().st_size} bytes, contains ' + ', '.join(names))
