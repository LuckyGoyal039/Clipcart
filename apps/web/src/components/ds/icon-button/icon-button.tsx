import { cva, type VariantProps } from "class-variance-authority";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { buttonVariants } from "../button/button";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import { busyButtonProps } from "../_internal/busy";
import { Spinner } from "../spinner/spinner";

export const iconButtonVariants = cva("px-0", {
  variants: {
    size: { sm: "h-8 w-8 rounded-lg [&_svg]:size-3.5", md: "h-9 w-9 rounded-lg [&_svg]:size-4", lg: "h-11 w-11 rounded-xl [&_svg]:size-5" },
  },
  defaultVariants: { size: "md" },
});

export type IconButtonProps = Omit<ComponentProps<"button">, "children" | "aria-label"> &
  Pick<VariantProps<typeof buttonVariants>, "variant"> &
  VariantProps<typeof iconButtonVariants> &
  TestIdProp & {
    icon: LucideIcon;
    /** Required: an icon-only button has no other accessible name. Also used as the native tooltip unless `title` is given. */
    label: string;
    loading?: boolean;
  };

export function IconButton({
  icon: Icon,
  label,
  variant = "ghost",
  size,
  loading,
  disabled,
  title,
  type = "button",
  onClick,
  className,
  testId,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      className={cn(buttonVariants({ variant }), iconButtonVariants({ size }), className)}
      {...testIdAttr(testId)}
      {...rest}
      {...busyButtonProps(!!loading, onClick)}
    >
      {loading ? <Spinner label="" /> : <Icon aria-hidden />}
    </button>
  );
}
