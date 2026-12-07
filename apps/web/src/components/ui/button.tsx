import { cn } from "@/lib/cn";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import type { ComponentProps } from "react";

const variants = {
  primary:
    "bg-accent text-accent-fg hover:brightness-110 shadow-[0_0_0_1px_rgba(255,106,61,0.4),0_8px_30px_-8px_rgba(255,106,61,0.6)]",
  secondary: "bg-surface-2 text-fg border border-line-strong hover:bg-[#23232e]",
  ghost: "text-muted hover:text-fg hover:bg-surface-2",
  danger: "bg-transparent text-bad border border-bad/40 hover:bg-bad/10",
} as const;
const sizes = {
  sm: "h-8 px-3 text-xs gap-1.5 rounded-lg",
  md: "h-10 px-4 text-sm gap-2 rounded-xl",
  lg: "h-12 px-6 text-[15px] gap-2 rounded-xl",
  icon: "h-9 w-9 rounded-lg",
} as const;

type Common = { variant?: keyof typeof variants; size?: keyof typeof sizes; loading?: boolean };

export function buttonClass({ variant = "primary", size = "md" }: Common = {}, className?: string) {
  return cn(
    "inline-flex items-center justify-center font-medium transition-all duration-150 select-none disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.98]",
    variants[variant],
    sizes[size],
    className,
  );
}

export function Button({ variant, size, loading, className, children, disabled, ...props }: ComponentProps<"button"> & Common) {
  return (
    <button className={buttonClass({ variant, size }, className)} disabled={disabled || loading} {...props}>
      {loading && <Loader2 className="h-4 w-4 animate-spin" />}
      {children}
    </button>
  );
}

export function LinkButton({ variant, size, className, ...props }: ComponentProps<typeof Link> & Common) {
  return <Link className={buttonClass({ variant, size }, className)} {...props} />;
}
