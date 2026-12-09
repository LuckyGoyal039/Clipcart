import { pageMetadata } from "@/lib/site";
import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";
import { AuthForm } from "../auth-form";

export const metadata = pageMetadata({
  title: "Sign up",
  description: "Create a free ClipCart account: add a character from a few consented photos and generate images that keep their face.",
  path: "/sign-up",
});

export default async function SignUpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { error } = await searchParams;
  return <AuthForm mode="sign-up" googleEnabled={isGoogleEnabled(env())} oauthError={typeof error === "string" ? error : undefined} />;
}
