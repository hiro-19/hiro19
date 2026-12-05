import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, open } from 'node:fs/promises';
import path from 'node:path';
import type { AppContext } from './server.ts';
import { WindowsError, uuid } from '../domains/windows/contracts.ts';
const bearer = (r: IncomingMessage) =>
  String(r.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
async function bytes(r: IncomingMessage, max = 256 * 1024) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const b of r) {
    size += b.length;
    if (size > max) throw new WindowsError('BODY_TOO_LARGE', '请求体过大', 413);
    chunks.push(Buffer.from(b));
  }
  return Buffer.concat(chunks);
}
async function body(r: IncomingMessage, allowed: string[], required: string[] = [], max = 256 * 1024) {
  let b: any;
  try {
    b = JSON.parse((await bytes(r, max)).toString() || '{}');
  } catch (e) {
    if (e instanceof WindowsError) throw e;
    throw new WindowsError('INVALID_ARGUMENT', 'JSON格式错误', 400);
  }
  if (
    !b ||
    typeof b !== 'object' ||
    Array.isArray(b) ||
    Object.keys(b).some((k) => !allowed.includes(k)) ||
    required.some((k) => !(k in b))
  )
    throw new WindowsError('INVALID_ARGUMENT', '字段缺失或不支持', 400);
  return b;
}
const id = (v: any) => {
  if (!uuid(v)) throw new WindowsError('INVALID_ARGUMENT', '标识无效', 400);
  return v;
};
function binary(
  res: ServerResponse,
  b: Buffer,
  mime: string,
  headers: Record<string, string> = {},
) {
  res.writeHead(200, {
    'content-type': mime,
    'content-length': String(b.length),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(b);
}
export async function routeWindows(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (r: ServerResponse, s: number, b: unknown) => void,
) {
  const p = url.pathname,
    m = req.method ?? 'GET',
    task = /^\/api\/tasks\/([1-9][0-9]*)\/windows(?:\/(handoff|action|frame|installations))?$/.exec(
      p,
    );
  if (!p.startsWith('/api/windows/') && !task) return false;
  const w = ctx.windows;
  if (!w) {
    json(res, 503, { error: 'WINDOWS_DISABLED' });
    return true;
  }
  try {
    const token = bearer(req);
    if (p === '/api/windows/connectors/claim' && m === 'POST') {
      const b = await body(req, ['code', 'name'], ['code', 'name']);
      json(res, 200, await w.claim(b.code, b.name));
      return true;
    }
    if (p.startsWith('/api/windows/node-channel/')) {
      if (p.endsWith('/connect') && m === 'POST') {
        const b = await body(
          req,
          ['instance_id', 'protocol_version', 'identity', 'descriptor'],
          ['instance_id', 'protocol_version', 'identity'],
        );
        json(res, 200, await w.connect(token, b));
        return true;
      }
      if (p.endsWith('/heartbeat') && m === 'POST') {
        const b = await body(req, ['epoch', 'descriptor'], ['epoch', 'descriptor']);
        json(res, 200, await w.heartbeat(token, b));
        return true;
      }
      if (p.endsWith('/pull') && m === 'POST') {
        const b = await body(req, ['epoch'], ['epoch']);
        json(res, 200, { operation: await w.pull(token, b.epoch) });
        return true;
      }
      if (p.endsWith('/interrupt') && m === 'POST') {
        const b = await body(req, ['environment_id', 'epoch'], ['environment_id', 'epoch']);
        const n = await w.authenticate(token);
        const e = (
          await ctx.pool.query(
            'SELECT e.task_id FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id WHERE e.id=$1 AND d.node_id=$2',
            [id(b.environment_id), n.id],
          )
        ).rows[0];
        if (!e || String(n.epoch) !== String(b.epoch))
          throw new WindowsError('NODE_UNAUTHORIZED', '接管来源无效', 403);
        json(res, 202, await w.startHandoff(Number(e.task_id), crypto.randomUUID()));
        return true;
      }
      const op =
        /^\/api\/windows\/node-channel\/operations\/([^/]+)\/(authorize|ack|artifacts)$/.exec(p);
      if (op && m === 'POST') {
        id(op[1]);
        if (op[2] === 'authorize') {
          await body(req, []);
          json(res, 200, await w.authorize(token, op[1]!));
        } else if (op[2] === 'ack') {
          // Escaped UTF-16 diagnostic tails can exceed the default 256 KiB.
          // Keep a separate bounded budget for cached operation receipts.
          const b = await body(req, ['result'], ['result'], 2 * 1024 * 1024);
          json(res, 200, await w.ack(token, op[1]!, b.result));
        } else
          json(res, 201, {
            artifact: await w.artifact(
              token,
              op[1]!,
              String(req.headers['x-artifact-kind']),
              String(req.headers['content-type']),
              await bytes(req, 12 * 1024 * 1024),
            ),
          });
        return true;
      }
      const deviceOperation=/^\/api\/windows\/node-channel\/device-operations\/([^/]+)\/(authorize|ack)$/.exec(p);
      if(deviceOperation&&m==='POST'){
        const operationId=id(deviceOperation[1]),node=await w.authenticate(token);
        if(deviceOperation[2]==='authorize'){await body(req,[]);json(res,200,await w.uac.authorize(node,operationId));}
        else{const b=await body(req,['result'],['result']);json(res,200,await w.uac.ack(node,operationId,b.result));}
        return true;
      }
      const frame = /^\/api\/windows\/node-channel\/frames\/([^/]+)$/.exec(p);
      if (frame && m === 'POST') {
        await w.frame(
          token,
          id(frame[1]),
          String(req.headers['x-node-epoch']),
          String(req.headers['x-runtime-generation']),
          await bytes(req, 3 * 1024 * 1024),
        );
        json(res, 200, { ok: true });
        return true;
      }
      const pkg = /^\/api\/windows\/node-channel\/packages\/([^/]+)$/.exec(p);
      if (pkg && m === 'GET') {
        const n = await w.authenticate(token);
        const a = (
          await ctx.pool.query(
            "SELECT p.* FROM windows_packages p JOIN windows_environments e ON e.package_id=p.id JOIN windows_devices d ON d.id=e.device_id WHERE p.id=$1 AND e.id=$2 AND d.node_id=$3 AND e.state IN('starting','running','recovering')",
            [id(pkg[1]), id(url.searchParams.get('environment_id')), n.id],
          )
        ).rows[0];
        if (!a) throw new WindowsError('PACKAGE_NOT_FOUND', '样本下载授权无效', 404);
        binary(
          res,
          await readFile(path.join(w.root, 'packages', a.id)),
          'application/octet-stream',
          { 'x-package-name': encodeURIComponent(a.name), 'x-artifact-sha256': a.sha256 },
        );
        return true;
      }
      throw new WindowsError('NOT_FOUND', '节点接口不存在', 404);
    }
    if (p === '/api/windows/devices' && m === 'GET') {
      json(res, 200, { devices: await w.devices() });
      return true;
    }
    const devicePath=/^\/api\/windows\/devices\/([^/]+)(?:\/(control|live|uac))?$/.exec(p);
    if(devicePath){
      const deviceId=id(devicePath[1]);
      if(!devicePath[2]&&m==='DELETE'){await body(req,[]);json(res,200,await w.forgetDevice(deviceId));return true;}
      if(!devicePath[2]&&m==='PATCH'){const b=await body(req,['name'],['name']);json(res,200,await w.renameDevice(deviceId,b.name));return true;}
      if(devicePath[2]==='uac'&&m==='GET'){json(res,200,await w.uac.status(deviceId));return true;}
      if(devicePath[2]==='uac'&&m==='POST'){const b=await body(req,['action','request_key','expected_revision'],['action','request_key','expected_revision']);json(res,202,await w.uac.request(deviceId,b.action,b.request_key,b.expected_revision));return true;}
      if(devicePath[2]==='live'&&m==='GET'){json(res,200,await w.liveDevice(deviceId,url.searchParams.get('control_id')??undefined));return true;}
      if(devicePath[2]==='control'&&m==='POST'){
        const b=await body(req,['action','request_key','control_id'],['action']);
        if(b.action==='start')json(res,201,await w.startDeviceControl(deviceId,id(b.request_key)));
        else if(b.action==='stop')json(res,200,await w.stopDeviceControl(deviceId,id(b.control_id)));
        else throw new WindowsError('INVALID_ARGUMENT','控制动作无效',400);
        return true;
      }
    }
    if (p === '/api/windows/nodes' && m === 'GET') {
      json(res, 200, {
        nodes: (
          await ctx.pool.query(
            'SELECT id,name,kind,status,epoch,last_seen_at,descriptor FROM windows_nodes ORDER BY created_at',
          )
        ).rows,
      });
      return true;
    }
    if (p === '/api/windows/selection' && m === 'GET') {
      json(res, 200, await w.selection());
      return true;
    }
    if (p === '/api/windows/selection' && m === 'PUT') {
      const b = await body(
        req,
        ['device_id', 'expected_revision'],
        ['device_id', 'expected_revision'],
      );
      json(res, 200, await w.select(b.device_id === null ? null : id(b.device_id), String(b.expected_revision)));
      return true;
    }
    if (p === '/api/windows/connector-enrollments' && m === 'POST') {
      const b = await body(req, ['kind']);
      json(res, 201, await w.enrollment(b.kind ?? 'desktop'));
      return true;
    }
    if (p === '/api/windows/packages' && m === 'POST') {
      const name = decodeURIComponent(String(req.headers['x-package-name'] ?? ''));
      json(res, 201, await w.putPackage(name, await bytes(req, 300 * 1024 * 1024)));
      return true;
    }
    if (p === '/api/windows/connector-bundle' && (m === 'GET'||m === 'HEAD')) {
      const bundle = path.resolve(import.meta.dirname, '../../../windows-runtime/dist/gatyusha-windows-connector.zip');
      const file = await open(bundle, 'r').catch(() => {
        throw new WindowsError('CONNECTOR_NOT_READY', 'Windows连接器安装包尚未准备完成', 503);
      });
      const stat = await file.stat();
      const etag='"'+stat.size.toString(16)+'-'+stat.mtimeMs.toString(16)+'"';
      const headers:Record<string,string>={
        'content-type': 'application/zip',
        'content-length': String(stat.size),
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-disposition': 'attachment; filename="gatyusha-windows-connector.zip"',
        'accept-ranges':'bytes',etag,
      };
      if(res.destroyed){await file.close();return true;}
      if(m==='HEAD'){res.writeHead(200,headers);res.end();await file.close();return true;}
      let start=0,end=stat.size-1,status=200;
      const range=req.headers.range;
      if(range&&(!req.headers['if-range']||req.headers['if-range']===etag)){
        const match=/^bytes=(\d*)-(\d*)$/.exec(range);
        if(match&&(match[1]||match[2])){
          if(match[1]){start=Number(match[1]);end=match[2]?Math.min(Number(match[2]),end):end;}
          else{const suffix=Number(match[2]);start=Math.max(0,stat.size-suffix);if(suffix===0)start=stat.size;}
        }else start=stat.size;
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=stat.size||end<start){
          res.writeHead(416,{...headers,'content-range':`bytes */${stat.size}`,'content-length':'0'});res.end();await file.close();return true;
        }
        status=206;headers['content-range']=`bytes ${start}-${end}/${stat.size}`;headers['content-length']=String(end-start+1);
      }
      res.writeHead(status,headers);
      const stream = file.createReadStream({start,end});
      res.on('close', () => stream.destroy());
      stream.on('error', (error) => res.destroy(error));
      stream.pipe(res);
      return true;
    }
    if (p === '/api/windows/tasks' && m === 'POST') {
      const b = await body(
        req,
        ['package_id', 'device_id', 'goal', 'name', 'llm_profile_ids', 'timeout_seconds'],
        ['package_id', 'device_id', 'goal'],
      );
      id(b.package_id);
      id(b.device_id);
      const result = await ctx.tasks.create({
        name: b.name,
        goal: b.goal,
        description: 'Windows动态测试',
        queued: true,
        llm_profile_ids: b.llm_profile_ids,
        timeout_seconds: b.timeout_seconds,
      });
      if (!result.ok) {
        json(res, result.status, result);
        return true;
      }
      try {
        await w.attachTask(Number(result.task.id), b.package_id, b.device_id);
      } catch (e) {
        await ctx.tasks.remove(Number(result.task.id));
        throw e;
      }
      json(res, 201, result);
      return true;
    }
    const cleanup = /^\/api\/windows\/environments\/([^/]+)\/(?:cleanup|release)$/.exec(p);
    if (cleanup && m === 'POST') {
      await body(req, []);
      await w.retryCleanup(id(cleanup[1]));
      json(res, 202, { ok: true });
      return true;
    }
    const artifact = /^\/api\/windows\/artifacts\/([^/]+)$/.exec(p);
    if (artifact && m === 'GET') {
      const a = (
        await ctx.pool.query(
          'SELECT a.* FROM windows_artifacts a JOIN tasks t ON t.id=a.task_id WHERE a.id=$1 AND t.deleted_at IS NULL',
          [id(artifact[1])],
        )
      ).rows[0];
      if (!a) throw new WindowsError('ARTIFACT_NOT_FOUND', '证据不存在', 404);
      binary(res, await readFile(path.join(w.root, 'artifacts', a.id)), a.mime);
      return true;
    }
    if (task) {
      const taskId = Number(task[1]);
      if (
        !Number.isSafeInteger(taskId) ||
        !(await ctx.pool.query('SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL', [taskId]))
          .rowCount
      )
        throw new WindowsError('TASK_NOT_FOUND', '任务不存在', 404);
      if (!task[2] && m === 'GET') {
        json(res, 200, await w.taskView(taskId));
        return true;
      }
      if (task[2] === 'frame' && m === 'GET') {
        const f = await w.getFrame(taskId);
        if (f)
          binary(res, f.bytes, 'image/jpeg', {
            'x-control-revision': f.control_revision,
            'x-frame-time': String(f.at),
          });
        else {
          res.writeHead(204, { 'cache-control': 'no-store' });
          res.end();
        }
        return true;
      }
      if (task[2] === 'handoff' && m === 'POST') {
        const b = await body(req, ['action', 'revision', 'idempotency_key', 'reason'], ['action']);
        const h =
          b.action === 'start'
            ? await w.startHandoff(taskId, id(b.idempotency_key), b.reason ?? 'manual')
            : b.action === 'complete'
              ? await w.finishHandoff(taskId, id(b.revision))
              : b.action === 'cancel'
                ? await w.cancelHandoff(taskId, id(b.revision))
                : b.action === 'retry'
                  ? await w.retryHandoff(taskId,id(b.revision))
                  : null;
        if (!h) throw new WindowsError('INVALID_ARGUMENT', '接管动作无效', 400);
        json(res, 202, { handoff: h });
        return true;
      }
      if (task[2] === 'installations' && m === 'POST') {
        const b = await body(req, ['keys','ignore_keys', 'idempotency_key'], ['keys', 'idempotency_key']);
        json(res, 202, await w.confirmInstallation(taskId, b.keys, id(b.idempotency_key),b.ignore_keys??[]));
        return true;
      }
      if (task[2] === 'action' && m === 'POST') {
        const b = await body(
          req,
          ['payload', 'idempotency_key', 'control_revision'],
          ['payload', 'idempotency_key', 'control_revision'],
        );
        json(
          res,
          202,
          await w.humanAction(taskId, b.payload, id(b.idempotency_key), String(b.control_revision)),
        );
        return true;
      }
    }
    throw new WindowsError('NOT_FOUND', 'Windows接口不存在', 404);
  } catch (e) {
    if (e instanceof WindowsError) {
      json(res, e.status, { error: e.code, message: e.message, details: e.details });
      return true;
    }
    throw e;
  }
}
