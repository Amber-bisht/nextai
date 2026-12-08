"use client";

import { memo, useState } from "react";
import { Loader2, MessageSquareText, Send, X } from "lucide-react";
import { MIN_FOLLOW_UP_PROMPT_CHARS } from "@/lib/types";
import type { ConversationTurnRecord } from "@/components/WorkspacePhase4Panels";

/** Newest "ask" turn that carries an answer, if any. */
export function latestAskAnswer(turns: ConversationTurnRecord[] | undefined): ConversationTurnRecord | null {
  if (!turns) return null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!;
    if (t.mode === "ask" && t.answer) return t;
  }
  return null;
}

export const FollowUpComposer = memo(function FollowUpComposer({
  canFollowUp,
  iterating,
  defaultReviewPlan,
  askTurn,
  onSubmit,
}: {
  canFollowUp: boolean;
  iterating: boolean;
  /** The run's own setting; the toggle starts here for every turn. */
  defaultReviewPlan: boolean;
  askTurn: ConversationTurnRecord | null;
  /** Resolves true when the request was accepted (the input is then cleared). */
  onSubmit: (prompt: string, requirePlanApproval: boolean) => Promise<boolean>;
}) {
  const [prompt, setPrompt] = useState("");
  const [reviewOverride, setReviewOverride] = useState<boolean | null>(null);
  const [dismissedAskId, setDismissedAskId] = useState<string | null>(null);
  const reviewPlan = reviewOverride ?? defaultReviewPlan;
  const trimmed = prompt.trim();
  const tooShort = trimmed.length > 0 && trimmed.length < MIN_FOLLOW_UP_PROMPT_CHARS;
  const canSend = canFollowUp && !iterating && trimmed.length >= MIN_FOLLOW_UP_PROMPT_CHARS;

  async function submit() {
    if (!canSend) return;
    const ok = await onSubmit(trimmed, reviewPlan);
    if (ok) {
      setPrompt("");
      setReviewOverride(null);
    }
  }

  const showAsk = askTurn && askTurn.id !== dismissedAskId;

  return (
    <div className="border-t border-[#1B1E24]">
      {showAsk && (
        <div className="mx-3 mt-3 rounded-lg border border-[#1B1E24] bg-[#0F1115] p-2.5 space-y-1.5 text-xs">
          <div className="flex items-start justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-[#FFC900]">
              <MessageSquareText className="w-3.5 h-3.5" />
              Answer
            </span>
            <button
              type="button"
              onClick={() => setDismissedAskId(askTurn.id)}
              aria-label="Dismiss answer"
              className="text-neutral-500 hover:text-[#F5F3EF]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="text-[11px] text-neutral-400 line-clamp-2">{askTurn.prompt}</p>
          <p className="text-neutral-200 whitespace-pre-wrap leading-relaxed max-h-48 overflow-y-auto">
            {askTurn.answer}
          </p>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="p-3 space-y-1.5"
      >
        <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500">
          <span>Ask a question, request a change, or add a feature</span>
          <label className="inline-flex items-center gap-1.5 text-neutral-400 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={reviewPlan}
              disabled={!canFollowUp || iterating}
              onChange={(e) => setReviewOverride(e.target.checked)}
              className="accent-[#FFC900]"
            />
            Review plan first
          </label>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            disabled={!canFollowUp || iterating}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            aria-label="Follow-up request"
            aria-describedby={tooShort ? "follow-up-hint" : undefined}
            placeholder={
              canFollowUp
                ? "e.g. Add RBAC admin portal or Stripe checkout..."
                : "Wait for current phase to finish..."
            }
            className="flex-1 px-3 py-2 rounded-lg border border-[#1B1E24] bg-[#0F1115] text-xs text-[#F5F3EF] placeholder:text-neutral-500 focus:outline-none focus:border-[#FFC900] disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!canSend}
            aria-label="Send follow-up change request"
            className="p-2 rounded-lg bg-[#FFC900] text-[#08090B] hover:brightness-110 disabled:opacity-40"
          >
            {iterating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </button>
        </div>
        {tooShort && (
          <p id="follow-up-hint" className="text-[11px] text-neutral-500">
            Enter at least {MIN_FOLLOW_UP_PROMPT_CHARS} characters.
          </p>
        )}
      </form>
    </div>
  );
});
