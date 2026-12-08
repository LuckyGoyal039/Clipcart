"use client";
import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { useId } from "react";
import { cn } from "../_internal/cn";
import { labelClass } from "../field/field";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type SliderProps = Omit<ComponentProps<"input">, "type" | "value" | "onChange" | "min" | "max" | "step" | "defaultValue"> &
  TestIdProp & {
    label: ReactNode;
    value: number;
    min: number;
    max: number;
    step?: number;
    onValueChange: (v: number) => void;
    /** Formats the visible readout and aria-valuetext. */
    format?: (v: number) => string;
    hint?: ReactNode;
    /** Error message under the slider; also sets aria-invalid. */
    error?: ReactNode;
    /** aria-invalid without a message (prefer `error`). */
    invalid?: boolean;
    /** Hide the numeric readout next to the label. */
    hideValue?: boolean;
  };

const thumb =
  "[&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:cursor-pointer [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-[3px] [&::-webkit-slider-thumb]:border-accent [&::-webkit-slider-thumb]:bg-[var(--range-thumb)] " +
  "[&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:cursor-pointer [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-[3px] [&::-moz-range-thumb]:border-accent [&::-moz-range-thumb]:bg-[var(--range-thumb)]";

/**
 * A NATIVE range input (keeps the old `cc-range` look). The `id` lands on the <input>, so
 * `#identity` + `inputValue()` / `toHaveValue()` / `toBeDisabled()` keep working.
 */
export function Slider({
  label,
  value,
  min,
  max,
  step = 1,
  onValueChange,
  format = String,
  hint,
  error,
  invalid,
  hideValue,
  id,
  disabled,
  className,
  testId,
  style,
  ...rest
}: SliderProps) {
  const auto = useId();
  const inputId = id ?? `s${auto.replace(/:/g, "")}`;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  const isInvalid = !!error || !!invalid;
  const span = max - min;
  const fill = span > 0 ? Math.min(100, Math.max(0, ((value - min) / span) * 100)) : 0;
  return (
    <div className={cn("space-y-2.5", className)}>
      {/* Disabled dims the label row and the track only; the hint (often the reason it is
          disabled) stays at full AA contrast. */}
      <div className={cn("flex items-center justify-between gap-2", disabled && "opacity-60")}>
        <label htmlFor={inputId} className={labelClass}>
          {label}
        </label>
        {!hideValue && (
          <output htmlFor={inputId} className="font-mono text-xs tabular-nums text-fg">
            {format(value)}
          </output>
        )}
      </div>
      <input
        id={inputId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={format(value)}
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        onChange={(e) => onValueChange(Number(e.target.value))}
        style={{ ["--fill" as string]: `${fill}%`, ...style } as CSSProperties}
        className={cn(
          disabled && "opacity-60",
          isInvalid && "outline-1 outline-offset-4 outline-bad",
          "h-1 w-full cursor-pointer appearance-none rounded-full bg-[linear-gradient(to_right,var(--accent)_0%,var(--accent)_var(--fill),var(--line-control)_var(--fill))] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus disabled:cursor-not-allowed",
          thumb,
        )}
        {...testIdAttr(testId)}
        {...rest}
      />
      {hint && (
        <p id={hintId} className="text-caption text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="text-caption text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
