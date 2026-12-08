import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Search } from "lucide-react";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Field } from "../field/field";
import { LONG, Stack } from "../_story/helpers";
import { Input } from "./input";

const meta = {
  title: "Inputs/Input",
  component: Input,
  args: { placeholder: "Leave empty for random", "aria-label": "Seed" },
} satisfies Meta<typeof Input>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      {(["sm", "md", "lg"] as const).map((s) => (
        <Input key={s} size={s} aria-label={`Size ${s}`} placeholder={`size ${s}`} />
      ))}
      <Input aria-label="Search" leadingIcon={Search} placeholder="Search characters" />
      <Input aria-label="Width in px" trailing={<span className="text-caption text-muted">px</span>} defaultValue="1024" />
    </Stack>
  ),
};

export const States: Story = {
  render: () => (
    <Stack>
      <Field label="Disabled">
        <Input disabled defaultValue="Can't touch this" />
      </Field>
      <Field label="Invalid via Field" error="Seed must be at most 4294967295.">
        <Input defaultValue="99999999999" testId="field-invalid" />
      </Field>
      <Field label="Long value">
        <Input defaultValue={LONG} />
      </Field>
      <Field label="Empty with hint" hint="Same seed + same settings = same image.">
        <Input />
      </Field>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const bad = c.getByTestId("field-invalid");
    await expect(bad).toHaveAttribute("aria-invalid", "true");
    await expect(bad).toHaveAccessibleDescription("Seed must be at most 4294967295.");
    await expect(c.getByLabelText("Empty with hint")).toHaveAccessibleDescription("Same seed + same settings = same image.");
  },
};

/** The `seed-input` contract: `invalid` puts the literal `border-bad` class on the <input>. */
function SeedInput() {
  const [seed, setSeed] = useState("");
  const invalid = seed !== "" && !/^\d+$/.test(seed);
  return (
    <Field label="Seed" id="seed">
      <Input value={seed} onChange={(e) => setSeed(e.target.value)} invalid={invalid} testId="seed-input" inputMode="numeric" />
    </Field>
  );
}

export const Keyboard: Story = {
  render: () => <SeedInput />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const input = c.getByTestId("seed-input");
    await expect(c.getByLabelText("Seed")).toBe(input);
    await expect(input).toHaveAttribute("id", "seed");
    await userEvent.tab();
    await expect(input).toHaveFocus();
    await userEvent.keyboard("12a");
    await expect(input.className).toMatch(/border-bad/);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await userEvent.keyboard("{Backspace}");
    await expect(input.className).not.toMatch(/border-bad/);
    await expect(input).not.toHaveAttribute("aria-invalid");
  },
};

/** Regression: a caller's duration/ease class replaces the component's token class. */
export const ClassNameWins: Story = {
  tags: ["motion"],
  args: { className: "duration-slow ease-exit", testId: "slow-input" },
  play: async ({ canvasElement }) => {
    const input = within(canvasElement).getByTestId("slow-input");
    await expect(input.className).not.toMatch(/\bduration-fast\b/);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    await expect(getComputedStyle(input).transitionDuration.split(",")[0].trim()).toBe(reduced ? "0s" : "0.4s");
  },
};
