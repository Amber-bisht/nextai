"use client";

import { useEffect } from "react";

export default function Error({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : undefined;

  return (
    <main className="min-h-screen flex items-center justify-center p-8">
      <div className="w-full max-w-md rounded-lg border border-[var(--app-border)] bg-[var(--app-surface)] p-6 space-y-4 text-center">
        <h1 className="text-xl font-semibold tracking-tight">Something went wrong</h1>
        <p className="text-sm text-[var(--app-muted)]">
          An unexpected error occurred while loading this page.
          {digest ? ` Reference: ${digest}` : null}
        </p>
        <button
          type="button"
          onClick={() => retry()}
          className="inline-flex items-center justify-center rounded-md bg-[var(--app-primary)] px-4 py-2 text-sm font-medium text-[var(--app-bg)] hover:opacity-90"
        >
          Try again
        </button>
      </div>
    </main>
  );
}
