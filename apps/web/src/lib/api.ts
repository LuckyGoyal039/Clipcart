"use client";
/** Browser client for /api/v1. Throws ApiProblem (with the server's code and requestId) on errors. */
import { notify } from "@/components/ds/toast/toast";
import type { Problem } from "./api-types";

export class ApiProblem extends Error {
  constructor(public problem: Problem) {
    super(problem.detail ?? problem.title);
  }
  get code() {
    return this.problem.code;
  }
  get status() {
    return this.problem.status;
  }
}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      headers: { ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
      cache: "no-store",
    });
  } catch {
    throw new ApiProblem({
      type: "about:blank",
      title: "Network error",
      status: 0,
      code: "NETWORK_ERROR",
      detail: "Could not reach the server. Check your connection.",
      requestId: "-",
    });
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // Not JSON (e.g. a proxy's HTML 502 page): an error falls back to HTTP_<status> below.
    if (res.ok)
      throw new ApiProblem({
        type: "about:blank",
        title: "Bad response",
        status: res.status,
        code: "BAD_RESPONSE",
        detail: "The server sent something that is not JSON.",
        requestId: res.headers.get("x-request-id") ?? "-",
      });
    body = undefined;
  }
  if (!res.ok) {
    const problem = body as Partial<Problem> | undefined;
    throw new ApiProblem(
      problem?.code
        ? (problem as Problem)
        : {
            type: "about:blank",
            title: res.statusText || "Error",
            status: res.status,
            code: "HTTP_" + res.status,
            requestId: res.headers.get("x-request-id") ?? "-",
          },
    );
  }
  return body as T;
}

/** Error toast that always shows the error code (and request id for bug reports). */
export function toastError(e: unknown, fallback = "Something went wrong") {
  if (e instanceof ApiProblem) {
    const p = e.problem;
    const fieldMsg = p.errors?.length ? p.errors.map((x) => `${x.path || "body"}: ${x.message}`).join(" · ") : null;
    notify.error(p.title, {
      description: `${fieldMsg ?? p.detail ?? ""}${fieldMsg || p.detail ? " — " : ""}${p.code} · ${p.requestId}`,
    });
  } else {
    notify.error(fallback, { description: e instanceof Error ? e.message : String(e) });
  }
}
