"use client";
import { cn } from "@/components/ds/_internal/cn";
import { SegmentedControl } from "@/components/ds/segmented-control/segmented-control";
import type { StoryJoin } from "@/lib/story-schemas";

export const JOIN_LABEL: Record<StoryJoin, string> = { cut: "Cut", dissolve: "Dissolve", continue: "Continue" };
export const JOIN_HINT: Record<StoryJoin, string> = {
  cut: "A hard cut to the next scene.",
  dissolve: "A half-second blend into the next scene.",
  continue: "The next clip starts where this one ends (one take).",
};

export type SeamPickerProps = {
  /** The scene after the seam (1-based): names the group. */
  scene: number;
  value: StoryJoin;
  onValueChange: (v: StoryJoin) => void;
  /** Both scenes are in one sequence (Continue only works inside one). */
  sameSequence: boolean;
  /** The live video engine can end a clip on a given image (Continue needs it). */
  endFrame: boolean;
  className?: string;
};

/**
 * The join between two storyboard scenes: Cut, Dissolve or Continue. Continue is off across sequences (a new place
 * cannot continue the old shot) and when the engine cannot take an end frame; the title says why.
 */
export function SeamPicker({ scene, value, onValueChange, sameSequence, endFrame, className }: SeamPickerProps) {
  const continueWhyNot = !sameSequence ? "Continue only works inside one sequence." : !endFrame ? "The video engine cannot continue a shot right now." : null;
  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)} data-testid="story-seam" data-value={value}>
      <span aria-hidden className="h-px w-6 bg-line-strong" />
      <SegmentedControl
        label={`Join into scene ${scene}`}
        options={(["cut", "dissolve", "continue"] as const).map((j) => ({
          value: j,
          label: JOIN_LABEL[j],
          title: j === "continue" && continueWhyNot ? continueWhyNot : JOIN_HINT[j],
          disabled: j === "continue" && continueWhyNot !== null,
          testId: `story-seam-${j}`,
        }))}
        value={value}
        onValueChange={onValueChange}
        shape="pill"
      />
      <span aria-hidden className="h-px flex-1 bg-line-strong" />
    </div>
  );
}
