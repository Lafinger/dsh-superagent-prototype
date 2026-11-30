import { describe, expect, it } from 'vitest'
import { eventLine, renderProgress } from '../src/app/project-log.ts'

const plan = {
  number: 11,
  title: '双计数',
  url: '',
  content: '',
  roles: [{
    key: 'design',
    name: '设计岗',
    tasks: [{
      number: 12, title: '设计', url: '', content: '', durations: {}, missing: [],
      pull: { number: 14, title: '', url: '', content: '' },
      timestamps: {
        requirement_start: '2026-11-27T10:00:00Z',
        plan_published: '2026-11-27T10:05:00Z',
        submitted: '2026-11-27T11:00:00Z',
      },
    }],
  }],
}

describe('project log', () => {
  it('writes one ndjson line carrying the time and the event', () => {
    const line = eventLine({ type: 'pr_pushed', plan: 11, pr: 14, sha: 'abc1234' }, '2026-11-30T10:00:00.000Z')
    expect(line.includes('\n')).toBe(false)
    expect(JSON.parse(line)).toMatchObject({ ts: '2026-11-30T10:00:00.000Z', type: 'pr_pushed', plan: 11, pr: 14, sha: 'abc1234' })
  })

  it('renders one ledger row per task with its pull request and times', () => {
    const text = renderProgress([plan as never], 'Web项目测试', '2026-11-30T12:00:00.000Z')
    expect(text).toContain('# Web项目测试进度')
    expect(text).toContain('## 计划 #11 双计数')
    expect(text).toContain('| #12 设计 | 设计岗 | #14 |')
    expect(text).toContain('2026-11-27 10:0')
  })

  it('says so when there is no plan yet', () => {
    expect(renderProgress([], 'X', '2026-11-30T12:00:00.000Z')).toContain('_暂无计划。_')
  })
})
