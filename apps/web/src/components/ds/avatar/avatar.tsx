"use client";
import { cva, type VariantProps } from "class-variance-authority";
import { useState, type ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const avatarVariants = cva("relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full border border-line bg-surface-2 font-medium text-fg", {
  variants: { size: { xs: "h-6 w-6 text-[10px]", sm: "h-8 w-8 text-xs", md: "h-10 w-10 text-sm", lg: "h-14 w-14 text-base", xl: "h-20 w-20 text-xl" } },
  defaultVariants: { size: "md" },
});

export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return ((parts[0][0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

export type AvatarProps = Omit<ComponentProps<"span">, "children"> &
  VariantProps<typeof avatarVariants> &
  TestIdProp & {
    /** Used for the alt text and the initials fallback. */
    name: string;
    src?: string | null;
    /** Purely decorative (the name is printed next to it). */
    decorative?: boolean;
  };

/** A face photo with an initials fallback when there is no src or it fails to load. */
export function Avatar({ name, src, size, decorative, className, testId, ...rest }: AvatarProps) {
  const [failed, setFailed] = useState(false);
  const showImg = !!src && !failed;
  const accessibleName = name.trim() || "Unknown person";
  return (
    <span
      className={cn(avatarVariants({ size }), className)}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : accessibleName}
      aria-hidden={decorative || undefined}
      {...testIdAttr(testId)}
      {...rest}
    >
      {showImg ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : (
        <span aria-hidden>{initials(name)}</span>
      )}
    </span>
  );
}

export type AvatarGroupProps = TestIdProp & {
  people: { name: string; src?: string | null }[];
  max?: number;
  size?: AvatarProps["size"];
  className?: string;
};

export function AvatarGroup({ people, max = 4, size = "sm", className, testId }: AvatarGroupProps) {
  const shown = people.slice(0, max);
  const extra = people.length - shown.length;
  return (
    <span role="group" aria-label={`${people.length} people`} className={cn("inline-flex -space-x-2", className)} {...testIdAttr(testId)}>
      {shown.map((p, i) => (
        <Avatar key={`${p.name}${i}`} name={p.name} src={p.src} size={size} className="ring-2 ring-bg" />
      ))}
      {extra > 0 && (
        <span className={cn(avatarVariants({ size }), "ring-2 ring-bg text-muted")} aria-label={`and ${extra} more`} role="img">
          <span aria-hidden>+{extra}</span>
        </span>
      )}
    </span>
  );
}
