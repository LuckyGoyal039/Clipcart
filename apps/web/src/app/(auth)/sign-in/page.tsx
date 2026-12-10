import { pageMetadata } from "@/lib/site";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";
import { AuthForm } from "../auth-form";

export const metadata = pageMetadata({
  title: "Sign in",
  description: "Sign in to ClipCart to make AI images and videos that keep one person's face.",
  path: "/sign-in",
});

export default async function SignInPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { error } = await searchParams;
  return <AuthForm mode="sign-in" googleEnabled={isGoogleEnabled(env())} oauthError={typeof error === "string" ? error : undefined} />;
}
