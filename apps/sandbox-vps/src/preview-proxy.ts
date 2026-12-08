import type { FirecrackerVmInfo } from "./firecracker";

/** Contract 2: a run id becomes a directory name and a DNS label, so it is validated strictly. */
export const RUN_ID_RE = /^run-[a-z0-9-]{8,64}$/i;

export function isValidRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_RE.test(value);
}

/** Lower-cased `Host` without port; IPv6 literals are returned unchanged (never a preview host). */
function normalizeHost(rawHost: string): string {
  const host = rawHost.trim().toLowerCase();
  if (host.startsWith("[")) return host;
  return host.replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * Returns the run id label when `Host` is exactly `<runId>.<previewDomain>`, else null.
 * Other names under the preview domain (e.g. the agent's own host) are not treated as previews.
 */
export function parsePreviewHost(rawHost: string | null | undefined, previewDomain: string): string | null {
  if (!rawHost || !previewDomain) return null;
  const host = normalizeHost(rawHost);
  const domain = previewDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!domain || !host.endsWith(`.${domain}`)) return null;
  const label = host.slice(0, host.length - domain.length - 1);
  if (label.includes(".") || !RUN_ID_RE.test(label)) return null;
  return label;
}

export type PreviewRoute =
  | { kind: "not-preview" }
  | { kind: "unknown-run"; runId: string }
  | { kind: "proxy"; runId: string; vmId: string; target: string };

/**
 * Decides where a request goes. Only ever targets the app port of a known, live VM
 * whose run id matches the host label (case-insensitively; browsers lower-case hosts).
 */
export function resolvePreviewRoute(
  rawHost: string | null | undefined,
  previewDomain: string,
  vms: Array<Pick<FirecrackerVmInfo, "vmId" | "runId" | "guestIp" | "appPort" | "bootedAt" | "destroying">>,
): PreviewRoute {
  const runId = parsePreviewHost(rawHost, previewDomain);
  if (!runId) return { kind: "not-preview" };
  const candidates = vms
    .filter((vm) => !vm.destroying && vm.runId.toLowerCase() === runId)
    .sort((a, b) => b.bootedAt - a.bootedAt);
  const vm = candidates[0];
  if (!vm) return { kind: "unknown-run", runId };
  return { kind: "proxy", runId, vmId: vm.vmId, target: `http://${vm.guestIp}:${vm.appPort}` };
}

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Streams the request to `target` (an http://guestIp:appPort origin) and streams the reply back. */
export async function proxyPreviewRequest(req: Request, target: string): Promise<Response> {
  const incoming = new URL(req.url);
  const upstreamUrl = `${target}${incoming.pathname}${incoming.search}`;
  const headers = new Headers(req.headers);
  for (const h of HOP_BY_HOP_HEADERS) headers.delete(h);
  // The agent secret must never reach generated app code.
  headers.delete("authorization");
  const originalHost = req.headers.get("host");
  if (originalHost) headers.set("x-forwarded-host", originalHost);
  if (!headers.has("x-forwarded-proto")) {
    headers.set("x-forwarded-proto", incoming.protocol.replace(":", ""));
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: "manual",
      decompress: false,
      signal: req.signal,
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (err) {
    return new Response(
      `Preview is not reachable (${err instanceof Error ? err.message : String(err)}). Is the app server running?`,
      { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }

  const outHeaders = new Headers(upstream.headers);
  for (const h of HOP_BY_HOP_HEADERS) outHeaders.delete(h);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
