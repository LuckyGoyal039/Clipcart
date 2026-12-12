import { redirect } from "next/navigation";
import { PROFILE_HREF } from "@/lib/ui-config/nav";

/** The old Account page moved to /profile. Old links (and ?deleting=1 / ?error= from Google) keep working. */
export default async function AccountRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) q.append(k, one);
  const qs = q.toString();
  redirect(qs ? `${PROFILE_HREF}?${qs}` : PROFILE_HREF);
}
