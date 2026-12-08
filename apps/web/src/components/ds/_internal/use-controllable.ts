"use client";
import { useCallback, useState } from "react";

/**
 * Controlled-or-uncontrolled state: pass `value` to control it, or `defaultValue` to let the
 * component own it. `onChange` fires either way, and never for a no-op change.
 */
export function useControllable<T>(value: T | undefined, defaultValue: T, onChange?: (v: T) => void) {
  const [inner, setInner] = useState(defaultValue);
  const controlled = value !== undefined;
  const current = controlled ? value : inner;
  const set = useCallback(
    (next: T) => {
      if (Object.is(next, current)) return;
      if (!controlled) setInner(next);
      onChange?.(next);
    },
    [controlled, current, onChange],
  );
  return [current, set] as const;
}
