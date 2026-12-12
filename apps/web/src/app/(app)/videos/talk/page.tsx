import { redirect } from "next/navigation";
import { createRedirect } from "@/lib/ui-config/create-tabs";

/** Make it talk moved into Create (the Talking tab): old links (?generationId=…&imageId=… or ?characterId=…&photoId=…) still work. */
export default async function TalkPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  redirect(createRedirect("talking", await searchParams));
}
