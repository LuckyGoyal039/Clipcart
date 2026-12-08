import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { getSession } from "@/server/auth";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return (
    <AppShell user={{ name: session.user.name, email: session.user.email }} googleEnabled={isGoogleEnabled(env())}>
      {children}
    </AppShell>
  );
}
