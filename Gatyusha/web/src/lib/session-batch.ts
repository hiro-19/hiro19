import type { Activity } from "./types";
interface SessionState {
  items: Activity[];
  loaded: boolean;
  loading: boolean;
  hasMore: boolean;
  earliestSeq: number;
  unread: number;
  lastTs: string;
}
/** Each session merges and sorts once per batch, preserving record identities and live history. */
export function mergeSessionBatch<T extends SessionState>(
  previous: Record<string, T>,
  events: Activity[],
  keyOf: (item: Activity) => string,
  empty: () => T,
  active: string,
  atBottom: boolean,
  limit = 4000,
): Record<string, T> {
  const grouped = new Map<string, Activity[]>();
  for (const event of events) {
    const key = keyOf(event);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(event);
  }
  const next = { ...previous };
  for (const [key, frames] of grouped) {
    const current = previous[key] ?? empty();
    const cold = !current.loaded && !current.loading && key !== active;
    const merged = new Map(current.items.map((item) => [item.seq, item]));
    const received = new Set<number>();
    for (const item of frames) {
      if (merged.has(item.seq) || received.has(item.seq)) continue;
      received.add(item.seq);
      if (!cold || item.kind === "usage" || item.kind === "result") merged.set(item.seq, item);
    }
    let items = [...merged.values()].sort((a, b) => a.seq - b.seq),
      hasMore = current.hasMore,
      earliestSeq = current.earliestSeq;
    if (cold) items = items.slice(-4);
    else if ((key !== active || atBottom) && items.length > limit) {
      items = items.slice(-limit);
      hasMore = true;
      earliestSeq = items[0].seq;
    }
    next[key] = {
      ...current,
      items,
      hasMore,
      earliestSeq,
      lastTs: frames.at(-1)!.ts,
      unread: key === active ? 0 : current.unread + received.size,
    };
  }
  return next;
}
