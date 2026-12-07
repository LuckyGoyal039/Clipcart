import Link from "next/link";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { getSession } from "@/server/auth";

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  if (await getSession()) redirect("/create");
  return (
    <div className="grain grid min-h-screen place-items-center px-4 py-12">
      <div className="w-full max-w-sm animate-fade-up">
        <Link href="/" className="mb-10 flex justify-center">
          <Logo className="text-lg" />
        </Link>
        <div className="rounded-3xl border border-line bg-surface/80 p-7 shadow-2xl shadow-black/40 backdrop-blur">{children}</div>
      </div>
    </div>
  );
}
