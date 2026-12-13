# Changelog

## 1.2.1 (2026-12-14)

### Changed

- **npm publish channel is now decided by the version.** `release.yml` used to
  hard-code `npm publish --tag next`, so every release — including stable ones —
  landed in the prerelease channel. By v1.2.0 the registry's `latest` still
  pointed at **1.0.7** (2026-09-11) while 1.1.0 / 1.1.1 / 1.2.0 sat behind
  `next`. A `Resolve npm dist-tag` step now sends stable versions to `latest`
  and `-rc*` versions to `next`, and **fails the job when the pushed tag does
  not match `package.json`** instead of publishing a mismatched version.
- A `workflow_dispatch` dry-run no longer creates a GitHub Release — previously
  the Release step ran unconditionally, so "dry run" still produced a release
  entry.

> This is the first release to use the new rule, so it also repairs the
> `latest` pointer: `npm install dsh-github-companion` jumped from **1.0.7**
> straight to **1.2.1**, skipping the 1.1.x / 1.2.0 versions that were stranded
> behind `next`.

### Removed

- **`scripts/create-tag.mjs` and `scripts/publish-self.mjs` deleted.** Both
  imported `./lib/fake-ctx.mjs`, a file that does not exist — they could only
  ever fail with `MODULE_NOT_FOUND`. `create-tag.mjs` also still named the
  repository `dsh-plugin-github` and read its token from the retired
  `~/.dsh/settings.yaml`. `git push` + `git tag` + `release.yml` already own
  this flow, so the scripts were a second, broken owner.
- Docs that pointed at them (`CONTRIBUTING.md`, the bundled companion skill's
  `release-flows.md` / `cost-discipline.md`, both READMEs) now describe the
  tag-driven flow. `CONTRIBUTING.md` also drops the retired repository name.

## 1.2.0 (2026-12-14)

### Added

- **PR lifecycle: the plugin can now finish what it starts.** Eight new tools
  take the surface from 33 to 41:
  - `github_merge_pull_request` (`merge` / `squash` / `rebase`, with optional
    commit title/message) — 405 and 409 stay domain failures, not exceptions;
  - `github_close_pull_request` (close, or reopen with `reopen: true`);
  - `github_create_pull_request_review` (`APPROVE` / `REQUEST_CHANGES` /
    `COMMENT`; a non-approval without `body` is rejected locally, before any
    request is spent);
  - `github_delete_file` — the write side of the Contents API finally has a
    matching delete, still requiring the blob SHA on non-default branches;
  - `github_list_branches` and `github_get_commit` — "create a branch" and
    "list commits" existed without their mirrors;
  - `github_get_rate_limit` — per-family remaining budget + reset timestamps,
    costs no quota, so an agent can stop guessing when a 403 arrives;
  - `github_graphql` — raw v4 documents for fields REST cannot reach.
- Three new switches: `enablePullRequestReads` (default **on**),
  `enableDestructiveTools` (default **off**), `enableGraphql`
  (**off**). `github_graphql` is classified as a **write** tool because a
  document can carry a mutation, so the permission gate always inspects it.
- **`github_search_repositories` explains its own zero.** Repository search is
  pure AND, so an over-specified query returns `total_count: 0` and the caller
  used to be on its own. The result now carries `hint.relax_steps` (drop
  qualifiers → cut to 1-2 words → use a real topic slug → switch structure) and
  a reminder to report the relaxation depth. Zero extra tokens on a hit.

### Changed

- **Reading a pull request no longer requires write capability.**
  `github_list_pull_requests` / `github_get_pull_request` used to ride on
  `enableGitDataTools` (default off): asking to read a PR silently granted
  branch/commit/PR write tools or made the read impossible. They now register
  from their own read switch.
- README (both languages) and the bundled usage skill describe the 41-tool
  surface, the new switches and the merge-request failure codes.
- `peerDependencies` now also accepts DSH `0.3.0-rc.1` (it already was in
  `engines.dsh`; the two ranges disagreed).

### Fixed (found by post-restart runtime test)

- **`github_get_rate_limit` was returning all 16 resource families** (~2.5 KB of
  JSON) to answer "how much budget do I have left". The default answer now
  carries only the families this plugin can exhaust — core / search / graphql /
  code_search / integration_manifest — plus any other family already sitting at
  zero, because a zero is the actionable part. `include_all: true` restores the
  full table, and `used`/`reset_epoch` are gone (the epoch was derivable from
  `reset_iso`). Measured against the live API: 2.5 KB → 648 bytes.

### Tests

- 103 vitest cases (was 85). New coverage: registration split invariants,
  merge/close/review payloads, destructive delete, GraphQL envelope + errors,
  rate-limit projection (default filter, exhausted-family passthrough,
  `include_all`), search zero-result relief.

## 1.1.1 (2026-10-04)

### Fixes

- **Settings card works on DSH 0.2.0-rc.2: move the client onto `configForms`.**
  0.2.0 made `ctx.configForms` the settings domain base (shared describe
  mirror + per-entry `ConfigForm` controllers). The v1.1.0 card still went
  through the 0.1.7 `ctx.settingsScope` compat face, and the legacy
  `bind({namespace}).mutate()` controller never resolves on 0.2.0 — the card
  could not read or save (and a missing injected service could take the whole
  card down). The card now:
  - reads through `ctx.configForms.describe()` (shared mirror, `ensure()` →
    `view.namespaces`), then enriches both entries from
    `configForms.get(ns).getSnapshot()` (schema-resolved value + revision +
    raw user layer);
  - writes through `configForms.get(ns).mutate([op])` (latest-revision fence,
    answer folded into the mirror, refusal surfaces as a visible error);
  - keeps the 0.1.x `settingsScope` path as a **15s-timeout-guarded**
    fallback instead of hanging forever;
  - hard-injects only `slots` / `configForms` / `uiWorkspace`; the optional
    legacy faces resolve lazily, so a renamed service can no longer stop the
    card from registering;
  - token badge falls back to the user-layer presence check when the
    redaction sidecar is absent from the wire view.

- `peerDependencies`: `@deepseek-ai/dsh` now also accepts `^0.2.0-rc.2`
  (the market compatibility gate rejected 1.1.0 on 0.2.0-rc.2 hosts).

## 1.1.0 (2026-09-27)

### Fixes

- **Activate on DSH 0.1.7-rc.2: migrate off the removed settings API.**
  0.1.7 replaced the settings architecture — `ctx.settings.register()` and
  `ctx.settings.installSection()` are both gone from `SettingsForms`
  (configure/describe/update/replace/mutate remain). Both the `github-companion`
  and `github-companion-gate` entries called `ctx.settings.register()` first
  thing in `apply()`, so on 0.1.7-rc.2 **the whole plugin failed to activate**
  (`TypeError: ctx.settings.register is not a function`) and all 33 tools
  disappeared. v1.1.0 removes both `register` blocks:

  - Every setting is now read from the entry's own **Config** fields. Both
    entries already exported `Config` schemas, and all section fields shared
    names/defaults with `Config`; the one missing field — the inline `token`
    PAT — moved into `GithubToolsConfigSchema` with `role('secret')`, so the
    entry config is now the complete settings surface.
  - DSH 0.1.7 projects exported Config schemas into its settings UI natively;
    an edit live-reloads the entry and the tool set re-registers. The old
    in-place `sectionScope.watch(sync)` re-sync becomes an entry reload with
    the same net effect (0.1.5 hosts keep working: the composition config was
    always the fallback source).
  - `@deepseek-ai/dsh-settings` left the dependency list (no imports remain).

- **Settings card works on both settings generations.** `describeOurs` now
  accepts both the 0.1.2–0.1.5 describe-mirror face (`ensure()` +
  `getSnapshot().view.namespaces`) and the 0.1.7 `SettingsDescriptor[]`
  (served to the old `settingsScope` API by the `dsh-settings-scope-compat`
  bridge). Gate writes address the descriptor's own key (`github-gate`
  namespace pre-0.1.7, `github-permission-gate` entry id on 0.1.7) instead of
  a hardcoded constant, so the panel binds and writes correctly on either
  host.

### Migration notes

- User-layer settings saved under 0.1.5's `~/.dsh/settings.yaml` are **not**
  auto-migrated while the plugin entry is inactive (the 0.1.7 legacy-document
  import rejects sections for entries that are not running, and keeps them in
  `settings.yaml.imported`). After upgrading, restore your values once via the
  settings UI or the profile patch rows: `github-tools` (switches,
  `workspaceRoot`, `proxyUrl`, `token`) and `github-permission-gate`
  (`mode`/`action`/`excludeTools`).
- `peerDependencies` now declares `^0.1.7-rc.1` alongside the previous ranges.

### Verification

- `typecheck` clean, `vitest` 85/85, `verify-load.mjs` 24 default tools → 33
  after entry reload, poisoned `ctx.settings` guard proves no legacy calls.
- Headless boot on a scratch 0.1.7-rc.2 profile: zero activation warnings,
  and a live agent turn invoked `github_get_me` end-to-end (registered and
  executed; the fetch itself failed only for lack of a token in that sandbox).

## 1.0.8-rc1 (2026-09-15)

Trusted Publishing smoke test (no source changes).

## 1.0.7 (2026-09-15)

npm publish prep: Trusted Publishing workflow (`--tag next`), `repository`
field for npm provenance.

## 1.0.6 (2026-09-11)

### Fixes

- **`pickDirectory` falls back to the legacy RPC endpoint when `uiWorkspace` is missing.**
  v1.0.3 → v1.0.5 rely on `ctx.uiWorkspace.pickDirectory()`, the canonical
  path on DSH 0.1.5-rc.1+. Some hosts that were built off pre-0.9.3
  patches still expose the old `connection.rpc.call('/host',
  'pickDirectory', {})` endpoint even though the docs say it was retired.
  v1.0.6 falls back to that endpoint when `uiWorkspace.pickDirectory`
  is missing; response shape is parsed permissively (string | envelope
  with `.value.path` | `.path` direct) so the older hosts that wrap
  responses in `{ result: { ok, value: { path } } }` (pre-0.4.5 envelope)
  or `{ ok, value: { path } }` (newer wrapper) both work. The
  `uiWorkspace` path remains primary; the fallback only fires when the
  primary path is unavailable.

- **`writeOp` no longer passes `expectedRevision` to `scope.mutate`.**
  dsh-settings' `mutate(ops, expectedRevision)` skips the revision
  conflict check when `expectedRevision === undefined` and throws
  `SettingsConflictError` when it disagrees with the live registration.
  The previous `descriptor.revision` filter (`typeof ... === 'number'`)
  would pass through string revisions and trigger that throw; the throw
  bubbled out as a generic "write failed" with no actionable hint. With
  undefined the service does its own conflict resolution and never
  throws on a stale descriptor — the read-modify-write loop in the
  panel already re-reads after every click.

### Notes

The remaining failure modes — `writeOp` throwing on a genuinely missing
service, schema validation rejecting an over-long `excludeTools`,
`settingsScope.bind()` returning a non-scope value — are still
diagnosable via the v1.0.4 console logs (`[dsh-gh] write: github-gate
/ excludeTools = N items`). v1.0.6 keeps those logs intact.

No `src/*.ts` changes.

## 1.0.5 (2026-09-11)

### Fixes

- **Hover-jitter chip layout, for real this time.**
  v1.0.4 used `min-width: 7.5rem; overflow: hidden; text-overflow: ellipsis`
  to keep the chip width stable while the label swapped. That addressed
  the symptom — chip width no longer changed — but the layout still
  reflowed on long english names (`github_list_my_repositories` did not
  fit in 7.5rem, so the row reordered). v1.0.5 rewrites the chip as
  two absolutely-positioned label layers and lets the english name
  drive width; the chinese description overlays via
  `position: absolute; inset: 0;` and never enters layout flow.

  ```
  v1.0.3: hover → setState → re-render → label swaps → width changes → row reflows
  v1.0.4: hover → setState → re-render → label swaps → width FIXED, but long names overflow
  v1.0.5: hover → CSS opacity swap → NO re-render → NO width change → NO row reflow
  ```

  Effects:
  - Chip width is exactly the english name's natural width — long and
    short tool names each get a chip that fits; no truncation needed.
  - Hover/focus-visible fades the english layer to 0 and the chinese
    layer to 1 (transition `.12s`). The chinese text is centered inside
    the same footprint via `display: flex; align-items: center;
    justify-content: center`.
  - `useState` is no longer needed in `ToolChip`. The `hovered` state
    and the per-hover re-render are gone — purely CSS, no JS hover
    loop, no chance of recursive mouseenter/leave through a reflowing
    row.

No `src/*.ts` changes.

## 1.0.4 (2026-09-11)

### Fixes

- **Settings card: bring the bug surface back into view.**
  v1.0.3 fixed three UI problems (silent browse button, no-op quick
  presets, chip-on-chip jitter) but introduced a new one: every write now
  failed silently with no UI feedback. The previous `writeError` was
  rendered at the bottom of the card, far from the affected control; on
  v1.0.3 the chip list also re-rendered after every write, pushing the
  error line out of view entirely. End-users saw the chip light up for a
  fraction of a second, the chip stayed dark, and nothing else happened.

  v1.0.4 turns every potential failure into a visible signal:
  - `[dsh-gh] …` console lines at apply / writeOp / toggle / pickDirectory
    start, success, and failure points (browser DevTools console).
  - `pickDirectory` logs the resolved path on success and the thrown
    error on rejection; if `ctx.uiWorkspace` is missing it lists every
    `ctx` key whose name mentions workspace / fs / connection / host so
    the right alternative path is obvious from the console alone.
  - The `写入失败：…` line is now rendered at the top of the exempt-tools
    panel, immediately above the chip list — never out of view.
  - `write` rethrows into `setWriteError` with the namespace + path
    appended (e.g. `写入失败：…（写入路径：github-gate / excludeTools）`)
    so the failing write is identifiable without opening DevTools.

### Polish

- **Hover-jitter chip layout (CSS).**
  The 33-tool chip kept `min-width: 0`, so when a label swapped from a
  long english name to a short chinese description the row reflowed and
  the mouse hovered into the next chip, recursively. Each chip is now
  `min-width: 7.5rem; justify-content: center; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis;` — long english names
  truncate visibly, short chinese descriptions center cleanly, and the
  row never reflows.

No `src/*.ts` changes. No API contract change.

## 1.0.3 (2026-09-11)

### Fixes

- **Settings card "默认克隆目录" 浏览按钮 silent no-op.**
  The pre-0.9.3 code path `connection.rpc.call('/host', 'pickDirectory', {})` was
  retired in DSH 0.1.5-rc.1 — the rpc channel is still mounted but the
  `/host/pickDirectory` endpoint is not, so the older call would silently
  no-op (zero console error, zero UI feedback). `pickDirectory(ctx)` now
  calls `ctx.uiWorkspace.pickDirectory()`, which returns the picked path
  directly or throws. `uiWorkspace` is added to the module's `inject` list
  (`module.exports.inject = ['settingsScope', 'slots', 'uiWorkspace']`).

### Improvements

- **豁免工具 panel: 33 工具胶囊 + 风险分级 + hover 变中文 + 快速预设.**
  Replaces the previous "current chips + 8 suggested buttons + manual text
  input" composition with one panel listing all 33 tools as clickable chips,
  grouped by risk color:
    - 🟢 23 只读工具（queries, searches, list/get）
    - 🟡 6 可逆的写（issue / PR / branch / fork sync）
    - 🔴 5 不可逆 / 触发 Actions / 拉代码（`push_files`, `create_release`,
      `create_repository`, `create_or_update_file`, `clone_repository`）
  Toggled chips render at full opacity, untoggled at 0.42 — the
  currently-exempt set is visually obvious. On hover each chip swaps its
  english tool name for a concise Chinese description (chip size never
  changes; description is centered). The risk dot stays put so the visual
  mapping is preserved.
  Three "快速预设" buttons above the chips apply the canonical default
  sets in one shot: `off` (all 33), `writes` (23 read-only), `all` (empty).
  `mode` field is left intact for back-compat — chips and presets write
  only to `excludeTools`.

No source changes outside `client.js` and `package.json`.

## 1.0.2 (2026-09-11)

### Fixes

- **`github-companion-gate`: fail-open now honors session-level `approval/policy` overrides.**
  The 0.9.2 fix taught `hasNoApprovalChannel` to read `ctx.approval.config.policy`
  (the deployment-wide service default) and fail-open when it was `'never'`.
  What it missed: **runtime** switches — the user toggling approval to `'never'`
  in the current session — go through `setApprovalPolicy(session, 'never')`
  which appends an `approval/policy` event to the **session log** and does NOT
  mutate the service config. The gate then forwarded `kind: 'ask'`,
  `ApprovalService.decide()` read the effective policy from the session, found
  `'never'`, and resolved the call as `'rejected'` — surfacing to the user as a
  fake "user rejected tool" failure on every gated write under the
  full-access posture (`sandbox=danger-full-access + approval=never`).

  Now the gate calls the documented public method `approval.overrideOf(session)`
  first and falls back to `config.policy` only when no override is logged. The
  effective policy follows `dsh-user-approval/lib/index.js#effectivePolicy`:
  `overrideOf(session) ?? config.policy ?? 'ask'`. Fail-open when the resolved
  policy is `'never'` or the approval service is absent — matching the public
  README contract under "Permission gate → Fail-open posture".

- **`tests/gate.test.ts`: adds the missing mock surface and the regression case.**
  The previous mock built `ctx.approval = { config: { policy } }` with no
  `overrideOf` stub, so the "config = ask + override = never" path was untested
  and the bug shipped. The harness now accepts an `env.sessionPolicyOverride`
  to install the override, and a new test pins the fix:
  *"session override = never auto-allows even when service config says ask"*.
  A complementary test verifies the **fallback path** is still ask when no
  override is logged.

## 1.0.1 (2026-09-11)

- **Peer dependency widened** to also accept `^0.1.5-rc.1`. Verified
  against DSH `0.1.5-rc.1`'s published package set: every cordis surface
  this plugin touches (`ctx.tools` / `ctx.credentials` / `ctx.settings` /
  `ctx.on('tools/pre-execute', …)`) is intact; none of 0.1.5's breaking
  changes (legacy-rail removal, surface-0 `system/message` move,
  `bgTimeline`/source-snapshot retirement, gesture-geometry `indexAtPointer`
  drop, timeline-mode convergence, 50 ms jump-engine cooldown) intersect
  this plugin's surface.
- No source changes. Tests still 83/83.

## 1.0.0 (2026-09-05)

**Rename + dsh 0.1.2-rc.1 compatibility + richer README.** This is also the
first release that ships as `dsh-github-companion` (was `dsh-plugin-github`).
Major version bump signals the package-identity change; the host-facing
contract is otherwise unchanged (83/83 tests still pass, no `settings.yaml`
migration required).

### Rename

- **npm package**: `dsh-plugin-github` → **`dsh-github-companion`** (matches the user-level companion skill at `~/.dsh/skills/dsh-github-companion/`).
- **Plugin cordis `name`** (the module identifier each bundle registers):
  - `github-tools` → `github-companion`
  - `github-permission-gate` → `github-companion-gate`
  - `dsh-github-usage` → `github-companion-usage`
- **Sub-path exports**: `dsh-plugin-github/{gate,skill}` → `dsh-github-companion/{gate,skill}`.
- **Registered skill name** (what shows in the agent's skill picker):
  `dsh-github-usage` → **`dsh-github-companion`** (so the npm package,
  the companion skill, and the auto-registered usage skill all share
  one name).

### Preserved (no settings.yaml migration)

- **`id:` values** in `cordis.patch.yml` (the loader's bundle identifiers):
  `github-tools`, `github-permission-gate`, `dsh-github-usage` — unchanged
  so existing `~/.dsh/settings.yaml` keys continue to work.
- **Settings namespaces** (`github-tools`, `github-gate`): unchanged.

### Cumulative fixes (this is the release that bundles them all)

- 0.9.1 — `settingsNamespace` helper removal, `JsonValue` relocation,
  `tools/pre-execute` listener typing, peer-dep broadened to
  `^0.1.2-rc.1`.
- 0.9.2 — `hasNoApprovalChannel()` fail-open posture for the permission
  gate (sandbox = `danger-full-access` + approval `policy = never`).
- 0.9.3 — Browser settings card ported to `ctx.settingsScope` /
  `ctx.connection.rpc.call('/host', …)`.
- 0.9.4 — Companion skill documents the fail-open posture.

### README

- New intro: positions the package as "33 native tools + permission gate +
  on-demand usage skill + companion discipline skill" with the gh CLI
  rationale (zero external dependency, atomic multi-file commits,
  first-class Actions cost guard, native GraphQL, sandbox/Windows
  compatibility).
- Updated install command: `dsh plugin add dsh-github-companion`.
- Cordis patch row example matches the new module path.
- `id:` vs `name:` clarification so users understand the rename
  reaches only the module path.

## 0.9.4 (2026-09-05)

Companion skill (`skill/dsh-github-companion/SKILL.md`): document the
v0.9.2 fail-open gate posture. The user-level copy at
`~/.dsh/skills/dsh-github-companion/SKILL.md` is the one dsh actually loads;
the source-of-truth lives at `D:\work_space\Github\dsh-github-companion\`
(workspace) — both copies are kept in sync, and the bundled copy here
travels with the plugin release.

- New section **"权限门完全权限姿势（v0.9.2 起，自动生效）"** appended to SKILL.md.
- Names the two trigger conditions (approval service missing / `policy === 'never'`) and explains why `kind: 'ask'` is mechanically futile under `never` (the old version mis-translated this as "user rejected tool").
- Calls out that **all 33 tools run unprompted** under full-access posture — including `push_files`, `create_release`, `create_repository`, `clone_repository`.
- Lists the actual safety layers in that posture (fine-grained PAT token scope, `actionsGuardEnabled`, `actionsGuardTagCooldownMinutes`, dsh file sandbox, host audit log) so the agent does not lose track of where the real guardrails live when the gate falls open.

The four `references/*.md` files (cost-discipline, incident-playbook, release-flows, repo-hardening) are unchanged — their facts (the v0.8.1 guard contract, billing reality, CI templates, npm peer-resolve loop) still hold against the v0.9.x runtime.

> **Supersession note**: the v0.4.9 "two-knob" full-access detection (`sandbox danger-full-access AND approval policy never`) is **no longer the rule** as of v0.9.2. v0.9.2 replaced it with `hasNoApprovalChannel(ctx)` — fail-open when the approval channel is missing or `policy === 'never'`, regardless of sandbox mode. v0.4.9's entry is preserved as historical record of the older posture, but the canonical rule is in v0.9.2.

## 0.9.3 (2026-09-05)

Browser settings card: port `client.js` from the pre-rc.1 flat RPC surface
(`conn.api.settings.describe/mutate`) to the 0.1.2-rc.1 `ctx.settingsScope`
service. Symptom was a "settings surface unavailable" error on the card the
moment the user opened Settings → Plugins → GitHub; the panel mounted fine
but the first `describeOurs()` call short-circuited because `conn.api.settings`
no longer exists on the new connection shape.

- **Settings read**: `api.settings.describe({})` → `ctx.settingsScope.describe().ensure()` then `.getSnapshot()`. The cross-namespace mirror is the single reader and folds write answers in; a stale `idle`/`unavailable` snapshot is handled before we pick the two `SettingsNamespaceView` rows we own.
- **Settings write**: `api.settings.mutate({ ns, ops, expectedRevision })` → `ctx.settingsScope.bind({ namespace: ns }).mutate(ops, expectedRevision)`. The path-op shape (`{op:'set', path:[…], value}` / `{op:'unset', path:[…]}`) is unchanged.
- **Directory chooser**: `api.host.pickDirectory({})` → `ctx.connection.rpc.call('/host', 'pickDirectory', {})`. When the channel is missing the error reads "请手动输入路径" instead of crashing.
- **Inject list**: `['connection', 'slots']` → `['settingsScope', 'slots']`. `settingsScope` is provided by `@deepseek-ai/dsh-client-ui-settings`, always loaded in the web profile.
- **Connector plumbing**: dropped the local `getConnection` indirection — the panel now receives `ctx` directly from `slots.inject`, so every call site reads from one reference.

Verified by syntax check on the hand-written UMD; no automated tests cover the browser half. The host-side bundles (`lib/` artifacts) are unchanged because `client.js` is shipped as-is and the `lib/client.js.map` from `src/client.ts` was already unused.

## 0.9.2 (2026-09-05)

Permission gate: fail-open when the harness has no working approval channel.
The pre-0.9.2 posture detection required `ctx.shell.sandboxMode === 'danger-full-access'`
AND `ctx.approval.config.policy === 'never'` simultaneously, which left two
painful real-world cases where the gate deterministically blocked tools it
should have passed:

1. **The bundled "full access" posture** (sandbox = `danger-full-access` +
   policy = `never`). The user's whole intent is "don't bother me, run it" —
   yet the gate tried to ask, the approval service rejected with
   `'unavailable'`, and the model transcript falsely reported a "user
   rejected tool" failure. The plugin became unusable under the very posture
   that grants the most trust.
2. **Minimal hosts** without an `approval` service mounted at all (older
   dsh hosts, headless CI shapes). Asking was equally futile.

`hasNoApprovalChannel(ctx)` now answers the **one question that actually
matters** — "would `kind: 'ask'` be deliverable?" — by inspecting the
approval service directly:

- `ctx.approval` missing → no channel → auto-allow
- `ctx.approval.config.policy === 'never'` → deterministic reject → auto-allow
- otherwise → ask normally

`action = 'deny'` still wins over the no-channel posture (refusing must remain
an explicit override). The bundled `mode = 'writes'`, the author's 11-tool
exclude list, and the live settings-watch contract are all unchanged.

- `tests/gate.test.ts`: replaced the dual-knob test with four focused cases —
  (a) danger-full-access + never auto-allows, (b) never alone auto-allows,
  (c) missing approval service auto-allows, (d) `action = 'deny'` still wins.
  12 gate tests pass; 83 total.
- Side benefit: the new behavior is documented as the canonical
  "no-approval-channel" posture so future readers do not re-add the brittle
  sandbox-mode check.

## 0.9.1 (2026-09-05)

Adapt to DeepSeek Harness `0.1.2-rc.1`. The four breakage points from the host
release — peer-dep string, the removed `settingsNamespace` helper, the
`JsonValue` re-export relocation, and the implicit `any` on the
`tools/pre-execute` waterfall — are each pinpointed below. The new `defineTool`
schema DSL is **backward-compatible** with the existing `parameters` / `output`
shape, so the 33 tool definitions (and their 83 unit tests) needed no
restructuring.

- `package.json`: peer-dep string broadened to `^0.1.0-rc.7 || ^0.1.1-rc.1 || ^0.1.2-rc.1`; `dsh-credentials` / `dsh-settings` / `dsh-tools` dependencies and the four dev peers (`dsh-{llm,scope,session,timeout}`) lifted to `>=0.1.2-rc.1`; added `dsh-util-values` to runtime deps.
- `src/index.ts` and `src/gate.ts`: dropped the now-removed `settingsNamespace` helper import and pass the namespace string directly to `ctx.settings.register(ns, schema, { base, applies })`. `Context.settings` augmentation is preserved via a side-effect `import type { SettingsProvider } from '@deepseek-ai/dsh-settings'`.
- `src/tools.ts`: split `JsonValue` off the `dsh-tools` import — it now lives in `@deepseek-ai/dsh-util-values`. `defineTool` and `ToolDefinition` stay on `dsh-tools`.
- `src/gate.ts`: explicit `(exec, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>` on the `tools/pre-execute` listener so the implicit-`any` lint check passes under the new strict-mode defaults.
- Verification: `pnpm typecheck` clean, `pnpm build` clean, `vitest run` 83/83 green, `node scripts/verify-load.mjs` confirms 24 default tools + 33 after the live settings flip + the `github-tools` settings namespace + the gate's waterfall + the `dsh-github-usage` skill all register.
- Bundle mount unchanged: still three rows (`github-tools`, `github-permission-gate`, `dsh-github-usage`) per the plugin's own `cordis.patch.yml`.

## 0.9.0 (2026-08-28)

One bundle, one install: the standalone `dsh-github-guide` bundle (which did
nothing but register the `dsh-github-usage` skill) is merged into the main
package. Every install now carries tools + settings + permission gate +
usage skill in a single bundle row.

- New entry point `dsh-plugin-github/skill` (`src/skill.ts`) registers the
  `dsh-github-usage` skill from the package-root `SKILL.md` through the
  `skills` service — same mount pattern as the gate row, same SKILL.md
  content as the former guide.
- `cordis.patch.yml` gains a third insert row (`dsh-github-usage` →
  `dsh-plugin-github/skill`). The tools and gate entries are untouched — a
  profile without the `skills` service at worst loses the skill, never the
  tools.
- **Migration (previously installed guide)**: remove the
  `dsh-github-guide` row from your profile's bundle list and its
  `node_modules` link, then restart. Keeping both mounts registers the same
  skill name twice.
- The `dsh-github-guide/` subpackage is removed from the repository; the
  user-level `skill/dsh-github-companion/` is unaffected (it is copied to
  `~/.dsh/skills/`, not bundled).
- Verification: 83 unit tests + extended `verify-load.mjs` now asserting
  the skill entry registers with non-trivial content and a disposer.

## 0.8.1 (2026-08-28)

Actions-cost guard: stop burning private-repo Actions minutes at the only
surface the plugin controls. Motivated by the 2026-08-28 incident where a
$0 stop budget locked Actions and zombie-queued ~1500 minutes of the monthly
quota without doing any work.

- **`github_push_files` pre-flight**: refuses (`push_guard_in_progress`, 409)
  when the target repository already has `in_progress` workflow runs, listing
  them — a push that stacks onto billed jobs wastes already-spent minutes.
- **`github_create_release` pre-flight**: same in-progress check, plus a
  per-tag cooldown (`release_tag_cooldown`, 429; default 30 minutes) against
  rapid re-firing of the same tag while debugging. The cooldown window is
  consumed only by a successful creation.
- **Fail-open by design**: a broken pre-flight (403/404/transport error)
  never blocks work — the guard only refuses when it can *prove* runs are
  active. Billing APIs are intentionally NOT consulted: fine-grained PATs
  get 403 there, so any quota-based gate would be fake protection.
- **Config** (settings UI `github-tools` namespace or `~/.dsh/settings.yaml`
  user layer): `actionsGuardEnabled` (default true),
  `actionsGuardTagCooldownMinutes` (default 30, 0 = off); composition layer
  additionally seeds `actionsGuardRefuseOnInProgress` (default true).
- **Companion skill ships with the repo** (`skill/dsh-github-companion/`):
  copy it to `~/.dsh/skills/dsh-github-companion` for cross-workspace agent
  discipline — cost rules, release flows, incident playbook, CI hardening
  template, organized as a router with per-task reference files.
- 9 new tests (guard refusal, fail-open, user-layer opt-out, cooldown
  windows); 81 total green.

## 0.8.0 (2026-08-28)

Bakes the author's own approval-free posture into the gate defaults, so a
fresh install starts friction-free for the same tool set the author runs.

- `github-gate.excludeTools` schema default (composition layer AND settings-UI
  section) changes `[]` → 11 tools: all read tools (`github_search_code`,
  `github_search_repositories`, `github_latest_release`, `github_list_issues`,
  `github_list_starred`, `github_list_forks`, `github_get_me`,
  `github_get_file_contents`) plus the write trio the author keeps ungated
  (`github_create_repository`, `github_push_files`, `github_create_release`).
- Content mutations (`update_issue`, `create_branch`, `create_pull_request`,
  `sync_fork`, …) and `github_clone_repository` remain gated by default.
- UI "reset to default" on the exempt list now restores the 11-tool posture
  instead of an empty list. Existing user-layer settings are untouched — the
  change only affects fresh installs and resets.
- READMEs document the new default in the cordis.yml example.

## 0.7.0 (2026-08-24)

Internalizes the core of deer-flow's github-deep-research skill
(dogfooding follow-up: long read-only investigations now stay inside
the plugin instead of detouring into the upstream script).

- Four new always-on read tools close the last research gaps:
  `github_list_languages` (byte shares sorted desc), `github_list_contributors`
  (ranked by contributions, paginated), `github_list_tags`, and
  `github_get_commit_activity` — including correct handling of GitHub's
  lazy stats endpoint (202 cold cache surfaces as `pending: true` with retry
  guidance instead of an empty-looking result).
- Usage skill gains 配方 I: the four-round deep-research methodology mapped
  onto native plugin tools for round one (authenticated, 5000 req/h vs the
  script's anonymous 60 req/h), with web rounds kept in the harness; report
  structure, confidence tiers, and inline-citation rules condensed.
- Tool count 29 → 33; tests 65 → 71.

## 0.6.0 (2026-08-24)

Dogfooding retro: high-value items from internal use of the v0.5.x tools.

- New `github_get_file_tree`: one recursive Git-Data call lists the whole
  tree under a ref (default branch resolved automatically). Upstream
  truncation maps to `truncated: true` plus next-action guidance; entries
  capped at 1000 locally with an explicit note.
- New `github_list_my_repositories`: `/user/repos` with
  visibility/affiliation/sort — the first discovery surface that includes
  the user's own PRIVATE repositories.
- `github_get_repository` now projects `permissions` ({admin,push,pull};
  null when unknown/anonymous) and `archived`, so write tools can be
  self-checked before hitting a 403.
- Clone tool passes the live proxy through as HTTPS_PROXY/HTTP_PROXY to its
  git subprocess — API proxying never implied git proxying (the proxy
  setting only routes api.github.com traffic; git clones need their own
  fallback path through env vars).
- Skill triggers now cover clone/checkout/download phrasing (guide source
  and installed copy); READMEs document the empty-path-lists-root behavior
  of get_file_contents and grow to 29 tools.

Deferred by design (recorded internally; no public issue references
since the project's previous private tracker did not survive the
rename): inline-PAT migration into the credential-seam storage layer
(needs host provider write capability), tarball export, and the
gh-CLI integration (ruled out — see the README "Why this plugin does
not wrap the gh CLI" section).

## 0.5.0 (2026-08-24)

Implements the clone tool (`github_clone_repository`, 方案 1).

- New switchable clone tool (`enableCloneTools`, default off): clones any
  accessible repo — private included — to a local directory using the
  machine's git, closing the gap that left agents detouring into Git
  Credential Manager queries on sandboxed private-clone attempts.
- Credential bridge by env-injected `http.<host>/.extraheader` basic header
  (the official actions/checkout mechanism): token touches neither argv nor
  the remote URL nor `.git/config` nor stderr/logs; `credential.helper=`
  is force-cleared; the env block lives only for the single subprocess.
- Structured error matrix with next-action messages: `git_not_found`,
  `auth_failed`, `not_found`, `already_exists`, `empty_repo` (with
  half-clone cleanup), `tls_backend_failed`; schannel failures auto-retry
  once over openssl unless a backend is pinned (`gitSslBackend`).
- Landing spot honors the long-promised priority: explicit `targetPath` →
  settings 默认克隆目录/`workspaceRoot` → structured guidance; `ref` and
  opt-in `depth` forwarded; `exec.signal` and `gitTimeoutMs` enforced.
- REST→git host mapping handles both api.github.com and GHES /api/v3 roots.
- L1 suite grows to 58 tests incl. hard no-token-leak assertions over argv,
  env, and canonical results; settings UI gains a 本地克隆工具 toggle;
  bilingual READMEs updated including the revised token-subprocess promise.

## 0.4.10 (2026-08-23)

Chinese-first approval prompts: each gated ask now carries a
plain-language action label (e.g. `「一次性提交多个文件到仓库」`) next
to the tool name and gate mode, so users see at a glance what they're
approving without cross-referencing the tool spec. Denials similarly
explain where to adjust (`Settings → 插件 → GitHub → GitHub Gate`).

## 0.4.9 (2026-08-23)

The gate now understands the session's trust posture.

- Under the bundled **Full access** preset (sandbox danger-full-access AND
  approval policy never) there is no prompt channel — every gated ask used
  to fail downstream misreported as "the user rejected tool". The gate now
  recognizes that exact two-knob posture and auto-allows its asks: full
  access finally means the plugin writes flow, matching what the preset
  promises.
- Any other knob combination (default ask, explicit deny, or custom pairs
  like read-local-files + no-prompting) keeps the previous behavior — mixed
  postures do not express blanket trust for remote writes.
- Usage skill documents both this and the "auto-rejected without a prompt"
  playbook (exempt the tool; do not detour through bash git).

## 0.4.8 (2026-08-23)

From a full read-path smoke test of every tool against the live API.

- `github_list_issues` now reports `prs_excluded` and adds an explicit note
  when a page contained only pull requests — previously an all-PR page was
  indistinguishable from "no issues exist" (seen live on a repo where 9 of
  10 entries were PRs).
- Smoke-test verdicts for the rest: `get_repository`, `get_file_contents`
  (file / directory / 404), all three searches, `list_issues`, `get_issue`,
  `latest_release`, `list_starred/forks/commits` behave correctly; one
  repo's `/pulls` endpoint 404s upstream (its own setting) and the tool
  passes that through honestly — not a plugin bug.

## 0.4.7 (2026-08-23)

Close out every finding from the live-use audit — one batch, no leftovers.

- **New read tool `github_list_notifications`**: the watch inbox (unread by
  default, `all:true` for everything, `participating` filter, pagination
  fields). Watching now has its missing half.
- **Transient network retries**: one-shot DNS/connection blips (seen live as
  `fetch failed`) now consume the same `maxRetries` budget as rate limits
  instead of failing the call immediately; aborts never retry.
- **Host compatibility declared**: `peerDependencies` pin
  `^0.1.0-rc.7 || ^0.1.1-rc.1`, both READMEs state the verified host
  version — the openpencil-style silent drift cannot happen unnoticed here.
- README tool counts corrected to 26 in English and Chinese.

## 0.4.6 (2026-08-23)

Fixes found by live use (star digest + fork/watch audit), plus pagination
awareness across every list tool.

- `github_list_watched`: hit the correct endpoint `/user/subscriptions`
  (bare `/subscriptions` 404s) and map entries as repository objects — the
  endpoint returns repos directly, not subscription wrappers, so previous
  results were all null.
- `github_list_forks`: list responses omit `parent`, leaving
  `upstream_newer` always false. Fork sets of ≤10 are now enriched via
  single-repo detail fetches; larger sets carry an explicit note instead of
  silent staleness.
- `github_latest_release`: a repo with no releases now resolves
  `{ok:true, has_releases:false}` instead of an error-shaped 404; notes
  body omitted by default (`include_body:true` to opt in) so multi-repo
  scans stop flooding context.
- `github_list_commits`: new `since`/`until` ISO filters for precise
  windows (weekly digests no longer over-fetch).
- All list tools (`starred/forks/watched/releases/issues/commits`) now
  report `has_more`/`next_page` parsed from the Link header and accept a
  `page` parameter — silent truncation is gone.

## 0.4.5 (2026-08-23)

Fix: picked folder never reached the input.

- Root cause: `host.pickDirectory` rides `callUnary`, which wraps every
  response as `{ result: { ok, value } }` — the path lives at
  `result.value.path`. The previous unwrap stopped one layer short and
  treated the real pick as a cancel. Full unwrap chain implemented
  (envelope → ok check → value → path).

## 0.4.4 (2026-08-23)

Fix: folder picker was a silent no-op.

- Root cause: the browse button probed `api.workspaces.pickDirectory`, a
  namespace that does not exist on the client connection; the real surface
  is `host.pickDirectory` (returns `{ path }`, null = cancelled). Rewired
  to the correct RPC and made failures visible next to the input instead of
  swallowing them.

## 0.4.3 (2026-08-23)

Settings card restyled to the shipped design language.

- Adopted the official settings-row tokens (`--dsw-alias-border-l2`,
  `label-primary/tertiary`, `bg-module-platform`, `interactive-bg-hover`):
  separator rows, pill controls without hard borders, 14px titles / 12px
  tertiary descriptions.
- Token row button states: unset → [保存][提示]; set → [保存][清除]. The
  beginner guidance lives only behind 提示 and disappears once a token is
  saved.
- Exempt-tool pills: fixed cramped spacing, per-tool hover tooltips
  (one-line Chinese descriptions for every tool), and a transient feedback
  line on add/remove ("已免审批/已恢复审批：…").

## 0.4.2 (2026-08-23)

Settings-card UX pass from first real usage.

- Default clone directory: renamed from 本地工作区目录, native folder-picker
  button (host `workspaces.pickDirectory`), and clone-destination priority
  codified in the usage skill: current session workspace → configured
  directory → ask.
- GitHub Token: long inline guidance moved into a ？ help popover; the
  one-click classic-token link now states it covers every plugin feature
  (repo + workflow scopes include repo creation).
- Exempt tools: pill UI — removable chips for current entries plus one-tap
  suggestions for common read-only tools (replaces comma-separated input).
- Usage skill documents the workspace probe (`workspace.exists/projects`).

## 0.4.1 (2026-08-23)

Settings-card polish + workspace probe.

- `github_get_me` now probes the configured `workspaceRoot` on the local
  filesystem and reports `workspace: { exists, projects[] }` (dot-folders
  skipped, capped at 50 entries) — the agent can answer "what's in my
  workspace" without new tools.
- Settings card: workspace-root row shows a 已设置/未设置 badge.
- Fixed: token row layout jumped when the 清除 button appeared after saving
  (space-between redistribution); input+button rows now use a stable
  flex-start layout.

## 0.4.0 (2026-08-23)

Workspace convention + proxy support.

- New settings (user-editable, live-applied): `workspaceRoot` — the local
  root directory for cloned/checked-out repositories, surfaced to the agent
  via `github_get_me.workspace_root` so recipes never have to ask; and
  `proxyUrl` — optional HTTP(S) proxy for api.github.com routed through
  undici's ProxyAgent (Node's fetch ignores system proxy settings). Both
  also settable as composition-layer defaults in cordis.yml.
- Settings card gains two text rows for the new fields.

## 0.3.0 (2026-08-23)

Fork / watch tracking + one-command fork sync.

- New read tools (always on): `github_list_forks` (your forks with upstream
  freshness hint — parent repo, pushed_at comparison, `upstream_newer` flag)
  and `github_list_watched` (notification subscriptions).
- New write tool: `github_sync_fork` — official merge-upstream endpoint;
  fast-forward only, structured `merge_conflict` code on 409, friendly
  already-up-to-date result on 204. Sits under the Git-data switch and the
  permission gate.
- Usage skill: recipe G (fork upstream patrol & sync); digest recipe can now
  draw its watchlist from starred repos.

## 0.2.1 (2026-08-23)

- New read tool: `github_list_starred` — repositories the authenticated user
  has starred; the natural watchlist for tracking digests. Anonymous mode
  cannot call it.
- Usage skill: weekly-digest recipe defaults its watchlist to starred repos
  when the user does not name repositories explicitly.

## 0.2.0 (2026-08-23)

Release tooling + digest/release recipes.

- New read tools (always on): `github_list_releases`, `github_latest_release`.
- New write tool: `github_create_release` — auto-creates the tag from
  `target_commitish` when missing; structured `tag_already_exists` code.
  Sits under the Git-data switch and the permission gate like other writes.
- Duplicate detection hardened: GitHub signals duplicates via
  `errors[].code = 'already_exists'` (underscored) — both release and
  repository creation now honor that shape.
- Usage skill (`dsh-github-usage`): new recipes E (multi-repo weekly digest)
  and F (one-sentence release pipeline).
- CI hardening from first real runs: workflow-level env gate for optional npm
  publish (`secrets` is not usable in step-level `if`), actions v5.

## 0.1.0 (2026-08-23)

Initial release.

- `github-tools` plugin: 19 GitHub REST tools in three tiers —
  read/discovery (9), issue writes (3, default on), git-data writes (6,
  default off). Credential via `ctx.credentials` env-reference
  (`credentialRef`, default `GITHUB_TOKEN`) resolved per request; settings
  namespace `github-tools` with live re-sync of the registered tool set.
- `github-permission-gate` example plugin: `tools/pre-execute` waterfall gate
  for `github_*` tools (`mode: off|writes|all`, `action: ask|deny`,
  `excludeTools`), settings namespace `github-gate`.
- Domain failures returned as `{ ok:false, status, message }` canonical
  values; network failures throw. Rate-limit retry with Retry-After support;
  GHES supported via `apiBaseUrl`.
- Bundle packaging (`dsh.bundle.patch`), bilingual README, vitest suite
  (23 tests) and a profile-level load verification script.
