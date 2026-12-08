import type { LucideIcon } from "lucide-react";
import { Badge, type BadgeProps } from "../badge/badge";
import type { Tone } from "../_internal/types";

/** Maps every status of a domain to its label, tone and icon. Typed so a missing status fails to compile. */
/** `pulse`: this status is "in motion": a pulsing dot, or with an icon, the icon spins (Loader-style) or pulses (`motion`). */
export type StatusConfig<S extends string> = Record<S, { label: string; tone: Tone; icon?: LucideIcon; pulse?: boolean; motion?: "spin" | "pulse" }>;

export type StatusBadgeProps<S extends string> = Omit<BadgeProps, "tone" | "icon" | "dot" | "iconMotion" | "children"> & {
  status: S;
  config: StatusConfig<S>;
};

/** A Badge driven by a StatusConfig (generation status, photo status, …). */
export function StatusBadge<S extends string>({ status, config, ...rest }: StatusBadgeProps<S>) {
  const c = config[status] ?? { label: String(status), tone: "neutral" as const };
  return (
    <Badge
      tone={c.tone}
      icon={c.icon}
      dot={c.icon ? undefined : c.pulse ? "pulse" : true}
      iconMotion={c.icon && c.pulse ? (c.motion ?? "spin") : undefined}
      data-status={status}
      {...rest}
    >
      {c.label}
    </Badge>
  );
}
