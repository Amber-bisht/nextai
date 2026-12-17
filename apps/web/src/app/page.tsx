"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  CheckCircle2,
  Monitor,
  Smartphone,
} from "lucide-react";
import { BrandLogo, BrandLogoMark } from "@/components/BrandLogo";
import { BuilderPromptComposer } from "@/components/BuilderPromptComposer";
import { apiFetch, apiUrl, fetchAuthStatus } from "@/lib/api";
import { saveDraftBuilderPrompt } from "@/lib/builder-templates";
import type { ProjectRecord } from "@/lib/types";

const SHOWCASE_MODES = [
  {
    id: "storefront",
    label: "Brand Storefront",
    prompt: "Build an online boutique with collections, cart, checkout, and a merchant upload dashboard.",
    brand: "Atelier Supply",
    accent: "#FFC900",
    pages: ["Storefront", "Catalog", "Cart", "Merchant Admin"],
    stats: [
      { label: "Revenue", value: "$18,420" },
      { label: "Orders", value: "146" },
      { label: "Products", value: "38 live" },
    ],
    rows: ["Merino Knit Crew", "Structured Tote Bag", "Ceramic Espresso Set"],
  },
  {
    id: "saas",
    label: "Client Portal",
    prompt: "Create a client workspace with project milestones, shared deliverables, and team invoicing.",
    brand: "Relay Desk",
    accent: "#38BDF8",
    pages: ["Overview", "Projects", "Invoices", "Team"],
    stats: [
      { label: "Active Retainers", value: "$24,900" },
      { label: "Milestones", value: "92% done" },
      { label: "Clients", value: "14 active" },
    ],
    rows: ["Brand Refresh · Approved", "Mobile Onboarding · Review", "Q4 Retainer · Paid"],
  },
  {
    id: "booking",
    label: "Booking Studio",
    prompt: "Build a session booking platform with live time slots, client intake, and calendar view.",
    brand: "Kanso Studio",
    accent: "#34D399",
    pages: ["Book", "Services", "My Sessions", "Schedule"],
    stats: [
      { label: "Booked This Week", value: "48" },
      { label: "Open Slots", value: "12 today" },
      { label: "Repeat Clients", value: "78%" },
    ],
    rows: ["1:1 Strategy Session · 10:30 AM", "Portfolio Review · 1:00 PM", "Design Audit · 4:15 PM"],
  },
] as const;

export default function LandingPage() {
  const router = useRouter();
  const [authenticated, setAuthenticated] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [requirePlanApproval, setRequirePlanApproval] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeShowcaseId, setActiveShowcaseId] = useState<(typeof SHOWCASE_MODES)[number]["id"]>("storefront");
  const [previewViewport, setPreviewViewport] = useState<"desktop" | "mobile">("desktop");

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((status) => {
      if (!controller.signal.aborted && status?.authenticated) setAuthenticated(true);
    });
    return () => controller.abort();
  }, []);

  async function handleHeroSubmit() {
    const trimmed = prompt.trim();
    if (trimmed.length < 3) {
      setError("Describe what you want to build (at least a few words).");
      return;
    }
    setError(null);

    if (!authenticated) {
      saveDraftBuilderPrompt({ prompt: trimmed, requirePlanApproval });
      window.location.href = apiUrl("/api/auth/google");
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ project?: ProjectRecord }>("/api/projects", {
        json: {
          prompt: trimmed,
          requirePlanApproval,
          requireDbSetup: true,
          githubVisibility: "private",
        },
        fallbackError: "Could not start your project.",
      });
      if (!res.ok || !res.data?.project) {
        saveDraftBuilderPrompt({ prompt: trimmed, requirePlanApproval });
        router.push("/dashboard");
        return;
      }
      router.push(`/workspace/${res.data.project.id}`);
    } finally {
      setSubmitting(false);
    }
  }

  const activeShowcase =
    SHOWCASE_MODES.find((s) => s.id === activeShowcaseId) ?? SHOWCASE_MODES[0];

  return (
    <div className="min-h-screen bg-[#08090B] text-[#F5F3EF] flex flex-col">
      {/* Studio Top Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#08090B]/75 backdrop-blur-xl">
        <div
          aria-hidden="true"
          className="h-px w-full bg-gradient-to-r from-transparent via-[#FFC900]/45 to-transparent"
        />
        <div className="max-w-6xl w-full mx-auto px-6 h-16 flex items-center justify-between gap-6">
          <div className="flex items-center gap-6">
            <Link href="/" aria-label="nextAi home" className="transition hover:opacity-90">
              <BrandLogo size="md" />
            </Link>
            <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-5 text-xs text-neutral-400">
              <a href="#studio-preview" className="hover:text-[#F5F3EF] transition">
                Studio
              </a>
            </nav>
          </div>

          <div className="flex items-center gap-3">
            {authenticated ? (
              <Link
                href="/dashboard"
                className="inline-flex items-center gap-1.5 h-9 text-xs font-semibold px-4 rounded-lg bg-[#FFC900] text-[#08090B] hover:brightness-105 transition shadow-[0_0_24px_rgba(255,201,0,0.2)]"
              >
                <span>Open Studio</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            ) : (
              <a
                href={apiUrl("/api/auth/google")}
                className="inline-flex items-center gap-1.5 h-9 text-xs font-semibold px-4 rounded-lg bg-[#FFC900] text-[#08090B] hover:brightness-105 transition shadow-[0_0_24px_rgba(255,201,0,0.18)]"
              >
                <span>Start Building</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </a>
            )}
          </div>
        </div>
      </header>

      {/* Prompt-First Hero */}
      <section className="relative overflow-hidden border-b border-white/[0.06]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              "radial-gradient(ellipse 68% 54% at 22% 28%, rgba(37, 99, 235, 0.36), transparent 65%), radial-gradient(ellipse 62% 52% at 80% 34%, rgba(255, 201, 0, 0.16), transparent 62%), radial-gradient(ellipse 75% 55% at 50% 90%, rgba(236, 72, 153, 0.24), transparent 68%), linear-gradient(180deg, #08090B 0%, rgba(12, 14, 22, 0.7) 52%, #08090B 100%)",
          }}
        />

        <div className="relative z-10 max-w-5xl mx-auto px-6 pt-16 pb-20 sm:pt-24 sm:pb-28 text-center space-y-8">
          <div className="max-w-3xl mx-auto space-y-4">
            <h1 className="text-4xl sm:text-6xl font-semibold tracking-tight leading-[1.06] text-[#F5F3EF]">
              Build complete full-stack apps{" "}
              <span className="text-[#FFC900]">from a prompt.</span>
            </h1>
            <p className="text-base sm:text-lg text-neutral-300 max-w-2xl mx-auto leading-relaxed">
              Describe your product once — nextAi designs your interface, sets up accounts,
              database, and media storage, verifies the live app, and lets you publish anywhere.
            </p>
          </div>

          <BuilderPromptComposer
            value={prompt}
            onChange={(next) => {
              setPrompt(next);
              if (error) setError(null);
            }}
            onSubmit={() => void handleHeroSubmit()}
            requirePlanApproval={requirePlanApproval}
            onTogglePlanApproval={setRequirePlanApproval}
            submitting={submitting}
            error={error}
            submitLabel={authenticated ? "Build app" : "Start building"}
          />
        </div>
      </section>

      {/* Interactive Split-Screen Studio Showcase */}
      <section id="studio-preview" className="max-w-6xl w-full mx-auto px-6 py-20 space-y-8 scroll-mt-20">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-2 max-w-xl">
            <span className="text-xs font-medium uppercase tracking-wider text-[#FFC900]">
              Inside the Studio
            </span>
            <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[#F5F3EF]">
              Chat, architecture plan, and live preview side by side.
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {SHOWCASE_MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveShowcaseId(item.id)}
                className={`h-8 px-3 rounded-lg text-xs font-medium border transition ${
                  activeShowcaseId === item.id
                    ? "border-[#FFC900]/55 bg-[#FFC900]/12 text-[#FFC900]"
                    : "border-[#1B1E24] bg-[#0F1115] text-neutral-400 hover:text-neutral-200"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-[#1B1E24] bg-[#0F1115] overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.65)]">
          {/* Mock Studio Top Chrome */}
          <div className="h-11 border-b border-[#1B1E24] bg-[#0B0D11] px-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-white/15" />
              <span className="w-2.5 h-2.5 rounded-full bg-white/15" />
              <span className="w-2.5 h-2.5 rounded-full bg-white/15" />
              <span className="ml-2 text-xs font-medium text-neutral-300">{activeShowcase.brand}</span>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/25">
                Live Preview
              </span>
            </div>

            <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#14171F] p-0.5">
              <button
                type="button"
                onClick={() => setPreviewViewport("desktop")}
                aria-label="Desktop preview frame"
                className={`p-1.5 rounded-md transition ${
                  previewViewport === "desktop" ? "bg-white/10 text-white" : "text-neutral-500 hover:text-neutral-300"
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPreviewViewport("mobile")}
                aria-label="Mobile preview frame"
                className={`p-1.5 rounded-md transition ${
                  previewViewport === "mobile" ? "bg-white/10 text-white" : "text-neutral-500 hover:text-neutral-300"
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12">
            {/* Left: AI Builder Thread */}
            <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#1B1E24] p-5 space-y-4 bg-[#0B0D11]">
              <div className="rounded-2xl rounded-tr-sm bg-[#161920] border border-[#1B1E24] p-3 text-xs text-neutral-200 leading-relaxed ml-6">
                {activeShowcase.prompt}
              </div>

              <div className="space-y-2.5 text-xs">
                <div className="flex items-center gap-2 text-neutral-300">
                  <BrandLogoMark size={16} />
                  <span className="font-medium text-white">App planned &amp; verified</span>
                </div>

                <div className="rounded-xl border border-[#1B1E24] bg-[#11141B] p-3 space-y-2">
                  <div className="text-[11px] font-medium text-neutral-400">Included Pages</div>
                  <div className="flex flex-wrap gap-1.5">
                    {activeShowcase.pages.map((p) => (
                      <span
                        key={p}
                        className="px-2 py-0.5 rounded-md border border-white/10 bg-white/[0.04] text-[11px] text-neutral-200"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 text-[11px] text-neutral-400">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>Database tables &amp; user accounts configured</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>Brand colors &amp; responsive layouts applied</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>All pages checked live before preview</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Live App Canvas */}
            <div className="lg:col-span-8 p-5 sm:p-7 bg-[#08090B] flex items-center justify-center">
              <div
                className={`w-full transition-all duration-200 rounded-xl border border-white/10 bg-[#12151E] overflow-hidden shadow-xl ${
                  previewViewport === "mobile" ? "max-w-[340px]" : "max-w-full"
                }`}
              >
                <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span
                      className="w-2.5 h-2.5 rounded-full"
                      style={{ backgroundColor: activeShowcase.accent }}
                    />
                    <span className="text-xs font-semibold text-white">{activeShowcase.brand}</span>
                  </div>
                  <span className="text-[11px] px-2.5 py-1 rounded-md bg-white/[0.07] text-neutral-200">
                    Dashboard
                  </span>
                </div>

                <div className="p-5 space-y-4">
                  <div
                    className={`grid gap-3 ${
                      previewViewport === "mobile" ? "grid-cols-1" : "grid-cols-3"
                    }`}
                  >
                    {activeShowcase.stats.map((st) => (
                      <div
                        key={st.label}
                        className="rounded-lg border border-white/[0.08] bg-[#0B0D13] p-3"
                      >
                        <div className="text-[11px] text-neutral-400">{st.label}</div>
                        <div className="text-base font-semibold text-white mt-0.5">{st.value}</div>
                      </div>
                    ))}
                  </div>

                  <div className="rounded-lg border border-white/[0.08] bg-[#0B0D13] divide-y divide-white/[0.06]">
                    {activeShowcase.rows.map((row) => (
                      <div key={row} className="px-3.5 py-2.5 flex items-center justify-between text-xs">
                        <span className="text-neutral-200">{row}</span>
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: activeShowcase.accent }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
