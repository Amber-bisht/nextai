"use client";

import { memo, useState } from "react";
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
  onSubmit,
  onCancel,
}: {
  canFollowUp: boolean;
  isActiveBuild: boolean;
  iterating: boolean;
  /** The run's own setting; the toggle starts here for every turn. */
  defaultReviewPlan: boolean;
  /** Resolves true when the request was accepted (the input is then cleared). */
  onSubmit: (prompt: string, requirePlanApproval: boolean) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [reviewOverride, setReviewOverride] = useState<boolean | null>(null);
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
    <div className="shrink-0 border-t border-border p-3 bg-background space-y-1.5">
      <PromptInput
        value={prompt}
        onValueChange={setPrompt}
        isLoading={iterating || isActiveBuild}
        maxHeight={160}
        disabled={!canFollowUp && !isActiveBuild}
        onSubmit={() => {
          void submit();
        }}
        className="rounded-2xl border-border bg-card px-2.5 py-2 shadow-none focus-within:border-primary/50 transition"
      >
        <PromptInputTextarea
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
          className="text-foreground placeholder:text-muted-foreground text-xs leading-relaxed min-h-[38px] px-1.5 py-1"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) e.stopPropagation();
          }}
        />
        <PromptInputActions className="justify-between pt-1.5 px-1">
          <button
            type="button"
            disabled={!canFollowUp || iterating}
            onClick={() => setReviewOverride(!reviewPlan)}
            aria-pressed={reviewPlan}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] transition shrink-0 disabled:opacity-45 ${
              reviewPlan
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                reviewPlan ? "bg-primary" : "bg-muted-foreground/50"
              }`}
            />
            Review plan first
          </button>

          {isActiveBuild && onCancel ? (
            <PromptInputAction tooltip="Stop build">
              <Button
                type="button"
                size="icon-sm"
                variant="destructive"
                onClick={onCancel}
                aria-label="Stop current build"
                className="rounded-full h-7 w-7"
              >
                <Square className="w-3 h-3 fill-current" />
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
                className="rounded-full h-7 w-7"
              >
                {iterating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ArrowUp className="w-3.5 h-3.5" />
                )}
              </Button>
            </PromptInputAction>
          )}
        </PromptInputActions>
      </PromptInput>

      {tooShort && (
        <p id="follow-up-hint" className="text-[11px] text-muted-foreground px-1">
          Enter at least {MIN_FOLLOW_UP_PROMPT_CHARS} characters.
        </p>
      )}
    </div>
  );
});
