"use client";
import { createAuthClient } from "better-auth/react";

// Same-origin: the API lives in this Next.js app.
export const authClient = createAuthClient();
export const { signIn, signUp, signOut, useSession, linkSocial, updateUser } = authClient;
