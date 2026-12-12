/** SegmentedControl options, camera presets and stage labels for the video screens (V2, V3). */
import type { Step } from "@/components/ds/stepper/stepper";
import type { Option } from "@/components/ds/_internal/types";
import {
  VIDEO_ASPECTS,
  VIDEO_CAMERAS,
  VIDEO_DURATIONS,
  type VideoAspect,
  type VideoCamera,
  type VideoDuration,
} from "@/lib/video-schemas";
import { ASPECT_LABEL, CAMERA_HINT, CAMERA_LABEL, STAGE_LABEL, stagesFor, type VideoKind } from "@/lib/video-types";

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

export const ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `animate-aspect-${a}` }));
/** The story page's aspect picker (story mode). */
export const STORY_ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `story-aspect-${a}` }));

/** The progress stepper of one kind of video (talking adds "Making the voice" after "Preparing"). */
export const stepsFor = (kind: VideoKind): Step[] => stagesFor(kind).map((s) => ({ id: s, label: STAGE_LABEL[s], testId: `video-step-${s}` }));
export const VIDEO_STEPS: Step[] = stepsFor("animate");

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
