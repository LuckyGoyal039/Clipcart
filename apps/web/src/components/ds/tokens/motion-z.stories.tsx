import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { Page, scaleRoot, scaleTheme, Section } from "./token-docs";

const Z = Object.keys(scaleRoot).filter((k) => k.startsWith("--z-"));
// Literal class names: Tailwind only generates utilities it can find spelled out in the source,
// so `${name}` would leave z-base / z-sticky unstyled (regression).
const Z_CLASS: Record<string, string> = {
  "--z-base": "z-base",
  "--z-raised": "z-raised",
  "--z-sticky": "z-sticky",
  "--z-header": "z-header",
  "--z-dropdown": "z-dropdown",
  "--z-overlay": "z-overlay",
  "--z-modal": "z-modal",
  "--z-popover": "z-popover",
  "--z-toast": "z-toast",
  "--z-tooltip": "z-tooltip",
};
const DURATION_CLASS: Record<string, string> = { "--duration-fast": "duration-fast", "--duration-base": "duration-base", "--duration-slow": "duration-slow" };
const DURATIONS = Object.keys(scaleRoot).filter((k) => k.startsWith("--duration-"));
const EASES = Object.keys(scaleTheme).filter((k) => k.startsWith("--ease-"));

function MotionZ() {
  return (
    <Page
      title="Motion and z-index"
      intro="Tailwind v4 has no z-index or duration theme namespace, so these are plain variables with one utility each (z-modal, duration-base). Under prefers-reduced-motion every duration drops to 0 and looping animations stop."
    >
      <Section title="Z-index (low to high)">
        <div className="relative h-56">
          {Z.map((k, i) => {
            const name = k.slice(2);
            return (
              <div
                key={k}
                className={`absolute flex h-10 w-48 items-center rounded-lg border border-line-control bg-surface px-3 font-mono text-caption shadow-raised ${Z_CLASS[k] ?? ""}`}
                style={{ left: i * 22, top: i * 18 }}
                data-testid={name}
              >
                {name} · {scaleRoot[k]}
              </div>
            );
          })}
        </div>
      </Section>
      <Section title="Durations">
        <ul className="space-y-2">
          {DURATIONS.map((k) => (
            <li key={k} className="flex items-center gap-3 font-mono text-caption">
              <span className="w-32">{k.slice(2)}</span>
              <span className="w-16 text-muted">{scaleRoot[k]}</span>
              <span className={`group inline-flex h-6 w-40 items-center rounded-full bg-surface-2 px-1`}>
                <span className={`h-4 w-4 rounded-full bg-accent transition-transform ${DURATION_CLASS[k] ?? ""} ease-standard group-hover:translate-x-32`} />
              </span>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Easing">
        <ul className="space-y-1 font-mono text-caption">
          {EASES.map((k) => (
            <li key={k}>
              <span className="inline-block w-40">{k.replace("--", "")}</span>
              <span className="text-muted">{scaleTheme[k]}</span>
            </li>
          ))}
        </ul>
      </Section>
    </Page>
  );
}

const meta = { title: "Tokens/Motion and z-index", component: MotionZ } satisfies Meta<typeof MotionZ>;
export default meta;

export const MotionAndZ: StoryObj<typeof meta> = {
  name: "Motion and z-index",
  // Also runs in the `sb-reduced-motion` Vitest project (prefers-reduced-motion: reduce).
  tags: ["motion"],
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    // Regression: under reduced motion the duration tokens really drop to 0 (the override used to lose the cascade).
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rootStyle = getComputedStyle(document.documentElement);
    await expect(rootStyle.getPropertyValue("--duration-base").trim()).toBe(reduced ? "0ms" : "200ms");
    const slowDot = canvasElement.querySelector<HTMLElement>(".duration-slow")!;
    await expect(getComputedStyle(slowDot).transitionDuration).toBe(reduced ? "0s" : "0.4s");
    await expect(getComputedStyle(c.getByTestId("z-modal")).zIndex).toBe("60");
    await expect(getComputedStyle(c.getByTestId("z-tooltip")).zIndex).toBe("90");
    // Every z utility resolves to its token value (a NaN from "auto" must fail, not sort quietly).
    await expect(Object.keys(Z_CLASS).sort()).toEqual([...Z].sort());
    for (const k of Z) {
      const z = getComputedStyle(c.getByTestId(k.slice(2))).zIndex;
      await expect(z, k).toBe(String(Number(scaleRoot[k])));
    }
  },
};
