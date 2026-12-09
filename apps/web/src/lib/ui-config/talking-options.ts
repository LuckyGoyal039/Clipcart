/** Options and stage labels for the talking video screens (V4). New file, so the V2 video-options stay as they are. */
import type { Option } from "@/components/ds/_internal/types";
import type { Step } from "@/components/ds/stepper/stepper";
import { SPEAKING_STAGE_LABEL, TALKING_STAGES } from "@/lib/talking-schemas";
import { VIDEO_ASPECTS, type VideoAspect } from "@/lib/video-schemas";
import { ASPECT_LABEL, STAGE_LABEL, type VideoStage } from "@/lib/video-types";
import { VOICES, type VoiceId } from "@/lib/voices";

export const TALK_ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `talk-aspect-${a}` }));

export const VOICE_OPTIONS: Option<VoiceId>[] = VOICES.map((v) => ({
  value: v.id,
  label: v.label,
  description: v.description,
  testId: `voice-option-${v.id}`,
}));

/** The talking stepper: the V2 steps plus "Making the voice" after "Preparing". */
export const TALKING_STEPS: Step[] = TALKING_STAGES.map((s) => ({
  id: s,
  label: s === "speaking" ? SPEAKING_STAGE_LABEL : STAGE_LABEL[s as VideoStage],
  testId: `video-step-${s}`,
}));
