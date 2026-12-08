import Link from "next/link";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/ds/theme-toggle/theme-toggle";
import { getSession } from "@/server/auth";

export default async function AuthLayout({ children }: { children: React.ReactNode }) {
  if (await getSession()) redirect("/create");
  return (
    <div className="grain relative grid min-h-screen place-items-center px-4 py-12">
      <ThemeToggle className="absolute right-4 top-4 md:right-6 md:top-6" />
      <div className="w-full max-w-sm animate-fade-up">
        <Link href="/" className="mb-10 flex justify-center">
          <Logo className="text-lg" />
        </Link>
        <div className="rounded-3xl border border-line bg-surface/80 p-7 shadow-xl shadow-black/[0.06] dark:shadow-2xl dark:shadow-black/40 backdrop-blur">{children}</div>
      </div>
    </div>
  );
}
