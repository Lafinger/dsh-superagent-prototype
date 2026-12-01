/**
 * Repository scope rules: parse `settings/scopes.yml`, match a pull request's changed files,
 * and report the ones a role may not touch. The CI check uses the same file and the same rules.
 */
import { z } from 'zod'
import { KV } from '../kv.ts'
import type { Commands } from '../infra/commands.ts'
import type { Store } from './store.ts'

/** Roles map to writable globs; `users` maps a GitHub login to a role; `bypass` skips the check. */
export interface Scopes {
  roles: Record<string, string[]>
  users: Record<string, string>
  bypass: string[]
  readonly: string[]
  deny: string[]
}

const list = (value: string): string[] => value.split(',').map(item => item.trim()).filter(Boolean)

/** Parses the comma-separated subset the gateway writes; unknown lines are ignored. */
export function parseScopes(text: string): Scopes {
  const scopes: Scopes = { roles: {}, users: {}, bypass: [], readonly: [], deny: [] }
  let section = ''
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf(':')
    if (index < 0) continue
    if (!raw.startsWith(' ')) {
      section = trimmed.slice(0, index).trim()
      const value = trimmed.slice(index + 1).trim()
      if (value && section !== 'roles' && section !== 'users') {
        (scopes as unknown as Record<string, string[]>)[section] = list(value)
      }
      continue
    }
    const key = trimmed.slice(0, index).trim()
    const value = trimmed.slice(index + 1).trim()
    if (section === 'roles') scopes.roles[key] = list(value)
    else if (section === 'users' && value) scopes.users[key] = value
  }
  return scopes
}

/** `**` crosses directories, `*` stays within one, everything else is literal. */
export function matchGlob(glob: string, path: string): boolean {
  let pattern = '^'
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!
    if (char === '*' && glob[i + 1] === '*') { pattern += '.*'; i += 1 }
    else if (char === '*') pattern += '[^/]*'
    else if ('\\^$+?.()|{}[]'.includes(char)) pattern += `\\${char}`
    else pattern += char
  }
  return new RegExp(`${pattern}$`).test(path)
}

export const hits = (file: string, globs: readonly string[] | undefined): boolean =>
  (globs ?? []).some(glob => matchGlob(glob, file))

/** Files a login may not change: deny, then readonly, then anything outside its role. */
export function scopeViolations(scopes: Scopes, login: string, files: readonly string[]): string[] {
  const role = scopes.users[login]
  const allowed = role ? scopes.roles[role] ?? [] : []
  return files.filter(file => {
    if (hits(file, scopes.deny)) return true
    if (hits(file, scopes.readonly)) return true
    if (!role) return true
    return !hits(file, allowed)
  })
}

/** Whether the login is exempt from the check (the coordinator's own account). */
export const bypassed = (scopes: Scopes, login: string): boolean => scopes.bypass.includes(login)

const ContentsSchema = z.looseObject({ content: z.string().nullish(), sha: z.string().nullish() })

/** One retry with a short pause: GitHub reads fail transiently and the alert must not be lost. */
async function attempt<T>(run: () => Promise<T>): Promise<T> {
  try { return await run() } catch { await new Promise(resolve => setTimeout(resolve, 800)); return run() }
}
const FilesSchema = z.array(z.looseObject({ filename: z.string() }))

/**
 * Reads `settings/scopes.yml`, cached by blob sha so an unchanged file costs no call.
 * Returns undefined when the repository has none (older projects stay unchecked).
 */
export async function readScopes(commands: Commands, store: Store): Promise<Scopes | undefined> {
  try {
    const file = await attempt(() => commands.api(ContentsSchema, 'contents/settings/scopes.yml'))
    const sha = file.sha
    if (sha) {
      const cached = store.get(KV.scope.rules(sha))
      if (cached) return cached
    }
    const scopes = parseScopes(Buffer.from(file.content ?? '', 'base64').toString('utf8'))
    if (sha) store.set(KV.scope.rules(sha), scopes)
    return scopes
  } catch { return undefined }
}

/** The files a pull request changes, across pages. */
export async function prFiles(commands: Commands, number: number): Promise<string[]> {
  const pages = await commands.api(FilesSchema, `pulls/${number}/files?per_page=100`)
  return pages.map(page => page.filename)
}

const CheckRunsSchema = z.looseObject({ check_runs: z.array(z.looseObject({
  name: z.string(), status: z.string(), conclusion: z.string().nullish(),
})) })

/**
 * The repository's `scope` check on one commit. `found: false` means the workflow never ran,
 * which the merge gate treats as a failure unless the project has no CI at all.
 */
export async function scopeConclusion(commands: Commands, sha: string): Promise<{ found: boolean; ok: boolean; detail: string }> {
  try {
    const runs = await commands.api(CheckRunsSchema, `commits/${sha}/check-runs`)
    const scope = runs.check_runs.find(run => run.name === 'scope')
    if (!scope) return { found: false, ok: false, detail: 'missing' }
    return { found: true, ok: scope.status === 'completed' && scope.conclusion === 'success', detail: `${scope.status}/${scope.conclusion ?? 'pending'}` }
  } catch (error) {
    return { found: false, ok: false, detail: String(error) }
  }
}


