import { readFileSync } from "node:fs";
import path from "node:path";

const terminal = new Set(["completed", "failed", "cancelled", "rolled_back", "idle"]);
const cutover = new Set(["backing_up", "restarting", "restoring"]);

/** A short admission barrier, acquired only after work has drained naturally. */
export class UpdateMaintenance {
  private sessions = 0;
  private requests = 0;
  private lease: { job: string; until: number } | undefined;
  constructor(private readonly readJob: () => { phase?: string; id?: string; updated_at?: number } = () => ({})) {}
  blocked(): boolean {
    let state: ReturnType<UpdateMaintenance["readJob"]> = {};
    try {
      state = this.readJob();
    } catch {}
    if (
      this.lease &&
      (this.lease.until < Date.now() || (state.id === this.lease.job && terminal.has(state.phase ?? "")))
    )
      this.lease = undefined;
    // New processes stay read-only while migration verification or recovery is in progress.
    return !!this.lease || (cutover.has(state.phase ?? "") && Date.now() - (state.updated_at ?? 0) * 1000 < 7_200_000);
  }
  acquire(kind: "session" | "request"): () => void {
    if (this.blocked()) throw Object.assign(new Error("版本切换中，请稍后重试"), { status: 503 });
    if (kind === "session") this.sessions++;
    else this.requests++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (kind === "session") this.sessions--;
      else this.requests--;
    };
  }
  async prepare(job: string, idle: () => Promise<boolean>): Promise<boolean> {
    if (this.lease?.job === job) {
      this.lease.until = Date.now() + 60_000;
      return true;
    }
    if (this.blocked() || this.sessions || this.requests) return false;
    this.lease = { job, until: Date.now() + 60_000 };
    try {
      if (await idle()) return true;
      this.lease = undefined;
      return false;
    } catch (error) {
      this.lease = undefined;
      throw error;
    }
  }
}

export const updateMaintenance = new UpdateMaintenance(() => {
  const socket = process.env.GATYUSHA_UPDATE_SOCKET;
  return socket ? JSON.parse(readFileSync(path.join(path.dirname(socket), "job.json"), "utf8")) : {};
});
