"use client";

import { memo, useState } from "react";
import { Loader2, MessageSquareText, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { ConversationTurnRecord } from "@/components/WorkspacePhase4Panels";
import { MIN_FOLLOW_UP_PROMPT_CHARS } from "@/lib/types";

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
    <div className="border-t border-border">
      {showAsk && (
        <Card size="sm" className="mx-3 mt-3 bg-card text-xs">
          <CardHeader className="pb-1">
            <div className="flex items-start justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5 text-[11px] font-medium text-primary">
                <MessageSquareText className="w-3.5 h-3.5" />
                Answer
              </CardTitle>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setDismissedAskId(askTurn.id)}
                aria-label="Dismiss answer"
              >
                <X className="w-3.5 h-3.5" />
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <p className="text-[11px] text-muted-foreground line-clamp-2">{askTurn.prompt}</p>
            <ScrollArea className="max-h-48">
              <p className="text-neutral-200 whitespace-pre-wrap leading-relaxed pr-2">
                {askTurn.answer}
              </p>
            </ScrollArea>
          </CardContent>
        </Card>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="p-3 space-y-1.5"
      >
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span>Ask a question or request a change</span>
          <button
            type="button"
            disabled={!canFollowUp || iterating}
            onClick={() => setReviewOverride(!reviewPlan)}
            aria-pressed={reviewPlan}
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] transition shrink-0 disabled:opacity-50 ${
              reviewPlan
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                reviewPlan ? "bg-primary" : "bg-muted-foreground/50"
              }`}
            />
            Review plan first
          </button>
        </div>
        <div className="flex items-center gap-2">
          <Input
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
                ? "e.g. Add a team dashboard, customer checkout, or dark-mode polish..."
                : "Wait for current phase to finish..."
            }
            className="h-9 flex-1 bg-card text-xs"
          />
          <Button
            type="submit"
            size="icon"
            disabled={!canSend}
            aria-label="Send follow-up change request"
            className="h-9 w-9 shrink-0"
          >
            {iterating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
          </Button>
        </div>
        {tooShort && (
          <p id="follow-up-hint" className="text-[11px] text-muted-foreground">
            Enter at least {MIN_FOLLOW_UP_PROMPT_CHARS} characters.
          </p>
        )}
      </form>
    </div>
  );
});
