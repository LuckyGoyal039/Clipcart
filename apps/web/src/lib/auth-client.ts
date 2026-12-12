"use client";
import { anonymousClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

// Same-origin: the API lives in this Next.js app. anonymousClient: "Try it free" (signIn.anonymous, server/guests.ts).
export const authClient = createAuthClient({ plugins: [anonymousClient()] });
export const { signIn, signUp, signOut, useSession, linkSocial, updateUser } = authClient;
