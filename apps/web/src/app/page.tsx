"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, GitBranch, ShieldCheck, Terminal, Zap } from "lucide-react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export default function LandingPage() {
  const [authenticated, setAuthenticated] = useState(false);

  useEffect(() => {
    fetch(`${API_URL}/api/auth/status`, { credentials: "include" })
      .then((r) => r.json())
      .then((d: { authenticated?: boolean }) => {
        if (d.authenticated) setAuthenticated(true);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Top Nav */}
      <header className="max-w-6xl w-full mx-auto px-6 py-6 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <Terminal className="w-5 h-5 text-[#FFC900]" />
          <span className="font-semibold tracking-tight text-lg text-[#F5F3EF]">
            next-amber
          </span>
        </div>

        {authenticated ? (
          <Link
            href="/dashboard"
            className="text-xs font-medium px-4 py-2 rounded-lg bg-[#FFC900] text-[#08090B] hover:brightness-105 transition"
          >
            Open Dashboard
          </Link>
        ) : (
          <a
            href={`${API_URL}/api/auth/google`}
            className="text-xs font-medium px-4 py-2 rounded-lg border border-[#1B1E24] text-[#F5F3EF] hover:border-[#FFC900]/60 transition"
          >
            Sign in
          </a>
        )}
      </header>

      {/* Hero */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-6 flex flex-col justify-center py-20">
        <div className="max-w-3xl space-y-6">
          <div className="inline-flex items-center gap-2 text-xs px-3 py-1 rounded-full border border-[#1B1E24] bg-[#0F1115] text-neutral-300">
            <span className="w-1.5 h-1.5 rounded-full bg-[#FFC900]" />
            Next.js 16 App Router · Self-Healing Harness · BYOA
          </div>

          <h1 className="text-4xl sm:text-6xl font-semibold tracking-tight leading-[1.08] text-[#F5F3EF]">
            Prompt to verified full-stack Next.js,{" "}
            <span className="text-[#FFC900]">shipped to your stack.</span>
          </h1>

          <p className="text-base sm:text-lg text-neutral-400 max-w-2xl leading-relaxed">
            Built on a deterministic state machine with Git checkpoints, two-gate
            build &amp; runtime verification, and direct export to your own GitHub,
            Supabase, and Vercel.
          </p>

          <div className="pt-2 flex flex-wrap items-center gap-4">
            {authenticated ? (
              <Link
                href="/dashboard"
                className="inline-flex items-center gap-2.5 bg-[#FFC900] text-[#08090B] font-semibold text-sm px-6 py-3 rounded-lg hover:brightness-105 transition"
              >
                Go to Dashboard <ArrowRight className="w-4 h-4" />
              </Link>
            ) : (
              <a
                href={`${API_URL}/api/auth/google`}
                className="inline-flex items-center gap-2.5 bg-[#FFC900] text-[#08090B] font-semibold text-sm px-6 py-3 rounded-lg hover:brightness-105 transition"
              >
                Continue with Google <ArrowRight className="w-4 h-4" />
              </a>
            )}
          </div>
        </div>

        {/* 3 Architectural Pillars */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-20">
          <div className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-5 space-y-2">
            <ShieldCheck className="w-5 h-5 text-[#F5F3EF]" />
            <h2 className="font-medium text-sm text-[#F5F3EF]">Two-Gate Verification</h2>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Every build passes anti-legacy checks, TypeScript, Turbopack build,
              and runtime static-chunk health before you ever see it.
            </p>
          </div>

          <div className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-5 space-y-2">
            <GitBranch className="w-5 h-5 text-[#F5F3EF]" />
            <h2 className="font-medium text-sm text-[#F5F3EF]">Git-Backed Rollback</h2>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Automatic checkpoints per phase. If a repair increases errors, the
              harness rolls back cleanly instead of compounding broken edits.
            </p>
          </div>

          <div className="rounded-xl border border-[#1B1E24] bg-[#0F1115] p-5 space-y-2">
            <Zap className="w-5 h-5 text-[#F5F3EF]" />
            <h2 className="font-medium text-sm text-[#F5F3EF]">Your GitHub, Your Vercel</h2>
            <p className="text-xs text-neutral-400 leading-relaxed">
              Preview in an ephemeral sandbox, then push to your GitHub and deploy
              on Vercel with your own Supabase keys in one click.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
