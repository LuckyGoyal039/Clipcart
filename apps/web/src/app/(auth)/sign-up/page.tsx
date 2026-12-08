import { env } from "@/server/env";
import { isGoogleEnabled } from "@/server/google-auth";
import { AuthForm } from "../auth-form";

export const metadata = { title: "Sign up" };

export default async function SignUpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { error } = await searchParams;
  return <AuthForm mode="sign-up" googleEnabled={isGoogleEnabled(env())} oauthError={typeof error === "string" ? error : undefined} />;
}
