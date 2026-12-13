import { describe, expect, it } from 'vitest'

import { GithubApi } from '../src/api.ts'
import type { GithubToolsConfig } from '../src/config.ts'
import { GithubClient } from '../src/client.ts'
import { buildGithubTools, GITHUB_WRITE_TOOLS } from '../src/tools.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const CONFIG: GithubToolsConfig = {
  credentialRef: 'GITHUB_TOKEN',
  apiBaseUrl: 'https://api.github.com',
  requestTimeoutMs: 5_000,
  maxRetries: 0,
  maxPerPage: 30,
  maxFileBytes: 100,
  enableIssueWrites: true,
  enableGitDataTools: true,
}

const EXEC = { signal: new AbortController().signal, callId: 'c1', name: 'x', arguments: {} } as never

interface Call {
  method: string
  path: string
  body: unknown
}

/**
 * Route-based fake GitHub server. A route value may be a plain body (200) or
 * `{ __status, __body }` for domain failures. Every call is recorded so tests
 * can assert method + JSON payload, not just the canonical value.
 */
function makeApi(routes: Record<string, unknown>, opts: { credentialConfigured?: boolean } = {}) {
  const calls: Call[] = []
  const fetchImpl = (url: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(String(url))
    calls.push({
      method: init?.method ?? 'GET',
      path: parsed.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    const hit = Object.keys(routes).find(pattern => parsed.pathname === pattern || parsed.pathname.startsWith(pattern))
    const raw = hit ? (routes[hit] as Record<string, unknown>) : undefined
    const status = hit ? (typeof raw?.__status === 'number' ? (raw.__status as number) : 200) : 404
    const body = hit ? (raw && '__body' in raw ? raw.__body : raw) : { message: `No route for ${parsed.pathname}` }
    return Promise.resolve(
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    )
  }
  const configured = opts.credentialConfigured ?? true
  const client = new GithubClient(
    {
      ...CONFIG,
      getToken: async () => (configured ? 'tok' : undefined),
      describeToken: async () => ({ configured }),
    },
    fetchImpl as unknown as typeof fetch,
  )
  return { api: new GithubApi(client), calls }
}

function build(
  api: GithubApi,
  section: Partial<{
    enableIssueWrites: boolean
    enableGitDataTools: boolean
    enablePullRequestReads: boolean
    enableDestructiveTools: boolean
    enableGraphql: boolean
  }> = {},
): ToolDefinition[] {
  return buildGithubTools(api, CONFIG, {
    enableIssueWrites: false,
    enableGitDataTools: false,
    ...section,
  })
}

function tool(list: ToolDefinition[], name: string): ToolDefinition {
  const found = list.find(candidate => candidate.name === name)
  expect(found, `${name} should be registered`).toBeTruthy()
  return found!
}

describe('registration split (v1.2.0)', () => {
  it('registers the read-only PR tools with every write switch off', () => {
    const { api } = makeApi({})
    const names = build(api).map(candidate => candidate.name)
    expect(names).toEqual(expect.arrayContaining(['github_list_pull_requests', 'github_get_pull_request']))
    for (const name of names) expect(GITHUB_WRITE_TOOLS.has(name)).toBe(false)
  })

  it('keeps PR reads out when enablePullRequestReads is false', () => {
    const { api } = makeApi({})
    const names = build(api, { enablePullRequestReads: false }).map(candidate => candidate.name)
    expect(names).not.toContain('github_list_pull_requests')
    expect(names).not.toContain('github_get_pull_request')
  })

  it('registers branch/commit/quota readers by default and never as write tools', () => {
    const { api } = makeApi({})
    const names = build(api).map(candidate => candidate.name)
    expect(names).toEqual(
      expect.arrayContaining(['github_list_branches', 'github_get_commit', 'github_get_rate_limit']),
    )
    expect(GITHUB_WRITE_TOOLS.has('github_get_commit')).toBe(false)
  })

  it('keeps destructive + graphql tools off unless their switches are on', () => {
    const { api } = makeApi({})
    const off = build(api).map(candidate => candidate.name)
    expect(off).not.toContain('github_merge_pull_request')
    expect(off).not.toContain('github_delete_file')
    expect(off).not.toContain('github_graphql')

    const on = build(api, { enableDestructiveTools: true, enableGraphql: true }).map(candidate => candidate.name)
    expect(on).toEqual(
      expect.arrayContaining([
        'github_merge_pull_request',
        'github_close_pull_request',
        'github_delete_file',
        'github_graphql',
      ]),
    )
    // GraphQL can express mutations → it must always be classified as a write.
    expect(GITHUB_WRITE_TOOLS.has('github_graphql')).toBe(true)
    expect(GITHUB_WRITE_TOOLS.has('github_merge_pull_request')).toBe(true)
    expect(GITHUB_WRITE_TOOLS.has('github_delete_file')).toBe(true)
  })
})

describe('read tools', () => {
  it('github_list_branches projects name + head sha', async () => {
    const { api, calls } = makeApi({
      '/repos/o/r/branches': [{ name: 'main', commit: { sha: 'abc' }, protected: true }, { name: 'dev', commit: {} }],
    })
    const result = await tool(build(api), 'github_list_branches').execute(
      { owner: 'o', repo: 'r', per_page: 2 },
      EXEC,
    )
    expect(result).toMatchObject({ ok: true, count: 2 })
    expect((result as { branches: unknown[] }).branches[0]).toEqual({ name: 'main', head_sha: 'abc', protected: true })
    expect((result as { branches: unknown[] }).branches[1]).toEqual({ name: 'dev', head_sha: null, protected: false })
    expect(calls[0]!.path).toBe('/repos/o/r/branches')
  })

  it('github_get_commit returns detail with stats and changed files', async () => {
    const { api } = makeApi({
      '/repos/o/r/commits/deadbeef': {
        sha: 'deadbeef',
        html_url: 'https://github.com/o/r/commit/deadbeef',
        commit: { message: 'feat: x', author: { name: 'Jason', date: '2026-12-14T00:00:00Z' } },
        author: { login: 'vclike' },
        stats: { additions: 3, deletions: 1 },
        files: [{ filename: 'a.ts', status: 'modified', additions: 3, deletions: 1 }],
      },
    })
    const result = await tool(build(api), 'github_get_commit').execute({ owner: 'o', repo: 'r', ref: 'deadbeef' }, EXEC)
    expect(result).toMatchObject({ ok: true, sha: 'deadbeef', author_login: 'vclike', additions: 3, changed_files: 1 })
    expect((result as { files: unknown[] }).files).toEqual([
      { filename: 'a.ts', status: 'modified', additions: 3, deletions: 1 },
    ])
  })

  it('github_get_rate_limit keeps the relevant families and drops the noise', async () => {
    const { api, calls } = makeApi({
      '/rate_limit': {
        resources: {
          core: { limit: 5000, remaining: 4321, used: 679, reset: 1_700_000_000 },
          search: { limit: 30, remaining: 0, used: 30, reset: 1_700_000_060 },
          audit_log: { limit: 1750, remaining: 1750, used: 0, reset: 1_700_000_000 },
          scim: { limit: 15000, remaining: 0, used: 15000, reset: 1_700_000_000 },
        },
      },
    })
    const result = await tool(build(api), 'github_get_rate_limit').execute({}, EXEC)
    expect(result).toMatchObject({ ok: true })
    const resources = (result as { resources: Record<string, Record<string, unknown>> }).resources
    expect(resources.core).toMatchObject({ limit: 5000, remaining: 4321 })
    expect(typeof resources.core!.reset_iso).toBe('string')
    // Irrelevant family with headroom is dropped to keep the answer small …
    expect(resources.audit_log).toBeUndefined()
    // … but an exhausted one is always surfaced: its zero is the actionable fact.
    expect(resources.scim).toMatchObject({ remaining: 0 })
    expect(result).toMatchObject({ families_omitted: 1 })
    expect(calls[0]!.path).toBe('/rate_limit')
  })

  it('github_get_rate_limit returns the full table on demand', async () => {
    const { api } = makeApi({
      '/rate_limit': { resources: { core: { limit: 5000, remaining: 4999, reset: 1_700_000_000 }, scim: { limit: 15000, remaining: 15000 } } },
    })
    const result = await tool(build(api), 'github_get_rate_limit').execute({ include_all: true }, EXEC)
    const resources = (result as { resources: Record<string, unknown> }).resources
    expect(Object.keys(resources).sort()).toEqual(['core', 'scim'])
    expect(result).toMatchObject({ families_omitted: 0 })
  })
})

describe('pull-request lifecycle tools', () => {
  it('github_merge_pull_request PUTs the merge method and reports merged:true', async () => {
    const { api, calls } = makeApi({
      '/repos/o/r/pulls/7/merge': { merged: true, message: 'Pull Request successfully merged', sha: 'mergesha' },
    })
    const result = await tool(build(api, { enableDestructiveTools: true }), 'github_merge_pull_request').execute(
      { owner: 'o', repo: 'r', pull_number: 7, merge_method: 'squash' },
      EXEC,
    )
    expect(result).toMatchObject({ ok: true, merged: true, merge_sha: 'mergesha' })
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/repos/o/r/pulls/7/merge', body: { merge_method: 'squash' } })
  })

  it('github_merge_pull_request surfaces 405 as a domain failure', async () => {
    const { api } = makeApi({
      '/repos/o/r/pulls/7/merge': { __status: 405, __body: { message: 'Pull Request is not mergeable' } },
    })
    const result = await tool(build(api, { enableDestructiveTools: true }), 'github_merge_pull_request').execute(
      { owner: 'o', repo: 'r', pull_number: 7 },
      EXEC,
    )
    expect(result).toEqual({ ok: false, status: 405, message: 'Pull Request is not mergeable' })
  })

  it('github_close_pull_request PATCHes state=closed, and reopen flips it to open', async () => {
    const { api, calls } = makeApi({ '/repos/o/r/pulls/9': { state: 'closed' } })
    const list = build(api, { enableDestructiveTools: true })
    const closed = await tool(list, 'github_close_pull_request').execute({ owner: 'o', repo: 'r', pull_number: 9 }, EXEC)
    expect(closed).toMatchObject({ ok: true, state: 'closed' })
    await tool(list, 'github_close_pull_request').execute({ owner: 'o', repo: 'r', pull_number: 9, reopen: true }, EXEC)
    expect(calls.map(call => call.method)).toEqual(['PATCH', 'PATCH'])
    expect(calls[0]!.body).toEqual({ state: 'closed' })
    expect(calls[1]!.body).toEqual({ state: 'open' })
  })

  it('github_create_pull_request_review requires a body for non-approvals without calling GitHub', async () => {
    const { api, calls } = makeApi({ '/repos/o/r/pulls/3/reviews': { id: 1, state: 'CHANGES_REQUESTED' } })
    const list = build(api, { enableGitDataTools: true })
    const refused = await tool(list, 'github_create_pull_request_review').execute(
      { owner: 'o', repo: 'r', pull_number: 3, event: 'REQUEST_CHANGES' },
      EXEC,
    )
    expect(refused).toMatchObject({ ok: false, status: 400 })
    expect(calls).toHaveLength(0)

    const posted = await tool(list, 'github_create_pull_request_review').execute(
      { owner: 'o', repo: 'r', pull_number: 3, event: 'REQUEST_CHANGES', body: '先补测试' },
      EXEC,
    )
    expect(posted).toMatchObject({ ok: true, review_id: 1, state: 'CHANGES_REQUESTED' })
    expect(calls[0]!.body).toEqual({ body: '先补测试', event: 'REQUEST_CHANGES' })
  })
})

describe('destructive file delete', () => {
  it('github_delete_file DELETEs with the commit message and blob sha', async () => {
    const { api, calls } = makeApi({
      '/repos/o/r/contents/old/README.md': { commit: { sha: 'c1', html_url: 'https://github.com/o/r/commit/c1' } },
    })
    const result = await tool(build(api, { enableDestructiveTools: true }), 'github_delete_file').execute(
      { owner: 'o', repo: 'r', path: 'old/README.md', message: 'chore: drop stale doc', branch: 'dev', sha: 'blobsha' },
      EXEC,
    )
    expect(result).toMatchObject({ ok: true, path: 'old/README.md', commit_sha: 'c1' })
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      path: '/repos/o/r/contents/old/README.md',
      body: { message: 'chore: drop stale doc', branch: 'dev', sha: 'blobsha' },
    })
  })
})

describe('zero-result relief on repository search', () => {
  it('carries the relaxation ladder when total_count is 0', async () => {
    const { api } = makeApi({ '/search/repositories': { total_count: 0, items: [] } })
    const result = await tool(build(api), 'github_search_repositories').execute(
      { query: 'agent skill framework topic:claude-skills stars:>500 archived:false' },
      EXEC,
    )
    expect(result).toMatchObject({ ok: true, total_count: 0, items: [] })
    const hint = (result as { hint: { reason: string; relax_steps: string[] } }).hint
    expect(hint.relax_steps).toHaveLength(4)
    expect(hint.reason).toContain('pure AND')
  })

  it('stays quiet when the query matches', async () => {
    const { api } = makeApi({
      '/search/repositories': { total_count: 1, items: [{ full_name: 'o/r', stargazers_count: 5 }] },
    })
    const result = await tool(build(api), 'github_search_repositories').execute({ query: 'dsh plugin' }, EXEC)
    expect(result).toMatchObject({ ok: true, total_count: 1 })
    expect(result).not.toHaveProperty('hint')
  })
})

describe('graphql tool', () => {
  it('passes variables through and unwraps the data envelope', async () => {
    const { api, calls } = makeApi({
      '/graphql': { data: { repository: { stargazerCount: 12 } } },
    })
    const result = await tool(build(api, { enableGraphql: true }), 'github_graphql').execute(
      { query: 'query($o:String!,$r:String!){repository(owner:$o,name:$r){stargazerCount}}', variables: '{"o":"vclike","r":"x"}' },
      EXEC,
    )
    expect(result).toEqual({ ok: true, data: { repository: { stargazerCount: 12 } } })
    expect(calls[0]!.method).toBe('POST')
    expect((calls[0]!.body as { variables: unknown }).variables).toEqual({ o: 'vclike', r: 'x' })
  })

  it('treats an HTTP-200 errors array as a failure', async () => {
    const { api } = makeApi({
      '/graphql': { data: null, errors: [{ message: 'Could not resolve to a Repository' }] },
    })
    const result = await tool(build(api, { enableGraphql: true }), 'github_graphql').execute(
      { query: '{ repository(owner:"a",name:"b"){ id } }' },
      EXEC,
    )
    expect(result).toMatchObject({ ok: false, status: 200 })
    expect((result as { errors: unknown[] }).errors).toHaveLength(1)
  })

  it('rejects malformed variables JSON before any request', async () => {
    const { api, calls } = makeApi({ '/graphql': { data: {} } })
    const result = await tool(build(api, { enableGraphql: true }), 'github_graphql').execute(
      { query: '{ viewer { login } }', variables: '{not json' },
      EXEC,
    )
    expect(result).toMatchObject({ ok: false, status: 400 })
    expect(calls).toHaveLength(0)
  })
})
