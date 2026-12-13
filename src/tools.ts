/**
 * Tool definitions for the github-tools plugin.
 *
 * Contract notes (from the DSH tool-authoring reference):
 * - `execute` returns ONLY the canonical JSON value declared by
 *   `output.schema`; human explanation lives in `output.render`.
 * - GitHub-level domain outcomes (404/401/403/422…) become
 *   `{ ok: false, status, message }` canonical values so the model can react
 *   programmatically; only infrastructure failures throw (registry → isError).
 * - `exec.signal` is threaded into every request.
 *
 * Canonical-value discipline: every field is JSON-safe (`JsonValue`) — absent
 * GitHub data becomes `null`, never `undefined`, because the value crosses a
 * lossless-JSON boundary anyway.
 */

import { readdirSync, statSync } from 'node:fs'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

import { cloneRepositoryTool } from './clone.ts'
import type { GithubApi, IssueItem, PullRequestItem, ReleaseItem } from './api.ts'
import type { GithubToolsConfig } from './config.ts'
import { DEFAULT_GUARD_OPTIONS, TagCooldown, makeInProgressChecker, type ActionsGuardOptions, type InProgressChecker } from './guard.ts'

/** One canonical tool-result object: JSON-safe keys only. */
export type Value = Record<string, JsonValue>

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

/** Canonical domain-failure value shared by every tool. */
export interface GithubFailure {
  ok: false
  status: number
  message: string
}

function failure(status: number, data: unknown): Value {
  const message =
    typeof data === 'object' && data !== null && typeof (data as { message?: unknown }).message === 'string'
      ? (data as { message: string }).message
      : `GitHub API returned ${status}`
  return { ok: false, status, message }
}

const TEXT_RENDER = (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function shapeRepo(data: unknown): Value {
  const d = data as Record<string, unknown>
  const license = d.license as { spdx_id?: string } | null | undefined
  const topics = d.topics
  const perms = d.permissions as Record<string, unknown> | undefined
  return {
    full_name: str(d.full_name),
    description: str(d.description),
    stars: num(d.stargazers_count),
    forks: num(d.forks_count),
    open_issues: num(d.open_issues_count),
    default_branch: str(d.default_branch),
    language: str(d.language),
    license: license?.spdx_id ?? null,
    private: d.private === true,
    archived: d.archived === true,
    // Authenticated single-repo fetches carry this; anonymous/list calls
    // don't — null there so callers can distinguish "unknown" from "no".
    permissions:
      perms && typeof perms === 'object'
        ? { admin: perms.admin === true, push: perms.push === true, pull: perms.pull === true }
        : null,
    created_at: str(d.created_at),
    pushed_at: str(d.pushed_at),
    topics: Array.isArray(topics) ? (topics.filter(t => typeof t === 'string') as string[]) : [],
    html_url: str(d.html_url),
  }
}

function shapeCommit(data: unknown): Value {
  const d = data as {
    sha?: string
    html_url?: string
    commit?: { message?: string; author?: { name?: string; date?: string } }
    author?: { login?: string }
  }
  return {
    sha: d.sha ?? null,
    message: d.commit?.message ?? null,
    author: d.author?.login ?? d.commit?.author?.name ?? null,
    date: d.commit?.author?.date ?? null,
    html_url: d.html_url ?? null,
  }
}

function shapeIssue(d: IssueItem): Value {
  return {
    number: num(d.number),
    title: d.title ?? null,
    state: d.state ?? null,
    author: d.user?.login ?? null,
    labels: (d.labels ?? []).map(label => label.name ?? ''),
    created_at: d.created_at ?? null,
    updated_at: d.updated_at ?? null,
    is_pull_request: d.pull_request !== undefined,
    html_url: d.html_url ?? null,
  }
}

function shapePullRequest(d: PullRequestItem): Value {
  return {
    number: num(d.number),
    title: d.title ?? null,
    state: d.state ?? null,
    draft: d.draft === true,
    author: d.user?.login ?? null,
    head: d.head?.ref ?? null,
    base: d.base?.ref ?? null,
    created_at: d.created_at ?? null,
    merged_at: d.merged_at ?? null,
    html_url: d.html_url ?? null,
  }
}

// ---------------------------------------------------------------------------
// write-tool classification (shared with the permission-gate plugin)
// ---------------------------------------------------------------------------

/** Tools that mutate GitHub state; the permission gate keys off this set. */
export const GITHUB_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'github_create_issue',
  'github_update_issue',
  'github_add_issue_comment',
  'github_create_repository',
  'github_create_branch',
  'github_create_or_update_file',
  'github_push_files',
  'github_create_pull_request',
  'github_create_release',
  'github_sync_fork',
  // v1.2.0 — lifecycle + destructive surface. `github_graphql` is classified
  // as a write tool because a GraphQL document can carry a mutation; the gate
  // must inspect it even when the caller only reads.
  'github_merge_pull_request',
  'github_close_pull_request',
  'github_create_pull_request_review',
  'github_delete_file',
  'github_graphql',
])

/** Plain-language (Chinese-first) action labels shown in approval prompts. */
export const GITHUB_WRITE_TOOL_LABELS: Readonly<Record<string, string>> = {
  github_create_issue: '创建 Issue',
  github_update_issue: '修改/关闭 Issue',
  github_add_issue_comment: '在 Issue 下评论',
  github_create_repository: '新建私有仓库',
  github_create_branch: '创建分支',
  github_create_or_update_file: '提交单个文件',
  github_push_files: '一次性提交多个文件到仓库',
  github_create_pull_request: '发起 Pull Request',
  github_create_release: '发布版本 Release',
  github_sync_fork: '从上游同步 fork（仅快进）',
  github_merge_pull_request: '合并 Pull Request（不可撤销）',
  github_close_pull_request: '关闭／重开 Pull Request',
  github_create_pull_request_review: '提交 PR 评审（批准／要求修改／评论）',
  github_delete_file: '删除仓库中的单个文件（不可撤销）',
  github_graphql: '执行 GraphQL 查询（可能含 mutation）',
}

// ---------------------------------------------------------------------------
// Phase 1 — read-only discovery
// ---------------------------------------------------------------------------

/**
 * Probe the configured workspace root on the LOCAL filesystem: does it exist
 * and which project folders does it hold? Best-effort — any failure degrades
 * to `exists: false` rather than throwing, because a not-yet-created folder
 * is a normal state (the agent creates it on first clone).
 */
function probeWorkspace(root: string | null): { exists: boolean; projects: string[] } | null {
  if (!root) return null
  try {
    const stat = statSync(root)
    if (!stat.isDirectory()) return { exists: false, projects: [] }
    const projects = readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => d.name)
      .sort()
      .slice(0, 50)
    return { exists: true, projects }
  } catch {
    return { exists: false, projects: [] }
  }
}

function getMeTool(api: GithubApi, workspaceRoot?: string): ToolDefinition {
  return defineTool({
    name: 'github_get_me',
    description:
      'Check GitHub credentials: returns the authenticated user when a token is configured, or an anonymous notice (60 req/h rate limit, read-only public data) when not. Also reports the configured local workspace root and whether it exists (with the project folders inside). Use this first to diagnose auth problems.',
    parameters: {},
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(_args, exec): Promise<Value> {
      // Local workspace convention travels with the auth probe so recipes can
      // reference it without a separate tool or asking the user every time.
      const root = workspaceRoot?.trim() || null
      const workspace = probeWorkspace(root)
      // Auth-state probe first: an unconfigured credential is a normal state
      // worth answering without burning a rate-limited request (and without
      // surfacing GitHub's 401 as if something were broken).
      const { configured } = await api.describeAuth()
      if (!configured) {
        return {
          ok: true,
          authenticated: false,
          login: null,
          name: null,
          html_url: null,
          workspace_root: root,
          workspace,
          note: 'No credential is configured for this reference. Requests run anonymously: public data only, 60 req/h core limit, and every write tool will fail with 401.',
        }
      }
      const response = await api.getAuthenticatedUser(exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const user = response.data as { login?: string; name?: string; html_url?: string }
      return {
        ok: true,
        authenticated: true,
        login: user.login ?? null,
        name: user.name ?? null,
        html_url: user.html_url ?? null,
        workspace_root: root,
        workspace,
      }
    },
  })
}

function getRepositoryTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_get_repository',
    description:
      'Get metadata for one GitHub repository: stars, forks, default branch, language, license, topics, timestamps.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner login or org name' },
      repo: { type: 'string', required: true, description: 'Repository name' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.getRepository(args.owner, args.repo, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapeRepo(response.data) }
    },
  })
}

function getFileContentsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_get_file_contents',
    description:
      'Read one file from a GitHub repository (UTF-8 text), or list a directory when the path is a folder (empty path = repo root). Files larger than the maxFileBytes setting are truncated.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      path: { type: 'string', required: true, description: 'File or directory path relative to repo root' },
      ref: { type: 'string', description: 'Branch, tag, or commit SHA; defaults to the default branch' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.getFileContents(args.owner, args.repo, args.path, args.ref, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      if (Array.isArray(response.data)) {
        const entries = response.data.map(item => ({
          name: item.name ?? null,
          path: item.path ?? null,
          type: item.type ?? null,
          size: item.size ?? null,
        }))
        return { ok: true, kind: 'directory', path: args.path, entries }
      }
      const file = response.data as {
        content?: string
        encoding?: string
        sha?: string
        size?: number
        path?: string
        html_url?: string
      }
      const decoded =
        file.encoding === 'base64' && typeof file.content === 'string'
          ? Buffer.from(file.content, 'base64').toString('utf8')
          : (file.content ?? '')
      const bytes = Buffer.byteLength(decoded, 'utf8')
      const truncated = bytes > config.maxFileBytes
      return {
        ok: true,
        kind: 'file',
        path: file.path ?? args.path,
        sha: file.sha ?? null,
        size: file.size ?? bytes,
        content: truncated
          ? `${decoded.slice(0, config.maxFileBytes)}\n…[truncated ${bytes - config.maxFileBytes} bytes]`
          : decoded,
        truncated,
        html_url: file.html_url ?? null,
      }
    },
  })
}

function getFileTreeTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  const CAP = 1000
  return defineTool({
    name: 'github_get_file_tree',
    description:
      'Recursively list every file and directory under one ref in a single call (paths relative to repo root) — the fast way to explore an unknown repository before reading specific files.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      ref: { type: 'string', description: 'Branch, tag, or SHA; defaults to the default branch' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      let refName = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : undefined
      if (!refName) {
        const repoResp = await api.getRepository(args.owner, args.repo, exec.signal)
        if (!repoResp.ok) return failure(repoResp.status, repoResp.data)
        refName = str((repoResp.data as Record<string, unknown>).default_branch) || 'main'
      }
      const response = await api.getTree(args.owner, args.repo, refName, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const data = response.data as { tree?: unknown; truncated?: boolean }
      const all = Array.isArray(data.tree) ? (data.tree as Array<Record<string, unknown>>) : []
      const entries = all.slice(0, CAP).map(t => ({
        path: str(t.path),
        type: str(t.type),
        size: t.size == null ? null : num(t.size),
        sha: str(t.sha),
      }))
      const truncated = data.truncated === true || all.length > CAP
      return {
        ok: true,
        ref: refName,
        total: all.length,
        entries_shown: entries.length,
        truncated,
        entries,
        ...(truncated
          ? { note: '树过大被截断——改用分目录 github_get_file_contents 或 github_clone_repository' }
          : {}),
      }
    },
  })
}

function getListLanguagesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_languages',
    description: 'Language breakdown of a repository in bytes, largest first with share percentages — the quickest tech-stack fingerprint.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listLanguages(args.owner, args.repo, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const raw = response.data ?? {}
      const pairs = Object.entries(raw as Record<string, number>)
        .filter(([, bytes]) => typeof bytes === 'number')
        .sort((a, b) => (b[1] as number) - (a[1] as number))
      const total = pairs.reduce((sum, [, b]) => sum + (b as number), 0) || 1
      return {
        ok: true,
        total_bytes: total,
        languages: pairs.map(([language, bytes]) => ({
          language,
          bytes,
          share_percent: Math.round(((bytes as number) / total) * 1000) / 10,
        })),
      }
    },
  })
}

function getListContributorsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_contributors',
    description:
      "List repository contributors ranked by commit count — the core-signals view of who maintains a project. Anonymous GitHub accounts may appear without a login.",
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listContributors(
        args.owner,
        args.repo,
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const rows = Array.isArray(response.data) ? response.data : []
      return {
        ok: true,
        count: rows.length,
        contributors: rows.map(c => {
          const d = c as Record<string, unknown>
          return {
            login: str(d.login),
            contributions: num(d.contributions),
            html_url: str(d.html_url),
          }
        }),
        ...paginationFields(response),
      }
    },
  })
}

function getListTagsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_tags',
    description: 'List repository tags (name + commit sha), newest first — useful for version timelines when releases are not used.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listTags(
        args.owner,
        args.repo,
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const rows = Array.isArray(response.data) ? response.data : []
      return {
        ok: true,
        count: rows.length,
        tags: rows.map(t => {
          const d = t as Record<string, unknown>
          return { name: str(d.name), sha: str(d.sha) }
        }),
        ...paginationFields(response),
      }
    },
  })
}

function getCommitActivityTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_get_commit_activity',
    description:
      'Weekly commit counts for the last year plus rolling totals — the fastest activity/health signal for research. First-ever call may be pending while GitHub computes stats.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.getCommitActivity(args.owner, args.repo, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      // Cold cache: GitHub answers 202 with an empty body.
      if (response.status === 202 || !Array.isArray(response.data)) {
        return {
          ok: true,
          pending: true,
          message: '统计首次生成中（GitHub 冷缓存）——约半分钟后重试本工具即可。',
        }
      }
      // GitHub's stats endpoint returns `week` as Unix seconds; older docs
      // and some mirrors use ISO strings — normalize both to YYYY-MM-DD.
      const isoDay = (v: unknown): string => {
        if (typeof v === 'number') return new Date(v * 1000).toISOString().slice(0, 10)
        return (str(v) ?? '').slice(0, 10)
      }
      const weeks = (response.data as Array<Record<string, unknown>>).map(w => ({
        week: isoDay(w.week),
        commits: num(w.total),
      }))
      const totalsFor = (n: number) =>
        weeks.slice(-n).reduce((sum, w) => sum + (typeof w.commits === 'number' ? w.commits : 0), 0)
      return {
        ok: true,
        pending: false,
        weeks_covered: weeks.length,
        commits_last_4w: totalsFor(4),
        commits_last_12w: totalsFor(12),
        commits_52w: totalsFor(52),
        weekly: weeks,
      }
    },
  })
}

function getListMyRepositoriesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_my_repositories',
    description:
      "List repositories accessible to the authenticated user — including your own PRIVATE repositories, which no other list tool exposes. Call this before asking the user which of their repos they mean.",
    parameters: {
      visibility: { type: 'string', description: "'all' | 'public' | 'private'; default 'all'" },
      affiliation: {
        type: 'string',
        description: "Comma-separated: owner,collaborator,organization_member; default 'owner,collaborator,organization_member'",
      },
      sort: { type: 'string', description: "'updated' | 'full_name' | 'created' | 'pushed'; default 'updated'" },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listMyRepositories(
        {
          visibility: typeof args.visibility === 'string' ? args.visibility : undefined,
          affiliation: typeof args.affiliation === 'string' ? args.affiliation : undefined,
          sort: typeof args.sort === 'string' ? args.sort : undefined,
          perPage: num(args.per_page) ?? undefined,
          page: num(args.page) ?? undefined,
        },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const repos = Array.isArray(response.data) ? response.data : []
      return {
        ok: true,
        count: repos.length,
        repositories: repos.map(r => {
          const d = r as Record<string, unknown>
          return {
            full_name: str(d.full_name),
            private: d.private === true,
            description: str(d.description),
            language: str(d.language),
            pushed_at: str(d.pushed_at),
            html_url: str(d.html_url),
          }
        }),
        ...paginationFields(response),
      }
    },
  })
}

function listCommitsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_commits',
    description: 'List recent commits of a repository branch (sha, message, author, date).',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      sha: { type: 'string', description: 'Branch, tag, or SHA to list from; defaults to the default branch' },
      since: { type: 'string', description: 'Only commits after this ISO 8601 timestamp, e.g. 2026-08-16T00:00:00Z' },
      until: { type: 'string', description: 'Only commits before this ISO 8601 timestamp' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
      page: { type: 'integer', description: 'Page number; results carry has_more/next_page' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const since = typeof args.since === 'string' && args.since.trim() ? args.since.trim() : undefined
      const until = typeof args.until === 'string' && args.until.trim() ? args.until.trim() : undefined
      const response = await api.listCommits(
        args.owner,
        args.repo,
        { sha: args.sha, perPage, since, until, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      return {
        ok: true,
        count: response.data.length,
        items: response.data.map(shapeCommit),
        ...paginationFields(response),
      }
    },
  })
}

function searchRepositoriesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_search_repositories',
    description:
      'Search GitHub repositories. Query uses GitHub search syntax, e.g. "deer-flow language:TypeScript stars:>1000".',
    parameters: {
      query: { type: 'string', required: true, description: 'GitHub repository search query' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const response = await api.searchRepositories(args.query, perPage, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { total_count?: number; items?: unknown[] }
      const total = d.total_count ?? null
      const items = (d.items ?? []).map(shapeRepo)
      if (total === 0) {
        // v1.2.0: zero results are the single most expensive dead end in this
        // surface (repository search is pure AND — stacked words always return
        // nothing). Return the relaxation ladder inline instead of leaving the
        // caller to guess or to go read a reference document. Costs nothing
        // until a query actually misses.
        return {
          ok: true,
          total_count: 0,
          items,
          hint: {
            reason: 'GitHub repository search is pure AND: every extra term narrows the pool, so over-specified queries return 0.',
            relax_steps: [
              'Drop every qualifier (stars:/pushed:/archived:/fork:/language:).',
              'Cut free text down to 1-2 words.',
              'Replace inventing words with a real topic slug: run one broad search (1-2 core words + sort:stars), copy 5-8 topics from the results, then search topic:<slug>.',
              'Switch structure: topic:<slug> ↔ in:name,description.',
            ],
            note: 'Each step at most once. Report which step produced results — "no results" is only honest with the relaxation depth.',
          },
        }
      }
      return { ok: true, total_count: total, items }
    },
  })
}

function searchCodeTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_search_code',
    description:
      'Full-text code search across GitHub (requires authentication for most scopes). Query uses GitHub code search syntax, e.g. "repo:bytedance/deer-flow create_goal". Rate-limited to ~10 req/min.',
    parameters: {
      query: { type: 'string', required: true, description: 'GitHub code search query' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const response = await api.searchCode(args.query, perPage, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { total_count?: number; items?: Array<Record<string, unknown>> }
      return {
        ok: true,
        total_count: d.total_count ?? null,
        items: (d.items ?? []).map(item => ({
          repository: str((item.repository as { full_name?: unknown } | undefined)?.full_name),
          path: str(item.path),
          sha: str(item.sha),
          html_url: str(item.html_url),
        })),
      }
    },
  })
}

function searchIssuesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_search_issues',
    description:
      'Search GitHub issues AND pull requests. Query uses GitHub search syntax, e.g. "repo:bytedance/deer-flow is:issue is:open sandbox".',
    parameters: {
      query: { type: 'string', required: true, description: 'GitHub issue/PR search query' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const response = await api.searchIssues(args.query, perPage, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { total_count?: number; items?: IssueItem[] }
      return { ok: true, total_count: d.total_count ?? null, items: (d.items ?? []).map(shapeIssue) }
    },
  })
}

// ---------------------------------------------------------------------------
// Phase 2 — issues (list/get read; create/update/comment write)
// ---------------------------------------------------------------------------

function listIssuesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_issues',
    description:
      'List issues of one repository (pull requests are excluded; use github_search_issues for those).',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by state; defaults to open' },
      labels: { type: 'string', description: 'Comma-separated label names to filter by' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
      page: { type: 'integer', description: 'Page number; results carry has_more/next_page' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const response = await api.listIssues(
        args.owner,
        args.repo,
        { state: args.state, labels: args.labels, perPage, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const raw = response.data as IssueItem[]
      const items = raw.filter(item => item.pull_request === undefined)
      return {
        ok: true,
        count: items.length,
        // GitHub mixes pull requests into the issues endpoint; make the
        // filtering visible so an empty page is never mistaken for "no
        // issues exist".
        prs_excluded: raw.length - items.length,
        ...(raw.length > 0 && items.length === 0
          ? {
              note:
                'Every entry on this page was a pull request (GitHub mixes them in). Raise per_page/page, or use github_search_issues with "is:issue".',
            }
          : {}),
        items: items.map(shapeIssue),
        ...paginationFields(response),
      }
    },
  })
}

function getIssueTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_get_issue',
    description: 'Get one issue (or pull request) by number: title, body, state, labels, author.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      issue_number: { type: 'integer', required: true, description: 'Issue or PR number' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.getIssue(args.owner, args.repo, args.issue_number, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapeIssue(response.data), body: response.data.body ?? null }
    },
  })
}

function createIssueTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_issue',
    description: 'Create a new issue in a repository. Requires a configured token with repo scope.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      title: { type: 'string', required: true, description: 'Issue title' },
      body: { type: 'string', description: 'Issue body (Markdown)' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Label names to attach' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.createIssue(
        args.owner,
        args.repo,
        { title: args.title, body: args.body, labels: args.labels },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapeIssue(response.data) }
    },
  })
}

function updateIssueTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_update_issue',
    description: 'Update an existing issue: change state (open/closed), title, body, or labels.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      issue_number: { type: 'integer', required: true, description: 'Issue number' },
      state: { type: 'string', enum: ['open', 'closed'], description: 'New state' },
      title: { type: 'string', description: 'New title' },
      body: { type: 'string', description: 'New body (Markdown)' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Replacement label set' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.updateIssue(
        args.owner,
        args.repo,
        args.issue_number,
        { state: args.state, title: args.title, body: args.body, labels: args.labels },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapeIssue(response.data) }
    },
  })
}

function addIssueCommentTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_add_issue_comment',
    description: 'Post a Markdown comment on an issue or pull request.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      issue_number: { type: 'integer', required: true, description: 'Issue or PR number' },
      body: { type: 'string', required: true, description: 'Comment body (Markdown)' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.addIssueComment(args.owner, args.repo, args.issue_number, args.body, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { html_url?: string; id?: number }
      return { ok: true, comment_url: d.html_url ?? null, id: d.id ?? null }
    },
  })
}

// ---------------------------------------------------------------------------
// Phase 3 — pulls + git data (gated by enableGitDataTools, default off)
// ---------------------------------------------------------------------------

/**
 * Account-level write: create a NEW PRIVATE repository under the
 * authenticated user. The request hard-codes `private: true` and the tool
 * exposes no visibility argument — public repos stay a manual web action.
 */
function createRepositoryTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_repository',
    description:
      'Create a NEW PRIVATE repository under the authenticated user. Always private — this tool cannot create public repositories. Requires the token to carry Administration (rw).',
    parameters: {
      name: { type: 'string', required: true, description: 'Repository name (letters, digits, hyphens, underscores, dots)' },
      description: { type: 'string', description: 'Short repository description' },
      auto_init: { type: 'boolean', description: 'Initialize with a README so the first upload can target main; defaults to true' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) {
        return { ok: false, status: 400, message: 'name is required and may only contain letters, digits, "-", "_" and "."' }
      }
      const description = typeof args.description === 'string' ? args.description.trim() : undefined
      const autoInit = args.auto_init === undefined ? true : args.auto_init === true
      const response = await api.createRepository(
        { name, ...(description ? { description } : {}), auto_init: autoInit },
        exec.signal,
      )
      if (!response.ok) {
        const data = response.data as {
          message?: string
          errors?: Array<{ message?: string; code?: string }>
        }
        const blob = [data.message, ...(data.errors ?? []).map(e => e.message)].filter(Boolean).join(' ')
        // GitHub signals duplicates via errors[].code = 'already_exists'
        // (underscored), not via the human-readable message.
        const alreadyExists =
          response.status === 422 &&
          (/already.?exists/i.test(blob) || (data.errors ?? []).some(e => e.code === 'already_exists'))
        return {
          ok: false,
          status: response.status,
          ...(alreadyExists ? { code: 'already_exists' } : {}),
          message: alreadyExists
            ? `Repository '${name}' already exists under your account — reuse it or pick another name.`
            : blob || 'repository creation failed',
        }
      }
      const repo = response.data as { full_name?: string; html_url?: string; owner?: { login?: string } }
      return {
        ok: true,
        full_name: repo.full_name ?? null,
        html_url: repo.html_url ?? null,
        private: true,
        owner: repo.owner?.login ?? null,
        note: 'Created as PRIVATE. Push project files next with github_push_files (owner = your login, repo = the name above).',
      }
    },
  })
}

function listPullRequestsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_pull_requests',
    description: 'List pull requests of one repository.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by state; defaults to open' },
      per_page: { type: 'integer', description: `Results per page (1-${config.maxPerPage})` },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const perPage = clampPerPage(args.per_page, config)
      const response = await api.listPullRequests(args.owner, args.repo, { state: args.state, perPage }, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, items: response.data.map(shapePullRequest) }
    },
  })
}

function getPullRequestTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_get_pull_request',
    description: 'Get one pull request by number: title, state, draft, head/base branches, author.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      pull_number: { type: 'integer', required: true, description: 'Pull request number' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.getPullRequest(args.owner, args.repo, args.pull_number, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapePullRequest(response.data) }
    },
  })
}

async function defaultBranch(
  api: GithubApi,
  owner: string,
  repo: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const response = await api.getRepository(owner, repo, signal)
  if (!response.ok) return undefined
  const d = response.data as { default_branch?: string }
  return d.default_branch
}

function createBranchTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_branch',
    description: 'Create a new branch from an existing branch, tag, or commit SHA.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      branch: { type: 'string', required: true, description: 'New branch name' },
      from_branch: { type: 'string', description: 'Source branch/tag/SHA; defaults to the default branch' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const from = args.from_branch ?? (await defaultBranch(api, args.owner, args.repo, exec.signal))
      if (!from) {
        return { ok: false, status: 404, message: 'Could not resolve the default branch; pass from_branch explicitly.' }
      }
      let sha = await api.resolveRef(args.owner, args.repo, `heads/${from}`, exec.signal)
      if (!sha) sha = await api.resolveRef(args.owner, args.repo, from, exec.signal)
      if (!sha) return { ok: false, status: 404, message: `Source ref '${from}' not found` }
      const response = await api.createBranch(args.owner, args.repo, args.branch, sha, exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, branch: args.branch, from, sha }
    },
  })
}

function createOrUpdateFileTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_or_update_file',
    description:
      'Create or replace ONE file in a repository and commit it. Provide existing_sha to replace an existing file (fetch it first via github_get_file_contents). For multiple files in one commit use github_push_files.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      path: { type: 'string', required: true, description: 'File path in the repository' },
      content: { type: 'string', required: true, description: 'Full UTF-8 file content' },
      message: { type: 'string', required: true, description: 'Commit message' },
      branch: { type: 'string', description: 'Target branch; defaults to the default branch' },
      existing_sha: { type: 'string', description: 'Blob SHA of the file being replaced (required for updates)' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.createOrUpdateFile(
        args.owner,
        args.repo,
        args.path,
        {
          message: args.message,
          contentBase64: Buffer.from(args.content, 'utf8').toString('base64'),
          branch: args.branch,
          existingSha: args.existing_sha,
        },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as {
        content?: { html_url?: string; sha?: string }
        commit?: { sha?: string; html_url?: string }
      }
      return {
        ok: true,
        path: args.path,
        file_sha: d.content?.sha ?? null,
        commit_sha: d.commit?.sha ?? null,
        commit_url: d.commit?.html_url ?? null,
      }
    },
  })
}

function pushFilesTool(api: GithubApi, checkInProgress: InProgressChecker): ToolDefinition {
  return defineTool({
    name: 'github_push_files',
    description: 'Commit MULTIPLE files to a branch as a single commit (atomic tree/commit/ref update).',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      branch: { type: 'string', required: true, description: 'Target branch (must exist)' },
      message: { type: 'string', required: true, description: 'Commit message' },
      files: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            text: { type: 'string' },
          },
          additionalProperties: false,
        },
        description: 'Files to write: [{ path, text }] (UTF-8 content)',
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      // Hand-checked constraint the DSL cannot express on array items.
      const invalid = args.files.findIndex(file => typeof file.path !== 'string' || typeof file.text !== 'string')
      if (invalid >= 0) {
        return { ok: false, status: 400, message: `files[${invalid}] must carry both 'path' and 'text' strings.` }
      }
      // Actions-cost guard (v0.8.1): a push that stacks onto running jobs
      // wastes already-billed minutes. Fail-open by design — see guard.ts.
      const verdict = await checkInProgress(args.owner, args.repo, exec.signal)
      if (verdict.blocked) {
        // `running` is a JSON-safe summary; the tool DSL's Value type just
        // needs the cast (output schema is additionalProperties: true).
        return { ok: false, status: 409, code: verdict.code, message: verdict.message, running: verdict.runs as unknown as JsonValue }
      }
      const files = args.files.map(file => ({ path: file.path as string, text: file.text as string }))
      const result = await api.pushFiles(args.owner, args.repo, args.branch, files, args.message, exec.signal)
      if (!result.ok) return { ok: false, status: result.status, message: result.message }
      const sha = result.commitSha ?? null
      return {
        ok: true,
        branch: args.branch,
        commit_sha: sha,
        commit_url: sha ? `https://github.com/${args.owner}/${args.repo}/commit/${sha}` : null,
        files: files.map(f => f.path),
      }
    },
  })
}

function createPullRequestTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_pull_request',
    description: 'Open a pull request from a head branch into a base branch.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      title: { type: 'string', required: true, description: 'Pull request title' },
      head: { type: 'string', required: true, description: 'Source branch' },
      base: { type: 'string', required: true, description: 'Target branch' },
      body: { type: 'string', description: 'Pull request description (Markdown)' },
      draft: { type: 'boolean', description: 'Create as a draft PR' },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: TEXT_RENDER,
    },
    async execute(args, exec): Promise<Value> {
      const response = await api.createPullRequest(
        args.owner,
        args.repo,
        { title: args.title, head: args.head, base: args.base, body: args.body, draft: args.draft },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapePullRequest(response.data) }
    },
  })
}

// ---------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------

/** Canonical branch row (name + head commit). */
function shapeBranch(data: unknown): Value {
  const d = data as { name?: string; commit?: { sha?: string }; protected?: boolean }
  return { name: str(d.name), head_sha: str(d.commit?.sha), protected: d.protected === true }
}

/** Canonical single-commit detail (message / author / stats / changed files). */
function shapeCommitDetail(data: unknown): Value {
  const d = data as {
    sha?: string
    html_url?: string
    commit?: { message?: string; author?: { name?: string; date?: string } }
    author?: { login?: string } | null
    stats?: { additions?: number; deletions?: number; total?: number }
    files?: Array<{ filename?: string; status?: string; additions?: number; deletions?: number }>
  }
  const files = Array.isArray(d.files) ? d.files : []
  return {
    sha: str(d.sha),
    message: str(d.commit?.message),
    author_login: d.author?.login ?? null,
    author_name: d.commit?.author?.name ?? null,
    date: d.commit?.author?.date ?? null,
    additions: num(d.stats?.additions),
    deletions: num(d.stats?.deletions),
    changed_files: files.length === 0 ? null : files.length,
    files: files.slice(0, 100).map(file => ({
      filename: str(file.filename),
      status: str(file.status),
      additions: num(file.additions),
      deletions: num(file.deletions),
    })),
    html_url: str(d.html_url),
  }
}

function listBranchesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_branches',
    description: 'List a repository\'s branches with their head commit SHA. Pair with github_create_branch / github_push_files.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listBranches(
        String(args.owner),
        String(args.repo),
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const branches = Array.isArray(response.data) ? response.data : []
      return { ok: true, count: branches.length, branches: branches.map(shapeBranch), ...paginationFields(response) }
    },
  })
}

function getCommitTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_get_commit',
    description:
      'Get ONE commit by SHA, branch, or tag: message, author, line stats and the changed files. Use github_list_commits to find the SHA first.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      ref: { type: 'string', required: true, description: 'Commit SHA, branch name, or tag' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.getCommit(String(args.owner), String(args.repo), String(args.ref), exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, ...shapeCommitDetail(response.data) }
    },
  })
}

/** Resource families that actually gate this plugin's tools. */
const NOTABLE_RATE_LIMIT_FAMILIES = ['core', 'search', 'graphql', 'code_search', 'integration_manifest']

function getRateLimitTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_get_rate_limit',
    description:
      'Remaining GitHub API request budget, per resource family, with reset timestamps. Costs no quota. By default returns only the families this plugin can exhaust (core / search / graphql / code_search / integration_manifest) plus any other family already at zero; pass include_all for the full table. Call it when requests start failing 403/429 to learn how long to wait instead of guessing.',
    parameters: {
      include_all: {
        type: 'boolean',
        description: 'Return every resource family GitHub reports (16+), not just the relevant ones. Default false.',
      },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.getRateLimit(exec.signal)
      if (!response.ok) return failure(response.status, response.data)
      const data = response.data as {
        resources?: Record<string, { limit?: number; remaining?: number; used?: number; reset?: number }>
      }
      const all = data.resources ?? {}
      const includeAll = args.include_all === true
      const projected: Record<string, JsonValue> = {}
      for (const [name, entry] of Object.entries(all)) {
        // Default view: the families this plugin's tools consume, plus any
        // family that is already exhausted (its zero is the actionable fact).
        const notable = NOTABLE_RATE_LIMIT_FAMILIES.includes(name)
        const exhausted = typeof entry.remaining === 'number' && entry.remaining === 0
        if (!includeAll && !notable && !exhausted) continue
        projected[name] = {
          limit: num(entry.limit),
          remaining: num(entry.remaining),
          reset_iso: typeof entry.reset === 'number' ? new Date(entry.reset * 1000).toISOString() : null,
        }
      }
      return {
        ok: true,
        resources: projected,
        families_omitted: includeAll ? 0 : Object.keys(all).length - Object.keys(projected).length,
      }
    },
  })
}

function mergePullRequestTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_merge_pull_request',
    description:
      'Merge a pull request. Returns merged: true on success; 405 means GitHub considers it not mergeable (conflicts / failing required checks), 409 means the head branch is behind base. Irreversible — requires the destructive switch.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      pull_number: { type: 'integer', required: true, description: 'Pull request number' },
      merge_method: {
        type: 'string',
        enum: ['merge', 'squash', 'rebase'],
        description: 'Merge strategy; defaults to merge',
      },
      commit_title: { type: 'string', description: 'Title for the merge commit' },
      commit_message: { type: 'string', description: 'Extra detail for the merge commit message' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const method = args.merge_method as 'merge' | 'squash' | 'rebase' | undefined
      const response = await api.mergePullRequest(
        String(args.owner),
        String(args.repo),
        Number(args.pull_number),
        { merge_method: method, commit_title: args.commit_title, commit_message: args.commit_message },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { merged?: boolean; message?: string; sha?: string }
      return { ok: true, merged: d.merged === true, merge_sha: str(d.sha), message: str(d.message) }
    },
  })
}

function closePullRequestTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_close_pull_request',
    description:
      'Close a pull request WITHOUT merging (state=closed), or reopen it with reopen: true. Commenting on a PR uses github_add_issue_comment (PRs share the issues comment endpoint).',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      pull_number: { type: 'integer', required: true, description: 'Pull request number' },
      reopen: { type: 'boolean', description: 'Reopen instead of closing (default false)' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const state = args.reopen === true ? 'open' : 'closed'
      const response = await api.updatePullRequest(
        String(args.owner),
        String(args.repo),
        Number(args.pull_number),
        { state },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      return { ok: true, state: str((response.data as { state?: string }).state) ?? state }
    },
  })
}

function createPullRequestReviewTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_create_pull_request_review',
    description:
      'Submit a review on a pull request: APPROVE, REQUEST_CHANGES, or COMMENT (a review-level comment). GitHub answers 422 when it refuses — e.g. approving your own PR, or a COMMENT review without body. Line comments are not supported here (use the body).',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      pull_number: { type: 'integer', required: true, description: 'Pull request number' },
      event: {
        type: 'string',
        enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'],
        description: 'Review verdict; defaults to COMMENT',
      },
      body: { type: 'string', description: 'Review body (Markdown); required for REQUEST_CHANGES and COMMENT' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const event = (args.event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' | undefined) ?? 'COMMENT'
      if (event !== 'APPROVE' && !args.body) {
        return { ok: false, status: 400, message: `A body is required for event ${event}.` }
      }
      const response = await api.createPullRequestReview(
        String(args.owner),
        String(args.repo),
        Number(args.pull_number),
        { body: args.body, event },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { id?: number; state?: string; html_url?: string }
      return { ok: true, review_id: num(d.id), state: str(d.state), html_url: str(d.html_url) }
    },
  })
}

function deleteFileTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_delete_file',
    description:
      'Delete ONE repository file with a commit. Pass the file blob SHA (read it first with github_get_file_contents) when the branch is not the default one. Irreversible through the API — only a new commit restores the file. Requires the destructive switch.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      path: { type: 'string', required: true, description: 'File path in the repository' },
      message: { type: 'string', required: true, description: 'Commit message' },
      branch: { type: 'string', description: 'Target branch; defaults to the default branch' },
      sha: { type: 'string', description: 'Blob SHA of the file being deleted (required on non-default branches)' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.deleteFile(
        String(args.owner),
        String(args.repo),
        String(args.path),
        { message: String(args.message), branch: args.branch, sha: args.sha },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const d = response.data as { commit?: { sha?: string; html_url?: string } }
      return {
        ok: true,
        path: String(args.path),
        commit_sha: str(d.commit?.sha),
        commit_url: str(d.commit?.html_url),
      }
    },
  })
}

function graphqlTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_graphql',
    description:
      'Run a raw GitHub GraphQL (v4) query for fields the REST tools cannot reach (discussions, project items, contribution graphs). The document is sent verbatim: a `mutation` is possible with a token, so this tool is classified as a write tool and always passes the permission gate. Prefer the typed github_* REST tools whenever they cover the need.',
    parameters: {
      query: { type: 'string', required: true, description: 'GraphQL document (query { ... } or mutation { ... })' },
      variables: {
        type: 'string',
        description: 'Optional JSON object string of GraphQL variables, e.g. {"owner":"vclike"}',
      },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const document = String(args.query ?? '')
      if (!document.trim()) return { ok: false, status: 400, message: 'query must not be empty.' }
      let variables: Record<string, unknown> | undefined
      if (typeof args.variables === 'string' && args.variables.trim()) {
        try {
          const parsed: unknown = JSON.parse(args.variables)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, status: 400, message: 'variables must be a JSON object string.' }
          }
          variables = parsed as Record<string, unknown>
        } catch {
          return { ok: false, status: 400, message: 'variables is not valid JSON.' }
        }
      }
      const response = await api.graphql(document, variables, exec.signal)
      if (!response.ok) {
        const data = response.data as { message?: string; errors?: unknown }
        return {
          ok: false,
          status: response.status,
          message: typeof data.message === 'string' ? data.message : `GitHub GraphQL returned ${response.status}`,
          ...(Array.isArray(data.errors) ? { errors: data.errors as unknown as JsonValue } : {}),
        }
      }
      const data = response.data as { data?: unknown; errors?: unknown }
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        return {
          ok: false,
          status: 200,
          message: 'GraphQL returned errors (HTTP 200)',
          errors: data.errors as unknown as JsonValue,
        }
      }
      return { ok: true, data: (data.data ?? data) as JsonValue }
    },
  })
}

function clampPerPage(value: number | undefined, config: GithubToolsConfig): number {
  if (value === undefined || !Number.isFinite(value)) return Math.min(10, config.maxPerPage)
  return Math.max(1, Math.min(Math.floor(value), config.maxPerPage))
}

/**
 * Pagination awareness from the RFC 5988 Link header: a `rel="next"` entry
 * means more results exist beyond this page. Returns the next page number,
 * or null when this is the last page (or the header was absent).
 */
function nextPageFromLink(link: string | null | undefined): number | null {
  if (!link) return null
  for (const part of link.split(',')) {
    const m = part.match(/<[^>]*[?&]page=(\d+)[^>]*>\s*;\s*rel="next"/i)
    if (m) return Number(m[1])
  }
  return null
}

/** Canonical pagination fields appended to every paged list result. */
function paginationFields(response: { link?: string | null }): { has_more: boolean; next_page: number | null } {
  const next = nextPageFromLink(response.link)
  return { has_more: next !== null, next_page: next }
}

/** All tool factories grouped by phase for registration-time gating. */
function shapeRelease(data: unknown, includeBody = true): Value {
  const d = data as ReleaseItem
  return {
    id: num(d.id),
    tag_name: str(d.tag_name),
    name: d.name ?? null,
    draft: d.draft === true,
    prerelease: d.prerelease === true,
    created_at: str(d.created_at),
    published_at: str(d.published_at),
    html_url: str(d.html_url),
    ...(includeBody ? { body: d.body ?? null } : { body_omitted: true }),
  }
}

function listReleasesTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_releases',
    description:
      'List releases of a repository, newest first. Use for release tracking / weekly digests; for just the newest one prefer github_latest_release.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner (user or org)' },
      repo: { type: 'string', required: true },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 10)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listReleases(
        String(args.owner),
        String(args.repo),
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const releases = Array.isArray(response.data) ? response.data : []
      return {
        ok: true,
        count: releases.length,
        releases: releases.map(r => shapeRelease(r)),
        ...paginationFields(response),
      }
    },
  })
}

function latestReleaseTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_latest_release',
    description:
      "Get the latest published release of a repository. A repository with no releases resolves ok with has_releases: false (not an error). Release notes body is omitted unless include_body is true — request it only when you need the full notes.",
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner (user or org)' },
      repo: { type: 'string', required: true },
      include_body: {
        type: 'boolean',
        description: 'Include the full release-notes body (can be long); default false',
      },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.latestRelease(String(args.owner), String(args.repo), exec.signal)
      if (!response.ok && response.status === 404) {
        return {
          ok: true,
          has_releases: false,
          note: `No published releases in ${args.owner}/${args.repo} yet.`,
        }
      }
      if (!response.ok) return failure(response.status, response.data)
      const shaped = shapeRelease(response.data, args.include_body === true)
      return { ok: true, has_releases: true, ...shaped }
    },
  })
}

function createReleaseTool(api: GithubApi, checkInProgress: InProgressChecker, tagCooldown: TagCooldown): ToolDefinition {
  return defineTool({
    name: 'github_create_release',
    description:
      "Create a release. When the tag does not exist yet GitHub creates it automatically from target_commitish (defaults to the repository's default branch), so one call covers tag + release. Drafts and prereleases supported.",
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner (user or org)' },
      repo: { type: 'string', required: true },
      tag_name: { type: 'string', required: true, description: "Tag name, e.g. v1.0.0 — created automatically when missing" },
      target_commitish: {
        type: 'string',
        description: 'Branch name or commit SHA to tag; defaults to the default branch. Ignored when the tag already exists',
      },
      name: { type: 'string', description: 'Release title; defaults to tag_name' },
      body: { type: 'string', description: 'Release notes (markdown)' },
      prerelease: { type: 'boolean', description: 'Mark as prerelease; default false' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const tagName = typeof args.tag_name === 'string' ? args.tag_name.trim() : ''
      if (!tagName) return { ok: false, status: 400, message: "tag_name is required (e.g. 'v1.0.0')." }
      // Actions-cost guard (v0.8.1): creating a tag fires the release
      // workflow, so the same in-progress stacking check as push_files
      // applies; plus a cooldown against rapid re-firing of the same tag.
      const cooldownKey = `${String(args.owner)}/${String(args.repo)}#${tagName}`
      const cooldownVerdict = tagCooldown.checkBlocked(cooldownKey)
      if (cooldownVerdict.blocked) {
        return { ok: false, status: 429, code: cooldownVerdict.code, message: cooldownVerdict.message }
      }
      const verdict = await checkInProgress(String(args.owner), String(args.repo), exec.signal)
      if (verdict.blocked) {
        return { ok: false, status: 409, code: verdict.code, message: verdict.message, running: verdict.runs as unknown as JsonValue }
      }
      const response = await api.createRelease(
        String(args.owner),
        String(args.repo),
        {
          tag_name: tagName,
          ...(typeof args.target_commitish === 'string' && args.target_commitish.trim()
            ? { target_commitish: args.target_commitish.trim() }
            : {}),
          ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name.trim() } : {}),
          ...(typeof args.body === 'string' ? { body: args.body } : {}),
          ...(args.prerelease === true ? { prerelease: true } : {}),
        },
        exec.signal,
      )
      if (!response.ok) {
        const data = response.data as {
          message?: string
          errors?: Array<{ message?: string; code?: string }>
        }
        const blob = [data.message, ...(data.errors ?? []).map(e => e.message)].filter(Boolean).join(' ')
        // GitHub signals duplicates via errors[].code = 'already_exists'
        // (underscored), not via the human-readable message.
        const alreadyExists =
          response.status === 422 &&
          (/already.?exists/i.test(blob) || (data.errors ?? []).some(e => e.code === 'already_exists'))
        return {
          ok: false,
          status: response.status,
          ...(alreadyExists ? { code: 'tag_already_exists' } : {}),
          message: alreadyExists
            ? `Tag '${tagName}' already exists — use a new version or fetch github_list_releases to inspect it.`
            : blob || 'release creation failed',
        }
      }
      const shaped = shapeRelease(response.data)
      // Only a successful creation consumes the cooldown window.
      tagCooldown.mark(cooldownKey)
      return {
        ok: true,
        ...shaped,
        note: 'Tag created automatically with this release if it did not exist before.',
      }
    },
  })
}

function listStarredTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_starred',
    description:
      'List repositories the authenticated user has starred (most recently starred first). This is the natural watchlist for tracking digests. Anonymous mode cannot call this.',
    parameters: {
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listStarred(
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const repos = Array.isArray(response.data) ? response.data : []
      return {
        ok: true,
        count: repos.length,
        repos: repos.map(shapeRepo),
        ...paginationFields(response),
      }
    },
  })
}

function listForksTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_forks',
    description:
      "List the authenticated user's forked repositories with upstream freshness: parent repository and whether the upstream has been pushed to more recently than your fork (a lightweight hint, not an exact commit diff). Pair with github_sync_fork to bring a fork up to date.",
    parameters: {
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listOwnedRepositories(
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const repos = Array.isArray(response.data) ? response.data : []
      const forkRows = repos.filter(r => (r as { fork?: boolean }).fork === true)
      // List endpoints omit `parent`; single-repo fetches carry it. Enrich
      // small result sets so upstream_newer is meaningful; large sets keep
      // null parents with an explicit note instead of silent staleness.
      const details = new Map<string, unknown>()
      if (forkRows.length > 0 && forkRows.length <= 10) {
        for (const row of forkRows) {
          const fullName = (row as { full_name?: string }).full_name
          if (!fullName || !fullName.includes('/')) continue
          const [o, ...rest] = fullName.split('/')
          if (!o) continue
          const detail = await api.getRepository(o, rest.join('/'), exec.signal)
          if (detail.ok) details.set(fullName, detail.data)
        }
      }
      let enrichmentFailed = false
      const forks = forkRows.map(raw => {
        const r = raw as {
          full_name?: string
          html_url?: string
          pushed_at?: string
          parent?: { full_name?: string; pushed_at?: string; html_url?: string } | undefined
        }
        let parent = r.parent
        if (!parent && r.full_name && details.has(r.full_name)) {
          const d = details.get(r.full_name) as typeof r
          parent = d?.parent
        }
        if (!parent && r.full_name) enrichmentFailed = true
        const mine = str(r.pushed_at) ?? ''
        const upstream = str(parent?.pushed_at) ?? ''
        return {
          full_name: str(r.full_name),
          html_url: str(r.html_url),
          pushed_at: mine || null,
          parent_full_name: str(parent?.full_name),
          parent_html_url: str(parent?.html_url),
          parent_pushed_at: upstream || null,
          upstream_newer: Boolean(upstream && (!mine || upstream > mine)),
        }
      })
      return {
        ok: true,
        count: forks.length,
        stale_count: forks.filter(f => f.upstream_newer).length,
        ...(enrichmentFailed
          ? { note: 'Some upstream details could not be fetched (parent fields may be null).' }
          : {}),
        ...paginationFields(response),
        forks,
      }
    },
  })
}

function listWatchedTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_watched',
    description:
      'List repositories the authenticated user watches (notification subscriptions). Note: watching is opt-in on GitHub — many users never watch anything; star lists are usually the better tracking source.',
    parameters: {
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listWatched(
        { perPage: num(args.per_page) ?? undefined, page: num(args.page) ?? undefined },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      // /user/subscriptions returns repository objects directly (no
      // subscription wrapper); tolerate a wrapped shape defensively.
      const subs = Array.isArray(response.data) ? response.data : []
      const items = subs.map(raw => {
        const s = raw as {
          reason?: string
          full_name?: string
          html_url?: string
          pushed_at?: string
          repository?: { full_name?: string; html_url?: string; pushed_at?: string }
        }
        const repo = s.repository ?? s
        return {
          full_name: str(repo.full_name),
          html_url: str(repo.html_url),
          pushed_at: str(repo.pushed_at),
          ...(s.reason ? { reason: str(s.reason) } : {}),
        }
      })
      return { ok: true, count: items.length, subscriptions: items, ...paginationFields(response) }
    },
  })
}

function listNotificationsTool(api: GithubApi, config: GithubToolsConfig): ToolDefinition {
  return defineTool({
    name: 'github_list_notifications',
    description:
      "List the authenticated user's notifications (the watch inbox). Default returns unread only; pass all:true to include read ones. Pair with github_list_watched for subscriptions and github_get_issue to inspect an Issue subject.",
    parameters: {
      all: { type: 'boolean', description: 'Include notifications already marked as read; default false (unread only)' },
      participating: { type: 'boolean', description: 'Only notifications in which the user directly participates' },
      per_page: { type: 'number', description: `1-${config.maxPerPage}, default ${Math.min(config.maxPerPage, 30)}` },
      page: { type: 'number', description: 'Page number; results carry has_more/next_page' },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const response = await api.listNotifications(
        {
          all: args.all === true ? true : undefined,
          participating: args.participating === true ? true : undefined,
          perPage: num(args.per_page) ?? undefined,
          page: num(args.page) ?? undefined,
        },
        exec.signal,
      )
      if (!response.ok) return failure(response.status, response.data)
      const rows = Array.isArray(response.data) ? response.data : []
      const items = rows.map(raw => {
        const n = raw as {
          id?: string | number
          unread?: boolean
          reason?: string
          updated_at?: string
          subject?: { title?: string; type?: string; url?: string }
          repository?: { full_name?: string; html_url?: string }
        }
        return {
          id: str(n.id),
          unread: n.unread === true,
          reason: str(n.reason),
          updated_at: str(n.updated_at),
          subject_title: str(n.subject?.title),
          subject_type: str(n.subject?.type),
          subject_url: str(n.subject?.url),
          repo_full_name: str(n.repository?.full_name),
          repo_html_url: str(n.repository?.html_url),
        }
      })
      return {
        ok: true,
        count: items.length,
        unread_count: items.filter(i => i.unread).length,
        notifications: items,
        ...paginationFields(response),
      }
    },
  })
}

function syncForkTool(api: GithubApi): ToolDefinition {
  return defineTool({
    name: 'github_sync_fork',
    description:
      "Sync a forked repository's branch with its upstream using GitHub's merge-upstream. Fast-forward merges only — conflicting changes require manual resolution (reported as merge_conflict).",
    parameters: {
      owner: { type: 'string', required: true, description: 'YOUR username (the fork owner)' },
      repo: { type: 'string', required: true, description: 'The fork repository name' },
      branch: { type: 'string', required: true, description: "Branch of YOUR fork to sync, e.g. 'main'" },
    },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: TEXT_RENDER },
    async execute(args, exec): Promise<Value> {
      const branch = typeof args.branch === 'string' ? args.branch.trim() : ''
      if (!branch) return { ok: false, status: 400, message: "branch is required (e.g. 'main')." }
      const response = await api.syncFork(String(args.owner), String(args.repo), branch, exec.signal)
      if (!response.ok && response.status !== 204) {
        const data = response.data as { message?: string }
        if (response.status === 409) {
          return {
            ok: false,
            status: 409,
            code: 'merge_conflict',
            message: `Upstream changes to '${branch}' conflict with your fork — resolve manually on GitHub or locally.`,
          }
        }
        return { ok: false, status: response.status, message: data.message ?? `sync failed (${response.status})` }
      }
      const data = (response.data ?? {}) as { message?: string; merge_type?: string }
      const upToDate = response.status === 204 || /already/i.test(data.message ?? '')
      return {
        ok: true,
        synced: !upToDate,
        merge_type: data.merge_type ?? null,
        message: upToDate ? `'${branch}' is already up to date with upstream.` : `Synced '${branch}' from upstream.`,
      }
    },
  })
}

export function buildGithubTools(
  api: GithubApi,
  config: GithubToolsConfig,
  section: {
    enableIssueWrites: boolean
    enableGitDataTools: boolean
    enableRepoCreation?: boolean
    enableCloneTools?: boolean
    /** Read-only pull-request tools; independent of every write switch. */
    enablePullRequestReads?: boolean
    /** Merge PR / close PR / delete file. */
    enableDestructiveTools?: boolean
    /** Raw GraphQL (write-shaped: can express mutations). */
    enableGraphql?: boolean
    /** User-layer override for the workspace convention (wins over config). */
    workspaceRoot?: string
    /** User-layer Actions-cost-guard switch (wins over config). */
    actionsGuardEnabled?: boolean
    /** User-layer tag cooldown override in minutes (wins over config). */
    actionsGuardTagCooldownMinutes?: number
  },
): ToolDefinition[] {
  const effectiveWorkspaceRoot = section.workspaceRoot?.trim() || config.workspaceRoot
  // Actions-cost guard (v0.8.1): user-layer switch wins, composition config
  // seeds the default, hard-coded fallbacks keep standalone tests honest.
  const guard: ActionsGuardOptions = {
    enabled: section.actionsGuardEnabled ?? config.actionsGuardEnabled ?? DEFAULT_GUARD_OPTIONS.enabled,
    refuseOnInProgress: config.actionsGuardRefuseOnInProgress ?? DEFAULT_GUARD_OPTIONS.refuseOnInProgress,
    tagCooldownMinutes:
      section.actionsGuardTagCooldownMinutes ?? config.actionsGuardTagCooldownMinutes ?? DEFAULT_GUARD_OPTIONS.tagCooldownMinutes,
  }
  const checkInProgress = makeInProgressChecker(api, guard)
  const tagCooldown = new TagCooldown(guard)
  const tools = [
    getMeTool(api, effectiveWorkspaceRoot),
    getRepositoryTool(api),
    getFileContentsTool(api, config),
    listCommitsTool(api, config),
    searchRepositoriesTool(api, config),
    searchCodeTool(api, config),
    searchIssuesTool(api, config),
    listIssuesTool(api, config),
    getIssueTool(api),
    listReleasesTool(api, config),
    latestReleaseTool(api),
    listStarredTool(api, config),
    listForksTool(api, config),
    listWatchedTool(api, config),
    listNotificationsTool(api, config),
    getFileTreeTool(api, config),
    getListMyRepositoriesTool(api, config),
    getListLanguagesTool(api, config),
    getListContributorsTool(api, config),
    getListTagsTool(api, config),
    getCommitActivityTool(api, config),
    // v1.2.0 read-only additions — repository shape and quota awareness.
    listBranchesTool(api, config),
    getCommitTool(api),
    getRateLimitTool(api),
  ]
  // Read-only PR tools no longer ride on a write switch: reading a pull
  // request must never require granting branch/commit/PR write capability.
  if (section.enablePullRequestReads ?? config.enablePullRequestReads ?? true) {
    tools.push(listPullRequestsTool(api, config), getPullRequestTool(api))
  }
  if (section.enableIssueWrites) {
    tools.push(createIssueTool(api), updateIssueTool(api), addIssueCommentTool(api))
  }
  if (section.enableRepoCreation) {
    tools.push(createRepositoryTool(api))
  }
  if (section.enableGraphql ?? config.enableGraphql ?? false) {
    tools.push(graphqlTool(api))
  }
  if (section.enableDestructiveTools ?? config.enableDestructiveTools ?? false) {
    tools.push(mergePullRequestTool(api), closePullRequestTool(api), deleteFileTool(api))
  }
  if (section.enableGitDataTools) {
    tools.push(
      createBranchTool(api),
      createOrUpdateFileTool(api),
      pushFilesTool(api, checkInProgress),
      createPullRequestTool(api),
      createPullRequestReviewTool(api),
      createReleaseTool(api, checkInProgress, tagCooldown),
      syncForkTool(api),
    )
  }
  if (section.enableCloneTools) {
    // Local clone: the PAT bridges to exactly ONE git subprocess (env-injected
    // header); deliberately NOT in GITHUB_WRITE_TOOLS — it is a read-shaped
    // operation guarded by its own switch (see issue #1 §5.7).
    tools.push(cloneRepositoryTool(api, config, effectiveWorkspaceRoot))
  }
  return tools
}
