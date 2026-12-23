"use client";
import { cva, type VariantProps } from "class-variance-authority";
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { Option, SlotProps } from "../_internal/types";
import { useRovingRadio } from "./use-roving-radio";

/** The thumb's slide (duration-500 below): the selected button stays clear this long after a pick. */
const SLIDE_MS = 500;

export const segmentedVariants = cva("", {
  variants: {
    variant: {
      /** Separate rounded chips (the composer pickers, gallery filters). */
      chips: "flex flex-wrap items-center gap-1",
      /** One joined track (view switches). */
      track: "relative isolate inline-flex items-center gap-0.5 rounded-xl border border-line-control bg-surface-2 p-0.5",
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
        // A solid fill (the CTA lime, dark text) that pops in with a little overshoot. In forced colours the
        // selected item gets the system Highlight edge so "selected" never depends on a fill that is flattened away.
        true: "animate-spring-pop border-transparent bg-cta text-cta-fg forced-colors:border-[Highlight] forced-colors:outline forced-colors:outline-1 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]",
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
  const track = variant === "track";
  const active = options.findIndex((o) => o.value === value);
  // Track: one lime "thumb" slides under the selected option with a springy ease. Until it is measured (and
  // without JS) the selected button paints its own fill, so nothing flashes.
  const ref = useRef<HTMLDivElement>(null);
  // `slide`: animate only when the user picks another option. A re-measure after a resize (a dialog opening, fonts
  // loading) jumps straight there, so the thumb never sits half-way under the selected label (contrast checkers and
  // people would read dark text on the dark track while it slides).
  const [thumb, setThumb] = useState<{ x: number; w: number; slide: boolean } | null>(null);
  const prevActive = useRef(active);
  const [sliding, setSliding] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    const picked = prevActive.current !== active;
    prevActive.current = active;
    if (!track || !el || active < 0) {
      setThumb(null);
      return;
    }
    const measure = (slide: boolean) => {
      const btn = el.querySelectorAll<HTMLElement>(":scope > button")[active];
      if (!btn) return setThumb(null);
      const x = btn.offsetLeft;
      const w = btn.offsetWidth;
      setThumb((prev) => (prev && prev.x === x && prev.w === w ? prev : { x, w, slide }));
    };
    measure(picked);
    const ro = new ResizeObserver(() => measure(false));
    ro.observe(el);
    // While the thumb slides the selected button is clear (the thumb shows through); once it has arrived the button
    // paints its own fill again. A timer, not transitionend: with reduced motion there is no transition to end.
    setSliding(picked);
    const t = picked ? window.setTimeout(() => setSliding(false), SLIDE_MS + 100) : undefined;
    return () => {
      ro.disconnect();
      window.clearTimeout(t);
    };
  }, [track, active, options.length]);

  return (
    <div
      role={mode === "radio" ? "radiogroup" : "group"}
      aria-label={label}
      aria-invalid={(mode === "radio" && invalid) || undefined}
      aria-disabled={disabled || undefined}
      {...testIdAttr(testId)}
      {...rest}
      ref={ref}
      className={cn(segmentedVariants({ variant }), className)}
    >
      {track && thumb && (
        <span
          aria-hidden
          data-testid="segmented-thumb"
          className={cn(
            "pointer-events-none absolute inset-y-0.5 left-0 z-0 rounded-lg bg-cta forced-colors:hidden",
            thumb.slide && "transition-[transform,width] duration-500 ease-spring motion-reduce:transition-none",
          )}
          style={{ width: thumb.w, transform: `translateX(${thumb.x}px)` }}
        />
      )}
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
            // Above the thumb by normal stacking (no negative z-index), so contrast checkers see the lime behind it.
            track && "relative z-10 duration-300",
            track && !on && "border-transparent",
            // The button never pops once the thumb exists. It is clear only while the thumb slides under it: a
            // settled button paints its own fill (the same lime), because contrast checkers look up the background
            // with elementsFromPoint, which skips the pointer-events-none thumb.
            track && on && thumb && "animate-none",
            track && on && thumb && sliding && "bg-transparent",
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
