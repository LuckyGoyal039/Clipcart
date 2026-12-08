import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, fireEvent, fn, userEvent, within } from "storybook/test";
import { Button } from "../button/button";
import { Stack } from "../_story/helpers";
import { Slider } from "./slider";

const meta = {
  title: "Inputs/Slider",
  component: Slider,
  args: { label: "Identity strength", id: "identity", value: 0.8, min: 0, max: 1.5, step: 0.05, format: (v: number) => v.toFixed(2), onValueChange: fn() },
} satisfies Meta<typeof Slider>;
export default meta;
type Story = StoryObj<typeof meta>;

function Controlled(props: Parameters<typeof Slider>[0]) {
  const [v, setV] = useState(props.value);
  return <Slider {...props} value={v} onValueChange={(x) => (setV(x), props.onValueChange(x))} />;
}

export const Playground: Story = { render: (args) => <Controlled {...args} /> };

export const States: Story = {
  render: (args) => (
    <Stack>
      <Controlled {...args} id="s-min" label="At min" value={0} />
      <Controlled {...args} id="s-max" label="At max" value={1.5} />
      <Controlled {...args} id="s-hint" label="With hint" hint="Only used by InstantID." />
      <Controlled {...args} id="s-dis" label="Disabled" disabled hint="Only used by InstantID." />
      <Controlled {...args} id="s-err" label="With error" error="Must be at most 1.2 for this method." />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByLabelText("Disabled")).toBeDisabled();
    // Regression: the hint of a disabled slider keeps full contrast (axe checks the ratio); only the label row and track dim.
    await expect(getComputedStyle(c.getByText("Only used by InstantID.", { selector: "#s-dis-hint" })).opacity).toBe("1");
    await expect(c.getByLabelText("With error")).toHaveAttribute("aria-invalid", "true");
    await expect(c.getByLabelText("With error")).toHaveAccessibleDescription("Must be at most 1.2 for this method.");
    await expect(c.getByLabelText("With hint")).toHaveAccessibleDescription("Only used by InstantID.");
    await expect(c.getByLabelText("At max").style.getPropertyValue("--fill")).toBe("100%");
  },
};

/** The `#identity` contract: a native range with inputValue / toHaveValue / toBeDisabled. */
function IdentityContract() {
  const [v, setV] = useState(0.8);
  const [off, setOff] = useState(false);
  return (
    <Stack>
      <Slider label="Identity strength" id="identity" value={v} min={0} max={1.5} step={0.05} onValueChange={setV} format={(x) => x.toFixed(2)} disabled={off} />
      <Button variant="secondary" onClick={() => setOff((o) => !o)} testId="toggle">
        {off ? "Enable" : "Disable"}
      </Button>
    </Stack>
  );
}

export const Keyboard: Story = {
  render: () => <IdentityContract />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const slider = canvasElement.querySelector<HTMLInputElement>("#identity")!;
    await expect(slider.type).toBe("range");
    await expect(slider).toHaveValue("0.8");
    await expect(slider).toHaveAttribute("aria-valuetext", "0.80");
    await userEvent.tab();
    await expect(slider).toHaveFocus();
    // Arrow keys on a range are the browser's own; user-event cannot press them, so fire the change it makes.
    fireEvent.change(slider, { target: { value: "0.85" } });
    await expect(slider).toHaveValue("0.85");
    await expect(c.getByText("0.85")).toBeInTheDocument();
    await userEvent.click(c.getByTestId("toggle"));
    await expect(slider).toBeDisabled();
    await expect(slider).toHaveValue("0.85");
    await userEvent.click(c.getByTestId("toggle"));
    await expect(slider).toBeEnabled();
  },
};
