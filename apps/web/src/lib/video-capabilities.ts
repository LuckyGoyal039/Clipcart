/**
 * What the video engine can do right now (V3), as one pure rule (no server imports: the browser and tests use it).
 *
 * Each video worker publishes its engine's capabilities in its heartbeat (info.videoEngine, written by
 * clipcart_local.worker.heartbeat_info from clipcart_core.video.api VideoCapabilities.to_json). The app takes the
 * INTERSECTION over the fresh local workers that take generate_video, so the UI only offers, and the API only
 * accepts, what every one of them can make. A worker that publishes nothing (a pre-V3 worker) counts as LEGACY: the
 * five motions, no intensity, no end frame. With no such worker online the full placeholder set applies (DEFAULT);
 * the worker itself refuses anything it cannot make (unsupported_setting).
 */
import { z } from "zod";
import { FRESH_S } from "@/lib/worker-status";
import {
  VIDEO_ASPECTS,
  VIDEO_CAMERAS,
  VIDEO_DURATIONS,
  VIDEO_MOTIONS,
  type VideoAspect,
  type VideoCamera,
} from "@/lib/video-schemas";

export type VideoCapabilities = {
  /** The engine label(s) of the workers counted (e.g. "kenburns@2"), or null when none is online. */
  engine: string | null;
  source: "worker" | "default";
  cameras: VideoCamera[];
  intensity: boolean;
  endFrame: boolean;
  durations: number[];
  aspects: VideoAspect[];
};

const known = <T extends string>(list: readonly T[]) => (xs: string[]) => list.filter((x) => xs.includes(x));

/** info.videoEngine as a worker writes it. Unknown camera or aspect names are dropped, oversized lists rejected. */
export const heartbeatVideoEngineSchema = z.object({
  engine: z.string().max(64),
  cameras: z.array(z.string().max(32)).max(64).transform(known(VIDEO_CAMERAS)),
  intensity: z.boolean(),
  endFrame: z.boolean(),
  durations: z.array(z.number().int().min(1).max(60)).max(16),
  aspects: z.array(z.string().max(32)).max(8).transform(known(VIDEO_ASPECTS)),
});

export const DEFAULT_VIDEO_CAPABILITIES: VideoCapabilities = {
  engine: null,
  source: "default",
  cameras: [...VIDEO_CAMERAS],
  intensity: true,
  endFrame: true,
  durations: [...VIDEO_DURATIONS],
  aspects: [...VIDEO_ASPECTS],
};

/** A pre-V3 worker (no info.videoEngine): what V2 could render. */
export const LEGACY_VIDEO_CAPABILITIES: Omit<VideoCapabilities, "engine" | "source"> = {
  cameras: [...VIDEO_MOTIONS],
  intensity: false,
  endFrame: false,
  durations: [...VIDEO_DURATIONS],
  aspects: [...VIDEO_ASPECTS],
};

export type CapabilityRow = { workerId: string; kind: string; state: string; jobTypes: string[]; info: unknown; ageS: number };

/** Does this heartbeat row speak for a live video worker? */
export const countsForVideo = (r: CapabilityRow) =>
  r.kind === "local" && r.jobTypes.includes("generate_video") && r.ageS < FRESH_S && r.state !== "stopped" && !r.workerId.startsWith("test:");

export function resolveVideoCapabilities(rows: CapabilityRow[]): VideoCapabilities {
  const live = rows.filter(countsForVideo);
  if (live.length === 0) return DEFAULT_VIDEO_CAPABILITIES;
  const each = live.map((r) => {
    const raw = r.info && typeof r.info === "object" ? (r.info as Record<string, unknown>).videoEngine : undefined;
    const parsed = heartbeatVideoEngineSchema.safeParse(raw);
    return parsed.success ? parsed.data : { engine: null, ...LEGACY_VIDEO_CAPABILITIES };
  });
  const all = <T>(pick: (c: (typeof each)[number]) => readonly T[], order: readonly T[]) => order.filter((x) => each.every((c) => pick(c).includes(x)));
  const cameras = all((c) => c.cameras as readonly string[], VIDEO_CAMERAS as readonly string[]) as VideoCamera[];
  const engines = [...new Set(each.map((c) => c.engine ?? "legacy"))].sort();
  return {
    engine: engines.join(" + "),
    source: "worker",
    cameras: cameras.includes("auto") ? cameras : ["auto", ...cameras], // auto is always offered
    intensity: each.every((c) => c.intensity),
    endFrame: each.every((c) => c.endFrame),
    durations: all((c) => c.durations, VIDEO_DURATIONS as readonly number[]),
    aspects: all((c) => c.aspects as readonly string[], VIDEO_ASPECTS as readonly string[]) as VideoAspect[],
  };
}

const NOT_SUPPORTED = "Not supported by the current video engine";

/** One {path, message} per requested option the engine cannot make. Intensity is never refused (it is ignored). */
export function unsupportedSettings(
  body: { camera: VideoCamera; endFrame: unknown; durationS: number; aspect: VideoAspect },
  caps: Pick<VideoCapabilities, "cameras" | "endFrame" | "durations" | "aspects">,
): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  if (!caps.cameras.includes(body.camera)) out.push({ path: "camera", message: NOT_SUPPORTED });
  if (body.endFrame && !caps.endFrame) out.push({ path: "endFrame", message: NOT_SUPPORTED });
  if (!caps.durations.includes(body.durationS)) out.push({ path: "durationS", message: NOT_SUPPORTED });
  if (!caps.aspects.includes(body.aspect)) out.push({ path: "aspect", message: NOT_SUPPORTED });
  return out;
}
