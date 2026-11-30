import { describe, expect, it } from 'vitest'
import { bypassed, matchGlob, parseScopes, scopeViolations } from '../src/app/scope-guard.ts'

const text = `# 由网关生成
roles:
  design: design/**, docs/**
  implement: app/**, docs/**
  approver:
users:
  Lafinger: design
  zhengze736: implement
bypass: lafinger-agent
readonly: materials/**, analysis/**, settings/**, README.md
deny: .github/**
`

describe('scope guard', () => {
  const scopes = parseScopes(text)

  it('maps logins to roles and keeps an empty role list', () => {
    expect(scopes.users.Lafinger).toBe('design')
    expect(scopes.users.zhengze736).toBe('implement')
    expect(scopes.roles.approver).toEqual([])
    expect(scopes.bypass).toEqual(['lafinger-agent'])
  })

  it('matches a glob across directories only with **', () => {
    expect(matchGlob('design/**', 'design/product/a.md')).toBe(true)
    expect(matchGlob('design/*', 'design/product/a.md')).toBe(false)
    expect(matchGlob('app/**', 'app/web/b.js')).toBe(true)
    expect(matchGlob('docs/**', 'README.md')).toBe(false)
  })

  it('flags files outside the role, plus readonly and deny for everyone', () => {
    expect(scopeViolations(scopes, 'Lafinger', ['design/ui/a.png', 'docs/readme.md'])).toEqual([])
    expect(scopeViolations(scopes, 'zhengze736', ['design/ui/a.png'])).toEqual(['design/ui/a.png'])
    expect(scopeViolations(scopes, 'Lafinger', ['materials/x.md'])).toEqual(['materials/x.md'])
    expect(scopeViolations(scopes, 'Lafinger', ['.github/workflows/x.yml'])).toEqual(['.github/workflows/x.yml'])
  })

  it('treats an unmapped account as out of scope', () => {
    expect(scopeViolations(scopes, 'stranger', ['app/web/b.js'])).toEqual(['app/web/b.js'])
  })

  it('exempts the bypass account', () => {
    expect(bypassed(scopes, 'lafinger-agent')).toBe(true)
    expect(bypassed(scopes, 'Lafinger')).toBe(false)
  })
})
