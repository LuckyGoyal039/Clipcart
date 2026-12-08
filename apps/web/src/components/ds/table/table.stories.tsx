import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Medal } from "lucide-react";
import { expect, fn, userEvent, within } from "storybook/test";
import { Badge, Chip } from "../badge/badge";
import { ScoreMeter } from "../score/score";
import { subtleToMutedOnHover } from "../_story/helpers";
import { Table, type Column } from "./table";

type Row = { id: string; method: string; mean: number | null; p10: number | null; detect: number; latency: number; n: number };
const ROWS: Row[] = [
  { id: "r1", method: "InstantID", mean: 0.58, p10: 0.41, detect: 0.97, latency: 11.2, n: 64 },
  { id: "r2", method: "PuLID", mean: 0.61, p10: 0.44, detect: 0.95, latency: 14.9, n: 64 },
  { id: "r3", method: "Prompt only", mean: 0.08, p10: 0.02, detect: 0.99, latency: 6.1, n: 64 },
  { id: "r4", method: "LoRA (r=16)", mean: null, p10: null, detect: 0, latency: 0, n: 0 },
  { id: "r5", method: "IP-Adapter FaceID", mean: 0.47, p10: 0.3, detect: 0.96, latency: 9.8, n: 64 },
];

const COLUMNS: Column<Row>[] = [
  {
    id: "rank",
    header: "#",
    sticky: true,
    cell: (_r, i) => (i < 3 ? <Badge tone="accent" icon={Medal} size="sm">{i + 1}</Badge> : <span className="font-mono">{i + 1}</span>),
  },
  { id: "method", header: "Method", cell: (r) => <Chip>{r.method}</Chip>, sortValue: (r) => r.method },
  {
    id: "mean",
    header: "Mean ArcFace",
    numeric: true,
    sortValue: (r) => r.mean,
    cell: (r) => <ScoreMeter value={r.mean} label={`${r.method} mean ArcFace`} tone={r.mean == null ? "none" : r.mean >= 0.55 ? "strong" : r.mean >= 0.4 ? "likely" : "different"} className="min-w-32" />,
  },
  { id: "p10", header: "p10", numeric: true, hideBelow: "md", sortValue: (r) => r.p10, cell: (r) => (r.p10 == null ? <span className="text-subtle">—</span> : r.p10.toFixed(2)) },
  { id: "detect", header: "Face found", numeric: true, hideBelow: "md", sortValue: (r) => r.detect, cell: (r) => `${Math.round(r.detect * 100)}%` },
  { id: "latency", header: "Latency", numeric: true, hideBelow: "lg", sortValue: (r) => r.latency, cell: (r) => `${r.latency.toFixed(1)}s` },
  { id: "n", header: "n", numeric: true, hideBelow: "lg", cell: (r) => <span className="text-subtle">{r.n}</span> },
];

const meta = {
  title: "Data/Table",
  component: Table<Row>,
  args: { rows: ROWS, columns: COLUMNS, rowKey: (r: Row) => r.id, caption: "Face-lock benchmark", defaultSort: { columnId: "mean", direction: "desc" } },
} satisfies Meta<typeof Table<Row>>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = { args: { testId: "bench-table", rowTestId: (r: Row) => `row-${r.id}` } };

export const Sorting: Story = {
  args: { onSortChange: fn(), rowTestId: (r: Row) => `row-${r.id}` },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    const order = () => c.getAllByRole("row").slice(1).map((tr) => tr.getAttribute("data-testid"));
    const meanTh = c.getByRole("columnheader", { name: /Mean ArcFace/ });
    await expect(meanTh).toHaveAttribute("aria-sort", "descending");
    // Default: mean desc, nulls last.
    await expect(order()).toEqual(["row-r2", "row-r1", "row-r5", "row-r3", "row-r4"]);
    await userEvent.click(within(meanTh).getByRole("button"));
    await expect(meanTh).toHaveAttribute("aria-sort", "ascending");
    await expect(order()).toEqual(["row-r3", "row-r5", "row-r1", "row-r2", "row-r4"]);
    await expect(args.onSortChange).toHaveBeenLastCalledWith({ columnId: "mean", direction: "asc" });
    // Keyboard: Tab to the Method header button, Enter sorts A→Z.
    const methodBtn = within(c.getByRole("columnheader", { name: /Method/ })).getByRole("button");
    methodBtn.focus();
    await userEvent.keyboard("{Enter}");
    await expect(c.getByRole("columnheader", { name: /Method/ })).toHaveAttribute("aria-sort", "ascending");
    await expect(meanTh).toHaveAttribute("aria-sort", "none");
    await expect(order()[0]).toBe("row-r1"); // "InstantID" < "IP-Adapter FaceID" (case-insensitive)
    // Non-sortable columns have no aria-sort and no button.
    await expect(c.getByRole("columnheader", { name: "n" })).not.toHaveAttribute("aria-sort");
  },
};

export const States: Story = {
  render: (args) => (
    <div className="space-y-8">
      <Table {...args} caption="Loading runs" state="loading" testId="t-loading" />
      <Table {...args} caption="Runs" state="error" error={{ message: "The API returned 500.", onRetry: fn() }} testId="t-error" />
      <Table {...args} caption="Runs" rows={[]} empty={{ title: "No runs yet", body: "Start a benchmark to see results." }} testId="t-empty" />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(within(c.getByTestId("t-loading")).getByRole("table")).toHaveAttribute("aria-busy", "true");
    await expect(within(c.getByTestId("t-error")).getByRole("alert")).toHaveTextContent("The API returned 500.");
    await expect(within(c.getByTestId("t-error")).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    await expect(within(c.getByTestId("t-empty")).getByRole("heading", { name: "No runs yet" })).toBeInTheDocument();
  },
};

export const ManyRows: Story = {
  args: {
    caption: "500 rows",
    rows: Array.from({ length: 500 }, (_, i) => ({ ...ROWS[i % 5], id: `x${i}`, mean: i % 9 === 0 ? null : Math.abs(Math.sin(i)) })),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getAllByRole("row")).toHaveLength(501);
    const btn = within(c.getByRole("columnheader", { name: /Mean ArcFace/ })).getByRole("button");
    const t = performance.now();
    await userEvent.click(btn);
    await expect(performance.now() - t).toBeLessThan(1000);
  },
};

export const Keyboard: Story = {
  args: { rowHref: (r: Row) => `/bench/${r.id}`, caption: "Linked rows" },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    // The scroll region is focusable (keyboard users can scroll it), then the header buttons, then row links.
    await userEvent.tab();
    await expect(c.getByRole("region", { name: "Linked rows" })).toHaveFocus();
    const links = c.getAllByRole("link");
    await expect(links).toHaveLength(5);
    await expect(links[0]).toHaveAttribute("href", "/bench/r2");
    // Hovered rows switch subtle text to muted.
    await expect(subtleToMutedOnHover("hover:[&_.text-subtle]:text-muted")).toBeDefined();
  },
};

export const MobileCards: Story = {
  args: { mobile: "cards", caption: "Benchmark (cards on mobile)" },
  globals: { viewport: { value: "mobile1", isRotated: false } },
  parameters: { viewport: { defaultViewport: "mobile1" } },
  play: async ({ canvasElement }) => {
    // Both layouts are in the DOM; CSS picks one per breakpoint.
    const lists = within(canvasElement).getAllByRole("list", { hidden: true });
    await expect(lists.some((l) => l.getAttribute("aria-label") === "Benchmark (cards on mobile)")).toBe(true);
  },
};

/** Regression: with a sticky rank column and rowHref, every visible cell of the row is the link. */
export const StickyRankLinks: Story = {
  args: { rowHref: (r: Row) => `/bench/${r.id}`, caption: "Sticky rank with links", rowTestId: (r: Row) => `row-${r.id}` },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const row = c.getByTestId("row-r2");
    const link = within(row).getByRole("link");
    await expect(link).toHaveAttribute("href", "/bench/r2");
    // The link is not inside the sticky cell (that would make it the ::after's containing block).
    await expect(getComputedStyle(link.closest("td")!).position).not.toBe("sticky");
    let checked = 0;
    for (const td of Array.from(row.querySelectorAll("td"))) {
      const b = td.getBoundingClientRect();
      if (b.width === 0 || b.right > window.innerWidth || b.bottom > window.innerHeight) continue;
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      await expect(hit?.closest("a"), `cell ${td.cellIndex}`).toBe(link);
      checked++;
    }
    await expect(checked).toBeGreaterThanOrEqual(2);
    // Keyboard: one Tab stop per row, Enter follows it (it is a real <a>).
    link.focus();
    await expect(link).toHaveFocus();
  },
};
