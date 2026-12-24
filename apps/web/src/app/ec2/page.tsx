"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  Cpu,
  Loader2,
  PowerOff,
  RefreshCw,
  Server,
  ShieldAlert,
} from "lucide-react";
import { BrandLogoMark } from "@/components/BrandLogo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiFetch, fetchAuthStatus, type AuthStatus } from "@/lib/api";

interface FargateTaskItem {
  taskArn: string;
  taskId: string;
  runId: string | null;
  lastStatus: string;
  desiredStatus: string;
  capacityProviderName: string | null;
  cpu: string | null;
  memory: string | null;
  createdAt: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  stoppedReason: string | null;
}

interface TasksResponse {
  cluster: string;
  region: string;
  tasks: FargateTaskItem[];
}

function formatAge(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

export default function AdminEc2FargatePage() {
  const router = useRouter();
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [data, setData] = useState<TasksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [stoppingAll, setStoppingAll] = useState(false);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await apiFetch<TasksResponse>("/api/admin/fargate-tasks", {
      fallbackError: "Could not load Fargate tasks.",
    });
    if (!res.ok) {
      setError(res.error ?? "Failed to load tasks.");
    } else if (res.data) {
      setData(res.data);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAuthStatus(controller.signal).then((status) => {
      if (controller.signal.aborted) return;
      if (!status?.authenticated) {
        router.replace("/");
        return;
      }
      setAuth(status);
      if (status.isAdmin) {
        void loadTasks();
      } else {
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [router, loadTasks]);

  const handleStopTask = async (taskId: string) => {
    setStoppingId(taskId);
    setError(null);
    const res = await apiFetch(`/api/admin/fargate-tasks/${encodeURIComponent(taskId)}/stop`, {
      method: "POST",
      fallbackError: "Failed to stop task.",
    });
    setStoppingId(null);
    if (!res.ok) {
      setError(res.error ?? "Failed to stop task.");
      return;
    }
    await loadTasks();
  };

  const handleStopAll = async () => {
    setStoppingAll(true);
    setError(null);
    const res = await apiFetch("/api/admin/fargate-tasks/stop-all", {
      method: "POST",
      fallbackError: "Failed to stop all tasks.",
    });
    setStoppingAll(false);
    if (!res.ok) {
      setError(res.error ?? "Failed to stop all tasks.");
      return;
    }
    await loadTasks();
  };

  if (auth && !auth.isAdmin) {
    return (
      <div className="min-h-screen bg-[#090B0F] text-[#F5F3EF] flex flex-col items-center justify-center p-6 text-center gap-4">
        <ShieldAlert className="w-8 h-8 text-rose-400" />
        <h1 className="text-lg font-semibold">Admin Access Required</h1>
        <p className="text-sm text-neutral-400 max-w-md">
          This sandbox control panel is restricted to platform administrators.
        </p>
        <Button asChild variant="outline">
          <Link href="/dashboard">Back to Dashboard</Link>
        </Button>
      </div>
    );
  }

  const activeTasks = (data?.tasks ?? []).filter((t) => t.lastStatus !== "STOPPED");

  return (
    <div className="min-h-screen bg-[#090B0F] text-[#F5F3EF] flex flex-col">
      <header className="border-b border-white/[0.08] bg-[#0B0D12]/90 backdrop-blur-md px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Button variant="outline" size="icon-sm" asChild aria-label="Back to dashboard">
            <Link href="/dashboard">
              <ArrowLeft className="w-4 h-4" />
            </Link>
          </Button>
          <BrandLogoMark size={22} />
          <div>
            <h1 className="text-sm font-semibold flex items-center gap-2">
              AWS Fargate Sandboxes
              <Badge variant="outline" className="text-[10px] border-amber-500/40 text-amber-300">
                Admin
              </Badge>
            </h1>
            <p className="text-xs text-neutral-400">
              {data ? `${data.cluster} · ${data.region}` : "Loading cluster..."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadTasks()} disabled={loading}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => void handleStopAll()}
            disabled={stoppingAll || activeTasks.length === 0}
          >
            {stoppingAll ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <PowerOff className="w-3.5 h-3.5" />
            )}
            Stop All ({activeTasks.length})
          </Button>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto p-5 space-y-5">
        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-xl border border-white/[0.08] bg-[#111318] p-4">
            <div className="text-xs text-neutral-400">Running / Pending</div>
            <div className="text-2xl font-semibold mt-1 tabular-nums text-emerald-400">
              {activeTasks.length}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.08] bg-[#111318] p-4">
            <div className="text-xs text-neutral-400">Recent Stopped</div>
            <div className="text-2xl font-semibold mt-1 tabular-nums text-neutral-300">
              {(data?.tasks.length ?? 0) - activeTasks.length}
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.08] bg-[#111318] p-4">
            <div className="text-xs text-neutral-400">Auto-Idle Shutdown</div>
            <div className="text-sm font-medium mt-2 text-amber-300">
              15m inactivity watchdog
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.08] bg-[#111318] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/[0.08] bg-white/[0.02] text-neutral-400 uppercase tracking-wider text-[10px]">
                <tr>
                  <th className="px-4 py-3">Task ID</th>
                  <th className="px-4 py-3">Run ID</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Capacity</th>
                  <th className="px-4 py-3">Compute</th>
                  <th className="px-4 py-3">Uptime / Age</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {loading && !data ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-neutral-400">
                      <Loader2 className="w-5 h-5 animate-spin inline mr-2" />
                      Loading ECS Fargate tasks...
                    </td>
                  </tr>
                ) : (data?.tasks.length ?? 0) === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-neutral-400">
                      <Server className="w-5 h-5 inline mr-2 opacity-60" />
                      No Fargate sandbox tasks found in {data?.cluster}.
                    </td>
                  </tr>
                ) : (
                  data!.tasks.map((t) => {
                    const isStopped = t.lastStatus === "STOPPED";
                    return (
                      <tr key={t.taskArn} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-3 font-mono text-neutral-200">
                          {t.taskId.slice(0, 12)}...
                        </td>
                        <td className="px-4 py-3 font-mono text-neutral-300">
                          {t.runId ?? "—"}
                        </td>
                        <td className="px-4 py-3">
                          <Badge
                            variant="outline"
                            className={
                              t.lastStatus === "RUNNING"
                                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                                : isStopped
                                  ? "border-white/10 bg-white/[0.03] text-neutral-400"
                                  : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                            }
                          >
                            {t.lastStatus}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 text-neutral-300">
                          {t.capacityProviderName ?? "—"}
                        </td>
                        <td className="px-4 py-3 text-neutral-300">
                          <span className="inline-flex items-center gap-1">
                            <Cpu className="w-3 h-3 text-neutral-400" />
                            {t.cpu ?? "—"} / {t.memory ?? "—"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-neutral-300 tabular-nums">
                          {isStopped ? `Stopped (${t.stoppedReason ?? "done"})` : formatAge(t.startedAt ?? t.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {!isStopped && (
                            <Button
                              variant="destructive"
                              size="sm"
                              onClick={() => void handleStopTask(t.taskId)}
                              disabled={stoppingId === t.taskId}
                            >
                              {stoppingId === t.taskId ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <PowerOff className="w-3.5 h-3.5" />
                              )}
                              Stop
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </main>
    </div>
  );
}
