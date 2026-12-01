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

/**
 * Creates a new GitHub repository in the authenticated user's account
 * and commits all generated files (including binary base64 assets) atomically.
 */
export async function createRepoAndPush(params: {
  token: string;
  repoName: string;
  description?: string;
  files: RepoFilePayload[];
  isPrivate?: boolean;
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
      private: params.isPrivate ?? false,
      auto_init: true,
    }),
  });

  const branch = repo.default_branch || "main";
  const ref = await ghFetch<{ object: { sha: string } }>(
    params.token,
    `/repos/${repo.full_name}/git/ref/heads/${branch}`,
  );
  const parentSha = ref.object.sha;

  const parentCommit = await ghFetch<{ tree: { sha: string } }>(
    params.token,
    `/repos/${repo.full_name}/git/commits/${parentSha}`,
  );

  const treeEntries = await Promise.all(
    params.files.map(async (f) => {
      if (f.encoding === "base64") {
        const blob = await ghFetch<{ sha: string }>(
          params.token,
          `/repos/${repo.full_name}/git/blobs`,
          {
            method: "POST",
            body: JSON.stringify({
              content: f.content,
              encoding: "base64",
            }),
          },
        );
        return {
          path: f.path,
          mode: "100644",
          type: "blob",
          sha: blob.sha,
        };
      }
      return {
        path: f.path,
        mode: "100644",
        type: "blob",
        content: f.content,
      };
    }),
  );

  const tree = await ghFetch<{ sha: string }>(
    params.token,
    `/repos/${repo.full_name}/git/trees`,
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
    `/repos/${repo.full_name}/git/commits`,
    {
      method: "POST",
      body: JSON.stringify({
        message: "feat: initial verified Next.js app from next-amber",
        tree: tree.sha,
        parents: [parentSha],
      }),
    },
  );

  await ghFetch(params.token, `/repos/${repo.full_name}/git/refs/heads/${branch}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: commit.sha }),
  });

  return { repoUrl: repo.html_url, fullName: repo.full_name };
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
