/** SegmentedControl options and stage labels for the video screens (V2). */
import type { Step } from "@/components/ds/stepper/stepper";
import type { Option } from "@/components/ds/_internal/types";
import { VIDEO_ASPECTS, VIDEO_DURATIONS, VIDEO_MOTIONS, type VideoAspect, type VideoDuration, type VideoMotion } from "@/lib/video-schemas";
import { ASPECT_LABEL, MOTION_LABEL, STAGE_LABEL, stagesFor, type VideoKind } from "@/lib/video-types";

export const DURATION_OPTIONS: Option<VideoDuration>[] = VIDEO_DURATIONS.map((d) => ({
  value: d,
  label: `${d} s`,
  ariaLabel: `${d} seconds`,
  testId: `animate-duration-${d}`,
}));

export const MOTION_OPTIONS: Option<VideoMotion>[] = VIDEO_MOTIONS.map((m) => ({ value: m, label: MOTION_LABEL[m], testId: `animate-motion-${m}` }));

export const ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `animate-aspect-${a}` }));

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
