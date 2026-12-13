/**
 * github-companion-usage entry — the packaged usage knowledge base for the
 * dsh-github-companion tool set, registered as one on-demand agent skill.
 *
 * Mounted as a separate cordis plugin (`dsh-github-companion/skill` via the
 * bundle patch) so the tools entry keeps its original inject list — a
 * profile without a `skills` service can skip this mount without ever
 * affecting tool availability. Mirrors the mount pattern of
 * `dsh-github-companion/gate` (one package, several entry points).
 *
 * Since v0.9.0 this replaces the former standalone `dsh-github-guide`
 * bundle: same SKILL.md, same registration mechanism, one install.
 *
 * Note: the practical companion SKILL.md ("cost discipline / release flow
 * / incident response") ships separately at
 * `~/.dsh/skills/dsh-github-companion/` — it is authored by humans and not
 * bundled with this plugin so its update cycle is independent.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import type { Context } from '@deepseek-ai/cordis'

export const name = 'github-companion-usage'
export const inject = ['skills'] as const

/** Package root: this file builds to lib/skill.js, sources live in src/. */
const packageRoot = fileURLToPath(new URL('../', import.meta.url))

/** The skill contract accepted by the harness `skills` service. */
interface SkillDefinition {
  name: string
  source: 'bundled'
  description: string
  content: string
  resourceBase: { kind: 'directory'; path: string }
}

type SkillsContext = Context & { skills: { register(definition: SkillDefinition): () => void } }

/**
 * Strip the YAML frontmatter block from SKILL.md and return the description
 * plus the instruction body. A malformed or missing block falls back to the
 * full text as the body (same lenient parse as the former guide bundle).
 *
 * v1.2.0: normalize the input first. A UTF-8 BOM (`\uFEFF`) or CRLF line
 * endings used to defeat the `startsWith('---\n')` probe, so the whole
 * frontmatter leaked into the skill body and the `description` stayed
 * undefined — silently, because the old assertion only checked that the body
 * did not start with `---`. Normalizing keeps the parse working whatever the
 * checkout's line-ending policy is.
 */
function splitFrontmatter(text: string): { description: string | undefined; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { description: undefined, body: normalized }
  const end = normalized.indexOf('\n---', 4)
  if (end < 0) return { description: undefined, body: normalized }
  const meta = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')
  const match = /^description:\s*(.+)$/m.exec(meta)
  return { description: match?.[1]?.trim(), body }
}

export function apply(ctx: SkillsContext): void {
  const { description, body } = splitFrontmatter(readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'))
  // Registration is an effect: the disposer returned by skills.register()
  // removes the contribution on unload.
  ctx.effect(() =>
    ctx.skills.register({
      name: 'dsh-github-companion',
      source: 'bundled',
      description:
        description
        ?? 'How to drive the installed dsh-github-companion tools: capability tiers, result conventions, token prerequisites, workflow recipes, failure playbook.',
      content: body,
      resourceBase: { kind: 'directory', path: packageRoot },
    }),
  )
}
