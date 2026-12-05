/**
 * F02 旁路补全通道：经 Pi 会话的原始 streamFunction 直调（不进 agent loop、
 * 无工具执行、无主转录——对照 sidequestion.SideQuestionService.Answer）。
 * 模型身份校验：快照 identity 与当前可解析模型不一致即拒绝（原文 sideProvider）。
 */
import type { Pool } from "pg";
import type { PihostConfig } from "../../config.ts";
import { createHostedSession } from "../../pi/session-host.ts";
import type { CompleteFn } from "./service.ts";
import type { Req } from "./service-types.ts";
import type { SideSnapshot, SideUsage } from "./store.ts";
import { createHash as nodeHash } from "node:crypto";

export function identityOf(model: { provider: string; id: string; contextWindow: number }): string {
  return nodeHash("sha256").update(JSON.stringify([model.provider, model.id, model.contextWindow, true])).digest("hex");
}

type StreamFn = (model: unknown, context: unknown, options?: unknown) => { result(): Promise<Record<string, unknown>> } & AsyncIterable<{ type?: string; delta?: string }>;

export async function createSideChannel(pool: Pool, config: PihostConfig, snapshot: SideSnapshot): Promise<CompleteFn & { dispose(): Promise<void> }> {
  const provider = snapshot.model.profile_id > 0 ? `profile-${snapshot.model.profile_id}` : undefined;
  const h = await createHostedSession(pool, config, {
    kind: "btw",
    taskId:snapshot.parent.taskId,
    businessId: `btw-${snapshot.parent.conversationId ?? snapshot.parent.taskId}-${Date.now()}`,
    systemPrompt: snapshot.request.systemPrompt ?? "",
    provider,
    modelId: snapshot.model.model,
  });
  const session = h.session as unknown as { agent: { streamFunction: StreamFn } };
  const native = session.agent.streamFunction.bind(session.agent);
  const model = (h as unknown as { model?: { provider: string; id: string; contextWindow: number } }).model;
  if (model) {
    const current = identityOf(model);
    if (current !== snapshot.model.identity) {
      await h.dispose().catch(() => {});
      throw new Error("模型配置已删除或变化，请先运行主 Agent 更新上下文");
    }
  }
  return Object.assign(
    async (req: Req, signal: AbortSignal): Promise<{ text: string; usage: SideUsage; toolUse: boolean; stopReason: string }> => {
      const stream = native(model, { systemPrompt: req.systemPrompt, messages: req.messages, tools: req.tools }, { signal, maxRetries: 0 });
      for await (const _ev of stream) { void _ev; /* 事件累积以 result 为准（与原 Answer 等价：文本/工具/用量均在终态消息） */ }
      const result = (await stream.result()) as unknown as {
        stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
        content?: { type?: string; text?: string }[];
      };
      const text = (result.content ?? []).map((c) => c.type === "text" ? (c.text ?? "") : "").join("");
      const toolUse = (result.content ?? []).some((c) => c.type === "toolCall");
      if (result.stopReason === "error") throw new Error(result.errorMessage || "model error");
      if (result.stopReason === "aborted" || signal.aborted) throw signal.reason ?? new Error("aborted");
      if (result.stopReason && !["stop", "length", "error", "aborted"].includes(result.stopReason) === false && result.stopReason !== "stop") {
        // stop=length 等非错误终态照常返回文本（原文 Complete 语义）
      }
      return {
        text,
        usage: {
          input_tokens: Number(result.usage?.input) || 0,
          output_tokens: Number(result.usage?.output) || 0,
          cache_read_tokens: Number(result.usage?.cacheRead) || 0,
          cache_write_tokens: Number(result.usage?.cacheWrite) || 0,
        },
        toolUse,
        stopReason: result.stopReason ?? "stop",
      };
    },
    { dispose: () => h.dispose() },
  );
}
