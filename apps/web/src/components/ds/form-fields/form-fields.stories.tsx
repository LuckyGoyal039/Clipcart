import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fireEvent, userEvent, within } from "storybook/test";
import { FormFields, type FieldConfig } from "./form-fields";

type Draft = {
  faceMethod: "instantid" | "prompt_only";
  identityStrength: number;
  width: string;
  height: string;
  seed: string;
  numImages: number;
  keepSeed: boolean;
  negativePrompt: string;
  steps: number | null;
};
const MAX_SEED = 4294967295;
const SIZES = [512, 768, 1024, 1280].map((n) => ({ value: String(n), label: `${n}px` }));

/** The composer's advanced settings as config (what E2 migrates to). */
const FIELDS: FieldConfig<Draft>[] = [
  { name: "faceMethod", kind: "segmented", label: "Face method", options: [{ value: "instantid", label: "InstantID", testId: "method-instantid" }, { value: "prompt_only", label: "Prompt only", testId: "method-prompt_only" }], className: "sm:col-span-2" },
  {
    name: "identityStrength",
    kind: "range",
    label: "Identity strength",
    id: "identity",
    min: 0,
    max: 1.5,
    step: 0.05,
    format: (n) => n.toFixed(2),
    disabledWhen: (v) => v.faceMethod === "prompt_only",
    hint: "How strongly the face is locked.",
    className: "sm:col-span-2",
  },
  { name: "width", kind: "select", label: "Width", options: SIZES },
  { name: "height", kind: "select", label: "Height", options: SIZES },
  {
    name: "seed",
    kind: "text",
    label: "Seed",
    inputMode: "numeric",
    placeholder: "random",
    testId: "seed-input",
    controlClassName: "font-mono",
    trailing: ({ set, disabled }) => (
      <button type="button" disabled={disabled} onClick={() => set("42")} className="rounded px-1.5 text-caption text-muted hover:text-fg focus-ring">
        42
      </button>
    ),
    invalid: (v) => (v.seed !== "" && (!/^\d+$/.test(v.seed) || Number(v.seed) + v.numImages - 1 > MAX_SEED) ? "Seed is too large for this many images." : false),
  },
  { name: "steps", kind: "number", label: "Steps", min: 10, max: 60, placeholder: "30" },
  { name: "keepSeed", kind: "switch", label: "Keep seed", description: "Reuse it for the next run." },
  { name: "negativePrompt", kind: "textarea", label: "Negative prompt", visibleWhen: (v) => v.faceMethod === "instantid", rows: 2, className: "sm:col-span-2" },
];

function Composer({ initial }: { initial?: Partial<Draft> }) {
  const [v, setV] = useState<Draft>({ faceMethod: "instantid", identityStrength: 0.8, width: "1024", height: "1024", seed: "", numImages: 2, keepSeed: false, negativePrompt: "", steps: 30, ...initial });
  return <FormFields<Draft> fields={FIELDS} values={v} onChange={(k, x) => setV((s) => ({ ...s, [k]: x }))} columns={2} className="max-w-xl" />;
}

const meta = { title: "Inputs/FormFields", component: Composer } satisfies Meta<typeof Composer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

/** Replays the composer e2e contracts against the config-driven form. */
export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const slider = canvasElement.querySelector<HTMLInputElement>("#identity")!;
    await expect(slider.type).toBe("range");
    await expect(slider).toBeEnabled();
    fireEvent.change(slider, { target: { value: "0.95" } });
    await expect(slider).toHaveValue("0.95");
    await userEvent.click(c.getByTestId("method-prompt_only"));
    await expect(slider).toBeDisabled();
    await expect(c.queryByLabelText("Negative prompt")).toBeNull();
    await userEvent.click(c.getByTestId("method-instantid"));
    await expect(slider).toBeEnabled();
    await expect(slider).toHaveValue("0.95");
    // Width/Height are native selects found by label.
    const width = c.getByLabelText("Width");
    await expect(width.tagName).toBe("SELECT");
    await userEvent.selectOptions(width, "768");
    await expect(width).toHaveValue("768");
    // Seed: invalid → border-bad + message.
    const seed = c.getByTestId("seed-input");
    await userEvent.type(seed, String(MAX_SEED));
    await expect(seed.className).toMatch(/border-bad/);
    await expect(seed).toHaveAccessibleDescription("Seed is too large for this many images.");
    await userEvent.clear(seed);
    await expect(seed.className).not.toMatch(/border-bad/);
    await userEvent.click(c.getByRole("switch", { name: /Keep seed/ }));
    await expect(c.getByRole("switch", { name: /Keep seed/ })).toBeChecked();
  },
};

/** A text field's `trailing` control can set the value (the composer's "Random seed" dice). */
export const Trailing: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole("button", { name: "42" }));
    await expect(c.getByTestId("seed-input")).toHaveValue("42");
    await expect(c.getByTestId("seed-input")).toHaveClass(/font-mono/);
  },
};

type Every = { identity: number; hd: boolean; method: string; seed: string };
const EVERY: FieldConfig<Every>[] = [
  { name: "identity", kind: "range", label: "Identity strength", min: 0, max: 1.5, step: 0.05, hint: "Only used by InstantID." },
  { name: "hd", kind: "switch", label: "High detail", hint: "Slower." },
  { name: "method", kind: "segmented", label: "Face method", hint: "Pick how the face is locked.", options: [{ value: "a", label: "InstantID" }, { value: "b", label: "Prompt only" }] },
  { name: "seed", kind: "text", label: "Seed", hint: "Digits only." },
];

function EveryKind({ disabled, invalid }: { disabled?: boolean; invalid?: boolean }) {
  const [v, setV] = useState<Every>({ identity: 0.8, hd: false, method: "a", seed: "" });
  const fields = EVERY.map((f) => ({ ...f, disabledWhen: disabled ? () => true : undefined, invalid: invalid ? () => "Bad value" : undefined }));
  return <FormFields<Every> fields={fields} values={v} onChange={(k, x) => setV((s) => ({ ...s, [k]: x }))} testId="every-kind" />;
}

/** Regression: disabledWhen, invalid and hint reach every kind, not just text/select. Axe also checks the disabled hints stay AA. */
export const EveryKindDisabled: Story = {
  render: () => <EveryKind disabled />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("every-kind")).toBeInTheDocument();
    for (const l of ["Identity strength", "High detail", "Seed"]) await expect(c.getByLabelText(l)).toBeDisabled();
    for (const r of within(c.getByRole("radiogroup", { name: "Face method" })).getAllByRole("radio")) await expect(r).toBeDisabled();
    await expect(c.getByLabelText("Identity strength")).toHaveAccessibleDescription("Only used by InstantID.");
    await expect(c.getByRole("radiogroup", { name: "Face method" })).toHaveAccessibleDescription("Pick how the face is locked.");
  },
};

export const EveryKindInvalid: Story = {
  render: () => <EveryKind invalid />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByLabelText("Identity strength")).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByRole("switch", { name: /High detail/ })).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByRole("radiogroup", { name: "Face method" })).toHaveAttribute("aria-invalid", "true");
    await expect(c.getAllByText("Bad value")).toHaveLength(4);
    await expect(c.getByLabelText("Identity strength")).toHaveAccessibleDescription("Only used by InstantID. Bad value");
    await expect(c.getByRole("radiogroup", { name: "Face method" })).toHaveAccessibleDescription("Pick how the face is locked. Bad value");
    await expect(c.getByRole("switch", { name: /High detail/ })).toHaveAccessibleDescription(/Bad value/);
  },
};
