import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { MoreHorizontal, Trash2 } from "lucide-react";
import { useState } from "react";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../button/button";
import { DropdownMenu } from "../dropdown-menu/dropdown-menu";
import { Field } from "../field/field";
import { IconButton } from "../icon-button/icon-button";
import { Input } from "../input/input";
import { LONG } from "../_story/helpers";
import { ConfirmDialog } from "./confirm-dialog";
import { Dialog, DialogClose } from "./dialog";

const meta = {
  title: "Overlays/Dialog",
  component: Dialog,
  args: {
    title: "Rename character",
    description: "The new name shows on every card.",
    trigger: <Button>Rename</Button>,
    children: (
      <Field label="Name">
        <Input defaultValue="Ana" />
      </Field>
    ),
    footer: (
      <>
        <DialogClose>
          <Button variant="secondary">Cancel</Button>
        </DialogClose>
        <DialogClose>
          <Button>Save</Button>
        </DialogClose>
      </>
    ),
  },
  parameters: { layout: "centered" },
} satisfies Meta<typeof Dialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Sizes: Story = {
  render: (args) => (
    <div className="flex gap-2">
      {(["sm", "md", "lg"] as const).map((s) => (
        <Dialog key={s} {...args} size={s} title={`Size ${s}`} trigger={<Button variant="outline">{s}</Button>} />
      ))}
      <Dialog {...args} title={LONG} trigger={<Button variant="outline">Long title</Button>}>
        <p className="break-words">{LONG.repeat(10)}</p>
      </Dialog>
      <Dialog {...args} title="Screen-reader-only title" hideTitle trigger={<Button variant="outline">Hidden title</Button>} />
    </div>
  ),
};

export const Keyboard: Story = {
  args: { testId: "rename-dialog" },
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Rename" });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Rename character" });
    await expect(dialog).toHaveAccessibleDescription("The new name shows on every card.");
    await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveFocus());
    // Focus is trapped: Tab cycles inside the dialog.
    for (let i = 0; i < 5; i++) await userEvent.tab();
    await expect(dialog.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};

export const Confirm: Story = {
  args: { onOpenChange: fn() },
  render: (args) => (
    <ConfirmDialog
      title="Delete this generation?"
      description="The 4 images are removed for good."
      confirmLabel="Delete"
      tone="danger"
      onConfirm={() => new Promise((r) => setTimeout(r, 50)).then(() => args.onOpenChange?.(false))}
      trigger={<Button variant="danger" leadingIcon={Trash2}>Delete</Button>}
      testId="confirm"
    />
  ),
  play: async ({ canvasElement, args }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "Delete" });
    await userEvent.click(trigger);
    const dlg = await screen.findByRole("alertdialog", { name: "Delete this generation?" });
    // Focus starts on Cancel, the safe choice.
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "Cancel" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(trigger).toHaveFocus();
    await userEvent.click(trigger);
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(args.onOpenChange).toHaveBeenCalledWith(false);
  },
};

/** A dialog opened from a menu item: focus must come back to the menu trigger. */
function MenuThenDialog() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DropdownMenu
        trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="outline" />}
        items={[{ id: "rename", label: "Rename…", onSelect: () => setOpen(true) }]}
      />
      <Dialog open={open} onOpenChange={setOpen} title="Rename from menu">
        <Field label="New name">
          <Input />
        </Field>
      </Dialog>
    </>
  );
}

export const FromMenu: Story = {
  render: () => <MenuThenDialog />,
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("button", { name: "More actions" });
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("menuitem", { name: "Rename…" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename from menu" });
    await waitFor(() => expect(within(dialog).getByLabelText("New name")).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  },
};
