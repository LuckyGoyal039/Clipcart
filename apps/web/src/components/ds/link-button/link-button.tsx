import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { buttonVariants, type ButtonVariantProps } from "../button/button";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type LinkButtonProps = ComponentProps<typeof Link> &
  ButtonVariantProps &
  TestIdProp & {
    leadingIcon?: LucideIcon;
    trailingIcon?: LucideIcon;
    /** Opens in a new tab with rel="noopener noreferrer" and tells screen readers so. */
    external?: boolean;
  };

/** A link that looks like a button. Navigation stays a link (role=link), so middle-click and "open in new tab" work. */
export function LinkButton({
  variant,
  size,
  fullWidth,
  leadingIcon: Lead,
  trailingIcon: Trail,
  external,
  className,
  children,
  testId,
  ...rest
}: LinkButtonProps) {
  return (
    <Link
      className={cn(buttonVariants({ variant, size, fullWidth }), className)}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      {...testIdAttr(testId)}
      {...rest}
    >
      {Lead && <Lead aria-hidden />}
      {children}
      {Trail && <Trail aria-hidden />}
      {external && <span className="sr-only"> (opens in a new tab)</span>}
    </Link>
  );
}
