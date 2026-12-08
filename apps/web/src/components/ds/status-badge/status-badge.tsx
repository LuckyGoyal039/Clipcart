import type { LucideIcon } from "lucide-react";
import { Badge, type BadgeProps } from "../badge/badge";
import type { Tone } from "../_internal/types";

/** Maps every status of a domain to its label, tone and icon. Typed so a missing status fails to compile. */
export type StatusConfig<S extends string> = Record<S, { label: string; tone: Tone; icon?: LucideIcon; pulse?: boolean; spin?: boolean }>;

export type StatusBadgeProps<S extends string> = Omit<BadgeProps, "tone" | "icon" | "dot" | "children"> & {
  status: S;
  config: StatusConfig<S>;
};

/** A Badge driven by a StatusConfig (generation status, photo status, …). */
export function StatusBadge<S extends string>({ status, config, ...rest }: StatusBadgeProps<S>) {
  const c = config[status] ?? { label: String(status), tone: "neutral" as const };
  return (
    <Badge tone={c.tone} icon={c.icon} spin={"spin" in c ? c.spin : undefined} dot={c.icon ? undefined : c.pulse ? "pulse" : true} data-status={status} {...rest}>
      {c.label}
    </Badge>
  );
}
