/**
 * F21 设置消费方：
 * - traffic_capture / global_proxy / llm_pool / web_search 变更 → 重建 agent 装配
 *   （invalidateProfileAgents：丢弃在旧开关下构建的 provider/工具集 → 下次 run 重建）
 * - workers / task_concurrency → engine 读取
 * - python_interpreter → 自定义脚本工具解释器
 * 每次消费方生效写 business_events 审计（kind=settings, event=consumers_applied）。
 */
import type { Pool } from "pg";
import { appendEvent } from "../../events/ledger.ts";
import { SettingsService } from "./service.ts";
import {taskConcurrencyLimit} from '../tasks/slots.ts';

/** 引擎并发参数快照 */
export interface EngineConcurrency {
  workers: number;
  taskConcurrencyEnabled: boolean;
  taskConcurrencyLimit: number;
  trafficCapture: boolean;
  globalProxy: string;
  pythonInterpreter: string;
}

export class SettingsConsumers {
  /** 缓存的并发快照——PUT 变更后刷新（对之后启动的任务生效） */
  private snapshot: EngineConcurrency | null = null;
  /** 重建计数器——每次 invalidate +1 */
  private rebuildCount = 0;

  constructor(
    private readonly pool: Pool,
    private readonly settings: SettingsService,
    private readonly dlqPath: string,
  ) {}

  /** 启动时装载 */
  async load(): Promise<EngineConcurrency> {
    const s = await this.settings.payload();
    this.snapshot = {
      workers: Number(s.workers) || 6,
      taskConcurrencyEnabled: s.task_concurrency_enabled === true,
      taskConcurrencyLimit: taskConcurrencyLimit(s.task_concurrency_limit),
      trafficCapture: s.traffic_capture === true,
      globalProxy: String(s.global_proxy ?? ""),
      pythonInterpreter: String(s.python_interpreter ?? ""),
    };
    return this.snapshot;
  }

  get(): EngineConcurrency {
    if (!this.snapshot) throw new Error("SettingsConsumers 未装载（先调 load）");
    return this.snapshot;
  }

  getRebuildCount(): number {
    return this.rebuildCount;
  }

  /**
   * PUT settings 后调用：识别需要重建装配的键，
   * 刷新并发快照，写审计事件。返回是否触发了重建。
   */
  async onSettingsChanged(changedFields: string[]): Promise<{ rebuilt: boolean; concurrency: EngineConcurrency }> {
    const REBUILD_KEYS = new Set([
      "traffic_capture", "agent_traffic_binding", "global_proxy",
      "web_search_enabled", "web_search_backend", "brave_search_api_key", "tavily_search_api_key", "web_search_proxy",
      "llm_pool_enabled", "llm_pool_bind_fallback",
    ]);
    const rebuilt = changedFields.some((k) => REBUILD_KEYS.has(k));
    const concurrency = await this.load();
    if (rebuilt) {
      this.rebuildCount += 1;
    }
    await appendEvent(this.pool, this.dlqPath, {
      business_kind: "settings", business_id: "global",
      event_type: "consumers_applied",
      payload: { rebuilt, rebuild_count: this.rebuildCount, changed_fields: changedFields, concurrency },
    });
    return { rebuilt, concurrency };
  }
}
