import { cva, type VariantProps } from "class-variance-authority";
import { ImageOff } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../_internal/cn";
import type { SlotProps } from "../_internal/types";
import { testIdAttr, type TestIdProp } from "../_internal/test-id";

export const imageFrameVariants = cva("relative isolate overflow-hidden bg-surface-2", {
  variants: {
    aspect: { square: "aspect-square", portrait: "aspect-[3/4]", landscape: "aspect-[4/3]", wide: "aspect-video", auto: "" },
    radius: { none: "", md: "rounded-xl", lg: "rounded-2xl" },
  },
  defaultVariants: { aspect: "square", radius: "lg" },
});

export type ImageFrameProps = Omit<ComponentProps<"div">, "children"> &
  VariantProps<typeof imageFrameVariants> &
  TestIdProp &
  SlotProps<"img" | "overlay"> & {
    src?: string | null;
    /** Required: describe the image, or pass "" when the image is decorative. */
    alt: string;
    /** `loading` shows a shimmer, `error` a broken-image placeholder, `empty` a neutral block. */
    state?: "ready" | "loading" | "error" | "empty";
    /** Blur-to-sharp entrance (off under reduced motion). */
    reveal?: boolean;
    /** Exact aspect from width/height (overrides `aspect`). */
    ratio?: { width: number; height: number };
    /** Overlay slots, rendered with the dark tokens so text over photos stays readable in both themes. */
    topLeft?: ReactNode;
    topRight?: ReactNode;
    bottomLeft?: ReactNode;
    bottomRight?: ReactNode;
    errorLabel?: string;
    /** Extra props for the <img> (onLoad, loading="lazy", data-* hooks). */
    imgProps?: Omit<ComponentProps<"img">, "src" | "alt" | "className">;
    /** Native lazy loading for long grids (default: the browser's eager). */
    loading?: "lazy" | "eager";
  };

/** A photo with a fixed aspect, loading/error states and corner overlays (score badge, status). */
export function ImageFrame({
  src,
  alt,
  state = "ready",
  reveal,
  aspect,
  radius,
  ratio,
  topLeft,
  topRight,
  bottomLeft,
  bottomRight,
  errorLabel = "Image failed to load",
  loading,
  className,
  style,
  slotProps,
  imgProps,
  testId,
  ...rest
}: ImageFrameProps) {
  const ready = state === "ready" && !!src;
  return (
    <div
      className={cn(imageFrameVariants({ aspect: ratio ? "auto" : aspect, radius }), className)}
      style={ratio ? { aspectRatio: `${ratio.width} / ${ratio.height}`, ...style } : style}
      aria-busy={state === "loading" || undefined}
      {...testIdAttr(testId)}
      {...rest}
    >
      {ready && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={alt}
          loading={loading}
          decoding={loading === "lazy" ? "async" : undefined}
          className={cn("h-full w-full object-cover", reveal && "animate-reveal", slotProps?.img?.className)}
          data-testid={slotProps?.img?.["data-testid"]}
          {...imgProps}
        />
      )}
      {state === "loading" && <span aria-hidden className="shimmer-surface absolute inset-0" />}
      {state === "error" && (
        <div role="img" aria-label={errorLabel} className="absolute inset-0 grid place-items-center text-muted">
          <ImageOff aria-hidden className="h-6 w-6" />
        </div>
      )}
      {(topLeft || topRight || bottomLeft || bottomRight) && (
        <div className={cn("dark pointer-events-none absolute inset-0 text-fg", slotProps?.overlay?.className)} data-testid={slotProps?.overlay?.["data-testid"]}>
          {topLeft && <div className="pointer-events-auto absolute left-2 top-2">{topLeft}</div>}
          {topRight && <div className="pointer-events-auto absolute right-2 top-2">{topRight}</div>}
          {bottomLeft && <div className="pointer-events-auto absolute bottom-2 left-2">{bottomLeft}</div>}
          {bottomRight && <div className="pointer-events-auto absolute bottom-2 right-2">{bottomRight}</div>}
        </div>
      )}
    </div>
  );
}
