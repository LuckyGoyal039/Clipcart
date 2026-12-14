"use client";
import { QueryClientProvider, focusManager } from "@tanstack/react-query";
import { useState } from "react";
import { makeQueryClient } from "@/lib/query";

/**
 * React Query hears "the tab is visible again" from `visibilitychange` on the document itself (its default listens
 * on window, which only gets the event when it bubbles). Coming back to the tab then refreshes what is on screen and
 * resumes polling at once.
 */
function listenOnDocument() {
  focusManager.setEventListener((onFocus) => {
    const listener = () => onFocus();
    document.addEventListener("visibilitychange", listener, false);
    return () => document.removeEventListener("visibilitychange", listener);
  });
}

/** One React Query cache per browser tab (created once, never shared between server requests). */
export function QueryProvider({ children }: { children: React.ReactNode }) {
  const [client] = useState(() => {
    if (typeof document !== "undefined") listenOnDocument();
    return makeQueryClient();
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
