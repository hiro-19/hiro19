"use client";

import * as React from "react";
import { api, http, sseUrl } from "@/lib/api";
import { mergeTeamActivity, visibleTeamActivity, type TeamActivity } from "@/lib/team-workspace";
import type { Activity, Agent, TaskStudio } from "@/lib/types";

export function useTeamStudio(taskId: string) {
  const [studio, setStudio] = React.useState<TaskStudio | null>(null);
  const [error, setError] = React.useState("");
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [revision, refresh] = React.useReducer((value) => value + 1, 0);

  React.useEffect(() => {
    let alive = true;
    api
      .agents()
      .then((value) => {
        if (alive) setAgents(value);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  React.useEffect(() => {
    let alive = true;
    let busy = false;
    const controller = new AbortController();
    setStudio((current) => (current?.task.id === taskId ? current : null));
    setError("");
    const read = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const value = await http<TaskStudio>(`/tasks/${encodeURIComponent(taskId)}/studio`, {
          signal: controller.signal,
        });
        if (alive) {
          setStudio(value);
          setError("");
        }
      } catch (reason) {
        if (alive && !controller.signal.aborted) setError((reason as Error).message);
      } finally {
        busy = false;
      }
    };
    void read();
    const timer = setInterval(read, 5000);
    document.addEventListener("visibilitychange", read);
    return () => {
      alive = false;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [taskId, revision]);

  return { studio: studio?.task.id === taskId ? studio : null, error, agents, refresh };
}

export function useTeamFeed(taskId: string, childTasks: string[]) {
  const ownersKey = [taskId, ...childTasks.filter((id) => id !== taskId)].sort().join(",");
  const [items, setItems] = React.useState<TeamActivity[]>([]);
  const [live, setLive] = React.useState(false);
  const [error, setError] = React.useState("");
  const [revision, refresh] = React.useReducer((value) => value + 1, 0);
  const history = React.useRef(new Map<string, { before: number; more: boolean }>());
  const [hasMore, setHasMore] = React.useState(false),
    [loadingOlder, setLoadingOlder] = React.useState(false);
  const ownersRef = React.useRef(ownersKey);
  ownersRef.current = ownersKey;
  async function loadOlder() {
    if (loadingOlder) return;
    setLoadingOlder(true);
    const requested = ownersKey;
    try {
      const entries = await Promise.all(
        ownersKey
          .split(",")
          .filter(Boolean)
          .map(async (owner) => {
            const state = history.current.get(owner);
            if (!state?.more) return null;
            const page = await api.activityHistory(owner, "team", state.before, 200);
            return { owner, page };
          }),
      );
      if (ownersRef.current !== requested) return;
      for (const entry of entries) {
        if (!entry) continue;
        history.current.set(entry.owner, { before: entry.page.earliestCursor, more: entry.page.hasMore });
        setItems((current) =>
          mergeTeamActivity(
            current,
            entry.page.items.map((item) => ({ ...item, ownerTaskId: entry.owner })),
            Number.MAX_SAFE_INTEGER,
          ),
        );
      }
      setHasMore([...history.current.entries()].some(([owner, s]) => requested.split(",").includes(owner) && s.more));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoadingOlder(false);
    }
  }

  React.useEffect(() => {
    let alive = true;
    const owners = ownersKey.split(",").filter(Boolean);
    const sources: EventSource[] = [];
    const connected = new Set<string>();
    const cursors = new Map<string, number>();
    const busy = new Set<string>();
    let pending: TeamActivity[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    setLive(false);
    setError("");
    setItems((current) => current.filter((item) => owners.includes(item.ownerTaskId)));

    const merge = (owner: string, rows: Activity[]) => {
      pending.push(...rows.filter(visibleTeamActivity).map((item) => ({ ...item, ownerTaskId: owner })));
      if (!flushTimer)
        flushTimer = setTimeout(() => {
          const batch = pending;
          if (alive && batch.length) setItems((current) => mergeTeamActivity(current, batch, Number.MAX_SAFE_INTEGER));
          pending = [];
          flushTimer = undefined;
        }, 120);
    };
    const open = async (owner: string) => {
      if (busy.has(owner)) return;
      busy.add(owner);
      try {
        const page = await api.activityHistory(owner, "team", 0, 200);
        if (!alive) return;
        const prior = history.current.get(owner);
        if (!prior || page.earliestCursor < prior.before)
          history.current.set(owner, { before: page.earliestCursor, more: page.hasMore });
        setHasMore([...history.current.entries()].some(([id, s]) => owners.includes(id) && s.more));
        merge(owner, page.items);
        cursors.set(owner, page.snapshotCursor);
        const source = new EventSource(
          sseUrl(`/api/exploration/activity/stream?task=${encodeURIComponent(owner)}&since=${page.snapshotCursor}`),
        );
        sources.push(source);
        source.onopen = () => {
          connected.add(owner);
          if (alive) {
            setLive(connected.has(taskId));
            setError("");
          }
        };
        source.onerror = () => {
          connected.delete(owner);
          if (alive) setLive(connected.has(taskId));
        };
        source.onmessage = (event) => {
          if (!alive) return;
          try {
            const item = JSON.parse(event.data) as Activity;
            if (!Number.isFinite(item.seq)) return;
            cursors.set(owner, Math.max(cursors.get(owner) ?? 0, item.seq));
            merge(owner, [item]);
          } catch {
            /* A malformed frame must not discard the persisted history. */
          }
        };
      } catch (reason) {
        if (alive) setError((reason as Error).message);
      } finally {
        busy.delete(owner);
      }
    };
    for (const owner of owners) void open(owner);

    const catchUp = async () => {
      if (document.hidden) return;
      for (const owner of owners) {
        if (busy.has(owner)) continue;
        if (!cursors.has(owner)) {
          void open(owner);
          continue;
        }
        busy.add(owner);
        try {
          const page = await api.activity(owner, { since: cursors.get(owner), limit: 500 });
          if (alive) {
            merge(owner, page.items);
            cursors.set(owner, Math.max(cursors.get(owner) ?? 0, page.cursor));
          }
        } catch (reason) {
          if (alive) setError((reason as Error).message);
        } finally {
          busy.delete(owner);
        }
      }
    };
    const timer = setInterval(catchUp, 10000);
    document.addEventListener("visibilitychange", catchUp);
    return () => {
      alive = false;
      sources.forEach((source) => source.close());
      clearInterval(timer);
      clearTimeout(flushTimer);
      document.removeEventListener("visibilitychange", catchUp);
    };
  }, [ownersKey, taskId, revision]);

  return { items, live, error, refresh, hasMore, loadingOlder, loadOlder };
}
