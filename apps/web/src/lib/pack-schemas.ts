/**
 * POST /api/v1/packs body (docs/api/openapi.yaml CreatePackRequest), shared by the pack form and the API.
 * The pack id must be one of lib/ui-config/photo-packs.ts; the layout is one of the composer's Layout presets.
 */
import { z } from "zod";
import { LIMITS, text } from "@/lib/schemas";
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
