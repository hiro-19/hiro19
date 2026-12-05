/** Coalesce a stream into one update per paint; a timer also drains hidden tabs. */
export function createFrameBatch<T>(apply: (items: T[]) => void, limit = 250) {
  let queue: T[] = [],
    frame: number | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    closed = false;
  const clear = () => {
    if (frame !== undefined && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
    frame = undefined;
    timer = undefined;
  };
  const flush = () => {
    clear();
    if (closed || !queue.length) return;
    const items = queue;
    queue = [];
    apply(items);
  };
  return {
    push(item: T) {
      if (closed) return;
      queue.push(item);
      if (queue.length >= limit) {
        flush();
        return;
      }
      if (timer !== undefined) return;
      if (typeof requestAnimationFrame !== "undefined") frame = requestAnimationFrame(flush);
      timer = setTimeout(flush, 50);
    },
    flush,
    close() {
      closed = true;
      clear();
      queue = [];
    },
  };
}
