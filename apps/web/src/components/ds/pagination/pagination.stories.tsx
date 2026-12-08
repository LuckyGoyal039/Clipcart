import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Stack } from "../_story/helpers";
import { LoadMore, Pagination } from "./pagination";

const meta = { title: "Data/Pagination", component: Pagination, args: { page: 5, pageCount: 12, onPageChange: () => {} } } satisfies Meta<typeof Pagination>;
export default meta;
type Story = StoryObj<typeof meta>;

function Controlled({ count }: { count: number }) {
  const [p, setP] = useState(1);
  return <Pagination page={p} pageCount={count} onPageChange={setP} />;
}

export const Playground: Story = {};

export const Keyboard: Story = {
  render: () => <Controlled count={10} />,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("navigation", { name: "Pagination" })).toBeInTheDocument();
    await expect(c.getByRole("button", { name: "Previous page" })).toBeDisabled();
    await expect(c.getByRole("button", { name: "Page 1" })).toHaveAttribute("aria-current", "page");
    await userEvent.click(c.getByRole("button", { name: "Next page" }));
    await expect(c.getByRole("button", { name: "Page 2" })).toHaveAttribute("aria-current", "page");
    c.getByRole("button", { name: "Page 10" }).focus();
    await userEvent.keyboard("{Enter}");
    await expect(c.getByRole("button", { name: "Next page" })).toBeDisabled();
  },
};

function LoadMoreDemo() {
  const [n, setN] = useState(24);
  const [loading, setLoading] = useState(false);
  return (
    <LoadMore
      shown={n}
      total={60}
      noun="generations"
      hasMore={n < 60}
      loading={loading}
      onLoadMore={() => {
        setLoading(true);
        setTimeout(() => {
          setN((x) => Math.min(60, x + 24));
          setLoading(false);
        }, 50);
      }}
      testId="load-more"
    />
  );
}

export const LoadMoreButton: Story = {
  render: () => (
    <Stack>
      <LoadMoreDemo />
      <Pagination page={1} pageCount={1} onPageChange={() => {}} testId="single" />
    </Stack>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.queryByTestId("single")).toBeNull();
    const more = c.getByRole("button", { name: "Load more" });
    more.focus();
    await userEvent.keyboard("{Enter}");
    await expect(await c.findByText("Showing 48 of 60 generations")).toBeInTheDocument();
    // Regression: loading must not drop keyboard focus to <body>.
    await expect(c.getByRole("button", { name: "Load more" })).toHaveFocus();
    await userEvent.click(c.getByRole("button", { name: "Load more" }));
    await expect(await c.findByText("Showing 60 of 60 generations")).toBeInTheDocument();
    await expect(c.queryByRole("button", { name: "Load more" })).toBeNull();
  },
};
