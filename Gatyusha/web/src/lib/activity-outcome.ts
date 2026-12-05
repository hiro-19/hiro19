import type { Activity } from "./types";
/** Session abort text is neutral; tool/network failures retain their original error status. */
export function interruptedSession(item: Pick<Activity, "kind" | "summary">): boolean {
  return (
    item.kind === "result" &&
    /^(?:AbortError:\s*)?(?:Request was aborted|This operation was aborted|The operation was aborted)[.!]?$/i.test(
      item.summary.trim(),
    )
  );
}
