/** What the bench measures, in plain words. Shown in the empty state and the methodology section. */
export type MetricInfo = { id: string; name: string; what: string };

export const MEASURED: MetricInfo[] = [
  {
    id: "identity-pass",
    name: "Identity pass rate",
    what: "Share of all images whose face matches held-out photos of the same person above a calibrated threshold. No face, or a failed image, counts as a fail.",
  },
  {
    id: "arcface",
    name: "ArcFace mean",
    what: "Average face similarity (insightface w600k_r50) to the held-out photos, over images where a face was found.",
  },
  {
    id: "sface",
    name: "SFace mean",
    what: "A second, independent face-recognition model (OpenCV Zoo SFace), so one model's quirks cannot decide the result.",
  },
  {
    id: "face-detect",
    name: "Face-detect rate",
    what: "How often a face is found in the output at all.",
  },
  {
    id: "clip",
    name: "CLIP score",
    what: "How well the image follows the scene in the prompt (CLIP ViT-B/32, scored on the scene text only).",
  },
  {
    id: "pose-copy",
    name: "Pose-copy rate",
    what: "How often the face lands on the reference photo's keypoints with the same head angles. Copying the pose can inflate identity scores, so it is flagged.",
  },
  {
    id: "diversity",
    name: "Diversity",
    what: "How different the images for the same prompt look across seeds (1 − mean CLIP image similarity).",
  },
  {
    id: "speed-cost",
    name: "Seconds and dollars per image",
    what: "Median generation time (warm-up excluded) and cost. Runs on the owner's laptop GPU are not billed.",
  },
];
