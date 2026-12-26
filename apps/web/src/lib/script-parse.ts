/**
 * The story text of "New video from a story", parsed (pure: the form, the API and the tests share it; the server
 * always parses the story again and never trusts a client's plan).
 *
 * Normalisation: NFC; CRLF / CR -> LF; tabs -> spaces; C0 (but \n), C1, bidi controls, zero-width characters and lone
 * surrogates removed; every line trimmed; emoji removed. A line with no letter or digit left counts as a blank line.
 *
 * Line types, first match wins:
 *   1. Place      "@ a small kitchen, morning", or a screenplay slugline "INT. KITCHEN - DAY" (also EXT., INT./EXT., I/E.)
 *   2. Speaker    "ANNA: Hello." or "Anna (a tall woman in red): Hello." The label is 1-40 characters, at most 4 words,
 *                 starts with a capital letter, holds letters, digits, spaces and ' . - only, and is not a stop word
 *                 ("Chapter 1:", "Note:", "Time:" ...). A label not in capitals ("anna:") is a speaker only when it
 *                 is a character met earlier in the story ("so: then he left" stays narration). With no text after
 *                 the colon, the next lines up to a blank line (or the next place / speaker line) are the dialogue.
 *                 A character's first parenthetical is their description; later ones (and "(whispering)", "(V.O.)"
 *                 ...) are directions.
 *   3. Action     anything else: narration / stage directions, one scene per line (a line longer than 200 characters
 *                 is split at sentence ends).
 * Dialogue longer than about 20 s of speech is split at sentence ends into consecutive scenes. Characters are keyed by
 * their name, case-folded with spaces collapsed ("ANNA" and "Anna" are one; no other alias merging). The first
 * SCRIPT_MAX_CAST speakers by first appearance are on screen; later speakers talk off screen.
 */
import {
  SCRIPT_DESC_MAX,
  SCRIPT_LINE_MAX,
  SCRIPT_MAX_CAST,
  SCRIPT_MAX_LINES,
  SCRIPT_NAME_MAX,
  SCRIPT_SAY_MAX,
  SCRIPT_TEXT_MAX,
  type ScriptLineProblem,
  type ScriptSceneKind,
} from "@/lib/script-schemas";

export type ParsedCharacter = {
  /** scriptKey(name): what the API's cast rows name. */
  key: string;
  /** As first written, title-cased when it was all capitals ("ANNA" -> "Anna"). */
  name: string;
  /** The first parenthetical after the name ("" = none). */
  description: string;
  /** 1-based line of the first time they speak. */
  firstLine: number;
  /** Cast index when on screen (the first SCRIPT_MAX_CAST speakers), else null (they talk off screen). */
  index: number | null;
};

export type ParsedScene = {
  /** 1-based story line it came from (a dialogue block: its speaker line). */
  line: number;
  kind: ScriptSceneKind;
  /** The speaking character's key (dialogue) or null (an action line). */
  speaker: string | null;
  text: string;
  direction: string;
  /** Index into `places`. */
  place: number;
  /** Keys of the characters an action line names (whole word, any case). */
  named: string[];
};

export type ParsedScript = {
  /** The normalised text (what the API stores in videos.prompt). */
  text: string;
  /** Lines of the normalised text (trailing blank lines left out). */
  lines: number;
  /** Places in first-use order; "" = scenes before any place line. */
  places: string[];
  characters: ParsedCharacter[];
  scenes: ParsedScene[];
  /** Problems that stop the video ([] = ready). */
  problems: ScriptLineProblem[];
};

const cp = (s: string) => [...s];
const cpLen = (s: string) => cp(s).length;
const cut = (s: string, max: number) => cp(s).slice(0, max).join("").trim();

const CONTROLS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu;
const WORD = /[\p{L}\p{N}]/u;
const WORD_G = /[\p{L}\p{N}]/gu;

/** The normalised story text (see the file comment). Line numbers stay those of the text as typed. */
export function normalizeScript(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\t\u2028\u2029]/g, " ")
    .replace(CONTROLS, "")
    .replace(BIDI, "")
    .replace(ZERO_WIDTH, "")
    .replace(LONE_SURROGATE, "")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n+$/, "");
}

/** A character's key: case-folded, spaces collapsed. */
export const scriptKey = (name: string) => name.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

const latin = (ch: string) => {
  const c = ch.codePointAt(0)!;
  return c <= 0x024f || (c >= 0x1e00 && c <= 0x1eff);
};
const notEnglish = (s: string) => cp(s).some((ch) => WORD.test(ch) && !latin(ch));

const stripEmoji = (s: string) => s.replace(EMOJI, "").replace(/ {2,}/g, " ").trim();

// ------------------------------------------------------------------ line types
const AT_PLACE = /^@\s*(.*)$/;
const SLUGLINE = /^(?:INT\.?\s*\/\s*EXT|EXT\.?\s*\/\s*INT|I\/E|INT|EXT)\.\s*(.*)$/i;
const SPEAKER = /^([^():]+?)\s*(?:\(([^()]*)\))?\s*:\s*(.*)$/;
const LABEL_CHARS = /^[\p{L}][\p{L}\p{N} '.\-’]*$/u;
/** A label whose first word is one of these is never a speaker. */
const STOP_FIRST = new Set([
  "chapter", "scene", "note", "notes", "time", "location", "act", "part", "title", "int", "ext", "http", "https",
  "he", "she", "they", "it", "i", "we", "you", "then", "and", "but", "so", "when", "later", "meanwhile", "summary",
]);
/** Lower-case name particles allowed inside a label ("Maria de la Cruz"). */
const PARTICLES = new Set(["de", "la", "le", "da", "di", "du", "van", "von", "der", "den", "of", "the", "bin", "al", "el", "y"]);
/** Parentheticals that are directions even the first time ("(V.O.)", "(whispering)", "(softly)"). */
const DIRECTION_ONLY =
  /^(?:v\.?\s*o\.?|o\.?\s*s\.?|o\.?\s*c\.?|cont'?d|beat|pause|softly|quietly|loudly|angrily|sadly|happily|gently|slowly|quickly|nervously|[\p{L}]+ing)$/iu;

function speakerOf(line: string, known: (key: string) => boolean): { name: string; paren: string | null; text: string } | null {
  const m = SPEAKER.exec(line);
  if (!m) return null;
  const label = m[1].replace(/\s+/g, " ").trim();
  const words = label.split(" ");
  if (label === "" || cpLen(label) > SCRIPT_NAME_MAX || words.length > 4 || !LABEL_CHARS.test(label)) return null;
  if (STOP_FIRST.has(words[0].toLowerCase().replace(/[.']/g, ""))) return null;
  const capitals = /^\p{Lu}/u.test(words[0]) && words.every((w) => /^[\p{Lu}\p{N}]/u.test(w) || PARTICLES.has(w));
  if (!capitals && !known(scriptKey(label))) return null;
  return { name: label, paren: m[2] === undefined ? null : m[2].trim(), text: m[3].trim() };
}

function placeOf(line: string): string | null {
  const at = AT_PLACE.exec(line);
  if (at) return at[1].trim();
  const slug = SLUGLINE.exec(line);
  if (!slug) return null;
  const rest = slug[1].replace(/\s+[-–—]\s+/g, ", ").trim();
  return /\p{Ll}/u.test(rest) ? rest : rest.toLowerCase();
}

/**
 * "ANNA" -> "Anna", "DR. SMITH" -> "Dr. Smith"; a name with any lower-case letter stays as written. A name that case
 * mapping makes longer than SCRIPT_NAME_MAX ("İ" lower-cases to two code points) stays as written too.
 */
function displayName(label: string): string {
  if (/\p{Ll}/u.test(label)) return label;
  const name = label
    .toLowerCase()
    .replace(/(^|[\s'’\-.])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase())
    .normalize("NFC");
  return cpLen(name) <= SCRIPT_NAME_MAX ? name : label;
}

// ------------------------------------------------------------------ splitting
/** Split text into chunks of at most `max` code points: at sentence ends, then at spaces, then anywhere. */
export function splitChunks(text: string, max: number): string[] {
  const t = text.replace(/\s+/g, " ").trim();
  if (t === "") return [];
  if (cpLen(t) <= max) return [t];
  const sentences = t.match(/[^.!?…]*[.!?…]+["'”’)\]]*\s*|[^.!?…]+$/g) ?? [t];
  const pieces: string[] = [];
  for (const raw of sentences) {
    const s = raw.trim();
    if (s === "") continue;
    if (cpLen(s) <= max) {
      pieces.push(s);
      continue;
    }
    let cur = "";
    for (const w of s.split(" ")) {
      if (cpLen(w) > max) {
        if (cur) pieces.push(cur);
        cur = "";
        const chars = cp(w);
        for (let i = 0; i < chars.length; i += max) pieces.push(chars.slice(i, i + max).join(""));
        continue;
      }
      const next = cur ? `${cur} ${w}` : w;
      if (cpLen(next) > max) {
        pieces.push(cur);
        cur = w;
      } else cur = next;
    }
    if (cur) pieces.push(cur);
  }
  const out: string[] = [];
  for (const p of pieces) {
    const last = out.at(-1);
    if (last !== undefined && cpLen(last) + 1 + cpLen(p) <= max) out[out.length - 1] = `${last} ${p}`;
    else out.push(p);
  }
  return out;
}

/** Inline parentheticals out of spoken text: the text without them, and them joined as a direction. */
function splitParens(s: string): { text: string; direction: string } {
  const dirs: string[] = [];
  const text = s
    .replace(/\(([^()]*)\)/g, (_, d: string) => {
      if (d.trim()) dirs.push(d.trim());
      return " ";
    })
    .replace(/\s+/g, " ")
    .trim();
  return { text, direction: dirs.join("; ") };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Name words too common to stand for the character alone. */
const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "sir", "lady", "lord", "old", "young", "the", "little", "big", "mother", "father", "aunt", "uncle"]);
function nameMatchers(name: string): RegExp[] {
  const words = name.split(" ");
  const forms = [name];
  const first = words.find((w) => !TITLES.has(w.toLowerCase().replace(/\.$/, "")));
  if (words.length > 1 && first && cpLen(first) >= 3) forms.push(first);
  return forms.map((f) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(f)}(?![\\p{L}\\p{N}])`, "iu"));
}

// ------------------------------------------------------------------ the parser
/** Parse the story text into places, characters and scenes, with every problem found. */
export function parseScript(raw: string): ParsedScript {
  const text = normalizeScript(raw);
  const problems: ScriptLineProblem[] = [];
  const lines = text === "" ? [] : text.split("\n");
  if (cpLen(text) > SCRIPT_TEXT_MAX) problems.push({ line: 0, message: `A story can be at most ${SCRIPT_TEXT_MAX} characters.` });
  if (lines.length > SCRIPT_MAX_LINES) problems.push({ line: 0, message: `A story can be at most ${SCRIPT_MAX_LINES} lines.` });

  const places: string[] = [];
  const placeIndex = new Map<string, number>();
  let place = -1;
  const placeIndexOf = (p: string) => {
    const k = p.toLowerCase();
    if (!placeIndex.has(k)) {
      placeIndex.set(k, places.length);
      places.push(p);
    }
    return placeIndex.get(k)!;
  };
  const here = () => (place >= 0 ? place : (place = placeIndexOf("")));

  const characters: ParsedCharacter[] = [];
  const byKey = new Map<string, ParsedCharacter>();
  const scenes: ParsedScene[] = [];

  const say = (key: string, line: number, s: string, direction: string) => {
    const p = splitParens(s);
    const dir = [direction, p.direction].filter(Boolean).join("; ");
    for (const chunk of splitChunks(p.text, SCRIPT_SAY_MAX)) {
      scenes.push({ line, kind: "dialogue", speaker: key, text: chunk, direction: cut(dir, SCRIPT_LINE_MAX), place: here(), named: [] });
    }
  };

  // An open dialogue block: the speaker waiting for lines under their name.
  let block: { key: string; line: number; parts: string[]; direction: string } | null = null;
  const closeBlock = () => {
    if (block && block.parts.length) say(block.key, block.line, block.parts.join(" "), block.direction);
    block = null;
  };

  lines.forEach((rawLine, i) => {
    const n = i + 1;
    if (notEnglish(rawLine)) {
      problems.push({ line: n, message: "English only for now: the voices cannot read this line." });
      return;
    }
    const line = stripEmoji(rawLine);
    const p = placeOf(line);
    if (p !== null) {
      closeBlock();
      if (!WORD.test(p)) problems.push({ line: n, message: "Write a place after the @." });
      else place = placeIndexOf(cut(p, SCRIPT_LINE_MAX));
      return;
    }
    if (!WORD.test(line)) {
      closeBlock();
      return;
    }
    const sp = speakerOf(line, (k) => byKey.has(k));
    if (sp) {
      closeBlock();
      const key = scriptKey(sp.name);
      let c = byKey.get(key);
      if (!c) {
        c = { key, name: displayName(sp.name), description: "", firstLine: n, index: null };
        byKey.set(key, c);
        characters.push(c);
      }
      let direction = "";
      if (sp.paren) {
        if (c.description === "" && !DIRECTION_ONLY.test(sp.paren)) c.description = cut(sp.paren, SCRIPT_DESC_MAX);
        else direction = sp.paren;
      }
      if (sp.text) say(key, n, sp.text, direction);
      else block = { key, line: n, parts: [], direction };
      return;
    }
    if (block) {
      const b: { key: string; line: number; parts: string[]; direction: string } = block;
      const whole = /^\(([^()]*)\)$/.exec(line);
      if (whole) b.direction = [b.direction, whole[1].trim()].filter(Boolean).join("; ");
      else b.parts.push(line);
      return;
    }
    for (const chunk of splitChunks(line, SCRIPT_LINE_MAX)) {
      scenes.push({ line: n, kind: "action", speaker: null, text: chunk, direction: "", place: here(), named: [] });
    }
  });
  closeBlock();

  characters.forEach((c, i) => {
    c.index = i < SCRIPT_MAX_CAST ? i : null;
  });
  const matchers = characters.map((c) => ({ key: c.key, res: nameMatchers(c.name) }));
  for (const s of scenes) {
    if (s.kind === "action") s.named = matchers.filter((m) => m.res.some((r) => r.test(s.text))).map((m) => m.key);
  }
  if (scenes.length === 0 && problems.length === 0) problems.push({ line: 0, message: "Write at least one line of story." });
  return { text, lines: lines.length, places, characters, scenes, problems };
}

/** How many letters and digits a text has (a scene with none is never spoken). */
export const wordChars = (s: string) => (s.match(WORD_G) ?? []).length;
