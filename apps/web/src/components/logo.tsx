import { cn } from "@/lib/cn";

/** ClipCart wordmark: lowercase name with an ember "lens" dot. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <span className="relative grid h-6 w-6 place-items-center rounded-lg bg-gradient-to-br from-accent to-accent-2">
        <span className="h-2 w-2 rounded-full bg-bg" />
      </span>
      <span className="text-[17px]">
        clip<span className="text-accent">cart</span>
      </span>
    </span>
  );
}
