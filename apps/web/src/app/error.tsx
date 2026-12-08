"use client";

import { useEffect } from "react";
import Link from "next/link";
import { AlertTriangle, RefreshCw } from "lucide-react";

export default function RouteError({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const message =
    error instanceof Error && error.message ? error.message : "An unexpected error occurred.";

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex items-center justify-center p-6">
      <div
        role="alert"
        className="w-full max-w-md rounded-2xl border border-[#1B1E24] bg-[#0F1115] p-6 space-y-4"
      >
        <div className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400" />
          <h1 className="text-base font-semibold">This page hit an error</h1>
        </div>
        <p className="text-xs text-neutral-400 leading-relaxed break-words">{message}</p>
        <p className="text-xs text-neutral-500">
          Your project and run are not affected. Try again, or go back to the dashboard.
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={() => (retry ?? reset)?.()}
            className="px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] text-xs font-semibold hover:brightness-110 inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
          <Link
            href="/dashboard"
            className="px-4 py-2 rounded-lg border border-[#1B1E24] bg-[#08090B] text-xs text-neutral-200 hover:text-white"
          >
            Back to dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
