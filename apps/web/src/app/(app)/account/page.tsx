import { redirect } from "next/navigation";
import { Card, CardHeader } from "@/components/ds/card/card";
import { PageHeader } from "@/components/ds/page-header/page-header";
import { DeleteAccount } from "@/components/delete-account";
import { getSession } from "@/server/auth";

export const metadata = { title: "Account · ClipCart" };

export default async function AccountPage() {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return (
    <div className="max-w-2xl">
      <PageHeader title="Account" subtitle="Your sign-in details and your data." />
      <Card padding="lg">
        <p className="text-label uppercase text-muted">Email</p>
        <p className="mt-1 break-all text-body text-fg" data-testid="account-email">
          {session.user.email}
        </p>
      </Card>
      <Card padding="lg" className="mt-6 border-bad-border" testId="danger-zone">
        <CardHeader
          title={<span className="text-bad">Danger zone</span>}
          description="Delete your account and everything in it. This removes your characters, their photos and face data, every generated image and your history. It cannot be undone."
        />
        <DeleteAccount email={session.user.email} />
      </Card>
    </div>
  );
}
