/**
 * Project progress written back into the repository: an append-only event log (`docs/events.ndjson`)
 * and a rendered ledger (`docs/progress.md`). Both are derived views; GitHub stays the source of truth.
 */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import type { PlanTimesheet } from '../sources/timesheet.ts'

export interface ProjectEvent {
  type: 'plan_created' | 'plan_confirmed' | 'task_created' | 'pr_opened' | 'pr_pushed' | 'pr_merged' | 'plan_closed'
  plan?: number
  task?: number
  pr?: number
  sha?: string
  actor?: string
  note?: string
}

/** One ndjson line: the event with the time it was recorded. */
export const eventLine = (event: ProjectEvent, at = new Date().toISOString()): string => JSON.stringify({ ts: at, ...event })

const ContentsSchema = z.looseObject({ content: z.string().nullish(), sha: z.string().nullish() })

/** Reads a repository file; undefined only when GitHub says it does not exist (a failed read is an error, not "missing"). */
async function readFile(commands: Commands, path: string): Promise<{ text: string; sha?: string } | undefined> {
  try {
    const file = await commands.api(ContentsSchema, `contents/${path}`)
    return { text: Buffer.from(file.content ?? '', 'base64').toString('utf8'), ...(file.sha ? { sha: file.sha } : {}) }
  } catch (error) {
    if (/\b404\b|Not Found/.test(String(error))) return undefined
    throw error
  }
}

/** Creates or replaces a repository file, skipping the write when the content is unchanged. */
async function writeFile(commands: Commands, path: string, text: string, message: string): Promise<void> {
  const put = async (sha?: string): Promise<void> => {
    const flags = ['--method', 'PUT', '-f', `message=${message}`, '-f', `content=${Buffer.from(text, 'utf8').toString('base64')}`]
    if (sha) flags.push('-f', `sha=${sha}`)
    await commands.api(`contents/${path}`, ...flags)
  }
  const existing = await readFile(commands, path)
  if (existing && existing.text === text) return
  try {
    await put(existing?.sha)
  } catch (error) {
    // A read that raced with a concurrent write leaves the sha stale; re-read once before giving up.
    if (!/sha|422/i.test(String(error))) throw error
    const fresh = await readFile(commands, path)
    if (fresh && fresh.text === text) return
    await put(fresh?.sha)
  }
}

/** Appends one line to the event log, creating it when missing. */
export async function appendEvent(commands: Commands, event: ProjectEvent): Promise<void> {
  const path = 'docs/events.ndjson'
  const existing = await readFile(commands, path)
  const body = `${existing?.text ?? ''}${eventLine(event)}\n`
  await writeFile(commands, path, body, `log: ${event.type}${event.plan ? ` plan #${event.plan}` : ''}`)
}

const label = (value: string | null | undefined): string => (value ? value.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, '').slice(0, 16) : '—')

/** Renders the human-readable ledger from the same timesheet the API serves. */
export function renderProgress(plans: readonly PlanTimesheet[], project = ''): string {
  const lines = [
    `# ${project || '项目'}进度`,
    '',
    '> 由机器人根据 GitHub 的 issue / PR 与工时快照自动生成；事实以 GitHub 为准，更新记录见提交历史。',
    '',
  ]
  if (!plans.length) lines.push('_暂无计划。_', '')
  for (const plan of plans) {
    lines.push(`## 计划 #${plan.number} ${plan.title}`, '')
    lines.push('| 任务 | 岗位 | PR | 需求开始 | 计划发布 | 结果提交 | 计划完成 |')
    lines.push('|---|---|---|---|---|---|---|')
    for (const role of plan.roles ?? []) {
      for (const task of role.tasks ?? []) {
        const times = task.timestamps ?? {}
        lines.push(`| #${task.number} ${task.title} | ${role.name ?? role.key} | ${task.pull ? `#${task.pull.number}` : '—'} | `
          + `${label(times.requirement_start)} | ${label(times.plan_published)} | ${label(times.submitted)} | ${label(times.plan_completed)} |`)
      }
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

/** Replaces the ledger file with the rendered markdown. */
export async function writeProgress(commands: Commands, plans: readonly PlanTimesheet[], project = ''): Promise<void> {
  await writeFile(commands, 'docs/progress.md', renderProgress(plans, project), 'docs: refresh the project progress ledger')
}


