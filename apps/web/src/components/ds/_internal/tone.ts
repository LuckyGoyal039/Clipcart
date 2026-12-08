import type { Tone } from "./types";

/** Soft tone surfaces: subtle background, matching border, AA text (see tokens/pairs.ts). */
export const toneSoft: Record<Tone, string> = {
  neutral: "bg-surface-2 text-muted border-line-strong",
  accent: "bg-accent-subtle text-accent-subtle-fg border-accent/30",
  ok: "bg-ok-subtle text-ok-fg border-ok-border",
  warn: "bg-warn-subtle text-warn-fg border-warn-border",
  bad: "bg-bad-subtle text-bad-fg border-bad-border",
  info: "bg-info-subtle text-info-fg border-info-border",
};

/** Solid fills for bars, dots and meters (non-text, 3:1 on bg/surface). */
export const toneFill: Record<Tone, string> = {
  neutral: "bg-subtle",
  accent: "bg-accent",
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  info: "bg-info",
};

/** Tone used as text on a plain surface. */
export const toneText: Record<Tone, string> = {
  neutral: "text-muted",
  accent: "text-accent",
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  info: "text-info",
};

export const TONES: Tone[] = ["neutral", "accent", "ok", "warn", "bad", "info"];
