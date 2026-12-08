import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Clock, Gauge, Images, ScanFace } from "lucide-react";
import { expect, within } from "storybook/test";
import { LONG } from "../_story/helpers";
import { Stat, StatRow } from "./stat";

const meta = { title: "Display/Stat", component: Stat, args: { label: "Mean ArcFace", value: "0.58", hint: "p10 0.41 · p90 0.69", icon: ScanFace } } satisfies Meta<typeof Stat>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Row: Story = {
  render: () => (
    <StatRow>
      <Stat label="Mean ArcFace" value="0.58" icon={ScanFace} delta={{ value: "+0.04", good: true }} testId="stat-arcface" />
      <Stat label="Face detected" value="97%" icon={Gauge} />
      <Stat label="Images" value="1,024" icon={Images} hint="of 50 today" />
      <Stat label="p50 latency" value="11.2s" icon={Clock} delta={{ value: "+1.3s", good: false }} />
      <Stat label="Long" value={LONG} />
    </StatRow>
  ),
  play: async ({ canvasElement }) => {
    const s = within(canvasElement).getByTestId("stat-arcface");
    await expect(within(s).getByRole("term")).toHaveTextContent("Mean ArcFace");
    await expect(within(s).getAllByRole("definition")[0]).toHaveTextContent("0.58");
  },
};
