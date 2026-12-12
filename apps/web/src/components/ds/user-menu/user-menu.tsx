"use client";
import { ChevronsUpDown } from "lucide-react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";
import type { SlotProps } from "../_internal/types";
import { Avatar } from "../avatar/avatar";
import { DropdownMenu, type MenuItem } from "../dropdown-menu/dropdown-menu";

export type UserMenuProps = TestIdProp &
  SlotProps<"name" | "menu"> & {
    name: string;
    email?: string;
    /** Profile photo (initials when absent or when it fails to load). */
    image?: string | null;
    /** The menu's items (Profile, theme, sign out…): the app decides what they do. */
    items: MenuItem[];
    /** Only the avatar (the phone top bar); the full form shows the name and email next to it. */
    compact?: boolean;
    side?: "top" | "bottom";
    align?: "start" | "end";
    className?: string;
  };

/**
 * The signed-in person as one button (avatar, name, email) that opens a DropdownMenu of account actions.
 * `testId` goes on the button, `slotProps.menu["data-testid"]` on the open menu, `slotProps.name` on the name.
 */
export function UserMenu({ name, email, image, items, compact = false, side = "bottom", align = "end", className, slotProps, testId }: UserMenuProps) {
  const shown = name.trim() || email || "";
  const trigger = compact ? (
    // Named by sr-only text, not aria-label: an aria-label that leaves out the visible initials fails
    // axe's label-content-name-mismatch. 44 px tap target around the 32 px avatar.
    <button
      type="button"
      title={shown}
      className={cn("grid h-11 w-11 shrink-0 place-items-center rounded-full focus-ring", className)}
      {...testIdAttr(testId)}
    >
      <Avatar name={shown} src={image} size="sm" decorative className="border-accent/30 bg-accent-subtle text-accent-subtle-fg" />
      <span className="sr-only">Account menu</span>
    </button>
  ) : (
    <button
      type="button"
      className={cn(
        "flex w-full min-w-0 items-center gap-2.5 rounded-control px-2 py-1.5 text-left transition-colors duration-fast hover:bg-surface-2 focus-ring data-[state=open]:bg-surface-2",
        className,
      )}
      {...testIdAttr(testId)}
    >
      <Avatar name={shown} src={image} size="sm" decorative className="border-accent/30 bg-accent-subtle text-accent-subtle-fg" />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm font-medium text-fg", slotProps?.name?.className)} data-testid={slotProps?.name?.["data-testid"]}>
          {name}
        </span>
        {email && <span className="block truncate text-caption text-muted">{email}</span>}
      </span>
      <ChevronsUpDown aria-hidden className="h-4 w-4 shrink-0 text-muted" />
    </button>
  );
  return (
    <DropdownMenu
      trigger={trigger}
      items={items}
      side={side}
      align={align}
      className={cn(!compact && "min-w-56", slotProps?.menu?.className)}
      testId={slotProps?.menu?.["data-testid"]}
    />
  );
}
