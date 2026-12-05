
import { tr } from "@/lib/i18n/core";
import type { NewAssetType } from "@/lib/types";

const ASSET_TYPE_LABELS: Record<NewAssetType, string> = {
  get app() { return tr("应用"); },
  get endpoint() { return tr("接口"); },
  ip: "IP",
  get root_domain() { return tr("根域名"); },
  get service() { return tr("服务"); },
  get subdomain() { return tr("子域名"); },
};

const TASK_ASSET_SOURCE_LABELS: Record<string, string> = {
  get agent() { return tr("Agent 发现"); },
  get anchor() { return tr("黑板锚点"); },
  get api() { return tr("资产 API"); },
  get company() { return tr("企业关联"); },
  get legacy() { return tr("历史关联"); },
  get manual() { return tr("人工加入"); },
  get system() { return tr("系统关联"); },
  get task() { return tr("任务初始化"); },
};

export function taskAssetTypeLabel(type: NewAssetType): string {
  return ASSET_TYPE_LABELS[type];
}

export function taskAssetSourceLabel(source: string): string {
  return TASK_ASSET_SOURCE_LABELS[source] ?? source;
}
