import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { routeWindows } from '../src/api/windows.ts';

async function request(method: string, pathname: string, body = {}) {
  const req = Readable.from([JSON.stringify(body)]) as any;
  req.method = method;
  req.headers = {};
  let response: any;
  const windows = { enrollment: async (kind: string) => {
    assert.equal(kind, 'desktop');
    return { kind };
  } };
  const handled = await routeWindows(req, {} as any, new URL(pathname, 'http://localhost'),
    { windows } as any, (_res, status, value) => { response = { status, value }; });
  assert.equal(handled, true);
  return response;
}

test('retired local VM API cannot start or inspect a host VM', async () => {
  for (const method of ['GET', 'POST']) {
    const r = await request(method, '/api/windows/local-vm', { action: 'start' });
    assert.equal(r.status, 404);
    assert.equal(r.value.error, 'NOT_FOUND');
  }
});

test('remote enrollment remains available and rejects legacy VM binding fields', async () => {
  const endpoint = '/api/windows/connector-enrollments';
  assert.equal((await request('POST', endpoint)).status, 201);
  for (const local_vm of [true, false]) {
    const r = await request('POST', endpoint, { local_vm });
    assert.equal(r.status, 400);
    assert.equal(r.value.error, 'INVALID_ARGUMENT');
  }
});
