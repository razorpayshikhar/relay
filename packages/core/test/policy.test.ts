import { describe, expect, it } from 'vitest'
import { loadPolicy, bucketFiles, applyPolicy } from '../src/policy'

const YAML = `
buckets:
  - name: lockfiles
    globs: ["**/pnpm-lock.yaml", "**/*.lock"]
    verdict: auto_cleared
  - name: generated
    globs: ["**/generated/**"]
    verdict: auto_cleared
  - name: auth
    globs: ["internal/auth/**"]
    verdict: needs_human
needsHumanGlobs: ["internal/auth/**", "internal/payments/**"]
incidentGlobs: ["internal/payments/**"]
`

describe('loadPolicy', () => {
  it('parses buckets + globs verbatim', () => {
    const p = loadPolicy(YAML)
    expect(p.buckets).toHaveLength(3)
    expect(p.needsHumanGlobs).toContain('internal/auth/**')
  })
})

describe('bucketFiles', () => {
  it('buckets matching files and leaves the rest for the LLM step', () => {
    const p = loadPolicy(YAML)
    const { bucketed, rest } = bucketFiles(p, [
      { path: 'pnpm-lock.yaml', additions: 900, deletions: 0 },
      { path: 'internal/auth/token_validator.go', additions: 40, deletions: 2 },
      { path: 'src/feature.ts', additions: 10, deletions: 1 },
    ])
    expect(bucketed.lockfiles).toHaveLength(1)
    expect(bucketed.auth).toHaveLength(1)
    expect(rest).toHaveLength(1)
    expect(rest[0].path).toBe('src/feature.ts')
  })
})

describe('applyPolicy', () => {
  const p = loadPolicy(YAML)

  it.each([
    ['lockfile bucket verdict wins', 'lockfiles-unit', [{ path: 'pnpm-lock.yaml', additions: 1, deletions: 0 }], 'low', 'auto_cleared'],
    ['auth bucket forces needs_human regardless of risk', 'auth-unit', [{ path: 'internal/auth/x.go', additions: 1, deletions: 0 }], 'low', 'needs_human'],
    ['needsHumanGlobs forces needs_human even with no bucket match', 'payments-unit', [{ path: 'internal/payments/y.go', additions: 1, deletions: 0 }], 'medium', 'needs_human'],
    ['high risk with no bucket/needsHuman match still needs_human', 'risky-unit', [{ path: 'src/x.ts', additions: 1, deletions: 0 }], 'high', 'needs_human'],
    ['everything else is agent_review', 'normal-unit', [{ path: 'src/x.ts', additions: 1, deletions: 0 }], 'low', 'agent_review'],
  ] as const)('%s', (_label, name, files, risk, expected) => {
    expect(applyPolicy(p, { name, files: [...files], risk })).toBe(expected)
  })
})
