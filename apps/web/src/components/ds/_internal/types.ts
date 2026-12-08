import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** One choice in a SegmentedControl, RadioGroup, Select or filter bar. */
export type Option<V extends string | number = string> = {
  value: V;
  label: ReactNode;
  /** Accessible name when `label` is not plain text (or to add detail). */
  ariaLabel?: string;
  /** Native tooltip (`title`); never the only place information lives. */
  title?: string;
  /** Second line, shown by RadioGroup cards. */
  description?: ReactNode;
  icon?: LucideIcon;
  disabled?: boolean;
  testId?: string;
};

/** Colour families shared by Badge, Alert, StatusBadge, Progress, … */
export type Tone = "neutral" | "accent" | "ok" | "warn" | "bad" | "info";

/** Per-part overrides for components with inner parts. */
export type SlotProps<S extends string> = {
  slotProps?: Partial<Record<S, { className?: string; "data-testid"?: string }>>;
};
