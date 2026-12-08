import { cva, type VariantProps } from "class-variance-authority";
import { AlertTriangle, CheckCircle2, Info, XCircle, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { toneSoft } from "../_internal/tone";

export const alertVariants = cva("flex gap-3 rounded-xl border p-3.5 text-body", {
  variants: {
    tone: { info: toneSoft.info, ok: toneSoft.ok, warn: toneSoft.warn, bad: toneSoft.bad, neutral: toneSoft.neutral },
  },
  defaultVariants: { tone: "info" },
});

const ICONS: Record<NonNullable<VariantProps<typeof alertVariants>["tone"]>, LucideIcon> = {
  info: Info,
  ok: CheckCircle2,
  warn: AlertTriangle,
  bad: XCircle,
  neutral: Info,
};

export type AlertProps = Omit<ComponentProps<"div">, "title"> &
  VariantProps<typeof alertVariants> &
  TestIdProp & {
    title?: ReactNode;
    icon?: LucideIcon | false;
    /** Buttons under the text (Retry, Learn more). */
    actions?: ReactNode;
    /**
     * Live-region role. Default: `alert` for `bad` (interrupts), `status` for the rest (polite),
     * `none` for static callouts that are on the page from the start.
     */
    live?: "alert" | "status" | "none";
  };

/** An inline message. Use `Callout` (live="none") for static explanations like "How we measure". */
export function Alert({ tone = "info", title, icon, actions, live, className, children, testId, ...rest }: AlertProps) {
  const r = live ?? (tone === "bad" ? "alert" : "status");
  const role = r === "none" ? undefined : r;
  const Icon = icon === false ? null : (icon ?? ICONS[tone ?? "info"]);
  return (
    <div role={role} className={cn(alertVariants({ tone }), className)} {...testIdAttr(testId)} {...rest}>
      {Icon && <Icon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />}
      <div className="min-w-0 flex-1 space-y-1">
        {title && <p className="break-words font-medium">{title}</p>}
        {children && <div className="break-words opacity-95">{children}</div>}
        {actions && <div className="flex flex-wrap gap-2 pt-1.5">{actions}</div>}
      </div>
    </div>
  );
}

export function Callout(props: Omit<AlertProps, "live">) {
  return <Alert live="none" {...props} />;
}
