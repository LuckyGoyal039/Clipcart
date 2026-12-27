/** Pure helpers of the "New video" images (no browser APIs: unit-tested in node). */
import { scriptKey } from "@/lib/script-parse";

/** A file name without folder and extension, as a cast key ("anna_smith.jpg" → "anna smith"). */
export function imageNameKey(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "");
  return scriptKey(base.replace(/[_\-.]+/g, " "));
}

/**
 * Which image goes to which character: first every image whose file name is a character's name ("Anna.jpg" → Anna),
 * then the rest in the order they were added to the characters left, in order of appearance. Returns cast key → image key.
 */
export function mapImagesToCast(castKeys: string[], images: { key: string; name: string; status: string }[]): Record<string, string> {
  const usable = images.filter((i) => i.status !== "failed");
  const out: Record<string, string> = {};
  const used = new Set<string>();
  for (const key of castKeys) {
    const hit = usable.find((i) => !used.has(i.key) && imageNameKey(i.name) === key);
    if (hit) {
      out[key] = hit.key;
      used.add(hit.key);
    }
  }
  const rest = usable.filter((i) => !used.has(i.key));
  for (const key of castKeys) {
    if (out[key]) continue;
    const next = rest.shift();
    if (!next) break;
    out[key] = next.key;
  }
  return out;
}

/** The character an uploaded image becomes: "Anna (story)" (it shows up under Characters, and is reused next time). */
export const storyCharacterName = (name: string) => `${[...name.trim()].slice(0, 50).join("")} (story)`;
