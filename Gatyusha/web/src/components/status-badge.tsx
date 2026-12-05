import { cn } from "@/lib/utils";
import { statusMeta, toneClasses, toneDot, type StatusDomain, type Tone } from "@/lib/status";

export function StatusBadge({
  domain,
  value,
  dot = false,
  className,
}: {
  domain: StatusDomain;
  value: string;
  dot?: boolean;
  className?: string;
}) {
  const meta = statusMeta(domain, value);
  const risk = domain === "severity";
  return (
    <span
      className={cn("status-label", risk ? "status-risk" : "status-state", className)}
      data-value={value}
      data-risk={risk && (value === "critical" || value === "high")}
    >
      {risk ? (
        <span className="status-risk-mark" aria-hidden="true">
          {({ critical: "!", high: "↑", medium: "−", low: "·" } as Record<string, string>)[value] || "·"}
        </span>
      ) : dot ? (
        <span className="status-state-mark" aria-hidden="true">
          {value === "done" || value === "fixed" || value === "resolved" ? "✓" : value === "paused" ? "Ⅱ" : "·"}
        </span>
      ) : null}
      {meta.label}
    </span>
  );
}

export function ToneDot({ tone }: { tone: Tone }) {
  return <span className={cn("size-2 rounded-full", toneDot[tone])} />;
}
