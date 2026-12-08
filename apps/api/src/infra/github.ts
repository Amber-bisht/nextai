const GITHUB_API = "https://api.github.com";

async function ghFetch<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "next-amber",
      "Content-Type": "application/json",
      ...init?.headers,
    },
    signal: init?.signal ?? AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => "");
    throw new Error(`GitHub API ${path} failed (${res.status}): ${err.slice(0, 300)}`);
  }
  return res.json() as Promise<T>;
}

export interface RepoFilePayload {
  path: string;
  content: string;
  encoding?: "utf-8" | "base64";
}

// Directories the generator owns. A remote file there that is not in the pushed set was deleted in the
// workspace and is removed from the repo; other remote files (README, LICENSE, .github/) are left alone.
export const GENERATOR_MANAGED_DIRS = ["src/", "prisma/", "supabase/", "public/"];

export interface RemoteTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha?: string;
}

export function computeRemoteDeletions(
  remoteEntries: RemoteTreeEntry[],
  pushedPaths: Iterable<string>,
): RemoteTreeEntry[] {
  const pushed = new Set(pushedPaths);
  return remoteEntries.filter(
    (e) =>
      e.type === "blob" &&
      !pushed.has(e.path) &&
      GENERATOR_MANAGED_DIRS.some((dir) => e.path.startsWith(dir)),
  );
}

async function getBranchHeadWithRetry(
  token: string,
  fullName: string,
  branch: string,
): Promise<string> {
  let lastErr: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      const ref = await ghFetch<{ object: { sha: string } }>(
        token,
        `/repos/${fullName}/git/ref/heads/${branch}`,
      );
      return ref.object.sha;
    } catch (err) {
      lastErr = err;
      await Bun.sleep(400 * (i + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function commitFilesToBranch(params: {
  token: string;
  fullName: string;
  branch: string;
  files: RepoFilePayload[];
  commitMessage: string;
}): Promise<void> {
  const parentSha = await getBranchHeadWithRetry(params.token, params.fullName, params.branch);
  const parentCommit = await ghFetch<{ tree: { sha: string } }>(
    params.token,
    `/repos/${params.fullName}/git/commits/${parentSha}`,
  );

  // Upload binary blobs in bounded batches of 5 to avoid GitHub secondary rate limits
  const treeEntries: Array<
    | { path: string; mode: string; type: string; sha: string | null }
    | { path: string; mode: string; type: string; content: string }
  > = [];

  const remoteTree = await ghFetch<{ tree: RemoteTreeEntry[]; truncated?: boolean }>(
    params.token,
    `/repos/${params.fullName}/git/trees/${parentCommit.tree.sha}?recursive=1`,
  );
  // `sha: null` deletes the path from the new tree.
  for (const del of computeRemoteDeletions(remoteTree.tree ?? [], params.files.map((f) => f.path))) {
    treeEntries.push({ path: del.path, mode: del.mode, type: "blob", sha: null });
  }

  for (let i = 0; i < params.files.length; i += 5) {
    const batch = params.files.slice(i, i + 5);
    const resolved = await Promise.all(
      batch.map(async (f) => {
        if (f.encoding === "base64") {
          const blob = await ghFetch<{ sha: string }>(
            params.token,
            `/repos/${params.fullName}/git/blobs`,
            {
              method: "POST",
              body: JSON.stringify({ content: f.content, encoding: "base64" }),
            },
          );
          return { path: f.path, mode: "100644", type: "blob", sha: blob.sha };
        }
        return { path: f.path, mode: "100644", type: "blob", content: f.content };
      }),
    );
    treeEntries.push(...resolved);
  }

  const tree = await ghFetch<{ sha: string }>(
    params.token,
    `/repos/${params.fullName}/git/trees`,
    {
      method: "POST",
      body: JSON.stringify({
        base_tree: parentCommit.tree.sha,
        tree: treeEntries,
      }),
    },
  );

  const commit = await ghFetch<{ sha: string }>(
    params.token,
    `/repos/${params.fullName}/git/commits`,
    {
      method: "POST",
      body: JSON.stringify({
        message: params.commitMessage,
        tree: tree.sha,
        parents: [parentSha],
      }),
    },
  );

  await ghFetch(params.token, `/repos/${params.fullName}/git/refs/heads/${params.branch}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: commit.sha }),
  });
}

/**
 * Creates a new GitHub repository (private unless `isPrivate: false`) in the authenticated user's
 * account and commits all generated files (including binary base64 assets) atomically.
 */
export async function createRepoAndPush(params: {
  token: string;
  repoName: string;
  description?: string;
  files: RepoFilePayload[];
  isPrivate?: boolean;
  commitMessage?: string;
}): Promise<{ repoUrl: string; fullName: string }> {
  const repo = await ghFetch<{
    full_name: string;
    html_url: string;
    default_branch: string;
  }>(params.token, "/user/repos", {
    method: "POST",
    body: JSON.stringify({
      name: params.repoName,
      description: params.description ?? "Generated with next-amber",
      private: params.isPrivate ?? true,
      auto_init: true,
    }),
  });

  const branch = repo.default_branch || "main";
  await commitFilesToBranch({
    token: params.token,
    fullName: repo.full_name,
    branch,
    files: params.files,
    commitMessage: params.commitMessage ?? "feat: initial verified Next.js app from next-amber",
  });

  return { repoUrl: repo.html_url, fullName: repo.full_name };
}

/**
 * Pushes a snapshot commit onto an existing GitHub repo URL (e.g. before idle VM destruction).
 */
export async function pushFilesToExistingRepoUrl(params: {
  token: string;
  repoUrl: string;
  files: RepoFilePayload[];
  commitMessage?: string;
}): Promise<{ repoUrl: string; fullName: string }> {
  const parsed = new URL(params.repoUrl);
  const fullName = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!fullName.includes("/")) {
    throw new Error(`Invalid GitHub repository URL: ${params.repoUrl}`);
  }
  const repoMeta = await ghFetch<{ default_branch: string; html_url: string }>(
    params.token,
    `/repos/${fullName}`,
  );
  await commitFilesToBranch({
    token: params.token,
    fullName,
    branch: repoMeta.default_branch || "main",
    files: params.files,
    commitMessage: params.commitMessage ?? "chore: auto-sync workspace before idle VM shutdown",
  });
  return { repoUrl: repoMeta.html_url, fullName };
}

/**
 * Builds a 1-click Vercel Clone URL pre-bound to the user's new GitHub repo
 * and prompting for Supabase + any user-configured environment variables.
 */
export function buildVercelCloneUrl(
  repoUrl: string,
  projectName: string,
  extraEnvKeys: string[] = [],
): string {
  const url = new URL("https://vercel.com/new/clone");
  url.searchParams.set("repository-url", repoUrl);
  url.searchParams.set("project-name", projectName);
  const envKeys = Array.from(
    new Set([
      "NEXT_PUBLIC_SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      ...extraEnvKeys.filter(Boolean),
    ]),
  );
  url.searchParams.set("env", envKeys.join(","));
  return url.toString();
}
