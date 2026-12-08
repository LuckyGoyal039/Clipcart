"use client";
import type { LucideIcon } from "lucide-react";
import Link from "next/link";
import { DropdownMenu as M } from "radix-ui";
import { useRef, type ReactElement } from "react";
import { cn } from "../_internal/cn";

export type MenuItem =
  | {
      type?: "item";
      id: string;
      label: string;
      icon?: LucideIcon;
      /** Runs on click / Enter. */
      onSelect?: () => void;
      /** Renders the item as a link instead. */
      href?: string;
      tone?: "default" | "danger";
      disabled?: boolean;
      /** Shown on the right, e.g. "⌘D". Visual only. */
      shortcut?: string;
      testId?: string;
    }
  | { type: "separator"; id: string }
  | { type: "label"; id: string; label: string };

export type DropdownMenuProps = {
  /** One focusable element (usually an IconButton "More actions"). */
  trigger: ReactElement;
  items: MenuItem[];
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  testId?: string;
};

// The highlighted (keyboard or pointer) item gets a 2px focus outline inside its edge, not just a
// tint: surface-2 on surface-raised is 1.0:1 in dark and 1.14:1 in light, and tints vanish in
// forced colours. The outline uses the 3:1 focus token and survives forced colours.
const itemClass =
  "relative flex min-w-0 cursor-pointer select-none items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-fg outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-surface-hover data-[highlighted]:outline-solid data-[highlighted]:outline-2 data-[highlighted]:-outline-offset-2 data-[highlighted]:outline-focus [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted";

/** A menu of actions (role=menu): arrows move, typing jumps, Enter selects, Esc closes and refocuses the trigger. */
export function DropdownMenu({ trigger, items, align = "end", side = "bottom", open, onOpenChange, className, testId }: DropdownMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The chosen action runs only after the menu has closed and focus is back on the trigger, so a
  // Dialog opened from a menu item returns focus to the trigger (not to a removed menu item).
  const pending = useRef<(() => void) | null>(null);
  return (
    <M.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <M.Trigger asChild ref={triggerRef}>
        {trigger}
      </M.Trigger>
      <M.Portal>
        <M.Content
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={8}
          data-testid={testId}
          onCloseAutoFocus={(e) => {
            const run = pending.current;
            pending.current = null;
            if (!run) return;
            e.preventDefault();
            triggerRef.current?.focus();
            run();
          }}
          // Never wider than 20rem or the space Radix says is available, so long labels truncate.
          className={cn("z-dropdown min-w-44 max-w-[min(20rem,var(--radix-dropdown-menu-content-available-width))] rounded-xl border border-line bg-surface-raised p-1 shadow-overlay animate-pop-in", className)}
        >
          {items.map((it) => {
            if (it.type === "separator") return <M.Separator key={it.id} className="my-1 h-px bg-line" />;
            if (it.type === "label")
              return (
                <M.Label key={it.id} className="px-2.5 py-1.5 text-label uppercase text-muted">
                  {it.label}
                </M.Label>
              );
            const Icon = it.icon;
            const danger = it.tone === "danger";
            const body = (
              <>
                {Icon && <Icon aria-hidden className={danger ? "!text-bad" : undefined} />}
                <span className="min-w-0 flex-1 truncate" title={it.label}>
                  {it.label}
                </span>
                {it.shortcut && <span className="font-mono text-caption text-muted">{it.shortcut}</span>}
              </>
            );
            return (
              <M.Item
                key={it.id}
                disabled={it.disabled}
                onSelect={
                  it.onSelect
                    ? () => {
                        pending.current = it.onSelect!;
                      }
                    : undefined
                }
                asChild={!!it.href}
                data-testid={it.testId}
                className={cn(itemClass, danger && "text-bad data-[highlighted]:bg-bad-subtle data-[highlighted]:text-bad-fg")}
              >
                {it.href ? <Link href={it.href}>{body}</Link> : body}
              </M.Item>
            );
          })}
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}
