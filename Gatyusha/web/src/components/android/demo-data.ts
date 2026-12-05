
import { tr } from "@/lib/i18n/core";
import type { LucideIcon } from "lucide-react";
import { Activity, Code2, FileImage, FileText, Network, Smartphone, Terminal } from "lucide-react";

export type Scenario = "running" | "human" | "queued" | "ended";
export type Scene = "workspace" | "approvals" | "profile" | "detail";
export type Panel = "activity" | "logs" | "traffic" | "frida" | "evidence";

export const panels: { id: Panel; title: string; icon: LucideIcon }[] = [
  { id: "activity", get title() { return tr("操作记录"); }, icon: Activity },
  { id: "logs", get title() { return tr("设备日志"); }, icon: Terminal },
  { id: "traffic", get title() { return tr("网络流量"); }, icon: Network },
  { id: "frida", get title() { return tr("Frida"); }, icon: Code2 },
  { id: "evidence", get title() { return tr("证据"); }, icon: FileText },
];

export const scenarios: { id: Scenario; label: string; description: string }[] = [
  { id: "running", get label() { return tr("Worker 运行中"); }, get description() { return tr("Worker 正在观察审批流程与接口行为"); } },
  { id: "human", get label() { return tr("等待人工协助"); }, get description() { return tr("Worker 请求协助完成应用登录"); } },
  { id: "queued", get label() { return tr("等待设备"); }, get description() { return tr("设备额度已满，会话正在排队"); } },
  { id: "ended", get label() { return tr("会话已结束"); }, get description() { return tr("设备已回收，分析记录与证据可继续查看"); } },
];

export interface Operation {
  id: string;
  time: string;
  actor: string;
  title: string;
  detail: string;
  kind: "device" | "ui" | "network" | "frida" | "human";
  evidence?: string;
}

export const initialOperations: Operation[] = [
  {
    id: "op-1",
    time: "14:32:08",
    actor: "宿主",
    get title() { return tr("安卓环境准备完成"); },
    detail: "Android 14 · x86_64 · 任务网络已绑定",
    kind: "device",
  },
  {
    id: "op-2",
    time: "14:32:12",
    actor: "worker-02",
    get title() { return tr("安装并启动应用"); },
    detail: "qiyun-office-2.6.1.apk · com.example.qiyun",
    kind: "device",
  },
  {
    id: "op-3",
    time: "14:32:26",
    actor: "worker-02",
    get title() { return tr("读取工作台界面"); },
    detail: "识别到 12 个可交互元素，保存首个界面快照",
    kind: "ui",
    evidence: "ev-screen",
  },
  {
    id: "op-4",
    time: "14:33:04",
    actor: "worker-02",
    get title() { return tr("观察应用请求"); },
    detail: "GET /api/v1/user/profile · HTTP 200",
    kind: "network",
    evidence: "flow-1",
  },
  {
    id: "op-5",
    time: "14:34:18",
    actor: "worker-02",
    get title() { return tr("加载签名观察脚本"); },
    detail: "signature-observer.js · 只读观察参数与返回值",
    kind: "frida",
    evidence: "ev-script",
  },
  {
    id: "op-6",
    time: "14:35:42",
    actor: "worker-02",
    get title() { return tr("进入审批流程"); },
    detail: "观察列表与详情接口的身份上下文",
    kind: "ui",
  },
];

export interface DeviceLog {
  id: string;
  time: string;
  level: "I" | "D" | "W";
  tag: string;
  message: string;
}

export const initialLogs: DeviceLog[] = [
  {
    id: "log-1",
    time: "14:32:12.018",
    level: "I",
    tag: "ActivityTaskManager",
    get message() { return tr("START com.example.qiyun/.MainActivity"); },
  },
  { id: "log-2", time: "14:32:12.246", level: "I", tag: "QiyunApp", message: "Application initialized. build=2.6.1" },
  {
    id: "log-3",
    time: "14:32:12.382",
    level: "D",
    tag: "NetworkClient",
    message: "GET /api/v1/user/profile → 200 (128ms)",
  },
  {
    id: "log-4",
    time: "14:32:12.701",
    level: "D",
    tag: "Workspace",
    message: "Workspace rendered. interactive_elements=12",
  },
  {
    id: "log-5",
    time: "14:34:18.124",
    level: "I",
    tag: "Frida",
    message: "signature-observer.js attached to pid 4821",
  },
  {
    id: "log-6",
    time: "14:35:42.067",
    level: "D",
    tag: "NetworkClient",
    message: "GET /api/v1/approvals?status=pending → 200 (96ms)",
  },
  {
    id: "log-7",
    time: "14:35:42.193",
    level: "W",
    tag: "Analytics",
    get message() { return tr("Telemetry destination blocked by task network policy"); },
  },
  {
    id: "log-8",
    time: "14:35:42.304",
    level: "I",
    tag: "ActivityManager",
    message: "Displayed .ApprovalActivity: +184ms",
  },
];

export interface TrafficItem {
  id: string;
  time: string;
  method: string;
  path: string;
  status: number;
  duration: number;
  body: string;
}

export const initialTraffic: TrafficItem[] = [
  {
    id: "flow-1",
    time: "14:33:04",
    method: "GET",
    path: "/api/v1/user/profile",
    status: 200,
    duration: 128,
    body: JSON.stringify(
      { code: 0, data: { user_id: "demo-user-1024", name: "陈晓", department: "产品研发部", role: "member" } },
      null,
      2,
    ),
  },
  {
    id: "flow-2",
    time: "14:33:08",
    method: "GET",
    path: "/api/v1/workspace/summary",
    status: 200,
    duration: 82,
    body: JSON.stringify({ code: 0, data: { pending: 3, completed: 12, notices: 2 } }, null, 2),
  },
  {
    id: "flow-3",
    time: "14:35:42",
    method: "GET",
    path: "/api/v1/approvals?status=pending",
    status: 200,
    duration: 96,
    body: JSON.stringify(
      { code: 0, data: [{ id: "EXP-1024", get title() { return tr("差旅报销"); }, amount: 1280, status: "pending" }] },
      null,
      2,
    ),
  },
];

export interface Evidence {
  id: string;
  name: string;
  kind: "screenshot" | "log" | "script" | "traffic";
  description: string;
  time: string;
  scene?: Scene;
}

export const initialEvidence: Evidence[] = [
  {
    id: "ev-screen",
    name: "workspace-001.svg",
    kind: "screenshot",
    get description() { return tr("工作台界面 · 演示快照"); },
    time: "14:32:26",
    scene: "workspace",
  },
  {
    id: "ev-script",
    name: "signature-observer.js",
    kind: "script",
    get description() { return tr("签名方法观察脚本 · 演示样例"); },
    time: "14:34:18",
  },
  { id: "ev-log", name: "device-logcat.txt", kind: "log", get description() { return tr("设备运行日志 · 演示数据"); }, time: "14:35:42" },
  {
    id: "ev-traffic",
    name: "http-exchanges.json",
    kind: "traffic",
    get description() { return tr("应用接口交换 · 演示数据"); },
    time: "14:35:42",
  },
];

export const evidenceIcons = { screenshot: FileImage, log: Terminal, script: Code2, traffic: Network };
export const operationIcons = { device: Smartphone, ui: Activity, network: Network, frida: Code2, human: Smartphone };

export const demoScript = `// 演示脚本：仅供界面预览，未连接设备。
import Java from "frida-java-bridge";

Java.perform(() => {
  const Signer = Java.use("com.example.qiyun.Signature");
  const sign = Signer.sign.overload("java.lang.String");

  sign.implementation = function (payload) {
    const result = sign.call(this, payload);
    send({
      event: "signature_observed",
      input_length: payload.length,
      output_length: result.length,
    });
    return result;
  };
});`;

export function sceneTitle(scene: Scene) {
  return { workspace: "工作台", approvals: "待办审批", profile: "我的账户", detail: "差旅报销详情" }[scene];
}

export function snapshotSvg(scene: Scene) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="720" viewBox="0 0 360 720"><rect width="360" height="720" fill="#f3f6f5"/><rect width="360" height="190" fill="#14594b"/><text x="28" y="52" fill="#fff" font-family="sans-serif" font-size="17">栖云办公 · 演示快照</text><text x="28" y="116" fill="#fff" font-family="sans-serif" font-size="28">${sceneTitle(scene)}</text><rect x="22" y="214" width="316" height="170" rx="16" fill="#fff"/><text x="42" y="255" fill="#20362e" font-family="sans-serif" font-size="18">陈晓 / 产品研发部</text><text x="42" y="298" fill="#65766e" font-family="sans-serif" font-size="14">差旅报销 EXP-1024</text><text x="42" y="344" fill="#14594b" font-family="sans-serif" font-size="28">¥ 1,280.00</text><text x="28" y="665" fill="#65766e" font-family="sans-serif" font-size="13">前端演示数据 · 未连接真实 Android 设备</text></svg>`;
}

export function downloadFile(name: string, content: string, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
