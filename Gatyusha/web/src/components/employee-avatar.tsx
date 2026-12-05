import { employeeAvatar } from "@/lib/employee-avatar";
import "./employee-avatar.css";

export function EmployeeAvatar({
  role,
  worker = "",
  className = "",
}: {
  role: string;
  worker?: string;
  className?: string;
}) {
  const portrait = employeeAvatar(role, worker);
  return (
    <span
      className={"employee-avatar-frame " + className}
      aria-hidden="true"
      data-avatar-key={portrait.key}
      data-portrait={portrait.image ? role : (portrait.index ?? "unique-mark")}
      style={{ backgroundColor: portrait.background, aspectRatio: "1 / 1" }}
    >
      {portrait.image ? (
        <span
          className="employee-avatar-ink"
          style={{
            backgroundImage: "url(" + portrait.image + ")",
            backgroundSize: "contain",
            backgroundPosition: "center",
          }}
        />
      ) : portrait.index === null ? (
        <span className="employee-avatar-mark">{portrait.fallback}</span>
      ) : (
        <span className="employee-avatar-ink" style={{ backgroundPosition: portrait.position }} />
      )}
    </span>
  );
}
