import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "@/server/auth";

// Built per request (cheap: getAuth() caches), so importing this route during `next build` needs no secrets.
export function GET(request: Request) {
  return toNextJsHandler(getAuth()).GET(request);
}

export function POST(request: Request) {
  return toNextJsHandler(getAuth()).POST(request);
}
