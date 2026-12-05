export const EMPLOYEE_PORTRAIT_ATLAS = "/team/employee-portraits-v2.png";
const dedicatedPortraits: Record<string, { image: string; background: string }> = {
  business_logic: { image: "/team/business-logic-v1.png", background: "#f3dfc9" },
  counter_planner: { image: "/team/counter-planner-v1.png", background: "#ddd7f4" },
};
const roles: Record<string, { index: number; background: string }> = {
  mainagent: { index: 0, background: "#e0d4f7" },
  planner: { index: 1, background: "#d0eccb" },
  goals: { index: 2, background: "#d7e3fb" },
  auto: { index: 3, background: "#f5dfc0" },
  modeler: { index: 4, background: "#cde8de" },
  pentest: { index: 5, background: "#d2dbef" },
  reporter: { index: 6, background: "#f1d5e7" },
  retester: { index: 7, background: "#ece9bd" },
  worker: { index: 8, background: "#cce8f3" },
};
export function employeeAvatar(role: string, worker = "") {
  const slot = Number(worker.match(/^(?:work#|worker-task\d+-)(\d+)$/)?.[1]);
  const isWorker = Number.isSafeInteger(slot) && slot > 0;
  const dedicated = dedicatedPortraits[role];
  const custom = (!roles[role] && !dedicated) || (role === "worker" && worker && !isWorker && worker !== "worker");
  const index = custom || dedicated ? null : isWorker ? (slot <= 12 ? slot + 7 : null) : roles[role].index;
  const key = isWorker ? "worker:" + slot : custom ? "custom:" + (worker || role) : "role:" + role;
  let hash = 0;
  for (const c of key) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return {
    key,
    index,
    image: dedicated?.image,
    background:
      dedicated?.background ??
      (custom ? "hsl(" + (hash % 360) + " 50% 87%)" : roles[isWorker ? "worker" : role]?.background || "#dce6f3"),
    position: index === null ? undefined : (index % 4) * (100 / 3) + "% " + Math.floor(index / 4) * 25 + "%",
    fallback:
      role === "business_logic"
        ? "逻"
        : role === "counter_planner"
          ? "探"
          : isWorker
            ? String(slot)
            : (hash % 46656).toString(36).toUpperCase().padStart(3, "0"),
  };
}
