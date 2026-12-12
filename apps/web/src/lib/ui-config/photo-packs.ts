/**
 * Photoshoot packs (Create > Photoshoot pack, POST /api/v1/packs): one click makes one image per scene of a pack.
 * The server imports this same list, so a pack id the browser sends is checked against it, and each scene's prompt
 * is what the GPU gets. Prompts keep the face visible (front or three-quarter view, medium shot) and avoid anything
 * that hides it (hats, sunglasses, masks), so the face lock and the face-match score work.
 * Ids are stored nowhere but the request (generations keep the pack's name), so renaming a pack is safe.
 */

export type PackScene = { id: string; label: string; prompt: string };
export type PhotoPack = { id: string; name: string; description: string; scenes: PackScene[] };

/** Images one pack makes (one per scene). The API counts this many toward the daily image cap. */
export const PACK_SIZE = 5;

/** Added to every scene's negative prompt (and before the user's own one, if any). */
export const PACK_NEGATIVE_PROMPT = "watermark, text, logo, hat, sunglasses, blurry face, extra people";

/** Shown under the pack picker. No cost: the pack uses the same daily image allowance as Create. */
export const PACK_ETA_TEXT = `${PACK_SIZE} photos · about 2–3 minutes`;

const FACE = "face clearly visible, looking at the camera";

export const PHOTO_PACKS: PhotoPack[] = [
  {
    id: "travel",
    name: "Travel",
    description: "Five trips around the world.",
    scenes: [
      { id: "paris-cafe", label: "Paris café", prompt: `medium shot photo of a person sitting at a Paris street café, croissant and coffee on the table, Haussmann buildings behind, soft morning light, ${FACE}, 35mm travel photo` },
      { id: "santorini", label: "Santorini terrace", prompt: `medium shot photo of a person on a white Santorini terrace, blue domes and the Aegean sea behind, bright sunny day, three-quarter view, ${FACE}, travel magazine photo` },
      { id: "tokyo-night", label: "Tokyo at night", prompt: `medium shot photo of a person on a Tokyo street at night, colorful neon signs behind, light rain reflections, ${FACE}, cinematic 35mm photo` },
      { id: "swiss-alps", label: "Swiss Alps trail", prompt: `medium shot photo of a person on a hiking trail in the Swiss Alps, green meadow and snowy peaks behind, clear day, no hat, ${FACE}, outdoor adventure photo` },
      { id: "desert-dunes", label: "Desert dunes", prompt: `medium shot photo of a person standing on desert sand dunes at golden hour, warm low sun on the face, three-quarter view, ${FACE}, travel photo` },
    ],
  },
  {
    id: "headshots",
    name: "Professional headshots",
    description: "Clean portraits for work profiles.",
    scenes: [
      { id: "studio-grey", label: "Studio grey backdrop", prompt: `professional headshot of a person in front of a plain grey studio backdrop, soft box lighting, business attire, head and shoulders, ${FACE}, sharp focus, 85mm portrait` },
      { id: "modern-office", label: "Modern office", prompt: `professional portrait of a person in a bright modern office, glass walls and plants softly blurred behind, smart business clothes, chest-up, ${FACE}, natural window light` },
      { id: "conference-speaker", label: "Conference speaker", prompt: `photo of a person speaking on a conference stage, holding a microphone, stage lights and a large screen behind, medium shot, ${FACE}, event photography` },
      { id: "outdoor-casual", label: "Outdoor business casual", prompt: `business casual portrait of a person outdoors in a city plaza, blazer over a shirt, soft daylight, shallow depth of field, chest-up, ${FACE}, 85mm photo` },
      { id: "black-white", label: "Black-and-white portrait", prompt: `black and white studio portrait of a person, dramatic side lighting, plain dark background, head and shoulders, ${FACE}, fine art photography` },
    ],
  },
  {
    id: "cinematic",
    name: "Cinematic",
    description: "Stills that look like movie frames.",
    scenes: [
      { id: "film-noir", label: "Film noir rainy street", prompt: `film noir still of a person on a rainy city street at night, trench coat, street lamp lighting the face, wet cobblestones, medium shot, ${FACE}, black and white movie frame` },
      { id: "sci-fi-corridor", label: "Sci-fi corridor", prompt: `cinematic still of a person in a futuristic spaceship corridor, glowing blue panels, medium shot, three-quarter view, ${FACE}, sci-fi movie frame, anamorphic lens` },
      { id: "seventies", label: "1970s film look", prompt: `1970s film photo of a person in a retro living room, warm faded colors, film grain, medium shot, ${FACE}, vintage Kodak film look` },
      { id: "western-saloon", label: "Western saloon", prompt: `cinematic still of a person leaning on the bar of a wild west saloon, warm lantern light, wooden interior, no hat, medium shot, ${FACE}, western movie frame` },
      { id: "golden-hour", label: "Golden hour drama", prompt: `dramatic cinematic portrait of a person in a field at golden hour, warm backlight and lens flare, wind in the hair, medium close-up, ${FACE}, movie still` },
    ],
  },
  {
    id: "festive",
    name: "Festive",
    description: "Celebrations through the year.",
    scenes: [
      { id: "diwali", label: "Diwali with diyas", prompt: `festive photo of a person celebrating Diwali at home, holding a lit diya, rows of oil lamps and marigold flowers around, warm glow on the face, traditional clothes, medium shot, ${FACE}` },
      { id: "christmas", label: "Christmas living room", prompt: `cozy photo of a person in a Christmas living room, decorated tree with warm fairy lights and wrapped gifts behind, cozy sweater, medium shot, ${FACE}` },
      { id: "new-year", label: "New Year fireworks", prompt: `photo of a person celebrating New Year's Eve outdoors at night, colorful fireworks in the sky behind, holding a sparkler, medium shot, ${FACE}, festive photo` },
      { id: "holi", label: "Holi colours", prompt: `joyful photo of a person celebrating Holi, bright colored powder in the air around them and a few colour smudges on the clothes, face clean and clearly visible, looking at the camera, sunny day, medium shot` },
      { id: "birthday", label: "Birthday party", prompt: `photo of a person at a birthday party, cake with lit candles on the table, balloons and string lights behind, smiling, medium shot, ${FACE}` },
    ],
  },
  {
    id: "lifestyle",
    name: "Lifestyle",
    description: "Everyday moments, nicely shot.",
    scenes: [
      { id: "morning-run", label: "Morning run in the park", prompt: `lifestyle photo of a person jogging in a green park in the morning, sportswear, soft sunlight through the trees, medium shot, ${FACE}, candid photo` },
      { id: "sunny-kitchen", label: "Cooking in a sunny kitchen", prompt: `lifestyle photo of a person cooking in a bright sunny kitchen, fresh vegetables on the counter, warm daylight, medium shot, ${FACE}, candid photo` },
      { id: "library", label: "Reading in a library", prompt: `photo of a person reading a book in a quiet library, tall wooden bookshelves behind, warm lamp light, medium shot, ${FACE}` },
      { id: "beach-sunset", label: "Beach sunset walk", prompt: `photo of a person walking on a beach at sunset, waves and an orange sky behind, warm light on the face, three-quarter view, medium shot, ${FACE}` },
      { id: "rooftop-coffee", label: "Rooftop coffee", prompt: `lifestyle photo of a person holding a coffee cup on a city rooftop terrace, skyline behind, soft morning light, medium shot, ${FACE}, candid photo` },
    ],
  },
];

export const PACK_IDS = PHOTO_PACKS.map((p) => p.id);

export function findPack(id: string): PhotoPack | undefined {
  return PHOTO_PACKS.find((p) => p.id === id);
}

/** The negative prompt a scene is sent with: the shared one, then the user's own (if any). */
export function packNegativePrompt(user?: string | null): string {
  const own = user?.trim();
  return own ? `${PACK_NEGATIVE_PROMPT}, ${own}` : PACK_NEGATIVE_PROMPT;
}
