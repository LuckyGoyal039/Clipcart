/**
 * The colour pairs the design system promises, and the contrast each must reach (WCAG 2.2):
 * 4.5:1 for text (1.4.3), 3:1 for control edges, focus rings and chart marks (1.4.11).
 * Used by tokens.test.ts (fails the build) and the Contrast story (shows the numbers).
 */
export type Pair = { fg: string; bg: string; min: number; kind: "text" | "non-text" };

const TEXT_SURFACES = ["--bg", "--bg-elev", "--surface", "--surface-2"];
const TONES = ["--ok", "--warn", "--bad", "--info", "--accent"];
const SUBTLE_TONES = ["ok", "warn", "bad", "info"];

export const PAIRS: Pair[] = [
  ...["--fg", "--fg-muted", "--fg-subtle"].flatMap((fg) =>
    TEXT_SURFACES.map((bg): Pair => ({ fg, bg, min: 4.5, kind: "text" })),
  ),
  { fg: "--fg-muted", bg: "--surface-hover", min: 4.5, kind: "text" },
  { fg: "--fg", bg: "--surface-hover", min: 4.5, kind: "text" },
  { fg: "--fg-inverse", bg: "--fg", min: 4.5, kind: "text" },
  { fg: "--accent-fg", bg: "--accent", min: 4.5, kind: "text" },
  { fg: "--accent-fg", bg: "--accent-hover", min: 4.5, kind: "text" },
  { fg: "--cta-fg", bg: "--cta", min: 4.5, kind: "text" },
  { fg: "--cta-fg", bg: "--cta-hover", min: 4.5, kind: "text" },
  { fg: "--accent-subtle-fg", bg: "--accent-subtle", min: 4.5, kind: "text" },
  ...TONES.flatMap((fg) => ["--bg", "--surface"].map((bg): Pair => ({ fg, bg, min: 4.5, kind: "text" }))),
  ...SUBTLE_TONES.map((t): Pair => ({ fg: `--${t}-fg`, bg: `--${t}-subtle`, min: 4.5, kind: "text" })),
  // Control edges and focus rings on every surface a control or menu item can sit on.
  ...["--line-control", "--focus"].flatMap((fg) =>
    ["--bg", "--surface", "--bg-elev", "--surface-2", "--surface-hover", "--surface-sunken", "--surface-raised"].map(
      (bg): Pair => ({ fg, bg, min: 3, kind: "non-text" }),
    ),
  ),
  // Selected chips / radio cards: a solid accent edge on the page and on its own subtle fill.
  ...["--bg", "--surface", "--accent-subtle"].map((bg): Pair => ({ fg: "--accent", bg, min: 3, kind: "non-text" })),
  ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((n) =>
    ["--bg", "--surface"].map((bg): Pair => ({ fg: `--chart-${n}`, bg, min: 3, kind: "non-text" })),
  ),
  ...["strong", "likely", "weak", "different", "none"].flatMap((s) =>
    ["--bg", "--surface"].map((bg): Pair => ({ fg: `--score-${s}`, bg, min: 3, kind: "non-text" })),
  ),
];

/**
 * Pairs we knowingly do not promise, shown on the Contrast page with the reason.
 * Hovered rows switch their small text to --fg-muted (the Table and Card stories assert it).
 */
export const EXEMPT: (Pair & { why: string })[] = [
  { fg: "--border", bg: "--surface", min: 3, kind: "non-text", why: "Decorative divider; never the only edge of a control (controls use --line-control)." },
  { fg: "--border-strong", bg: "--surface", min: 3, kind: "non-text", why: "Decorative divider; never the only edge of a control." },
  { fg: "--fg-subtle", bg: "--surface-hover", min: 4.5, kind: "text", why: "Hovered rows switch small text to --fg-muted." },
  { fg: "--fg-disabled", bg: "--surface", min: 4.5, kind: "text", why: "Disabled controls are exempt from 1.4.3." },
];
