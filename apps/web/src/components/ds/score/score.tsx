import { ScanFace } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { toneSoft } from "../_internal/tone";

/** Presentational: the domain (scoreBand() in components/score.tsx) decides label and tone. */
export type ScoreTone = "strong" | "likely" | "weak" | "different" | "none";

const toneOf: Record<ScoreTone, keyof typeof toneSoft> = { strong: "ok", likely: "ok", weak: "warn", different: "bad", none: "neutral" };
const fillOf: Record<ScoreTone, string> = {
  strong: "bg-score-strong",
  likely: "bg-score-likely",
  weak: "bg-score-weak",
  different: "bg-score-different",
  none: "bg-score-none",
};

export type ScoreBadgeProps = Omit<ComponentProps<"span">, "children"> &
  TestIdProp & {
    /** The number shown (e.g. ArcFace 0.62). null hides it. */
    value: number | null;
    label: string;
    tone: ScoreTone;
    /** Dark glass pill for use on top of an image (renders with `.dark` tokens in both themes). */
    overlay?: boolean;
    size?: "sm" | "md";
    digits?: number;
    /** Keep the label for screen readers only (tight spaces; put it in `title` too). */
    hideLabel?: boolean;
  };

export function ScoreBadge({ value, label, tone, overlay, size = "md", digits = 2, hideLabel, className, testId, ...rest }: ScoreBadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border font-medium",
        size === "md" ? "px-2.5 py-1 text-xs [&_svg]:size-3.5" : "px-2 py-0.5 text-[11px] [&_svg]:size-3",
        overlay ? "dark border-white/15 bg-black/65 text-fg backdrop-blur-md" : toneSoft[toneOf[tone]],
        className,
      )}
      {...testIdAttr(testId)}
      {...rest}
    >
      {overlay ? <span aria-hidden className={cn("h-1.5 w-1.5 rounded-full", fillOf[tone])} /> : <ScanFace aria-hidden />}
      {value != null && <span className="font-mono tabular-nums">{value.toFixed(digits)}</span>}
      <span className={hideLabel ? "sr-only" : undefined}>{label}</span>
    </span>
  );
}

export type ScoreMeterProps = TestIdProp & {
  value: number | null;
  /** Scale end points (ArcFace: 0..1). */
  min?: number;
  max?: number;
  label: string;
  tone: ScoreTone;
  /** Threshold ticks drawn on the track, in value units. */
  ticks?: number[];
  /** Show "0.62" next to the bar. */
  showValue?: boolean;
  className?: string;
};

/** An inline score bar (role=meter) for tables and detail panels. */
export function ScoreMeter({ value, min = 0, max = 1, label, tone, ticks = [], showValue = true, className, testId, ...rest }: ScoreMeterProps & Omit<ComponentProps<"div">, keyof ScoreMeterProps>) {
  const span = max - min || 1;
  const pct = value == null ? 0 : Math.max(0, Math.min(1, (value - min) / span)) * 100;
  return (
    <div {...testIdAttr(testId)} {...rest} className={cn("flex items-center gap-2", className)}>
      <div
        // No value: a meter without aria-valuenow is invalid, so it becomes a labelled image.
        {...(value == null
          ? { role: "img", "aria-label": `${label}: no score` }
          : { role: "meter", "aria-label": label, "aria-valuemin": min, "aria-valuemax": max, "aria-valuenow": value, "aria-valuetext": value.toFixed(2) })}
        className="relative h-2 min-w-16 flex-1 rounded-full bg-surface-2 ring-1 ring-inset ring-line"
      >
        <div className={cn("h-full rounded-full transition-[width] duration-slow ease-standard", fillOf[tone])} style={{ width: `${pct}%` }} />
        {ticks.map((t) => (
          <span key={t} aria-hidden className="absolute -top-0.5 h-3 w-px bg-line-control" style={{ left: `${((t - min) / span) * 100}%` }} />
        ))}
      </div>
      {showValue && <span className="w-9 text-right font-mono text-xs tabular-nums text-fg">{value == null ? "—" : value.toFixed(2)}</span>}
    </div>
  );
}
