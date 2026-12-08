"use client";
import { cva, type VariantProps } from "class-variance-authority";
import { Tabs as T } from "radix-ui";
import type { ReactNode } from "react";
import type { ComponentProps } from "react";
import { cn } from "../_internal/cn";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export type TabItem = { value: string; label: ReactNode; content: ReactNode; disabled?: boolean; testId?: string };

export const tabListVariants = cva("flex max-w-full overflow-x-auto [scrollbar-width:none]", {
  variants: {
    variant: {
      underline: "gap-4 border-b border-line",
      pill: "w-fit gap-1 rounded-xl border border-line-control bg-surface-2 p-1",
    },
  },
  defaultVariants: { variant: "underline" },
});

const triggerVariants = cva(
  "whitespace-nowrap text-sm font-medium text-muted transition-colors duration-fast hover:text-fg focus-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        underline: "-mb-px border-b-2 border-transparent px-0.5 py-2.5 data-[state=active]:border-accent data-[state=active]:text-fg",
        pill: "rounded-lg px-3 py-1.5 data-[state=active]:bg-surface data-[state=active]:text-fg data-[state=active]:shadow-card forced-colors:data-[state=active]:outline-2 forced-colors:data-[state=active]:-outline-offset-2 forced-colors:data-[state=active]:outline-[Highlight]",
      },
    },
    defaultVariants: { variant: "underline" },
  },
);

export type TabsProps = VariantProps<typeof tabListVariants> &
  TestIdProp & {
    items: TabItem[];
    /** Accessible name of the tab list. */
    label: string;
    value?: string;
    defaultValue?: string;
    onValueChange?: (v: string) => void;
    className?: string;
  };

/**
 * Switches between panels of one page (arrows move between tabs, Tab moves into the panel).
 * Not for filters that change a list; those are SegmentedControl mode="pressed".
 */
export function Tabs({ items, label, value, defaultValue, onValueChange, variant, className, testId, ...rest }: TabsProps & Omit<ComponentProps<"div">, keyof TabsProps | "dir">) {
  return (
    <T.Root
      value={value}
      defaultValue={defaultValue ?? items[0]?.value}
      onValueChange={onValueChange}
      {...testIdAttr(testId)}
      {...rest}
      className={cn("space-y-4", className)}
    >
      <T.List aria-label={label} className={tabListVariants({ variant })}>
        {items.map((it) => (
          <T.Trigger key={it.value} value={it.value} disabled={it.disabled} data-testid={it.testId} className={triggerVariants({ variant })}>
            {it.label}
          </T.Trigger>
        ))}
      </T.List>
      {items.map((it) => (
        <T.Content key={it.value} value={it.value} className="focus-ring rounded-lg">
          {it.content}
        </T.Content>
      ))}
    </T.Root>
  );
}
