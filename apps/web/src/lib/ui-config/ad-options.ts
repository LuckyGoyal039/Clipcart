/** Options for the "Create an ad" page (/ad). The script templates live in lib/ad-script.ts. */
import type { Option } from "@/components/ds/_internal/types";
import { AD_TONES, type AdTone } from "@/lib/ad-script";
import { VIDEO_ASPECTS, type VideoAspect } from "@/lib/video-schemas";
import { ASPECT_LABEL } from "@/lib/video-types";

const TONE_LABEL: Record<AdTone, string> = { friendly: "Friendly", professional: "Professional", excited: "Excited" };

export const AD_TONE_OPTIONS: Option<AdTone>[] = AD_TONES.map((t) => ({ value: t, label: TONE_LABEL[t], testId: `ad-tone-${t}` }));

/** Ads are mostly watched on phones: portrait 9:16 by default (the talking page keeps "source"). */
export const AD_DEFAULTS = { tone: "friendly" as AdTone, aspect: "portrait" as VideoAspect, pointCount: 3 };

export const AD_ASPECT_OPTIONS: Option<VideoAspect>[] = VIDEO_ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a], testId: `ad-aspect-${a}` }));
