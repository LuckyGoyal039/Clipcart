import { cn } from "@/components/ds/_internal/cn";

/** ClipCart wordmark: lowercase name with an ink "lens" dot on a lime chip. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-h3 tracking-tight", className)}>
      <span aria-hidden className="relative grid h-7 w-7 place-items-center rounded-chip bg-cta shadow-accent">
        <span className="h-2.5 w-2.5 rounded-[3px] bg-cta-fg" />
      </span>
      <span>
        clip<span className="text-accent">cart</span>
      </span>
    </span>
  );
}
