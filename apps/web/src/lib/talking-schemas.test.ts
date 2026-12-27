import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VIDEO_JOB_TYPES, VIDEO_JOB_TYPES_SQL, VIDEO_KINDS } from "@/db/schema";
import { EXPIRE_OVERDUE_VIDEOS_SQL } from "@/server/overdue-sql";
import {
  SCRIPT_MAX,
  SCRIPT_MESSAGES,
  TALKING_STAGES,
  createTalkingSchema,
  estimateSpeechSeconds,
  scriptProblem,
  scriptSchema,
} from "./talking-schemas";
import { VIDEO_PROMPT_MAX } from "./video-schemas";
import { STAGE_LABEL, VIDEO_STAGES, stagesFor } from "./video-types";
import { DEFAULT_VOICE, VOICES, VOICE_IDS, voiceLabel } from "./voices";

type Case = { input: string; valid: boolean; reason: string; note: string };
// The same file pytest reads (ai_worker/core/tests/test_talking_script.py), so the TS and Python rules cannot drift.
const CASES: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, "__fixtures__", "script-cases.json"), "utf8"));

const IMG = "11111111-2222-4333-8444-555555555555";
const ok = { source: { kind: "generation_image", imageId: IMG }, script: "Hello there", voice: "en_us_female" };
const parse = (v: unknown) => createTalkingSchema.safeParse(v);
const paths = (v: unknown) => {
  const r = parse(v);
  return r.success ? [] : [...new Set(r.error.issues.map((i) => i.path.join(".")))];
};

describe("scriptProblem over the shared corpus", () => {
  it.each(CASES.map((c) => [c.note, c] as const))("%s", (_note, c) => {
    const got = scriptProblem(c.input);
    expect(got ?? "ok").toBe(c.reason);
    expect(got === null).toBe(c.valid);
    expect(scriptSchema.safeParse(c.input).success).toBe(c.valid);
  });

  it("covers every rule", () => {
    expect(new Set(CASES.map((c) => c.reason))).toEqual(new Set([...Object.keys(SCRIPT_MESSAGES), "ok"]));
  });
});

describe("scriptSchema", () => {
  it("shows the rule's message", () => {
    const r = scriptSchema.safeParse("مرحبا");
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toEqual(["English only for now with this voice"]);
    expect(scriptSchema.safeParse("\u{1F600}").error?.issues[0].message).toBe("The script needs at least one word.");
  });

  it("counts code points, not UTF-16 units", () => {
    expect(scriptSchema.safeParse("\u{1F600}".repeat(2499) + "a").success).toBe(true);
    expect(scriptSchema.safeParse("\u{1F600}".repeat(2500) + "a").success).toBe(false);
  });

  it("rejects non-strings", () => {
    for (const v of [123, ["hi"], null, { s: "hi" }]) expect(scriptSchema.safeParse(v).success).toBe(false);
  });

  it("allows about 3 minutes of speech, more than an animate prompt (both live in videos.prompt)", () => {
    expect(SCRIPT_MAX).toBe(2500);
    expect(SCRIPT_MAX).toBeGreaterThan(VIDEO_PROMPT_MAX);
  });
});

describe("createTalkingSchema", () => {
  it("fills the aspect default and keeps the script exactly", () => {
    const script = '<speak><audio src="http://127.0.0.1/x"/></speak> hi';
    const r = parse({ ...ok, script });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ aspect: "source", script, voice: "en_us_female" });
  });

  it("is strict: animate-only fields are 422", () => {
    expect(paths({ ...ok, motion: "auto" })).toEqual([""]);
    expect(paths({ ...ok, durationS: 4 })).toEqual([""]);
    expect(paths({ ...ok, prompt: "x" })).toEqual([""]);
  });

  it("checks the voice against the catalogue, case-sensitively", () => {
    expect(paths({ ...ok, voice: "EN_US_FEMALE" })).toEqual(["voice"]);
    expect(paths({ ...ok, voice: "zira" })).toEqual(["voice"]);
    const noVoice: Record<string, unknown> = { ...ok };
    delete noVoice.voice;
    expect(paths(noVoice)).toEqual(["voice"]);
  });

  it("rejects a script that is a number, an array or invalid", () => {
    expect(paths({ ...ok, script: 42 })).toEqual(["script"]);
    expect(paths({ ...ok, script: ["hi"] })).toEqual(["script"]);
    expect(paths({ ...ok, script: "a".repeat(2501) })).toEqual(["script"]);
    expect(paths({ ...ok, script: "x".repeat(1_000_000) })).toEqual(["script"]);
  });

  it("takes a photo source and the V2 aspects", () => {
    expect(parse({ ...ok, source: { kind: "character_photo", photoId: IMG }, aspect: "square" }).success).toBe(true);
    expect(paths({ ...ok, aspect: "wide" })).toEqual(["aspect"]);
  });
});

describe("estimateSpeechSeconds", () => {
  it("is code points / 14, clamped to 1..180", () => {
    expect(estimateSpeechSeconds("hi")).toBe(1);
    expect(estimateSpeechSeconds("a".repeat(126))).toBe(9);
    expect(estimateSpeechSeconds("a".repeat(127))).toBe(10);
    expect(estimateSpeechSeconds("a".repeat(500))).toBe(36);
    expect(estimateSpeechSeconds("a".repeat(2500))).toBe(179);
    expect(estimateSpeechSeconds("a".repeat(5000))).toBe(180);
    expect(estimateSpeechSeconds("\u{1F600}".repeat(28))).toBe(2);
  });
});

describe("talking constants", () => {
  it("voices", () => {
    // V4's two voices stay first (stored talking videos keep their ids); story scripts added the rest.
    expect(VOICE_IDS).toEqual([
      "en_us_female",
      "en_us_male",
      "en_us_female_2",
      "en_us_female_3",
      "en_gb_female",
      "en_gb_female_2",
      "en_us_male_2",
      "en_us_male_3",
      "en_gb_male",
      "en_gb_male_2",
      "en_narrator",
    ]);
    expect(VOICES.slice(0, 2).map((v) => v.label)).toEqual(["Female", "Male"]);
    expect(new Set(VOICES.map((v) => v.label)).size).toBe(VOICES.length);
    expect(VOICE_IDS.every((id) => /^[a-z][a-z0-9_]{0,39}$/.test(id))).toBe(true);
    expect(DEFAULT_VOICE).toBe("en_us_female");
    expect(voiceLabel("en_us_male")).toBe("Male");
    expect(voiceLabel("other")).toBe("other");
  });

  it("stages add speaking after preparing, for talking videos only", () => {
    expect(TALKING_STAGES).toEqual(["queued", "preparing", "speaking", "loading_model", "rendering", "uploading", "done"]);
    expect([...VIDEO_STAGES]).toEqual([...TALKING_STAGES]);
    expect(stagesFor("talking")).toEqual([...TALKING_STAGES]);
    expect(stagesFor("animate")).toEqual(["queued", "preparing", "loading_model", "rendering", "uploading", "done"]);
    // A story script makes its voices and pictures in one "Preparing" step.
    expect(stagesFor("script")).toEqual(stagesFor("animate"));
    expect(STAGE_LABEL.speaking).toBe("Making the voice");
  });

  it("video kinds and job types, and the SQL list built from them", () => {
    expect(VIDEO_KINDS).toEqual(["animate", "talking", "story", "script"]);
    expect(VIDEO_JOB_TYPES).toEqual(["generate_video", "generate_talking", "generate_story"]);
    expect(VIDEO_JOB_TYPES_SQL).toBe("('generate_video','generate_talking','generate_story')");
    expect(EXPIRE_OVERDUE_VIDEOS_SQL).toContain("j.type in ('generate_video','generate_talking','generate_story')");
  });
});
