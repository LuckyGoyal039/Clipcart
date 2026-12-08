import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { ArrowRight, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { isDark, LONG, Row, Stack } from "../_story/helpers";
import { Button, buttonVariants } from "./button";

// cva keeps its config private, so the variant keys are listed here; the type check below keeps them in sync.
const VARIANTS = ["primary", "secondary", "outline", "ghost", "danger"] as const;
const SIZES = ["sm", "md", "lg"] as const;
type V = NonNullable<Parameters<typeof buttonVariants>[0]>;
const _sync: [V["variant"], V["size"]][] = VARIANTS.map((v) => [v, SIZES[0]]);
void _sync;

const meta = {
  title: "Actions/Button",
  component: Button,
  args: { children: "Generate", onClick: fn() },
  argTypes: {
    variant: { control: "inline-radio", options: VARIANTS },
    size: { control: "inline-radio", options: SIZES },
  },
} satisfies Meta<typeof Button>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { leadingIcon: Sparkles, testId: "generate-button" } };

export const Matrix: Story = {
  render: (args) => (
    <Stack>
      {VARIANTS.map((v) => (
        <Row key={v} label={v}>
          {SIZES.map((s) => (
            <Button key={s} {...args} variant={v} size={s}>
              {v} {s}
            </Button>
          ))}
        </Row>
      ))}
    </Stack>
  ),
};

export const States: Story = {
  render: (args) => (
    <Stack>
      <Row label="disabled">
        <Button {...args} disabled>
          Disabled
        </Button>
      </Row>
      <Row label="loading">
        <Button {...args} loading testId="loading-button">
          Generate 4 images
        </Button>
      </Row>
      <Row label="icons">
        <Button {...args} leadingIcon={Trash2} variant="danger">
          Delete
        </Button>
        <Button {...args} trailingIcon={ArrowRight} variant="secondary">
          Continue
        </Button>
      </Row>
      <Row label="long text">
        <div className="w-64">
          <Button {...args} fullWidth className="whitespace-normal break-all h-auto py-2">
            {LONG}
          </Button>
        </div>
      </Row>
    </Stack>
  ),
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    const loading = c.getByTestId("loading-button");
    // Busy, not disabled: aria-disabled keeps it focusable (Playwright's toBeDisabled() honours it).
    await expect(loading).toHaveAttribute("aria-disabled", "true");
    await expect(loading).toHaveAttribute("aria-busy", "true");
    await userEvent.click(loading, { pointerEventsCheck: 0 });
    await expect(args.onClick).not.toHaveBeenCalled();
    await expect(c.getByRole("button", { name: "Disabled" })).toBeDisabled();
  },
};

export const Keyboard: Story = {
  args: { children: "Press me" },
  play: async ({ canvasElement, args }) => {
    const button = within(canvasElement).getByRole("button", { name: "Press me" });
    await expect(button).toHaveAttribute("type", "button");
    await userEvent.tab();
    await expect(button).toHaveFocus();
    // The focus ring is a 2px outline, so it survives forced-colours mode.
    await expect(getComputedStyle(button).outlineStyle).toBe("solid");
    await expect(getComputedStyle(button).outlineWidth).toBe("2px");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(args.onClick).toHaveBeenCalledTimes(2);
  },
};

/** Smoke check that the token CSS and the toolbar theme both reach the component. */
export const ThemeColour: Story = {
  args: { children: "Accent", testId: "accent-button" },
  play: async ({ canvasElement }) => {
    const button = within(canvasElement).getByTestId("accent-button");
    const bg = getComputedStyle(button).backgroundColor;
    await expect(bg).toBe(isDark() ? "rgb(255, 106, 61)" : "rgb(187, 63, 13)");
  },
};

function SaveButton({ onSave }: { onSave: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      testId="save"
      loading={busy}
      onClick={() => {
        onSave();
        setBusy(true);
        setTimeout(() => setBusy(false), 150);
      }}
    >
      Save
    </Button>
  );
}

/** Regression: a loading button keeps keyboard focus (no native disabled, which blurs it) and ignores presses. */
export const LoadingKeepsFocus: Story = {
  args: { onClick: fn() },
  render: (args) => <SaveButton onSave={() => args.onClick?.({} as never)} />,
  play: async ({ canvasElement, args }) => {
    const b = within(canvasElement).getByTestId("save");
    b.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(b).toHaveAttribute("aria-busy", "true"));
    await expect(b).toHaveAttribute("aria-disabled", "true");
    await expect(b).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(args.onClick).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(b).not.toHaveAttribute("aria-busy"));
    await expect(b).toHaveFocus();
  },
};
