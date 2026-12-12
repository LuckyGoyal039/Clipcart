import { cva, type VariantProps } from "class-variance-authority";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { busyButtonProps } from "../_internal/busy";
import { Spinner } from "../spinner/spinner";

/** Shared by Button, IconButton and LinkButton (replaces the old `buttonClass`). */
export const buttonVariants = cva(
  "relative inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-[background-color,color,border-color,box-shadow,transform,filter] duration-fast ease-standard focus-ring active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // Disabled: a plain neutral button (half-transparent lime read as muddy olive on the dark theme).
        primary: "bg-cta text-cta-fg shadow-accent hover:bg-cta-hover disabled:bg-surface-2 disabled:text-muted disabled:shadow-none disabled:opacity-100",
        secondary: "border border-line-control bg-surface-2 text-fg hover:bg-surface-hover",
        outline: "border border-line-control bg-transparent text-fg hover:bg-surface-2",
        ghost: "text-muted hover:bg-surface-2 hover:text-fg",
        danger: "border border-bad-border bg-transparent text-bad hover:bg-bad-subtle hover:text-bad-fg",
      },
      size: {
        sm: "h-8 gap-1.5 rounded-lg px-3 text-xs [&_svg]:size-3.5",
        md: "h-10 gap-2 rounded-xl px-4 text-sm [&_svg]:size-4",
        lg: "h-12 gap-2 rounded-xl px-6 text-[15px] [&_svg]:size-4",
      },
      fullWidth: { true: "w-full" },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

export type ButtonVariantProps = VariantProps<typeof buttonVariants>;

export type ButtonProps = ComponentProps<"button"> &
  ButtonVariantProps &
  TestIdProp & {
    /**
     * Shows a spinner, keeps the button's width, sets aria-busy + aria-disabled and blocks clicks.
     * Keeps keyboard focus (no native `disabled`, which would blur the button).
     */
    loading?: boolean;
    leadingIcon?: LucideIcon;
    trailingIcon?: LucideIcon;
  };

export function Button({
  variant,
  size,
  fullWidth,
  loading = false,
  leadingIcon: Lead,
  trailingIcon: Trail,
  type = "button",
  disabled,
  onClick,
  className,
  children,
  testId,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled}
      className={cn(buttonVariants({ variant, size, fullWidth }), className)}
      {...testIdAttr(testId)}
      {...rest}
      {...busyButtonProps(loading, onClick)}
    >
      {/* The content stays in the layout (transparent, still named for screen readers) while loading, so the width never jumps. */}
      <span className={cn("inline-flex items-center gap-[inherit]", loading && "opacity-0")}>
        {Lead && <Lead aria-hidden />}
        {children}
        {Trail && <Trail aria-hidden />}
      </span>
      {loading && (
        <span className="absolute inset-0 grid place-items-center">
          <Spinner label="" />
        </span>
      )}
    </button>
  );
}
