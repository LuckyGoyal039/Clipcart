"use client";
import { createContext, useContext, useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

type FieldCtx = { id: string; describedBy?: string; invalid: boolean; required: boolean; disabled: boolean };
const FieldContext = createContext<FieldCtx | null>(null);

/**
 * Props a native control reads from the surrounding <Field>: id (so the label's htmlFor points at
 * it), aria-describedby (hint + error), aria-invalid, required and disabled. Explicit props win.
 */
export function useFieldControl<P extends { id?: string; "aria-describedby"?: string; required?: boolean; disabled?: boolean }>(
  props: P,
  invalid?: boolean,
) {
  const ctx = useContext(FieldContext);
  const isInvalid = invalid ?? ctx?.invalid ?? false;
  const describedBy = [ctx?.describedBy, props["aria-describedby"]].filter(Boolean).join(" ") || undefined;
  return {
    id: props.id ?? ctx?.id,
    "aria-describedby": describedBy,
    "aria-invalid": isInvalid || undefined,
    required: props.required ?? (ctx?.required || undefined),
    disabled: props.disabled ?? (ctx?.disabled || undefined),
    invalid: isInvalid,
  };
}

export const labelClass = "text-label uppercase text-muted";

export function Label({ className, ...rest }: ComponentProps<"label">) {
  return <label className={cn(labelClass, className)} {...rest} />;
}

export type FieldProps = TestIdProp & {
  label: ReactNode;
  /** Becomes the control's id (otherwise one is generated). e2e selectors like `#identity` rely on it. */
  id?: string;
  /** Short helper text, linked with aria-describedby. */
  hint?: ReactNode;
  /** Shown under the control in the danger tone; also sets aria-invalid on it. */
  error?: ReactNode;
  /** Extra content at the right end of the label row (a value readout, a link). */
  aside?: ReactNode;
  required?: boolean;
  disabled?: boolean;
  /** Hide the label visually (still read by screen readers). */
  hideLabel?: boolean;
  className?: string;
  children: ReactNode;
};

/** Label + control + hint + error, wired for screen readers. Put one native control inside. */
export function Field({ label, id, hint, error, aside, required = false, disabled = false, hideLabel, className, children, testId }: FieldProps) {
  const auto = useId();
  const controlId = id ?? `f${auto.replace(/:/g, "")}`;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return (
    <FieldContext.Provider value={{ id: controlId, describedBy, invalid: !!error, required, disabled }}>
      <div className={cn("space-y-2", className)} {...testIdAttr(testId)}>
        <div className={cn("flex items-baseline justify-between gap-2", hideLabel && "sr-only")}>
          <Label htmlFor={controlId}>
            {label}
            {required && (
              <span aria-hidden className="ml-0.5 text-bad">
                *
              </span>
            )}
          </Label>
          {aside}
        </div>
        {children}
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
    </FieldContext.Provider>
  );
}
