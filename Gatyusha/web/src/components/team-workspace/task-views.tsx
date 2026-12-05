"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import { TASK_SECTION_EVENT, TaskSectionActivity } from "./task-section";

const groups = [
  { id: "workbench", get label() { return tr("工作台"); }, sections: [{ id: "workbench", get label() { return tr("工作台"); } }] },
  {
    id: "findings",
    get label() { return tr("发现"); },
    sections: [
      { id: "findings", get label() { return tr("发现成果"); } },
      { id: "retests", get label() { return tr("复测验证"); } },
    ],
  },
  {
    id: "assets",
    get label() { return tr("业务资产"); },
    sections: [
      { id: "assets", get label() { return tr("业务资产"); } },
      { id: "coverage", get label() { return tr("覆盖情况"); } },
    ],
  },
  {
    id: "environment",
    get label() { return tr("浏览器与设备"); },
    sections: [
      { id: "browser", get label() { return tr("任务浏览器"); } },
      { id: "windows", get label() { return tr("Windows 桌面"); } },
      { id: "android", get label() { return tr("安卓调试"); } },
    ],
  },
  {
    id: "records",
    get label() { return tr("执行记录"); },
    sections: [
      { id: "traffic", get label() { return tr("请求流量"); } },
      { id: "code", get label() { return tr("制品与代码分析"); } },
      { id: "intercept", get label() { return tr("执行审批"); } },
      { id: "overview", get label() { return tr("目标与范围"); } },
    ],
  },
  { id: "report", get label() { return tr("报告"); }, sections: [{ id: "report", get label() { return tr("任务报告"); } }] },
];
const sectionIDs = new Set(groups.flatMap((group) => group.sections.map((section) => section.id)));
function sectionID(value?: string | null) {
  if (!value || ["studio", "graph", "sessions", "broadcast"].includes(value)) return "workbench";
  if (value === "modeling") return "assets";
  return sectionIDs.has(value) ? value : "workbench";
}
export function TaskViews({
  taskId,
  initialSection,
  onSectionChange,
  panels,
  browserCount = 0,
  loginRequested = false,
  pending = 0,
}: {
  taskId: string;
  initialSection?: string | null;
  onSectionChange: (section: string) => void;
  panels: Record<string, React.ReactNode>;
  browserCount?: number;
  loginRequested?: boolean;
  pending?: number;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [section, setSection] = React.useState(() => sectionID(initialSection));
  const [visited, setVisited] = React.useState(() => new Set([sectionID(initialSection)]));
  const remembered = React.useRef<Record<string, string>>({});
  const positions = React.useRef<Record<string, number>>({});
  const viewport = React.useRef<HTMLElement>(null);
  const active = groups.find((group) => group.sections.some((item) => item.id === section))!;
  const select = React.useCallback(
    (value: string, updateURL = true) => {
      const next = sectionID(value);
      setSection(next);
      setVisited((current) => new Set([...current, next]));
      if (updateURL) {
        const url = new URL(window.location.href);
        if (url.searchParams.get("id") !== taskId) return;
        url.searchParams.set("tab", next === "workbench" ? "studio" : next);
        window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
      }
    },
    [taskId],
  );
  React.useEffect(() => {
    select(sectionID(initialSection), false);
  }, [initialSection, select]);
  React.useEffect(() => {
    const navigate = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId: string; section: string }>).detail;
      if (detail?.taskId === taskId) select(detail.section);
    };
    window.addEventListener(TASK_SECTION_EVENT, navigate);
    return () => window.removeEventListener(TASK_SECTION_EVENT, navigate);
  }, [taskId, select]);
  React.useLayoutEffect(() => {
    remembered.current[active.id] = section;
    onSectionChange(section);
    const frame = requestAnimationFrame(() => {
      if (viewport.current) viewport.current.scrollTop = positions.current[section] ?? 0;
      window.dispatchEvent(new Event("resize"));
    });
    return () => cancelAnimationFrame(frame);
  }, [section, active.id, onSectionChange]);
  const moveTab = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0 || !["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
    buttons[next].click();
  };
  return (
    <div className="task-tab-workspace" data-active-section={section}>
      <div className="task-view-bar">
        <div className="task-primary-tabs" role="tablist" aria-label={tr("任务内容")} onKeyDown={moveTab}>
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              role="tab"
              id={"task-tab-" + group.id}
              aria-controls={"task-view-" + group.id}
              aria-selected={active.id === group.id}
              tabIndex={active.id === group.id ? 0 : -1}
              onClick={() => select(remembered.current[group.id] ?? group.sections[0].id)}
            >
              {group.label}
              {group.id === "environment" && (loginRequested ? true : browserCount > 0) && (
                <span className="task-tab-count" data-attention={loginRequested}>
                  {loginRequested ? tr("待接管") : browserCount}
                </span>
              )}
              {group.id === "records" && pending > 0 && (
                <span className="task-tab-count" data-attention>
                  {pending}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>
      <section
        ref={viewport}
        className="task-page-content"
        aria-label={tr("任务工作页")}
        onScroll={(event) => {
          positions.current[section] = event.currentTarget.scrollTop;
        }}
      >
        {groups.map((group) => (
          <section
            key={group.id}
            id={"task-view-" + group.id}
            role="tabpanel"
            aria-labelledby={"task-tab-" + group.id}
            hidden={active.id !== group.id}
            className="task-view-panel"
          >
            {group.sections.length > 1 && (
              <div className="task-secondary-tabs" role="tablist" aria-label={group.label + tr("视图")} onKeyDown={moveTab}>
                {group.sections.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    id={"task-subtab-" + item.id}
                    aria-selected={section === item.id}
                    aria-controls={"task-section-" + item.id}
                    tabIndex={section === item.id ? 0 : -1}
                    onClick={() => select(item.id)}
                  >
                    {item.label}
                    {item.id === "intercept" && pending > 0 && (
                      <span className="task-tab-count" data-attention>
                        {pending}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {group.sections.map((item) => (
              <section
                key={item.id}
                id={"task-section-" + item.id}
                role={group.sections.length > 1 ? "tabpanel" : undefined}
                aria-labelledby={group.sections.length > 1 ? "task-subtab-" + item.id : undefined}
                hidden={section !== item.id}
                className={"task-content-panel task-panel-" + item.id}
              >
                {visited.has(item.id) && (
                  <TaskSectionActivity active={section === item.id}>{panels[item.id]}</TaskSectionActivity>
                )}
              </section>
            ))}
          </section>
        ))}
      </section>
    </div>
  );
}
