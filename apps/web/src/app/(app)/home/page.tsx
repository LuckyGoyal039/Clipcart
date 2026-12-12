import { redirect } from "next/navigation";
import { HomeView } from "@/components/home/home-view";
import { getSession } from "@/server/auth";

export const metadata = { title: "Home" };

/** The signed-in start page: what you can make, your characters and your latest work. */
export default async function HomePage() {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  const first = (session.user.name || "").trim().split(/\s+/)[0] || "there";
  return <HomeView firstName={first} />;
}
