/** SegmentedControl options, camera presets and stage labels for the video screens (V2, V3). */
import type { Step } from "@/components/ds/stepper/stepper";
import type { Option } from "@/components/ds/_internal/types";
import {
  VIDEO_ASPECTS,
  VIDEO_CAMERAS,
  VIDEO_DURATIONS,
  VIDEO_MOTIONS,
  type VideoAspect,
  type VideoCamera,
  type VideoDuration,
  type VideoMotion,
} from "@/lib/video-schemas";
import { ASPECT_LABEL, CAMERA_HINT, CAMERA_LABEL, STAGE_LABEL, VIDEO_STAGES } from "@/lib/video-types";

export const DURATION_OPTIONS: Option<VideoDuration>[] = VIDEO_DURATIONS.map((d) => ({
  value: d,
  label: `${d} s`,
  ariaLabel: `${d} seconds`,
  testId: `animate-duration-${d}`,
}));

/** The camera picker's tiles (V3). The test ids keep V2's `animate-motion-*` (the five motions come first). */
export const CAMERA_OPTIONS: Option<VideoCamera>[] = VIDEO_CAMERAS.map((c) => ({
  value: c,
  label: CAMERA_LABEL[c],
  title: CAMERA_HINT[c],
  testId: `animate-motion-${c}`,
}));

/** V2's five motions (the first five cameras), until the animate form moves to the camera picker. */
export const MOTION_OPTIONS: Option<VideoMotion>[] = CAMERA_OPTIONS.slice(0, VIDEO_MOTIONS.length) as Option<VideoMotion>[];

export const ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `animate-aspect-${a}` }));

export const VIDEO_STEPS: Step[] = VIDEO_STAGES.map((s) => ({ id: s, label: STAGE_LABEL[s], testId: `video-step-${s}` }));

/** The /videos status filter (pressed SegmentedControl): "all" plus each status. */
export const VIDEO_FILTERS = [
  { value: "all", label: "All" },
  { value: "succeeded", label: "Done" },
  { value: "queued", label: "Queued" },
  { value: "running", label: "Running" },
  { value: "failed", label: "Failed" },
  { value: "canceled", label: "Canceled" },
] as const satisfies readonly Option<string>[];
export type VideoFilter = (typeof VIDEO_FILTERS)[number]["value"];
