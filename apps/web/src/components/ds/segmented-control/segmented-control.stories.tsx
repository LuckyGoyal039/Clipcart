import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Grid2x2, Rows3, Square } from "lucide-react";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import { Button } from "../button/button";
import type { Option } from "../_internal/types";
import { Row, Stack } from "../_story/helpers";
import { SegmentedControl } from "./segmented-control";

const METHODS: Option<string>[] = [
  { value: "instantid", label: "InstantID", title: "locks the face", testId: "method-instantid" },
  { value: "prompt_only", label: "Prompt only", title: "no face lock, a baseline to compare", testId: "method-prompt_only" },
];
const COUNTS: Option<number>[] = [1, 2, 3, 4].map((n) => ({ value: n, label: String(n), testId: `num-images-${n}` }));
const FILTERS: Option<string>[] = [
  { value: "all", label: "All" },
  { value: "succeeded", label: "Done" },
  { value: "running", label: "Running" },
  { value: "queued", label: "Queued" },
  { value: "failed", label: "Failed" },
];

const meta = {
  title: "Actions/SegmentedControl",
  component: SegmentedControl,
  args: { label: "Face method", options: METHODS, value: "instantid", onValueChange: fn() },
} satisfies Meta<typeof SegmentedControl<string>>;
export default meta;
type Story = StoryObj<typeof meta>;

function Controlled<V extends string | number>(props: Omit<Parameters<typeof SegmentedControl<V>>[0], "onValueChange"> & { onValueChange?: (v: V) => void }) {
  const [value, setValue] = useState<V | undefined>(props.value);
  return (
    <SegmentedControl<V>
      {...(props as Parameters<typeof SegmentedControl<V>>[0])}
      value={value}
      onValueChange={(v) => {
        setValue(v);
        props.onValueChange?.(v);
      }}
    />
  );
}

export const Playground: Story = { render: (args) => <Controlled {...args} /> };

export const Matrix: Story = {
  render: () => (
    <Stack>
      <Row label="chips sm">
        <Controlled label="Images sm" options={COUNTS} value={2} />
      </Row>
      <Row label="chips md">
        <Controlled label="Images md" options={COUNTS} value={2} size="md" />
      </Row>
      <Row label="pill">
        <Controlled label="Filter pill" mode="pressed" options={FILTERS} value="all" shape="pill" />
      </Row>
      <Row label="track">
        <Controlled
          label="View"
          variant="track"
          options={[
            { value: "grid", label: "Grid", icon: Grid2x2 },
            { value: "list", label: "List", icon: Rows3 },
            { value: "single", label: "Single", icon: Square },
          ]}
          value="grid"
        />
      </Row>
    </Stack>
  ),
};

export const States: Story = {
  render: () => (
    <Stack>
      <Row label="no value">
        <Controlled label="Size" options={[{ value: "sq", label: "Square" }, { value: "pt", label: "Portrait" }, { value: "ls", label: "Landscape" }]} value={undefined} />
      </Row>
      <Row label="disabled opt">
        <Controlled label="Images with a disabled option" options={COUNTS.map((o) => ({ ...o, testId: undefined, disabled: o.value === 3 }))} value={2} />
      </Row>
      <Row label="long label">
        <div className="w-64">
          <Controlled label="Long" options={[{ value: "a", label: "A very long option label that has to wrap somewhere" }, { value: "b", label: "B" }]} value="a" />
        </div>
      </Row>
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    // value undefined: nothing checked, the first option is the Tab stop.
    const size = c.getByRole("radiogroup", { name: "Size" });
    const radios = within(size).getAllByRole("radio");
    for (const r of radios) await expect(r).toHaveAttribute("aria-checked", "false");
    await expect(radios[0]).toHaveAttribute("tabindex", "0");
    // Disabled options are skipped by the arrows.
    const two = within(c.getByRole("radiogroup", { name: "Images with a disabled option" })).getByRole("radio", { name: "2" });
    two.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(within(c.getByRole("radiogroup", { name: "Images with a disabled option" })).getByRole("radio", { name: "4" })).toHaveAttribute("aria-checked", "true");
  },
};

/** The composer, wired like composer.tsx; the play test replays the e2e keyboard contract. */
function ComposerPickers() {
  const [method, setMethod] = useState("instantid");
  const [count, setCount] = useState(1);
  return (
    <Stack>
      <SegmentedControl label="Face method" options={METHODS} value={method} onValueChange={setMethod} testId="method-picker" />
      <SegmentedControl label="Images" options={COUNTS} value={count} onValueChange={setCount} testId="image-count-picker" />
      <Button testId="generate-button">Generate{count > 1 ? ` ${count}` : ""}</Button>
    </Stack>
  );
}

export const Keyboard: Story = {
  render: () => <ComposerPickers />,
  play: async ({ canvasElement, step }) => {
    const c = within(canvasElement);
    const id = (t: string) => c.getByTestId(t);
    const methods = within(c.getByRole("radiogroup", { name: "Face method" })).getAllByRole("radio");
    const counts = within(c.getByRole("radiogroup", { name: "Images" })).getAllByRole("radio");

    await step("options-ui.spec: one Tab stop per group, arrows select and wrap", async () => {
      await expect(methods[0]).toHaveAttribute("tabindex", "0");
      await expect(methods[1]).toHaveAttribute("tabindex", "-1");
      await expect(counts[0]).toHaveAttribute("tabindex", "0");
      for (const i of [1, 2, 3]) await expect(counts[i]).toHaveAttribute("tabindex", "-1");
      methods[0].focus();
      await userEvent.keyboard("{ArrowRight}");
      await expect(id("method-prompt_only")).toHaveAttribute("aria-checked", "true");
      await expect(id("method-prompt_only")).toHaveFocus();
      await expect(id("method-prompt_only")).toHaveAttribute("tabindex", "0");
      await expect(id("method-instantid")).toHaveAttribute("tabindex", "-1");
      await userEvent.keyboard("{ArrowRight}");
      await expect(id("method-instantid")).toHaveAttribute("aria-checked", "true");
      await expect(id("method-instantid")).toHaveFocus();
      await userEvent.keyboard("{ArrowLeft}");
      await expect(id("method-prompt_only")).toHaveFocus();
    });

    await step("options-ui.spec: Tab to the next group, End/Home/ArrowDown/ArrowUp, Shift+Tab back", async () => {
      await userEvent.tab();
      await expect(id("num-images-1")).toHaveFocus();
      await userEvent.keyboard("{End}");
      await expect(id("num-images-4")).toHaveAttribute("aria-checked", "true");
      await expect(id("num-images-4")).toHaveFocus();
      await userEvent.keyboard("{ArrowDown}");
      await expect(id("num-images-1")).toHaveAttribute("aria-checked", "true");
      await userEvent.keyboard("{ArrowUp}");
      await expect(id("num-images-4")).toHaveFocus();
      await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}");
      await expect(id("num-images-3")).toHaveAttribute("aria-checked", "true");
      await expect(id("generate-button")).toHaveTextContent("Generate 3");
      await userEvent.tab({ shift: true });
      await expect(id("method-prompt_only")).toHaveFocus();
    });

    await step("ui-composer.spec: Space and Enter select", async () => {
      id("method-prompt_only").focus();
      await userEvent.keyboard("{ArrowRight}");
      await expect(id("method-instantid")).toHaveFocus();
      await userEvent.keyboard("{ArrowRight}");
      await userEvent.keyboard(" ");
      await expect(id("method-prompt_only")).toHaveAttribute("aria-checked", "true");
      await expect(id("method-instantid")).toHaveAttribute("aria-checked", "false");
      id("num-images-4").focus();
      await userEvent.keyboard("{Enter}");
      await expect(id("num-images-4")).toHaveAttribute("aria-checked", "true");
      await expect(id("generate-button")).toHaveTextContent("Generate 4");
      id("num-images-2").focus();
      await userEvent.keyboard(" ");
      await expect(id("generate-button")).toHaveTextContent("Generate 2");
      id("num-images-1").focus();
      await userEvent.keyboard("{Enter}");
      await expect(id("generate-button")).toHaveTextContent(/^\s*Generate\s*$/);
    });

    await step("clicking the checked option keeps it checked", async () => {
      await userEvent.click(id("num-images-1"));
      await userEvent.click(id("num-images-1"));
      await expect(id("num-images-1")).toHaveAttribute("aria-checked", "true");
    });
  },
};

/** Gallery filters: pressed-mode toggle buttons, found by role "button" and the exact name. */
export const PressedFilters: Story = {
  render: () => <Controlled label="Filter by status" mode="pressed" shape="pill" options={FILTERS} value="all" />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("group", { name: "Filter by status" })).toBeInTheDocument();
    const running = c.getByRole("button", { name: "Running" });
    await expect(running).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(running);
    await expect(running).toHaveAttribute("aria-pressed", "true");
    await expect(c.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(c.getByRole("button", { name: "Done" }));
    await expect(c.getByRole("button", { name: "Done" })).toHaveAttribute("aria-pressed", "true");
    // Every filter is its own Tab stop.
    c.getByRole("button", { name: "All" }).focus();
    await userEvent.tab();
    await expect(c.getByRole("button", { name: "Done" })).toHaveFocus();
    await expect(c.queryAllByRole("radio")).toHaveLength(0);
  },
};
