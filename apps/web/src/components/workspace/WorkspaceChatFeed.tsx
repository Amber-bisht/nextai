"use client";

import { memo, type ReactNode } from "react";
import { Activity, CheckCircle2, Loader2, RotateCcw, WifiOff, XCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ChatContainerContent,
  ChatContainerRoot,
  ChatContainerScrollAnchor,
} from "@/components/ui/chat-container";
import { Message, MessageAvatar, MessageContent } from "@/components/ui/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ui/reasoning";
import {
  LiveTokenStreamContainer,
  type ConversationTurnRecord,
  type TokenStreamBus,
} from "@/components/WorkspacePhase4Panels";
import { RunEventLog } from "@/components/workspace/RunEventLog";
import type { StreamStatus } from "@/components/workspace/useRunConnection";
import { toErrorMessage } from "@/lib/api";
import type { ProjectRecord, RunEvent, RunStateSnapshot } from "@/lib/types";

const ACTIVE_PHASE_COPY: Record<string, string> = {
  QUEUED: "Preparing workspace...",
  PREFLIGHT: "Understanding your request...",
  PLAN: "Designing architecture plan...",
  PROVISION_DB: "Setting up your app database & storage...",
  BOOT_SANDBOX: "Starting preview environment...",
  GENERATE_CODE: "Building your application...",
  GATE_CHECK: "Verifying pages & flows...",
  REPAIR: "Refining issues found during checks...",
};

const PAUSE_PHASE_COPY: Record<string, string> = {
  AWAITING_DB_SETUP: "Link your app database below to enable accounts, data, and uploads.",
  AWAITING_CLARIFICATION: "Answer a few quick questions below so I can tailor your app.",
  AWAITING_PLAN_APPROVAL: "Review the architecture plan below before I start coding.",
  AWAITING_CONFIRMATION: "Confirm the database action below to proceed.",
};

const TURN_MODE_LABELS: Record<string, string> = {
  initial: "Initial build",
  iterate: "Feature",
  replan: "Plan update",
  ask: "Answer",
  edit: "Quick edit",
};

function AssistantTurnSummary({ turn }: { turn: ConversationTurnRecord }) {
  const formattedAnswer =
    turn.answer?.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "").trim() ||
    "Answered your question (no formatted summary was returned).";

  return (
    <div className="space-y-1.5">
      {turn.mode === "ask" && turn.answer ? (
        <MessageContent
          markdown
          className="bg-transparent p-0 text-xs text-neutral-200 leading-relaxed max-w-none [&_p]:my-1.5 [&_ul]:my-1.5 [&_ol]:my-1.5 [&_pre]:my-2"
        >
          {formattedAnswer}
        </MessageContent>
      ) : (
        <div className="space-y-2">
          <MessageContent
            markdown
            className="bg-transparent p-0 text-xs text-neutral-200 leading-relaxed max-w-none [&_p]:my-1 [&_ul]:my-1.5 [&_ol]:my-1.5 [&_li]:my-0.5 [&_code]:text-[11px]"
          >
            {turn.summary}
          </MessageContent>
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground pt-0.5">
            <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
              {TURN_MODE_LABELS[turn.mode] ?? turn.mode}
            </Badge>
            {turn.filesChanged.length > 0 && (
              <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
                {turn.filesChanged.length}{" "}
                {turn.filesChanged.length === 1 ? "file" : "files"} updated
              </Badge>
            )}
            {turn.checkpoint && (
              <span className="font-mono text-neutral-500">@{turn.checkpoint.slice(0, 7)}</span>
            )}
            <span className="ml-auto inline-flex items-center gap-1">
              {turn.status === "READY" ? (
                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
              ) : (
                <XCircle className="w-3 h-3 text-rose-400" />
              )}
              <span className="tabular-nums">{turn.creditsUsed.toFixed(2)} cr</span>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

function AssistantTurnItem({ turn }: { turn: ConversationTurnRecord }) {
  return (
    <div className="space-y-3">
      <Message className="justify-end">
        <MessageContent className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[#161920] border border-border px-3.5 py-2.5 text-xs text-foreground leading-relaxed shadow-xs">
          {turn.prompt}
        </MessageContent>
      </Message>

      <Message className="items-start gap-2.5">
        <MessageAvatar
          src="/logo-icon.png"
          alt="nextai"
          fallback="N"
          className="h-6 w-6 mt-0.5 border border-border bg-card"
        />
        <div className="flex-1 min-w-0">
          <AssistantTurnSummary turn={turn} />
        </div>
      </Message>
    </div>
  );
}

function BuildActivityReasoning({
  events,
  isActiveBuild,
  currentPhase,
  tokenBus,
}: {
  events: RunEvent[];
  isActiveBuild: boolean;
  currentPhase: string;
  tokenBus: TokenStreamBus;
}) {
  if (!isActiveBuild && events.length === 0) return null;
  return (
    <Reasoning isStreaming={isActiveBuild} className="pt-0.5">
      <ReasoningTrigger className="text-[11px] font-medium text-muted-foreground hover:text-foreground [&>span]:text-muted-foreground hover:[&>span]:text-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Activity className="w-3 h-3 text-primary" />
          {isActiveBuild
            ? "Live build activity"
            : `Build activity (${events.length} ${events.length === 1 ? "event" : "events"})`}
        </span>
      </ReasoningTrigger>
      <ReasoningContent
        className="mt-2"
        contentClassName="rounded-xl border border-[#252526] bg-[#181818] p-3 space-y-3 overflow-x-hidden"
      >
        <LiveTokenStreamContainer
          bus={tokenBus}
          activePhase={currentPhase}
          isBuilding={isActiveBuild}
        />
        <RunEventLog events={events} isBuilding={isActiveBuild} />
      </ReasoningContent>
    </Reasoning>
  );
}

export const WorkspaceChatFeed = memo(function WorkspaceChatFeed({
  project,
  runState,
  currentPhase,
  isActiveBuild,
  turns,
  events,
  tokenBus,
  streamStatus,
  actionError,
  retrying,
  onRetry,
  onSelectSuggestion,
  hitlContent,
}: {
  project: ProjectRecord | null;
  runState: RunStateSnapshot | null;
  currentPhase: string;
  isActiveBuild: boolean;
  turns: ConversationTurnRecord[];
  events: RunEvent[];
  tokenBus: TokenStreamBus;
  streamStatus: StreamStatus;
  actionError: string | null;
  retrying?: boolean;
  onRetry?: () => void;
  onSelectSuggestion?: (prompt: string) => void;
  hitlContent?: ReactNode;
}) {
  const showStreamBanner =
    (streamStatus === "reconnecting" || streamStatus === "polling") &&
    !currentPhase.startsWith("AWAITING_") &&
    currentPhase !== "READY" &&
    currentPhase !== "FAILED" &&
    currentPhase !== "CANCELLED";

  const initialPromptNotInTurns = turns.length === 0 && Boolean(project?.prompt);
  const lastTurnPrompt = turns.length > 0 ? turns[turns.length - 1]!.prompt : undefined;
  const pendingFollowUpPrompt =
    runState?.pendingFollowUpPrompt && runState.pendingFollowUpPrompt !== lastTurnPrompt
      ? runState.pendingFollowUpPrompt
      : null;

  const activeHeadline =
    ACTIVE_PHASE_COPY[currentPhase] ??
    PAUSE_PHASE_COPY[currentPhase] ??
    (currentPhase === "FAILED" ? "Run stopped with an error." : null);

  // When a turn has settled (READY / settled FAILED) with no active follow-up or HITL pause,
  // place Build activity above the latest turn's summary so the final response sits at the bottom.
  const splitLatestCompletedTurn =
    turns.length > 0 && !pendingFollowUpPrompt && !isActiveBuild && !hitlContent;
  const prefixTurns = splitLatestCompletedTurn ? turns.slice(0, -1) : turns;
  const latestTurn = splitLatestCompletedTurn ? turns[turns.length - 1]! : null;

  const showAssistantWorkingTurn =
    !splitLatestCompletedTurn &&
    (Boolean(activeHeadline) ||
      Boolean(hitlContent) ||
      events.length > 0 ||
      Boolean(runState?.error && currentPhase === "FAILED"));

  const failedAlert =
    runState?.error && currentPhase === "FAILED" ? (
      <Alert variant="destructive" className="border-rose-500/40 bg-rose-500/10 text-rose-300">
        <XCircle className="w-4 h-4 shrink-0" />
        <AlertDescription className="text-xs text-rose-300 space-y-2.5">
          <p>{toErrorMessage(runState.error, "Run failed.")}</p>
          {onRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={retrying}
              onClick={onRetry}
              className="h-7 px-2.5 text-xs border-rose-400/40 bg-rose-950/60 text-rose-100 hover:bg-rose-900/70 hover:text-white"
            >
              {retrying ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RotateCcw className="w-3.5 h-3.5" />
              )}
              {retrying ? "Resuming..." : "Resume Build"}
            </Button>
          )}
        </AlertDescription>
      </Alert>
    ) : null;

  return (
    <ChatContainerRoot className="flex-1 min-w-0 max-w-full min-h-0 px-3.5 py-4 overflow-x-hidden no-scrollbar">
      <ChatContainerContent className="space-y-4 min-w-0 max-w-full">
        {showStreamBanner && (
          <Alert role="status" className="py-1.5 px-2.5 bg-card border-border">
            {streamStatus === "reconnecting" ? (
              <Loader2 className="w-3 h-3 animate-spin text-primary" />
            ) : (
              <WifiOff className="w-3 h-3 text-amber-300" />
            )}
            <AlertDescription className="text-[11px] text-muted-foreground">
              {streamStatus === "reconnecting"
                ? "Reconnecting to live updates..."
                : "Live stream unavailable; refreshing periodically."}
            </AlertDescription>
          </Alert>
        )}

        {actionError && (
          <Alert variant="destructive" className="border-rose-500/40 bg-rose-500/10 text-rose-300">
            <AlertDescription className="text-xs text-rose-300">{actionError}</AlertDescription>
          </Alert>
        )}

        {initialPromptNotInTurns && (
          <Message className="justify-end">
            <MessageContent className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[#161920] border border-border px-3.5 py-2.5 text-xs text-foreground leading-relaxed shadow-xs">
              {project!.prompt}
            </MessageContent>
          </Message>
        )}

        {prefixTurns.map((turn) => (
          <AssistantTurnItem key={turn.id} turn={turn} />
        ))}

        {latestTurn && (
          <div className="space-y-3">
            <Message className="justify-end">
              <MessageContent className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[#161920] border border-border px-3.5 py-2.5 text-xs text-foreground leading-relaxed shadow-xs">
                {latestTurn.prompt}
              </MessageContent>
            </Message>

            <Message className="items-start gap-2.5 min-w-0 max-w-full">
              <MessageAvatar
                src="/logo-icon.png"
                alt="nextai"
                fallback="N"
                className="h-6 w-6 mt-0.5 border border-border bg-card shrink-0"
              />
              <div className="flex-1 min-w-0 space-y-3">
                <BuildActivityReasoning
                  events={events}
                  isActiveBuild={false}
                  currentPhase={currentPhase}
                  tokenBus={tokenBus}
                />
                {failedAlert ?? <AssistantTurnSummary turn={latestTurn} />}
                {!failedAlert &&
                  latestTurn.status === "READY" &&
                  onSelectSuggestion &&
                  latestTurn.suggestedNextSteps &&
                  latestTurn.suggestedNextSteps.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {latestTurn.suggestedNextSteps.slice(0, 4).map((suggestion) => (
                        <button
                          key={suggestion}
                          type="button"
                          onClick={() => onSelectSuggestion(suggestion)}
                          className="text-left text-[11px] px-2.5 py-1 rounded-full border border-white/12 bg-white/[0.03] text-neutral-300 hover:border-[#FFC900]/50 hover:text-[#FFC900] hover:bg-[#FFC900]/10 transition cursor-pointer"
                        >
                          {suggestion}
                        </button>
                      ))}
                    </div>
                  )}
              </div>
            </Message>
          </div>
        )}

        {pendingFollowUpPrompt && (
          <Message className="justify-end">
            <MessageContent className="max-w-[88%] rounded-2xl rounded-tr-sm bg-[#161920] border border-border px-3.5 py-2.5 text-xs text-foreground leading-relaxed shadow-xs">
              {pendingFollowUpPrompt}
            </MessageContent>
          </Message>
        )}

        {showAssistantWorkingTurn && (
          <Message className="items-start gap-2.5 min-w-0 max-w-full">
            <MessageAvatar
              src="/logo-icon.png"
              alt="nextai"
              fallback="N"
              className="h-6 w-6 mt-0.5 border border-border bg-card shrink-0"
            />
            <div className="flex-1 min-w-0 space-y-3">
              {isActiveBuild ? (
                <>
                  {activeHeadline && (
                    <div className="flex items-center gap-2 text-xs text-neutral-200 pt-0.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-primary shrink-0" />
                      <span className="font-medium text-foreground">{activeHeadline}</span>
                    </div>
                  )}
                  <BuildActivityReasoning
                    events={events}
                    isActiveBuild={true}
                    currentPhase={currentPhase}
                    tokenBus={tokenBus}
                  />
                </>
              ) : (
                <>
                  <BuildActivityReasoning
                    events={events}
                    isActiveBuild={false}
                    currentPhase={currentPhase}
                    tokenBus={tokenBus}
                  />
                  {activeHeadline && currentPhase !== "FAILED" && (
                    <div className="flex items-center gap-2 text-xs text-neutral-300 pt-0.5">
                      <span>{activeHeadline}</span>
                    </div>
                  )}
                  {hitlContent}
                  {failedAlert}
                </>
              )}
            </div>
          </Message>
        )}

        <ChatContainerScrollAnchor />
      </ChatContainerContent>
    </ChatContainerRoot>
  );
});
