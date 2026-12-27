import { redirect } from "next/navigation";
import { NewVideo } from "@/components/video/new-video";
import { createRedirect } from "@/lib/ui-config/create-tabs";

const OLD_SOURCE_PARAMS = ["generationId", "imageId", "characterId", "photoId"] as const;

/**
 * "New video": a whole video made from a written story (the Videos page's primary action). Animate moved into Create
 * (the Video tab): old links (?generationId=…&imageId=… or ?characterId=…&photoId=…) still go there.
 */
export default async function NewVideoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  if (OLD_SOURCE_PARAMS.some((k) => query[k] !== undefined)) redirect(createRedirect("video", query));
  return <NewVideo />;
}
