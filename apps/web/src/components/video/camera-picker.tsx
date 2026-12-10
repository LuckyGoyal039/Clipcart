"use client";
import { useId, type CSSProperties } from "react";
import { cn } from "@/components/ds/_internal/cn";
import { segmentedItemVariants } from "@/components/ds/segmented-control/segmented-control";
import { useRovingRadio } from "@/components/ds/segmented-control/use-roving-radio";
import { CAMERA_OPTIONS } from "@/lib/ui-config/video-options";
import { VIDEO_CAMERAS, type VideoCamera } from "@/lib/video-schemas";
import { CAMERA_HINT } from "@/lib/video-types";
import "./camera-preview.css";

export type CameraPickerProps = {
  value: VideoCamera;
  onValueChange: (c: VideoCamera) => void;
  /** Cameras the current video engine can make; the others are greyed out and skipped by the arrow keys. */
  supported: readonly VideoCamera[];
  /** The source thumbnail the form already loaded (no extra requests); null shows a neutral scene. */
  previewSrc: string | null;
  /** 0..100: scales the checked tile's preview (50 = the V2 strength). */
  intensity: number;
  testId?: string;
  className?: string;
};

export const UNSUPPORTED_CAMERA_TITLE = "Not available with this video engine";

/**
 * 18 camera presets as a radio grid of preview tiles: one Tab stop, arrows / Home / End move and wrap (skipping
 * cameras the engine cannot make), each tile loops a CSS move over the user's own thumbnail while it is checked,
 * hovered or focused. A visible hint line under the grid says what the checked camera does (titles never show on a
 * phone).
 */
export function CameraPicker({ value, onValueChange, supported, previewSrc, intensity, testId = "animate-motion", className }: CameraPickerProps) {
  const hintId = useId();
  const off = (i: number) => !supported.includes(VIDEO_CAMERAS[i]);
  const radio = useRovingRadio(VIDEO_CAMERAS, value, onValueChange, off);
  const anyOff = VIDEO_CAMERAS.some((_, i) => off(i));
  return (
    <div className={className}>
      <div role="radiogroup" aria-label="Camera" aria-describedby={hintId} data-testid={testId} className="grid grid-cols-3 gap-2 sm:grid-cols-4 xl:grid-cols-6">
        {CAMERA_OPTIONS.map((o, i) => {
          const on = o.value === value;
          const disabled = off(i);
          return (
            <button
              key={o.value}
              type="button"
              disabled={disabled}
              title={disabled ? UNSUPPORTED_CAMERA_TITLE : o.title}
              data-testid={o.testId}
              data-camera={o.value}
              style={on ? ({ "--k": intensity / 50 } as CSSProperties) : undefined}
              className={cn(segmentedItemVariants({ on, size: "sm" }), "cc-cam-tile min-h-11 flex-col items-stretch gap-1 whitespace-normal p-1.5 text-center")}
              {...radio(i)}
            >
              <span aria-hidden className="relative block aspect-[4/3] overflow-hidden rounded-md bg-surface-2">
                {previewSrc ? (
                  // eslint-disable-next-line @next/next/no-img-element -- a CSS-animated preview of a presigned thumbnail
                  <img src={previewSrc} alt="" draggable={false} className={cn("cc-cam-preview h-full w-full object-cover", `cc-cam-${o.value}`)} />
                ) : (
                  <span data-testid="camera-scene" className={cn("cc-cam-preview cc-cam-scene block h-full w-full", `cc-cam-${o.value}`)} />
                )}
              </span>
              <span className="block leading-tight">{o.label}</span>
            </button>
          );
        })}
      </div>
      <p id={hintId} className="mt-2 text-caption text-muted" data-testid="animate-camera-hint">
        {CAMERA_HINT[value]}
        {anyOff && " Greyed-out cameras are not available with the current video engine."}
      </p>
    </div>
  );
}
