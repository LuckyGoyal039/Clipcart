import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, within } from "storybook/test";
import { LeaderboardEmpty } from "./leaderboard-empty";
import { LeaderboardOverview } from "./leaderboard-overview";
import { LeaderboardView } from "./leaderboard-view";
import { Methodology } from "./methodology";
import { PublicHeader } from "./public-header";
import { RunMeta } from "./run-meta";
import { storyRun } from "./story-data";

const meta = { title: "Leaderboard/Page", component: LeaderboardView, args: { run: storyRun() }, parameters: { layout: "fullscreen" } } satisfies Meta<typeof LeaderboardView>;
export default meta;
type Story = StoryObj<typeof meta>;

const Frame = ({ children }: { children: React.ReactNode }) => <div className="mx-auto max-w-7xl px-page-x py-8">{children}</div>;

export const FullRun: Story = {
  render: (args) => (
    <>
      <PublicHeader pathname="/leaderboard" />
      <Frame>
        <LeaderboardView {...args} />
      </Frame>
    </>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("headline")).toHaveTextContent("InstantID is ahead on identity pass rate");
    await expect(c.getByRole("heading", { level: 2, name: "Methods" })).toBeInTheDocument();
    await expect(c.getByTestId("notice-few-subjects")).toHaveTextContent("Only 4 subjects");
    await expect(c.getByTestId("run-git-commit")).toHaveTextContent("3f9c2a1");
    await expect(c.getByTestId("public-nav-leaderboard")).toHaveAttribute("aria-current", "page");
  },
};

export const Warnings: Story = {
  render: () => (
    <Frame>
      <LeaderboardOverview
        run={storyRun((s) => {
          s.threshold.warning = true;
          s.threshold.provisional = true;
          s.rankingFlipsWithoutCopies = true;
          s.subjectCount = 2;
        })}
      />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    for (const id of ["too-few-subjects", "threshold-lenient", "provisional-threshold", "copies-instantid", "ranking-flips"]) {
      await expect(c.getByTestId(`notice-${id}`)).toBeInTheDocument();
    }
  },
};

export const Empty: Story = {
  render: () => (
    <Frame>
      <LeaderboardEmpty />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole("heading", { name: "No published run yet" })).toBeInTheDocument();
    await expect(c.getByText(/^First results coming soon/)).toBeInTheDocument();
    await expect(c.getByRole("heading", { name: "What will be measured" })).toBeInTheDocument();
    await expect(c.getByText("Identity pass rate")).toBeInTheDocument();
  },
};

export const MethodologyWithoutRun: Story = {
  render: () => (
    <Frame>
      <Methodology run={null} />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByTestId("method-threshold")).toHaveTextContent("τ with its 95% interval");
    await expect(within(canvasElement).queryByTestId("method-metrics")).toBeNull();
  },
};

export const RunDetails: Story = {
  render: (args) => (
    <Frame>
      <RunMeta run={args.run} />
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId("run-prompt-set")).toHaveTextContent("v1");
    await expect(c.getByTestId("run-meta")).toHaveTextContent("Local GPU (RTX 4050 Laptop), not billed");
  },
};
