"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";

/** Identity-stable callback that always calls the latest `fn` (safe to pass to memoized children). */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

/** Opens / closes a native <dialog> as a modal in step with `open`. */
export function useModalDialog(ref: RefObject<HTMLDialogElement | null>, open: boolean): void {
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [ref, open]);
}

/**
 * Arrow/Home/End keyboard navigation for a role="tablist".
 * Returns the index to activate, or null when the key is not a navigation key.
 */
export function nextTabIndexForKey(e: KeyboardEvent, idx: number, count: number): number | null {
  let next: number | null = null;
  if (e.key === "ArrowRight") next = (idx + 1) % count;
  else if (e.key === "ArrowLeft") next = (idx - 1 + count) % count;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = count - 1;
  if (next !== null) e.preventDefault();
  return next;
}

/** Reads a file as base64 (without the data: URL prefix). Resolves "" on read failure. */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? (result.split(",")[1] ?? "") : result);
    };
    reader.onerror = () => resolve("");
    reader.readAsDataURL(file);
  });
}
