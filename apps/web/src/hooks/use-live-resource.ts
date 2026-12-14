"use client";
import { useLiveQuery } from "@/hooks/use-live-query";

/**
 * Live polling of one resource (the same rules as useGeneration, through useLiveQuery): GET `url` every 2 s, every
 * 4 s once the resource is older than 30 s, pause while the tab is hidden, stop when `isActive` is false.
 * Returns [data, setData, refetch]; refetch() loads once more (e.g. a fresh presigned URL after one expired).
 */
export function useLiveResource<T extends { id: string; createdAt: string }>(initial: T, url: string, isActive: (v: T) => boolean) {
  const { data, setData, refetch } = useLiveQuery(url, initial, isActive, { since: (v) => v.createdAt });
  return [data ?? initial, setData, refetch] as const;
}
