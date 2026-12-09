import { redirect } from "next/navigation";
import { DeleteAccount } from "@/components/delete-account";
import { Card, PageHeader } from "@/components/ui/misc";
import { getSession } from "@/server/auth";

export const metadata = { title: "Account · ClipCart" };

export default async function AccountPage() {
  const session = await getSession();
  if (!session) redirect("/sign-in");
  return (
    <div className="max-w-2xl">
      <PageHeader title="Account" subtitle="Your sign-in details and your data." />
      <Card className="p-6">
        <p className="text-xs font-medium uppercase tracking-wider text-muted">Email</p>
        <p className="mt-1 text-sm" data-testid="account-email">{session.user.email}</p>
      </Card>
      <Card className="mt-6 border-bad/30 p-6" data-testid="danger-zone">
        <h2 className="text-base font-semibold text-bad">Danger zone</h2>
        <p className="mt-1.5 text-sm text-muted">
          Delete your account and everything in it. This removes your characters, their photos and face data, every
          generated image and your history. It cannot be undone.
        </p>
        <div className="mt-5">
          <DeleteAccount email={session.user.email} />
        </div>
      </Card>
    </div>
  );
}
