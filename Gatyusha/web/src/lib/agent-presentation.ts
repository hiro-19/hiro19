import personas from "./employee-personas.json";
import {
  Target,
  Route,
  MessagesSquare,
  ShieldCheck,
  Sparkles,
  ScanSearch,
  FilePenLine,
  BadgeCheck,
  Network,
  type LucideIcon,
} from "lucide-react";

export const AGENT_PRESENTATION: Record<string, { name: string; role?: string; icon: LucideIcon }> = {
  business_logic:{name:personas.roles.business_logic.name,role:personas.roles.business_logic.role,icon:Network},
  counter_planner:{name:personas.roles.counter_planner.name,role:personas.roles.counter_planner.role,icon:ScanSearch},
  goals: { name: personas.roles.goals.name, role: personas.roles.goals.role, icon: Target },
  planner: { name: personas.roles.planner.name, role: personas.roles.planner.role, icon: Route },
  mainagent: { name: personas.roles.mainagent.name, role: personas.roles.mainagent.role, icon: MessagesSquare },
  worker: { name: personas.roles.worker.name, role: personas.roles.worker.role, icon: ShieldCheck },
  auto: { name: personas.roles.auto.name, role: personas.roles.auto.role, icon: Sparkles },
  pentest: { name: personas.roles.pentest.name, role: personas.roles.pentest.role, icon: ScanSearch },
  reporter: { name: personas.roles.reporter.name, role: personas.roles.reporter.role, icon: FilePenLine },
  retester: { name: personas.roles.retester.name, role: personas.roles.retester.role, icon: BadgeCheck },
  modeler: { name: personas.roles.modeler.name, role: personas.roles.modeler.role, icon: Network },
};

export function workerEmployeeName(worker: string) {
  const slot = Number(worker.match(/(?:work#|worker-task\d+-)(\d+)$/)?.[1]);
  if (!Number.isSafeInteger(slot) || slot < 1) return personas.roles.worker.name;
  return personas.roles.worker.role + " · " + slot;
}
