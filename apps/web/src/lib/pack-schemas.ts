/**
 * POST /api/v1/packs body (docs/api/openapi.yaml CreatePackRequest), shared by the pack form and the API.
 * The pack id must be one of lib/ui-config/photo-packs.ts; the layout is one of the composer's Layout presets.
 */
import { z } from "zod";
import { LIMITS, int, text } from "@/lib/schemas";
import { STORY_MAX_SCENES, STORY_MIN_SCENES, STORY_MOTION_MAX, STORY_PLACE_MAX, storyLookSchema } from "@/lib/story-schemas";
import { LAYOUT_PRESETS } from "@/lib/ui-config/composer-fields";
import { PACK_IDS, PACK_NEGATIVE_PROMPT } from "@/lib/ui-config/photo-packs";

/** Layout ids: the Layout preset labels in lower case (square, portrait, landscape, tall, wide). */
export const PACK_LAYOUTS = LAYOUT_PRESETS.map((p) => p.label.toLowerCase());
export const layoutSize = (layout: string) => LAYOUT_PRESETS.find((p) => p.label.toLowerCase() === layout) ?? LAYOUT_PRESETS[0];

/** The user's own negative prompt is added after the shared one ("…, "), and the sum must fit the generation's limit. */
export const PACK_USER_NEGATIVE_MAX = LIMITS.negativePrompt.max - PACK_NEGATIVE_PROMPT.length - 2;

export const createPackSchema = z.strictObject({
  characterId: z.uuid({ error: "Must be a UUID" }),
  packId: z.string({ error: "Must be a string" }).refine((v) => PACK_IDS.includes(v), { message: `Must be one of ${PACK_IDS.join(", ")}` }),
  layout: z
    .string({ error: "Must be a string" })
    .refine((v) => PACK_LAYOUTS.includes(v), { message: `Must be one of ${PACK_LAYOUTS.join(", ")}` })
    .default("square"),
  negativePrompt: text(PACK_USER_NEGATIVE_MAX, 0, true).nullish(),
});
export type CreatePackInput = z.input<typeof createPackSchema>;

/**
 * POST /api/v1/packs/storyboard body (docs/api/openapi.yaml CreateStoryboardRequest): one keyframe image per scene of a
 * long story, for a saved character. Each scene is its line (the /story text) and its sequence's place; the look
 * (style, outfit) is added to every prompt (lib/story-script.ts keyframePrompt). `seq` groups scenes into sequences
 * as in the story body (0 first, then the previous one or one more; default the previous one); the keyframes of one
 * sequence share one seed, so their light and background come out closer.
 */
export const createStoryboardSchema = z
  .strictObject({
    characterId: z.uuid({ error: "Must be a UUID" }),
    layout: z
      .string({ error: "Must be a string" })
      .refine((v) => PACK_LAYOUTS.includes(v), { message: `Must be one of ${PACK_LAYOUTS.join(", ")}` })
      .default("landscape"),
    scenes: z
      .array(
        z.strictObject({
          line: text(STORY_MOTION_MAX, 1, false),
          place: text(STORY_PLACE_MAX, 0, true).optional(),
          seq: int(0, STORY_MAX_SCENES - 1).optional(),
        }),
        { error: "Must be a list of scenes" },
      )
      .min(STORY_MIN_SCENES, { error: `Add ${STORY_MIN_SCENES}-${STORY_MAX_SCENES} scenes` })
      .max(STORY_MAX_SCENES, { error: `Add ${STORY_MIN_SCENES}-${STORY_MAX_SCENES} scenes` }),
    look: storyLookSchema.optional(),
  })
  .superRefine((v, ctx) => {
    let prev = 0;
    v.scenes.forEach((s, i) => {
      const seq = s.seq ?? prev;
      if ((i === 0 && seq !== 0) || (i > 0 && seq !== prev && seq !== prev + 1)) {
        ctx.addIssue({ code: "custom", path: ["scenes", i, "seq"], message: "A scene stays in the previous sequence or starts the next one." });
      }
      prev = seq;
    });
  });
export type CreateStoryboardInput = z.input<typeof createStoryboardSchema>;
