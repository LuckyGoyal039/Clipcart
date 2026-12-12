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

/** A failed calibration gate the owner accepted as provisional: the page says so, with the interval widths. */
const provisionalRun = () =>
  storyRun((s) => {
    const th = s.threshold as Record<string, unknown>;
    th.arcface = 0.4885;
    th.arcfaceCi95 = [0.4295, 0.5293];
    th.sfaceCi95 = [0.5673, 0.6547];
    th.tauCiWidth = { arcface: 0.0998, sface: 0.0874 };
    th.calibrationStatus = "provisional";
    th.calibrationOverride = {
      reason: "Synthetic SDXL faces have heavy-tailed impostor similarity; CI width did not shrink from 30 to 42 identities (0.100 both).",
      date: "2026-12-09",
      approvedBy: "owner",
    };
    s.flags = [...s.flags, "provisional_calibration"];
  });

export const ProvisionalCalibration: Story = {
  render: () => (
    <Frame>
      <div className="space-y-6">
        <LeaderboardOverview run={provisionalRun()} />
        <Methodology run={provisionalRun()} />
      </div>
    </Frame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const note = c.getByTestId("notice-provisional-calibration");
    await expect(note).toHaveTextContent("Provisional threshold");
    await expect(note).toHaveTextContent("ArcFace 0.100, SFace 0.087; the gate allows 0.080");
    await expect(c.getByText("Threshold τ, provisional")).toBeInTheDocument();
    await expect(c.getByTestId("method-threshold")).toHaveTextContent("Failed, accepted as provisional by the owner on 2026-12-09");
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
    await expect(c.getByText(/^The full comparison is not on this site yet/)).toBeInTheDocument();
    await expect(c.getByRole("link", { name: "See the system design" })).toHaveAttribute("href", "/how-it-works");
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
