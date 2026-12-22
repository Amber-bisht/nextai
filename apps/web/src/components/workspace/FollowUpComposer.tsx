"use client";

import { memo, useEffect, useState } from "react";
import { ArrowUp, Loader2, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  PromptInput,
  PromptInputAction,
  PromptInputActions,
  PromptInputTextarea,
} from "@/components/ui/prompt-input";
import { MIN_FOLLOW_UP_PROMPT_CHARS } from "@/lib/types";

export const FollowUpComposer = memo(function FollowUpComposer({
  canFollowUp,
  isActiveBuild,
  iterating,
  defaultReviewPlan,
  draftRequest,
  onSubmit,
  onCancel,
}: {
  canFollowUp: boolean;
  isActiveBuild: boolean;
  iterating: boolean;
  /** The run's own setting; the toggle starts here for every turn. */
  defaultReviewPlan: boolean;
  /** External draft populated from a clickable suggestion chip. */
  draftRequest?: { id: number; prompt: string } | null;
  /** Resolves true when the request was accepted (the input is then cleared). */
  onSubmit: (prompt: string, requirePlanApproval: boolean) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [reviewOverride, setReviewOverride] = useState<boolean | null>(null);

  useEffect(() => {
    if (!draftRequest) return;
    setPrompt(draftRequest.prompt);
    (document.getElementById("follow-up-prompt") as HTMLTextAreaElement | null)?.focus();
  }, [draftRequest]);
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

  return (
    <div className="shrink-0 border-t border-[#1B1E24] p-3 bg-[#08090B] space-y-1.5">
      <PromptInput
        value={prompt}
        onValueChange={setPrompt}
        isLoading={iterating || isActiveBuild}
        maxHeight={160}
        disabled={!canFollowUp && !isActiveBuild}
        onSubmit={() => {
          void submit();
        }}
        className="rounded-2xl border-[#2D2D30] bg-[#181818] px-3 py-2.5 shadow-none focus-within:border-[#FFC900]/55 transition-colors"
      >
        <PromptInputTextarea
          id="follow-up-prompt"
          name="followUpPrompt"
          disabled={!canFollowUp || iterating}
          aria-label="Follow-up request"
          aria-describedby={tooShort ? "follow-up-hint" : undefined}
          placeholder={
            canFollowUp
              ? "Ask a question, request a feature, or tweak the UI..."
              : isActiveBuild
                ? "Building your app..."
                : "Complete the step above to continue..."
          }
          className="text-[#F5F3EF] placeholder:text-[#858585] text-xs leading-relaxed min-h-[38px] px-1 py-0.5 disabled:opacity-70"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) e.stopPropagation();
          }}
        />
        <PromptInputActions className="justify-between pt-2 px-1 gap-2">
          <div className="flex items-center gap-1.5 text-[11px] text-[#6E7681] min-w-0">
            {isActiveBuild ? (
              <span className="inline-flex items-center gap-1.5 text-[#858585] truncate">
                <Loader2 className="w-3 h-3 animate-spin text-[#FFC900] shrink-0" />
                <span>Generating &amp; verifying...</span>
              </span>
            ) : canFollowUp ? (
              <span className="hidden sm:inline truncate">Enter to send</span>
            ) : null}
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            {!isActiveBuild && (
              <button
                type="button"
                disabled={!canFollowUp || iterating}
                onClick={() => setReviewOverride(!reviewPlan)}
                aria-pressed={reviewPlan}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] transition shrink-0 disabled:opacity-45 cursor-pointer ${
                  reviewPlan
                    ? "border-[#FFC900]/45 bg-[#FFC900]/12 text-[#FFC900]"
                    : "border-[#2D2D30] bg-[#1F1F1F] text-[#9E9E9E] hover:text-white hover:border-[#3C3C3C]"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    reviewPlan ? "bg-[#FFC900]" : "bg-[#6E7681]"
                  }`}
                />
                Review plan
              </button>
            )}

            {isActiveBuild && onCancel ? (
              <PromptInputAction tooltip="Stop build">
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={onCancel}
                  aria-label="Stop current build"
                  className="rounded-full h-7 px-2.5 gap-1.5 bg-rose-500/15 border border-rose-500/40 text-rose-300 hover:bg-rose-500/25 hover:text-rose-200"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span className="text-[11px] font-medium">Stop</span>
                </Button>
              </PromptInputAction>
            ) : (
              <PromptInputAction tooltip={canSend ? "Send (Enter)" : "Type a message to send"}>
                <Button
                  type="button"
                  size="icon-sm"
                  disabled={!canSend}
                  onClick={() => void submit()}
                  aria-label="Send follow-up change request"
                  className="rounded-full h-7 w-7 bg-[#FFC900] text-[#08090B] hover:brightness-110 disabled:bg-[#252526] disabled:text-[#6E7681]"
                >
                  {iterating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <ArrowUp className="w-3.5 h-3.5" />
                  )}
                </Button>
              </PromptInputAction>
            )}
          </div>
        </PromptInputActions>
      </PromptInput>

      {tooShort && (
        <p id="follow-up-hint" className="text-[11px] text-[#858585] px-1">
          Enter at least {MIN_FOLLOW_UP_PROMPT_CHARS} characters.
        </p>
      )}
    </div>
  );
});
