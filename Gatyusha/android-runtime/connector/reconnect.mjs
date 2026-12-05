const retryable = error => [408, 425, 429].includes(error?.status) || error?.status >= 500 ||
 error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name) ||
 ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(error?.code ?? error?.cause?.code);

export async function connectionWait(signal, ms) {
 if (signal.aborted) return;
 await new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); signal.addEventListener('abort', done, {once:true});
  if (signal.aborted) done();
 });
}

// Only connection setup and durable outbox polling are retryable here.
// Device effects/authorize/ack retain their existing operation ID and ledger path.
export async function reconnectRequest(client, route, options, signal) {
 if (!['/connect', '/profiles', '/pull', '/device-jobs/pull'].some(s => route === '/api/android/node-channel' + s))
  throw new Error('连接恢复不能重试设备动作');
 let delay = 500;
 for (;;) {
  signal.throwIfAborted();
  try { return await client.request(route, options); }
  catch (error) {
   if (signal.aborted || !retryable(error)) throw error;
   console.error('[connection] 连接暂时中断，保留账本并重试', error.code ?? error.status ?? error.name);
   await connectionWait(signal, delay); delay = Math.min(10000, delay * 2);
  }
 }
}
