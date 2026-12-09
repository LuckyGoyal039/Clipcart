"use client";
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * WAI-ARIA radio group on <button role="radio"> (moved from composer.tsx, same behaviour):
 * one Tab stop (the checked radio, else the first), arrow keys and Home/End move the selection and
 * the focus together (wrapping), Space selects the focused radio, Enter selects via the native
 * button click. Selecting the checked option again keeps it checked (never deselects).
 * Addition: disabled options are skipped by the arrow keys and cannot be selected.
 */
export function useRovingRadio<T>(
  values: readonly T[],
  selected: T | undefined,
  onSelect: (v: T) => void,
  isDisabled: (i: number) => boolean = () => false,
) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const checked = values.findIndex((v) => v === selected);
  const firstEnabled = values.findIndex((_, i) => !isDisabled(i));
  const tabStop = checked >= 0 && !isDisabled(checked) ? checked : firstEnabled;

  const step = (from: number, dir: 1 | -1) => {
    const n = values.length;
    for (let k = 1; k <= n; k++) {
      const j = (((from + dir * k) % n) + n) % n;
      if (!isDisabled(j)) return j;
    }
    return -1;
  };

  return (i: number) => ({
    ref: (el: HTMLButtonElement | null) => {
      refs.current[i] = el;
    },
    role: "radio" as const,
    "aria-checked": i === checked,
    tabIndex: i === tabStop ? 0 : -1,
    onClick: () => {
      if (!isDisabled(i)) onSelect(values[i]);
    },
    onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      const n = values.length;
      let next = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") next = step(i, 1);
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = step(i, -1);
      else if (e.key === "Home") next = step(n - 1, 1);
      else if (e.key === "End") next = step(0, -1);
      else if (e.key === " ") {
        e.preventDefault();
        if (!isDisabled(i)) onSelect(values[i]);
        return;
      }
      if (next < 0) return;
      e.preventDefault();
      onSelect(values[next]);
      refs.current[next]?.focus();
    },
  });
}
