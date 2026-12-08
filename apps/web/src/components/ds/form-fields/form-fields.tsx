"use client";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { Field } from "../field/field";
import { Input } from "../input/input";
import { SegmentedControl } from "../segmented-control/segmented-control";
import { Select, type SelectOption } from "../select/select";
import { Slider } from "../slider/slider";
import { Switch } from "../switch/switch";
import { Textarea } from "../textarea/textarea";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { Option } from "../_internal/types";

export type FormValues = Record<string, unknown>;

type Base<V extends FormValues> = {
  name: keyof V & string;
  label: string;
  /** Control id (defaults to the name). e2e selectors like `#identity` rely on it. */
  id?: string;
  hint?: ReactNode;
  visibleWhen?: (v: V) => boolean;
  disabledWhen?: (v: V) => boolean;
  /** true / a message marks the field invalid (aria-invalid + border-bad + the message). */
  invalid?: (v: V) => boolean | string;
  /** data-testid on the native control. */
  testId?: string;
  /** Extra class on the field wrapper (e.g. "sm:col-span-2"). */
  className?: string;
  /** Extra class on the native control itself (e.g. "font-mono"). */
  controlClassName?: string;
};

export type FieldConfig<V extends FormValues = FormValues> = Base<V> &
  (
    | {
        kind: "text" | "textarea";
        placeholder?: string;
        inputMode?: "numeric" | "text" | "decimal";
        rows?: number;
        maxLength?: number;
        /** Text only: a small control at the right end of the input (e.g. a "Random seed" IconButton). */
        trailing?: (ctx: { values: V; set: (value: string) => void; disabled: boolean }) => ReactNode;
      }
    | { kind: "number"; placeholder?: string; min?: number; max?: number; step?: number }
    | { kind: "select"; options: SelectOption[]; placeholder?: string }
    | { kind: "range"; min: number; max: number; step?: number; format?: (n: number) => string }
    | { kind: "switch"; description?: ReactNode }
    | { kind: "segmented"; options: Option<string | number>[] }
  );

export type FormFieldsProps<V extends FormValues> = Omit<ComponentProps<"div">, "onChange" | "children"> &
  TestIdProp & {
    fields: FieldConfig<V>[];
    values: V;
    onChange: <K extends keyof V & string>(name: K, value: V[K]) => void;
    columns?: 1 | 2;
  };

/**
 * Renders a FieldConfig[] with native controls only (input, textarea, select, range, checkbox
 * switch) plus SegmentedControl. Visibility, disabling and validation are functions of the values,
 * so one config drives the composer's advanced settings.
 */
export function FormFields<V extends FormValues>({ fields, values, onChange, columns = 1, className, testId, ...rest }: FormFieldsProps<V>) {
  const seen = new Set<string>();
  return (
    <div {...testIdAttr(testId)} {...rest} className={cn("grid gap-5", columns === 2 && "sm:grid-cols-2", className)}>
      {fields.map((f) => {
        if (seen.has(f.name)) {
          if (process.env.NODE_ENV !== "production") console.warn(`FormFields: duplicate field name "${f.name}" skipped`);
          return null;
        }
        seen.add(f.name);
        if (f.visibleWhen && !f.visibleWhen(values)) return null;
        const id = f.id ?? f.name;
        const disabled = f.disabledWhen?.(values) ?? false;
        const bad = f.invalid?.(values) ?? false;
        const error = typeof bad === "string" ? bad : undefined;
        const value = values[f.name];
        const set = (v: unknown) => onChange(f.name, v as V[typeof f.name]);
        const tid = f.testId ? { "data-testid": f.testId } : {};

        if (f.kind === "range") {
          return (
            <div key={f.name} className={f.className}>
              <Slider
                id={id}
                label={f.label}
                value={Number(value ?? f.min)}
                min={f.min}
                max={f.max}
                step={f.step}
                format={f.format}
                hint={f.hint}
                error={error}
                invalid={!!bad}
                disabled={disabled}
                onValueChange={set}
                {...tid}
              />
            </div>
          );
        }
        if (f.kind === "switch") {
          return (
            <div key={f.name} className={f.className}>
              <Switch
                id={id}
                label={f.label}
                description={f.description ?? f.hint}
                error={error}
                invalid={!!bad}
                checked={Boolean(value)}
                disabled={disabled}
                onChange={(e) => set(e.target.checked)}
                {...tid}
              />
            </div>
          );
        }
        if (f.kind === "segmented") {
          const hintId = f.hint ? `${id}-hint` : undefined;
          const errorId = error ? `${id}-error` : undefined;
          return (
            <div key={f.name} className={cn("space-y-2", f.className)}>
              <span className="block text-label uppercase text-muted" aria-hidden>
                {f.label}
              </span>
              <SegmentedControl
                id={id}
                label={f.label}
                options={f.options}
                value={value as string | number | undefined}
                onValueChange={set}
                disabled={disabled}
                invalid={!!bad}
                aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
                testId={f.testId}
              />
              {f.hint && (
                <p id={hintId} className="text-caption text-muted">
                  {f.hint}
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
        return (
          <Field key={f.name} id={id} label={f.label} hint={f.hint} error={error} disabled={disabled} className={f.className}>
            {f.kind === "select" ? (
              <Select options={f.options} placeholder={f.placeholder} value={String(value ?? "")} invalid={!!bad} onChange={(e) => set(e.target.value)} className={f.controlClassName} {...tid} />
            ) : f.kind === "textarea" ? (
              <Textarea placeholder={f.placeholder} rows={f.rows} maxLength={f.maxLength} value={String(value ?? "")} invalid={!!bad} onChange={(e) => set(e.target.value)} className={f.controlClassName} {...tid} />
            ) : f.kind === "number" ? (
              <Input
                type="number"
                placeholder={f.placeholder}
                min={f.min}
                max={f.max}
                step={f.step}
                value={value === undefined || value === null ? "" : String(value)}
                invalid={!!bad}
                className={f.controlClassName}
                onChange={(e) => set(e.target.value === "" ? null : Number(e.target.value))}
                {...tid}
              />
            ) : (
              <Input
                placeholder={f.placeholder}
                inputMode={f.inputMode}
                maxLength={f.maxLength}
                value={String(value ?? "")}
                invalid={!!bad}
                className={f.controlClassName}
                trailing={f.trailing?.({ values, set: (x) => set(x), disabled })}
                onChange={(e) => set(e.target.value)}
                {...tid}
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}
