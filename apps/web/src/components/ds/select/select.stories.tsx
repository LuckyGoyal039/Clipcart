import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Field } from "../field/field";
import { Row, Stack } from "../_story/helpers";
import { Select } from "./select";

const SIZES = [512, 768, 1024, 1280].map((n) => ({ value: n, label: `${n}px` }));

const meta = {
  title: "Inputs/Select",
  component: Select,
  args: { options: SIZES, defaultValue: 1024, "aria-label": "Width" },
} satisfies Meta<typeof Select>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Matrix: Story = {
  render: () => (
    <Stack>
      {(["sm", "md", "lg"] as const).map((s) => (
        <Select key={s} size={s} options={SIZES} aria-label={`Size ${s}`} defaultValue={768} />
      ))}
    </Stack>
  ),
};

export const States: Story = {
  render: () => (
    <Stack>
      <Field label="Placeholder">
        <Select options={SIZES} placeholder="Pick a width" defaultValue="" />
      </Field>
      <Field label="Disabled">
        <Select options={SIZES} disabled defaultValue={512} />
      </Field>
      <Field label="Invalid" error="Width and height must multiply to at most 1.5 MP.">
        <Select options={SIZES} defaultValue={1280} />
      </Field>
      <Field label="Disabled option">
        <Select options={SIZES.map((o) => ({ ...o, disabled: o.value === 1280 }))} defaultValue={512} />
      </Field>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByLabelText("Disabled")).toBeDisabled();
    await expect(c.getByLabelText("Invalid")).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByLabelText("Invalid").className).toMatch(/border-bad/);
  },
};

/** The Width/Height contract: getByLabel("Width") is a real <select> and selectOption works. */
function Dimensions() {
  const [w, setW] = useState(1024);
  const [h, setH] = useState(1024);
  return (
    <Row>
      <Field label="Width" className="w-40">
        <Select options={SIZES} value={w} onChange={(e) => setW(Number(e.target.value))} />
      </Field>
      <Field label="Height" className="w-40">
        <Select options={SIZES} value={h} onChange={(e) => setH(Number(e.target.value))} />
      </Field>
      <output data-testid="dims">
        {w}×{h}
      </output>
    </Row>
  );
}

export const Keyboard: Story = {
  render: () => <Dimensions />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const width = c.getByLabelText("Width");
    await expect(width.tagName).toBe("SELECT");
    await expect(c.getByLabelText("Height").tagName).toBe("SELECT");
    await userEvent.selectOptions(width, "768");
    await expect(width).toHaveValue("768");
    await expect(c.getByTestId("dims")).toHaveTextContent("768×1024");
    // Tab order: Width, then Height.
    width.focus();
    await userEvent.tab();
    await expect(c.getByLabelText("Height")).toHaveFocus();
  },
};
