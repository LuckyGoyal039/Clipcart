import { redirect } from "next/navigation";
import { createRedirect } from "@/lib/ui-config/create-tabs";

/** Animate moved into Create (the Video tab): old links (?generationId=…&imageId=… or ?characterId=…&photoId=…) still work. */
export default async function NewVideoPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  redirect(createRedirect("video", await searchParams));
}
