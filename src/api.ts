/**
 * Typed GitHub operation facade over {@link GithubClient}.
 *
 * Tools never touch raw paths; each method returns the raw `GithubResponse`
 * and the owning tool projects the canonical value. Every method takes an
 * optional AbortSignal so the tool layer can honour `exec.signal`. Multi-step
 * git-data flows (push_files) live here so they are testable without Cordis.
 */

import type { GithubClient, GithubResponse } from './client.ts'

export { GithubNetworkError } from './client.ts'

/** Shape of one item in `/repos/{owner}/{repo}/issues`. */
export interface IssueItem {
  number?: number
  title?: string
  state?: string
  user?: { login?: string }
  labels?: Array<{ name?: string }>
  created_at?: string
  updated_at?: string
  html_url?: string
  pull_request?: unknown
  body?: string
}

export interface PullRequestItem {
  number?: number
  title?: string
  state?: string
  draft?: boolean
  user?: { login?: string }
  head?: { ref?: string }
  base?: { ref?: string }
  html_url?: string
  created_at?: string
  merged_at?: string | null
}

export interface ReleaseItem {
  id?: number
  tag_name?: string
  name?: string | null
  draft?: boolean
  prerelease?: boolean
  created_at?: string
  published_at?: string
  html_url?: string
  body?: string | null
}

export interface ContentItem {
  name?: string
  path?: string
  sha?: string
  size?: number
  type?: 'file' | 'dir' | 'submodule' | 'symlink'
  html_url?: string
}

function enc(value: string): string {
  return encodeURIComponent(value)
}

/** Encode each path segment but keep `/` separators. */
function encodePath(path: string): string {
  return path.split('/').map(enc).join('/')
}

export class GithubApi {
  constructor(readonly client: GithubClient) {}

  /**
   * Raw token for credential-bridging subprocesses (local git clone). The
   * value must never be logged, rendered, or embedded in canonical results.
   */
  async readToken(): Promise<string | undefined> {
    return this.client.token()
  }

  /** Live proxy URL for credential-bridging subprocesses (empty → none). */
  effectiveProxy(): string | undefined {
    return this.client.effectiveProxy()
  }

  // ---------- discovery (Phase 1) ----------

  /** Credential-configured probe; never exposes the value. */
  describeAuth(): Promise<{ configured: boolean }> {
    return this.client.describeToken()
  }

  getAuthenticatedUser(signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request('/user', { signal })
  }

  getRepository(owner: string, repo: string, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}`, { signal })
  }

  /**
   * List workflow runs for a repository, optionally filtered by status
   * (`in_progress`, `queued`, …). Used by the Actions-cost guard before
   * push-shaped tools fire — a push that stacks onto running jobs wastes
   * already-billed minutes (the 2026-08-28 zombie-queue incident).
   */
  listActionRuns(
    owner: string,
    repo: string,
    opts: { status?: string; perPage?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/actions/runs`, {
      query: { status: opts.status, per_page: opts.perPage },
      signal,
    })
  }

  listCommits(
    owner: string,
    repo: string,
    opts: { sha?: string; perPage?: number; since?: string; until?: string; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/commits`, {
      query: { sha: opts.sha, per_page: opts.perPage, since: opts.since, until: opts.until, page: opts.page },
      signal,
    })
  }

  getFileContents(
    owner: string,
    repo: string,
    path: string,
    ref: string | undefined,
    signal?: AbortSignal,
  ): Promise<GithubResponse<ContentItem | ContentItem[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/contents/${encodePath(path)}`, {
      query: { ref },
      signal,
    })
  }

  searchRepositories(query: string, perPage: number, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.search('repositories', query, perPage, signal)
  }

  searchCode(query: string, perPage: number, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.search('code', query, perPage, signal)
  }

  searchIssues(query: string, perPage: number, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.search('issues', query, perPage, signal)
  }

  private search(
    kind: 'repositories' | 'code' | 'issues',
    query: string,
    perPage: number,
    signal?: AbortSignal,
  ) {
    return this.client.request(`/search/${kind}`, {
      query: { q: query, per_page: perPage },
      signal,
    })
  }

  // ---------- issues (Phase 2) ----------

  listIssues(
    owner: string,
    repo: string,
    opts: { state?: 'open' | 'closed' | 'all'; labels?: string; perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<IssueItem[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/issues`, {
      query: { state: opts.state, labels: opts.labels, per_page: opts.perPage, page: opts.page },
      signal,
    })
  }

  getIssue(owner: string, repo: string, issueNumber: number, signal?: AbortSignal): Promise<GithubResponse<IssueItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/issues/${issueNumber}`, { signal })
  }

  createIssue(
    owner: string,
    repo: string,
    body: { title: string; body?: string; labels?: string[] },
    signal?: AbortSignal,
  ): Promise<GithubResponse<IssueItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/issues`, { method: 'POST', body, signal })
  }

  updateIssue(
    owner: string,
    repo: string,
    issueNumber: number,
    body: { state?: 'open' | 'closed'; title?: string; body?: string; labels?: string[] },
    signal?: AbortSignal,
  ): Promise<GithubResponse<IssueItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/issues/${issueNumber}`, {
      method: 'PATCH',
      body,
      signal,
    })
  }

  addIssueComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/issues/${issueNumber}/comments`, {
      method: 'POST',
      body: { body },
      signal,
    })
  }

  // ---------- pulls + git data (Phase 3) ----------

  listPullRequests(
    owner: string,
    repo: string,
    opts: { state?: 'open' | 'closed' | 'all'; perPage?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<PullRequestItem[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls`, {
      query: { state: opts.state, per_page: opts.perPage },
      signal,
    })
  }

  getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    signal?: AbortSignal,
  ): Promise<GithubResponse<PullRequestItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${pullNumber}`, { signal })
  }

  createPullRequest(
    owner: string,
    repo: string,
    body: { title: string; head: string; base: string; body?: string; draft?: boolean },
    signal?: AbortSignal,
  ): Promise<GithubResponse<PullRequestItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls`, { method: 'POST', body, signal })
  }

  /**
   * Merge a pull request. 200 = merged (`merged: true`), 405 = not mergeable,
   * 409 = head behind base (documented domain failures, not exceptions).
   */
  mergePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    body: { merge_method?: 'merge' | 'squash' | 'rebase'; commit_title?: string; commit_message?: string },
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${pullNumber}/merge`, {
      method: 'PUT',
      body,
      signal,
    })
  }

  /** Patch a pull request (state=closed closes it; no separate close endpoint). */
  updatePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    body: { state?: 'open' | 'closed'; title?: string; body?: string; base?: string },
    signal?: AbortSignal,
  ): Promise<GithubResponse<PullRequestItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${pullNumber}`, {
      method: 'PATCH',
      body,
      signal,
    })
  }

  /**
   * Submit a pull-request review. `event` decides whether it is an approval,
   * a change request, or a plain comment — 422 when GitHub refuses
   * (e.g. approving your own PR).
   */
  createPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    body: { body?: string; event?: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' },
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${pullNumber}/reviews`, {
      method: 'POST',
      body,
      signal,
    })
  }

  // ---------- branches + single commits ----------

  listBranches(
    owner: string,
    repo: string,
    opts: { perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/branches`, {
      query: { per_page: opts.perPage, page: opts.page },
      signal,
    })
  }

  /** One commit by SHA / branch / tag: message, author, files changed. */
  getCommit(owner: string, repo: string, ref: string, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/commits/${encodePath(ref)}`, { signal })
  }

  // ---------- destructive single-file delete ----------

  /**
   * Delete ONE file with a commit (Contents API DELETE). Symmetric to
   * {@link createOrUpdateFile}: GitHub requires the blob SHA of the file
   * being deleted when the branch is not the default one.
   */
  deleteFile(
    owner: string,
    repo: string,
    path: string,
    body: { message: string; branch?: string; sha?: string },
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    const payload: Record<string, unknown> = { message: body.message }
    if (body.branch) payload.branch = body.branch
    if (body.sha) payload.sha = body.sha
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/contents/${encodePath(path)}`, {
      method: 'DELETE',
      body: payload,
      signal,
    })
  }

  // ---------- rate limit + raw GraphQL ----------

  /**
   * Remaining request budget for every resource family (core / search /
   * graphql / integration_manifest). Costs nothing against the limit itself.
   */
  getRateLimit(signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request('/rate_limit', { signal })
  }

  /**
   * Raw GraphQL query. The endpoint is `/graphql` on api.github.com; GHES
   * exposes it at `/api/graphql`, so `apiBaseUrl` must already point at the
   * right root. GraphQL can express mutations — the tool layer classifies it
   * as a write tool so the permission gate always inspects the call.
   */
  graphql(
    query: string,
    variables?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request('/graphql', {
      method: 'POST',
      body: variables ? { query, variables } : { query },
      signal,
    })
  }

  /**
   * Create a new repository under the authenticated user. PRIVATE is sent
   * unconditionally — this API surface deliberately cannot create public
   * repositories; visibility changes stay a manual web action.
   */
  createRepository(
    body: { name: string; description?: string; auto_init?: boolean },
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request('/user/repos', {
      method: 'POST',
      body: { ...body, private: true },
      signal,
    })
  }

  listReleases(
    owner: string,
    repo: string,
    opts: { perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<ReleaseItem[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/releases`, {
      query: { per_page: opts.perPage, page: opts.page },
      signal,
    })
  }

  /** Repositories the authenticated user has starred (`/user/starred`). */
  listStarred(opts: { perPage?: number; page?: number } = {}, signal?: AbortSignal): Promise<GithubResponse<unknown[]>> {
    return this.client.request('/user/starred', { query: { per_page: opts.perPage, page: opts.page }, signal })
  }

  /** Repositories owned by the authenticated user (used to find forks). */
  listOwnedRepositories(
    opts: { perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    const query = { type: 'owner', sort: 'pushed', per_page: opts.perPage, page: opts.page }
    return this.client.request(`/user/repos`, { query, signal })
  }

  /**
   * Repositories accessible to the authenticated user (`/user/repos`) — the
   * only discovery surface that includes their own PRIVATE repositories.
   */
  listMyRepositories(
    opts: { visibility?: string; affiliation?: string; sort?: string; perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request('/user/repos', {
      query: {
        visibility: opts.visibility,
        affiliation: opts.affiliation,
        sort: opts.sort ?? 'updated',
        per_page: opts.perPage,
        page: opts.page,
      },
      signal,
    })
  }

  /** Recursive git tree (Git Data API); `ref` may be a branch/tag/SHA. */
  getTree(owner: string, repo: string, ref: string, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/git/trees/${enc(ref)}`, {
      query: { recursive: '1' },
      signal,
    })
  }

  /** Language breakdown in bytes (`/languages`). */
  listLanguages(owner: string, repo: string, signal?: AbortSignal): Promise<GithubResponse<Record<string, number>>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/languages`, { signal })
  }

  /** Repository contributors, most contributions first. */
  listContributors(
    owner: string,
    repo: string,
    opts: { perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/contributors`, {
      query: { per_page: opts.perPage, page: opts.page },
      signal,
    })
  }

  /** Repository tags (name + sha). */
  listTags(
    owner: string,
    repo: string,
    opts: { perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/tags`, {
      query: { per_page: opts.perPage, page: opts.page },
      signal,
    })
  }

  /**
   * Weekly commit activity for the last year (`/stats/commit_activity`).
   * GitHub computes stats lazily: a cold cache answers 202 with an empty
   * body — the caller should surface that as "pending, retry shortly".
   */
  getCommitActivity(owner: string, repo: string, signal?: AbortSignal): Promise<GithubResponse<unknown[]>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/stats/commit_activity`, { signal })
  }

  /**
   * Repositories the authenticated user watches. The correct endpoint is
   * `/user/subscriptions` — bare `/subscriptions` 404s; it returns
   * repository objects directly, not subscription wrappers.
   */
  listWatched(opts: { perPage?: number; page?: number } = {}, signal?: AbortSignal): Promise<GithubResponse<unknown[]>> {
    return this.client.request('/user/subscriptions', { query: { per_page: opts.perPage, page: opts.page }, signal })
  }

  /**
   * Notifications for the authenticated user (`/notifications`). Default
   * returns unread only; `all` includes already-read items.
   */
  listNotifications(
    opts: { all?: boolean; participating?: boolean; perPage?: number; page?: number } = {},
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown[]>> {
    return this.client.request('/notifications', {
      query: {
        all: opts.all === undefined ? undefined : String(opts.all),
        participating: opts.participating === undefined ? undefined : String(opts.participating),
        per_page: opts.perPage,
        page: opts.page,
      },
      signal,
    })
  }

  /**
   * Sync a fork branch with its upstream via the official merge-upstream
   * endpoint. 204 means already up to date; 409 means manual conflict
   * resolution is required.
   */
  syncFork(owner: string, repo: string, branch: string, signal?: AbortSignal): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/merge-upstream`, {
      method: 'POST',
      body: { branch },
      signal,
    })
  }

  latestRelease(owner: string, repo: string, signal?: AbortSignal): Promise<GithubResponse<ReleaseItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/releases/latest`, { signal })
  }

  /**
   * Create a release. GitHub creates the tag automatically from
   * `target_commitish` (defaults to the default branch) when `tag_name` does
   * not exist yet — one call covers tag + release.
   */
  createRelease(
    owner: string,
    repo: string,
    body: {
      tag_name: string
      target_commitish?: string
      name?: string
      body?: string
      prerelease?: boolean
      make_latest?: 'true' | 'false' | 'legacy'
    },
    signal?: AbortSignal,
  ): Promise<GithubResponse<ReleaseItem>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/releases`, { method: 'POST', body, signal })
  }

  /** Resolve the commit SHA a branch (`heads/x`) or tag points at. */
  async resolveRef(owner: string, repo: string, ref: string, signal?: AbortSignal): Promise<string | undefined> {    const response = await this.client.request<{ object?: { sha?: string } }>(
      `/repos/${enc(owner)}/${enc(repo)}/git/ref/${encodePath(ref.replace(/^refs\//, ''))}`,
      { signal },
    )
    return response.ok ? response.data.object?.sha : undefined
  }

  createBranch(
    owner: string,
    repo: string,
    branch: string,
    fromSha: string,
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${branch}`, sha: fromSha },
      signal,
    })
  }

  createOrUpdateFile(
    owner: string,
    repo: string,
    path: string,
    body: { message: string; contentBase64: string; branch?: string; existingSha?: string },
    signal?: AbortSignal,
  ): Promise<GithubResponse<unknown>> {
    const payload: Record<string, unknown> = { message: body.message, content: body.contentBase64 }
    if (body.branch) payload.branch = body.branch
    if (body.existingSha) payload.sha = body.existingSha
    return this.client.request(`/repos/${enc(owner)}/${enc(repo)}/contents/${encodePath(path)}`, {
      method: 'PUT',
      body: payload,
      signal,
    })
  }

  /**
   * Push multiple files as ONE commit: base commit → new tree → new commit →
   * move branch ref. Returns the new commit SHA on success; domain failures
   * carry the failing GitHub status.
   */
  async pushFiles(
    owner: string,
    repo: string,
    branch: string,
    files: Array<{ path: string; text: string }>,
    message: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; commitSha?: string } | { ok: false; status: number; message: string }> {
    const baseSha = await this.resolveRef(owner, repo, `heads/${branch}`, signal)
    if (!baseSha)
      return {
        ok: false,
        status: 404,
        message: `Branch '${branch}' not found — the repository may be empty. Create it with auto_init (README) or make one initial commit first.`,
      }

    const baseCommit = await this.client.request<{ tree?: { sha?: string } }>(
      `/repos/${enc(owner)}/${enc(repo)}/git/commits/${baseSha}`,
      { signal },
    )
    if (!baseCommit.ok || !baseCommit.data.tree?.sha)
      return { ok: false, status: baseCommit.status, message: 'Failed to read base commit tree' }

    const tree = await this.client.request<{ sha?: string }>(`/repos/${enc(owner)}/${enc(repo)}/git/trees`, {
      method: 'POST',
      body: {
        base_tree: baseCommit.data.tree.sha,
        tree: files.map(file => ({
          path: file.path,
          mode: '100644',
          type: 'blob',
          content: file.text,
        })),
      },
      signal,
    })
    if (!tree.ok || !tree.data.sha) return { ok: false, status: tree.status, message: 'Failed to create tree' }

    const commit = await this.client.request<{ sha?: string }>(`/repos/${enc(owner)}/${enc(repo)}/git/commits`, {
      method: 'POST',
      body: { message, tree: tree.data.sha, parents: [baseSha] },
      signal,
    })
    if (!commit.ok || !commit.data.sha) return { ok: false, status: commit.status, message: 'Failed to create commit' }

    const refUpdate = await this.client.request(`/repos/${enc(owner)}/${enc(repo)}/git/refs/heads/${encodePath(branch)}`, {
      method: 'PATCH',
      body: { sha: commit.data.sha, force: false },
      signal,
    })
    if (!refUpdate.ok) return { ok: false, status: refUpdate.status, message: 'Failed to move branch ref' }
    return { ok: true, commitSha: commit.data.sha }
  }
}
