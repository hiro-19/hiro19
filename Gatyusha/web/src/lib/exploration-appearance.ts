
import { tr } from "@/lib/i18n/core";
import { Bug, Compass, Flag, FlaskConical, Layers, Lightbulb, Target } from "lucide-react";
export const explorationAppearance = {
  task: { get label() { return tr("任务"); }, icon: Flag, hex: "#738092" },
  begin: { get label() { return tr("起点"); }, icon: Flag, hex: "#738092" },
  goal: { get label() { return tr("目标"); }, icon: Target, hex: "#758b7b" },
  intent: { get label() { return tr("执行步骤"); }, icon: Compass, hex: "#70849c" },
  fact: { get label() { return tr("事实"); }, icon: FlaskConical, hex: "#a08a69" },
  finding: { get label() { return tr("发现"); }, icon: Bug, hex: "#a27a7c" },
  hint: { get label() { return tr("人工提示"); }, icon: Lightbulb, hex: "#9382a2" },
  digest: { get label() { return tr("阶段总结"); }, icon: Layers, hex: "#73938e" },
};
