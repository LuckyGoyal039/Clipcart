"use client";
import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { Option, SlotProps } from "../_internal/types";
import { useRovingRadio } from "./use-roving-radio";

export const segmentedVariants = cva("", {
  variants: {
    variant: {
      /** Separate rounded chips (the composer pickers, gallery filters). */
      chips: "flex flex-wrap items-center gap-1",
      /** One joined track (view switches). */
      track: "inline-flex items-center gap-0.5 rounded-xl border border-line-control bg-surface-2 p-0.5",
    },
  },
  defaultVariants: { variant: "chips" },
});

export const segmentedItemVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap border font-medium transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-3.5",
  {
    variants: {
      size: { sm: "px-2.5 py-1.5 text-xs", md: "px-3 py-2 text-sm" },
      shape: { chip: "rounded-lg", pill: "rounded-full" },
      on: {
        // Solid accent edge (3:1+ on bg and surface); in forced colours the selected item gets the
        // system Highlight edge so "selected" never depends on a tint that is flattened away.
        true: "border-accent bg-accent-subtle text-fg forced-colors:border-[Highlight] forced-colors:outline forced-colors:outline-1 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]",
        false: "border-line-control text-muted hover:bg-surface-2 hover:text-fg",
      },
    },
    defaultVariants: { size: "sm", shape: "chip", on: false },
  },
);

type Base<V extends string | number> = TestIdProp &
  VariantProps<typeof segmentedVariants> &
  Pick<VariantProps<typeof segmentedItemVariants>, "size" | "shape"> &
  SlotProps<"item"> & {
    options: Option<V>[];
    /** Accessible name of the group (required: a radiogroup / group needs one). */
    label: string;
    /** Disables every option (on top of per-option `disabled`). */
    disabled?: boolean;
    /** Marks the group aria-invalid (pair it with a message linked via aria-describedby). */
    invalid?: boolean;
    className?: string;
  } & Omit<ComponentProps<"div">, "children" | "onChange" | "defaultValue" | "role">;

export type SegmentedControlProps<V extends string | number> = Base<V> &
  (
    | {
        /**
         * `radio` (default): role=radiogroup of <button role=radio aria-checked>, one Tab stop,
         * arrows/Home/End select and wrap, Space/Enter select, the checked option cannot be
         * deselected. `value` may be undefined (nothing checked; the first option is the Tab stop).
         */
        mode?: "radio";
        value: V | undefined;
        onValueChange: (v: V) => void;
      }
    | {
        /**
         * `pressed`: role=group of <button aria-pressed>, each its own Tab stop, role stays
         * `button` and the name is the exact label (the gallery filter contract).
         */
        mode: "pressed";
        value: V | undefined;
        onValueChange: (v: V) => void;
      }
  );

export function SegmentedControl<V extends string | number>(props: SegmentedControlProps<V>) {
  const { options, label, variant, size, shape, className, testId, slotProps, value, onValueChange, mode: modeProp, disabled, invalid, ...rest } = props;
  const mode = modeProp ?? "radio";
  const values = options.map((o) => o.value);
  const isOff = (i: number) => !!disabled || !!options[i]?.disabled;
  const radio = useRovingRadio(values, value, onValueChange, isOff);
  const itemShape = shape ?? (variant === "track" ? "chip" : undefined);

  return (
    <div
      role={mode === "radio" ? "radiogroup" : "group"}
      aria-label={label}
      aria-invalid={(mode === "radio" && invalid) || undefined}
      aria-disabled={disabled || undefined}
      {...testIdAttr(testId)}
      {...rest}
      className={cn(segmentedVariants({ variant }), className)}
    >
      {options.map((o, i) => {
        const on = o.value === value;
        const Icon = o.icon;
        const common = {
          type: "button" as const,
          disabled: isOff(i),
          title: o.title,
          "aria-label": o.ariaLabel,
          "data-testid": o.testId ?? slotProps?.item?.["data-testid"],
          className: cn(
            segmentedItemVariants({ size, shape: itemShape, on }),
            variant === "track" && !on && "border-transparent",
            slotProps?.item?.className,
          ),
        };
        const content = (
          <>
            {Icon && <Icon aria-hidden />}
            {o.label}
          </>
        );
        if (mode === "pressed") {
          return (
            <button key={String(o.value)} {...common} aria-pressed={on} onClick={() => onValueChange(o.value)}>
              {content}
            </button>
          );
        }
        return (
          <button key={String(o.value)} {...common} {...radio(i)}>
            {content}
          </button>
        );
      })}
    </div>
  );
}
