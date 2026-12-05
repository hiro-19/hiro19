"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { Maximize2, Minimize2, Minus, Plus, type LucideIcon } from "lucide-react";

const SectionActivity = React.createContext(true);
export function TaskSectionActivity({active,children}:{active:boolean;children:React.ReactNode}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 return <SectionActivity.Provider value={active}>{children}</SectionActivity.Provider>;
}
export function useTaskSectionActive() {
  return React.useContext(SectionActivity);
}

export const TASK_SECTION_EVENT = "gatyusha:task-section";
export function taskScrollBehavior(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
export function locateTaskSection(taskId: string, section: string) {
  window.dispatchEvent(new CustomEvent(TASK_SECTION_EVENT, { detail: { taskId, section } }));
}

/** Keep section headings visible. Mount on approach, retain local edits offscreen. */
export function TaskSection({ taskId, id, title, icon: Icon, status, children, defaultOpen = true, forceOpen = false, className = "" }: {
  taskId: string;
  id: string;
  title: string;
  icon: LucideIcon;
  status?: React.ReactNode;
  children: React.ReactNode;
  defaultOpen?: boolean;
  forceOpen?: boolean;
  className?: string;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = React.useState(forceOpen ? true : defaultOpen);
  const [near, setNear] = React.useState(false);
  const [visited, setVisited] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  const ref = React.useRef<HTMLElement>(null);

  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (!("IntersectionObserver" in window)) { setNear(true); setVisited(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      setNear(entry.isIntersecting);
      if (entry.isIntersecting) setVisited(true);
    }, { rootMargin: "180px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  React.useEffect(() => {
    const jump = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId: string; section: string }>).detail;
      if (detail?.taskId === taskId && detail.section === id) { setOpen(true); setVisited(true); }
    };
    window.addEventListener(TASK_SECTION_EVENT, jump);
    return () => window.removeEventListener(TASK_SECTION_EVENT, jump);
  }, [id, taskId]);
  React.useEffect(() => {
    if (!expanded) return;
    const handleEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [expanded]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Both entering and leaving fullscreen must resize embedded canvases.
  React.useEffect(() => {
    const frame = requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    return () => cancelAnimationFrame(frame);
  }, [expanded]);

  return <section ref={ref} id={`task-section-${id}`} className={["task-page-section", className, expanded ? "is-section-expanded" : ""].filter(Boolean).join(" ")} aria-label={title} data-section={id} data-open={open}>
    <header className="task-page-section-header">
      <h2 className="task-page-section-heading"><button type="button" className="task-page-section-toggle" onClick={() => { setOpen(value => !value); if (!open) locateTaskSection(taskId, id); }} aria-expanded={open} aria-controls={`task-section-body-${id}`}>
        <Icon aria-hidden="true" /><span className="task-page-section-title">{title}</span>{status && <span className="task-page-section-status">{status}</span>}
        <span className="task-page-section-action">{open ? tr("收起") : tr("展开")}{open ? <Minus /> : <Plus />}</span>
      </button></h2>
      {open && <button type="button" className="task-page-icon-button" aria-label={expanded ? tr("恢复{{v0}}", {v0: title}) : tr("放大{{v0}}", {v0: title})} aria-pressed={expanded} onClick={() => { setVisited(true); setExpanded(value => !value); }}>{expanded ? <Minimize2 /> : <Maximize2 />}</button>}
    </header>
    {open && <div id={`task-section-body-${id}`} className="task-page-section-body">
      {visited || expanded ? <SectionActivity.Provider value={near || expanded}>{children}</SectionActivity.Provider> : <div role="status" className="task-section-placeholder" aria-label={tr("等待加载{{v0}}", {v0: title})} />}
    </div>}
  </section>;
}
