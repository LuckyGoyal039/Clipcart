"use client";
import type { ReactNode } from "react";
import { Alert } from "@/components/ds/alert/alert";
import { LoadError } from "@/components/load-error";
import { useApi } from "@/hooks/use-api";
import { ApiProblem } from "@/lib/api";
import type { Generation, Photo } from "@/lib/api-types";

/**
 * The source of a new video, read from the page's query string and loaded for the preview. Shared by
 * /videos/new (Animate) and /videos/talk (Make it talk): ?generationId=…&imageId=… or ?characterId=…&photoId=….
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type QuerySource =
  | { kind: "generation_image"; generationId: string; imageId: string }
  | { kind: "character_photo"; characterId: string; photoId: string };

/** What the form needs: the API body's `source`, the preview, and the generation's prompt (when there is one). */
export type LoadedSource = {
  body: { kind: "generation_image"; imageId: string } | { kind: "character_photo"; photoId: string };
  preview: { thumbnailUrl: string | null; label: string; loading: boolean };
  /** The generation's prompt; null for a photo or while loading. */
  generationPrompt: string | null;
  ready: boolean;
};

export const problemText = (e: unknown) => (e instanceof ApiProblem ? `${e.problem.detail ?? e.problem.title} (${e.code})` : String(e));

export function readSource(q: URLSearchParams): QuerySource | null {
  const g = q.get("generationId"), i = q.get("imageId"), c = q.get("characterId"), p = q.get("photoId");
  if (g && i && UUID.test(g) && UUID.test(i)) return { kind: "generation_image", generationId: g, imageId: i };
  if (c && p && UUID.test(c) && UUID.test(p)) return { kind: "character_photo", characterId: c, photoId: p };
  return null;
}

export function SourceNotice({ title, testId, children }: { title: string; testId: string; children: string }) {
  return (
    <Alert tone="warn" title={title} testId={testId}>
      {children}
    </Alert>
  );
}

type LoaderProps = {
  source: QuerySource;
  /** "animated" / "used for a talking video": the photo-not-accepted notice. */
  notice: (text: string) => ReactNode;
  photoNotReady: string;
  render: (s: LoadedSource) => ReactNode;
};

/** Loads the image or photo, shows LoadError or a notice when it is missing, else renders the form. */
export function VideoSourceLoader(props: LoaderProps) {
  return props.source.kind === "generation_image" ? <FromGeneration {...props} source={props.source} /> : <FromPhoto {...props} source={props.source} />;
}

/** 404 = not yours or gone (the API never says which): a plain notice, not a retryable load error. */
const isNotFound = (e: unknown) => e instanceof ApiProblem && e.status === 404;

function FromGeneration({ source, notice, render }: LoaderProps & { source: Extract<QuerySource, { kind: "generation_image" }> }) {
  const { data, error, reload } = useApi<Generation>(`/api/v1/generations/${source.generationId}`);
  if (isNotFound(error)) return notice("This image does not exist (any more).");
  if (error) return <LoadError error={error} onRetry={reload} />;
  const img = data?.images.find((x) => x.id === source.imageId);
  if (data && !img) return notice("This image does not exist (any more).");
  return render({
    body: { kind: "generation_image", imageId: source.imageId },
    preview: { thumbnailUrl: img?.thumbnailUrl ?? null, label: data ? `Image ${img!.position + 1} of “${data.prompt}”` : "Loading the image", loading: !data },
    generationPrompt: data?.prompt ?? null,
    ready: !!data,
  });
}

function FromPhoto({ source, notice, photoNotReady, render }: LoaderProps & { source: Extract<QuerySource, { kind: "character_photo" }> }) {
  const { data, error, reload } = useApi<{ data: Photo[] }>(`/api/v1/characters/${source.characterId}/photos`);
  if (isNotFound(error)) return notice("This photo does not exist (any more).");
  if (error) return <LoadError error={error} onRetry={reload} />;
  const photo = data?.data.find((p) => p.id === source.photoId);
  if (data && !photo) return notice("This photo does not exist (any more).");
  if (photo && photo.status !== "accepted") return notice(photoNotReady);
  return render({
    body: { kind: "character_photo", photoId: source.photoId },
    preview: { thumbnailUrl: photo?.thumbnailUrl ?? null, label: data ? "Character photo" : "Loading the photo", loading: !data },
    generationPrompt: null,
    ready: !!data,
  });
}
