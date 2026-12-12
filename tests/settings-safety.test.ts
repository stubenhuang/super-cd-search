import { describe, it, expect } from 'vitest'
import {
  buildChildEnv,
  buildLaunchArgs,
  assertLaunchArgsOrder,
  compareHealth,
  classifyHealthResult,
  parseHealthOutput,
  runSettingsHealth,
  assertIsolatedUserData,
  assertArtifactPath,
  describeHealth,
  ARTIFACTS_ROOT,
  PROFILE,
  ISOLATED_HOME
} from '../scripts/lib/launch-guard.mjs'

const healthyReport = {
  file: '/tmp/userData/settings.json',
  fileSha256: 'abc123def456abcd',
  bytes: 2048,
  decryptable: true,
  present: ['discogsToken', 'feishu', 'proxyEnabled'],
  shapes: { discogsToken: 'string(len=40)' },
  missingCore: [],
  status: 'healthy',
  keyCount: 12
}

const unhealthyReport = {
  ...healthyReport,
  present: ['discogsToken', 'feishu'],
  missingCore: ['proxyEnabled'],
  status: 'unhealthy'
}

describe('buildChildEnv', () => {
  it('removes the two host-injected variables and sets an isolated HOME', () => {
    const base = {
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      SETTINGS_ENCRYPTION_KEY: 'override-value',
      HOME: '/Users/real'
    }
    const env = buildChildEnv(base, ISOLATED_HOME)
    expect(env.PATH).toBe('/usr/bin')
    expect(env.HOME).toBe(ISOLATED_HOME)
    expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
    expect('SETTINGS_ENCRYPTION_KEY' in env).toBe(false)
  })

  it('does not mutate the base environment', () => {
    const base = { ELECTRON_RUN_AS_NODE: '1', SETTINGS_ENCRYPTION_KEY: 'x', HOME: '/Users/real' }
    buildChildEnv(base, ISOLATED_HOME)
    expect(base.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(base.SETTINGS_ENCRYPTION_KEY).toBe('x')
    expect(base.HOME).toBe('/Users/real')
  })
})

describe('buildLaunchArgs', () => {
  it('places every Chromium switch before the app path', () => {
    const args = buildLaunchArgs()
    const appIndex = args.indexOf('.')
    expect(appIndex).toBeGreaterThan(0)
    for (const arg of args.slice(0, appIndex)) expect(arg.startsWith('--')).toBe(true)
    expect(args.slice(0, appIndex)).toContain(`--user-data-dir=${PROFILE}`)
    expect(args.slice(0, appIndex)).toContain('--no-sandbox')
  })

  it('passes its own order assertion', () => {
    expect(() => assertLaunchArgsOrder(buildLaunchArgs(), '.')).not.toThrow()
  })
})

describe('assertLaunchArgsOrder', () => {
  it('rejects switches placed after the app path', () => {
    expect(() => assertLaunchArgsOrder(['.', '--no-sandbox'], '.')).toThrow(/app path/)
  })

  it('rejects a missing app path', () => {
    expect(() => assertLaunchArgsOrder(['--no-sandbox'], '.')).toThrow(/app path/)
  })
})

describe('assertArtifactPath', () => {
  it('accepts a path inside the artifacts directory', () => {
    expect(assertArtifactPath(PROFILE, ARTIFACTS_ROOT)).toBe(PROFILE)
  })

  it('rejects a path outside the artifacts directory', () => {
    expect(() => assertArtifactPath('/Users/real/Library/Application Support/super-cd-search', ARTIFACTS_ROOT)).toThrow(/outside/)
  })
})

describe('parseHealthOutput', () => {
  it('parses a JSON health report', () => {
    expect(parseHealthOutput(JSON.stringify(healthyReport)).fileSha256).toBe('abc123def456abcd')
  })

  it('returns null for empty or non-JSON output', () => {
    expect(parseHealthOutput('')).toBeNull()
    expect(parseHealthOutput('UNHEALTHY ...')).toBeNull()
  })
})

describe('classifyHealthResult', () => {
  it('accepts a healthy report with exit code 0', () => {
    const result = classifyHealthResult({ status: 0, stdout: JSON.stringify(healthyReport) })
    expect(result.verdict).toBe('ok')
    expect(result.report?.fileSha256).toBe('abc123def456abcd')
  })

  it('warns but does not block when a normal config is unhealthy (proxy off, exit 1)', () => {
    const result = classifyHealthResult({ status: 1, stdout: JSON.stringify(unhealthyReport) })
    expect(result.verdict).toBe('warn')
    expect(result.warnings).toContain('proxyEnabled')
    expect(result.report?.decryptable).toBe(true)
  })

  it('blocks an undecryptable report even though exit code is 1', () => {
    const undecryptable = { ...healthyReport, decryptable: false, status: 'unhealthy' }
    const result = classifyHealthResult({ status: 1, stdout: JSON.stringify(undecryptable) })
    expect(result.verdict).toBe('blocked')
    expect(result.code).toBe('undecryptable')
  })

  it('blocks when the settings file is missing (stderr only, no JSON)', () => {
    const result = classifyHealthResult({ status: 1, stdout: '', stderr: 'BLOCKED: ... does not exist' })
    expect(result.verdict).toBe('blocked')
    expect(result.code).toBe('no-settings-file')
  })

  it('blocks when the check itself refuses to judge under a key override', () => {
    const result = classifyHealthResult({ status: 2, stdout: '' })
    expect(result.verdict).toBe('blocked')
    expect(result.code).toBe('key-override')
  })

  it('does not block when the parent env has an override that the child env strips', () => {
    const baseEnv = { SETTINGS_ENCRYPTION_KEY: 'override-value', PATH: '/usr/bin' }
    const result = runSettingsHealth({
      baseEnv,
      runner: (_args, options) => {
        expect('SETTINGS_ENCRYPTION_KEY' in options.env).toBe(false)
        return { status: 0, stdout: JSON.stringify(healthyReport) }
      }
    })
    expect(result.report.fileSha256).toBe('abc123def456abcd')
  })
})

describe('compareHealth', () => {
  it('passes when hash, present keys and decryptability are unchanged', () => {
    expect(compareHealth(healthyReport, { ...healthyReport, status: 'unhealthy' }).ok).toBe(true)
  })

  it('detects a changed file hash', () => {
    const verdict = compareHealth(healthyReport, { ...healthyReport, fileSha256: '0000000000000000' })
    expect(verdict.ok).toBe(false)
    expect(verdict.hashChanged).toBe(true)
  })

  it('detects lost credential keys', () => {
    const verdict = compareHealth(healthyReport, { ...healthyReport, present: ['discogsToken'] })
    expect(verdict.ok).toBe(false)
    expect(verdict.lostPresent).toEqual(['feishu', 'proxyEnabled'])
  })

  it('detects a config that can no longer be decrypted', () => {
    const verdict = compareHealth(healthyReport, { ...healthyReport, decryptable: false })
    expect(verdict.ok).toBe(false)
    expect(verdict.decryptableLost).toBe(true)
  })
})

describe('assertIsolatedUserData', () => {
  it('accepts a matching probe with an isolated settings file', () => {
    expect(() => assertIsolatedUserData({ probe: PROFILE, profile: PROFILE, settingsExists: true })).not.toThrow()
  })

  it('rejects an empty probe', () => {
    expect(() => assertIsolatedUserData({ probe: '', profile: PROFILE, settingsExists: true })).toThrow(/probe/)
  })

  it('rejects a probe pointing at the real userData directory', () => {
    expect(() => assertIsolatedUserData({ probe: '/Users/real/Library/Application Support/super-cd-search', profile: PROFILE, settingsExists: true })).toThrow(/isolated/)
  })

  it('rejects a missing isolated settings file', () => {
    expect(() => assertIsolatedUserData({ probe: PROFILE, profile: PROFILE, settingsExists: false })).toThrow(/settings.json/)
  })
})

describe('describeHealth', () => {
  it('prints only structural fields', () => {
    const text = describeHealth(healthyReport)
    expect(text).toContain('abc123def456abcd')
    expect(text).toContain('discogsToken')
    expect(text).not.toContain('string(len=40)')
  })
})
