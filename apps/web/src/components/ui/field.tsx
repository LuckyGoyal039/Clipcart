import { cn } from "@/lib/cn";
import type { ComponentProps, ReactNode } from "react";

export function Label({ className, ...p }: ComponentProps<"label">) {
  return <label className={cn("text-xs font-medium uppercase tracking-wider text-muted", className)} {...p} />;
}

export const inputClass =
  "w-full rounded-xl border border-line bg-bg-elev px-3.5 py-2.5 text-sm text-fg placeholder:text-subtle outline-none transition focus:border-accent/70 focus:ring-4 focus:ring-accent/10";

export function Input({ className, ...p }: ComponentProps<"input">) {
  return <input className={cn(inputClass, "h-11", className)} {...p} />;
}

export function Textarea({ className, ...p }: ComponentProps<"textarea">) {
  return <textarea className={cn(inputClass, "resize-none leading-relaxed", className)} {...p} />;
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint && <span className="text-xs text-subtle">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

export function Slider({
  value,
  min,
  max,
  step,
  onChange,
  label,
  format = (v) => String(v),
  hint,
  id,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  label: string;
  format?: (v: number) => string;
  hint?: string;
  id: string;
}) {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <Label htmlFor={id}>{label}</Label>
        <span className="font-mono text-xs tabular-nums text-fg">{format(value)}</span>
      </div>
      <input
        id={id}
        type="range"
        className="cc-range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ ["--fill" as string]: `${fill}%` }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {hint && <p className="text-xs leading-relaxed text-subtle">{hint}</p>}
    </div>
  );
}
