import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { parseMergeCommand, parseWorktreePorcelain } from '../scripts/check-merge-ui-smoke.mjs'
import {
  assertInside,
  buildStamp,
  dirtyLines,
  invalidateStamp,
  validateStamp,
  writeStamp,
  STAMP_FILENAME,
  STAMP_SCHEMA
} from '../scripts/lib/ui-verify-stamp.mjs'

const SCRIPT = resolve(process.cwd(), 'scripts/check-merge-ui-smoke.mjs')
const FEATURE = 'gate-feature'

let tempRoot: string
let featureWorktree: string
let featureSha: string
let stampDir: string

function git(args: string[], cwd = tempRoot): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function hook(command: string, extraEnv: Record<string, string> = {}) {
  const input = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
    cwd: tempRoot
  })
  return spawnSync(process.execPath, [SCRIPT], {
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: tempRoot, ...extraEnv }
  })
}

function hookRaw(rawInput: string) {
  return spawnSync(process.execPath, [SCRIPT], {
    input: rawInput,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: tempRoot }
  })
}

function verdict(result: ReturnType<typeof hook>) {
  expect(result.status).toBe(0)
  return result.stdout.trim() ? JSON.parse(result.stdout) : null
}

function goodStamp(overrides: Record<string, unknown> = {}) {
  return {
    ...buildStamp({
      headSha: featureSha,
      branch: FEATURE,
      repoRoot: featureWorktree,
      mockDataOnly: true,
      isolatedUserDataOk: true,
      healthOk: true,
      checks: { total: 10, failed: 0 }
    }),
    ...overrides
  }
}

function putStamp(overrides: Record<string, unknown> = {}) {
  const stamp = goodStamp(overrides)
  writeStamp(stampDir, stamp)
  const uiDir = join(stampDir, 'ui')
  mkdirSync(uiDir, { recursive: true })
  const total = (stamp.checks as { total: number }).total ?? 10
  writeFileSync(
    join(uiDir, 'console.log'),
    `${Array.from({ length: total }, (_, i) => `PASS check-${i}`).join('\n')}\n`,
    'utf8'
  )
}

beforeAll(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'merge-gate-')))
  git(['init', '-b', 'main'])
  // Git may canonicalise the toplevel path; keep our root identical to it.
  tempRoot = git(['rev-parse', '--show-toplevel'])
  git(['commit', '--allow-empty', '-m', 'init'])
  const wtPath = join(tempRoot, 'worktrees', FEATURE)
  mkdirSync(join(tempRoot, 'worktrees'))
  git(['worktree', 'add', '-b', FEATURE, wtPath, 'main'])
  const entries = parseWorktreePorcelain(git(['worktree', 'list', '--porcelain']))
  featureWorktree = resolve(entries.find(entry => entry.branch === `refs/heads/${FEATURE}`)?.worktree ?? wtPath)
  featureSha = git(['rev-parse', 'HEAD'], featureWorktree)
  stampDir = join(featureWorktree, 'artifacts')
  mkdirSync(stampDir, { recursive: true })
})

afterAll(() => {
  try {
    git(['worktree', 'remove', '--force', featureWorktree])
  } catch {
    // The worktree may already have been removed by a test case.
  }
  // AGENTS.md 第 11 条精神：删除前断言目标在临时目录内。
  // Git canonicalises /var/... to /private/var/... on macOS; compare realpaths.
  assertInside(tempRoot, realpathSync(tmpdir()))
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('parseMergeCommand', () => {
  it.each([
    ['git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git merge --ff-only gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git -C /some/root merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['FOO=bar git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['cd /some/dir && git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git merge -m "merge message" gate-feature', { kind: 'merge', ref: FEATURE }],
    ['env GIT_TERMINAL_PROMPT=0 git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['sudo git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['command git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git merge gate-feature && git worktree remove /tmp/wt', { kind: 'merge', ref: FEATURE }],
    ['git merge gate-feature; cd /tmp', { kind: 'merge', ref: FEATURE }],
    ['git merge gate-feature > /tmp/merge.log', { kind: 'merge', ref: FEATURE }],
    ['git merge gate-feature # done', { kind: 'merge', ref: FEATURE }],
    ['cd /tmp && git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git merge --abort && git merge gate-feature', { kind: 'merge', ref: FEATURE }],
    ['git status', { kind: 'not-merge' }],
    ['git worktree list --porcelain', { kind: 'not-merge' }],
    ['echo "git merge gate-feature"', { kind: 'not-merge' }],
    ['git merge --abort', { kind: 'not-merge' }],
    ['git merge --continue', { kind: 'not-merge' }],
    ['git merge', { kind: 'unresolvable' }],
    ['git merge gate-feature other', { kind: 'unresolvable' }],
    ['git merge stamped && git merge unstamped', { kind: 'unresolvable' }],
    ['bash -c "git merge gate-feature"', { kind: 'unresolvable' }],
    ['bash -c "gi""t merge gate-feature"', { kind: 'unresolvable' }],
    ['bash -c "git $CMD gate-feature"', { kind: 'unresolvable' }],
    ['git -c alias.m=merge m gate-feature', { kind: 'unresolvable' }],
    ['git --git-dir=/x/.git --work-tree=/x merge gate-feature', { kind: 'unresolvable' }],
    ['echo $(git merge gate-feature)', { kind: 'unresolvable' }]
  ])('parses %s', (command, expected) => {
    expect(parseMergeCommand(command as string)).toMatchObject(expected as object)
  })

  it.each(['git merge;rm -rf x', 'git merge $(whoami)', 'git merge --bad-ref'])(
    'rejects unsafe ref in %s', command => {
      const parsed = parseMergeCommand(command)
      expect(parsed.kind === 'not-merge' || parsed.kind === 'unresolvable').toBe(true)
    }
  )
})

describe('ui-verify-stamp helpers', () => {
  it('keeps only structural fields, never config hashes or credentials', () => {
    const stamp = goodStamp()
    expect(stamp.schema).toBe(STAMP_SCHEMA)
    expect(stamp.exitCode).toBe(0)
    expect(JSON.stringify(stamp)).not.toMatch(/fileSha256|missingCore|decryptable|present|status|shapes/)
  })

  it('rejects paths outside the artifacts root', () => {
    expect(() => assertInside(join(stampDir, '..', 'outside.json'), stampDir)).toThrow()
  })

  it('invalidates a stamp so it cannot be reused', () => {
    putStamp()
    expect(existsSync(join(stampDir, STAMP_FILENAME))).toBe(true)
    invalidateStamp(stampDir)
    expect(existsSync(join(stampDir, STAMP_FILENAME))).toBe(false)
  })

  it.each([
    ['headSha', '0'.repeat(40)],
    ['branch', 'other'],
    ['repoRoot', '/somewhere/else'],
    ['schema', 'wrong'],
    ['exitCode', 1],
    ['healthOk', false],
    ['isolatedUserDataOk', false],
    ['mockDataOnly', false],
    ['finishedAt', 'not-a-date']
  ])('validateStamp rejects a bad %s', (key, value) => {
    const result = validateStamp(goodStamp({ [key as string]: value }), {
      headSha: featureSha,
      branch: FEATURE,
      repoRoot: featureWorktree
    })
    expect(result.ok).toBe(false)
  })

  it('validateStamp accepts a matching stamp', () => {
    expect(validateStamp(goodStamp(), {
      headSha: featureSha,
      branch: FEATURE,
      repoRoot: featureWorktree
    }).ok).toBe(true)
  })

  it('--invalidate CLI works in a fresh worktree with no artifacts/ directory', () => {
    const cwd = join(tempRoot, 'cli-root')
    const artifacts = join(cwd, 'artifacts')
    mkdirSync(artifacts, { recursive: true })
    writeStamp(artifacts, goodStamp())
    const cli = () => spawnSync(process.execPath, [
      resolve(process.cwd(), 'scripts/lib/ui-verify-stamp.mjs'), '--invalidate'
    ], { cwd, encoding: 'utf8', timeout: 10000 })
    expect(cli().status).toBe(0)
    expect(existsSync(join(artifacts, STAMP_FILENAME))).toBe(false)
    // The marker lets verify-ui.mjs detect an amend during `npm run build`.
    const marker = JSON.parse(readFileSync(join(artifacts, 'ui-verify-run.json'), 'utf8'))
    expect(marker.headSha).toBe(git(['rev-parse', 'HEAD'], cwd))
    expect(marker.branch).toBe('main')
    // A new worktree has no artifacts/ at all; the CLI must create it.
    rmSync(artifacts, { recursive: true, force: true })
    expect(cli().status).toBe(0)
    expect(existsSync(join(artifacts, 'ui-verify-run.json'))).toBe(true)
  })

  it('dirtyLines ignores only <repo>/artifacts/, not source paths containing artifacts/', () => {
    expect(dirtyLines('?? artifacts/\n?? artifacts/ui/x.png\n M tests/artifacts/fixture.ts\n'))
      .toEqual([' M tests/artifacts/fixture.ts'])
    expect(dirtyLines(' M artifacts/foo\n M tests/artifacts/fixture.ts\n'))
      .toEqual([' M tests/artifacts/fixture.ts'])
  })

  it('npm run verify:ui invalidates the stamp before building', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'))
    expect(pkg.scripts['verify:ui']).toMatch(/--invalidate.*&&.*npm run build/)
  })
})

describe('parseWorktreePorcelain', () => {
  it('parses worktree / HEAD / branch blocks, including paths with spaces', () => {
    const entries = parseWorktreePorcelain(
      'worktree /tmp/root with space\nHEAD abc\nbranch refs/heads/main\n\n' +
      'worktree /tmp/wt\nHEAD def\nbranch refs/heads/feature\n\ndetached\n'
    )
    expect(entries).toEqual([
      { worktree: '/tmp/root with space', HEAD: 'abc', branch: 'refs/heads/main' },
      { worktree: '/tmp/wt', HEAD: 'def', branch: 'refs/heads/feature' }
    ])
  })
})

describe('PreToolUse gate (synthetic stdin, no Electron, no real config)', () => {
  it.each(['git status', 'git worktree list --porcelain', 'echo "git merge x"', 'pwd'])(
    'allows %s silently', command => {
      const result = hook(command)
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe('')
    }
  )

  it.each([
    JSON.stringify({ tool_name: 'Read' }),
    JSON.stringify({ tool_name: 'Bash' })
  ])('allows unrelated hook input', raw => {
    const result = hookRaw(raw)
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('')
  })

  it('fails closed on unparsable hook input', () => {
    const output = JSON.parse(hookRaw('not json').stdout)
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it('denies a merge without a stamp and gives actionable instructions', () => {
    invalidateStamp(stampDir)
    const output = verdict(hook(`git merge ${FEATURE}`))
    expect(output?.hookSpecificOutput?.hookEventName).toBe('PreToolUse')
    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(output?.hookSpecificOutput?.permissionDecisionReason).toContain('npm run verify:ui')
    expect(output?.systemMessage).toContain('npm run verify:ui')
    expect(output?.systemMessage).toContain(FEATURE)
    expect(output?.systemMessage).toContain('不允许跳过')
    expect(output?.systemMessage).not.toMatch(/fileSha256|settings\.json/)
  })

  it.each([
    ['headSha', '0'.repeat(40)],
    ['branch', 'other'],
    ['repoRoot', '/somewhere/else'],
    ['schema', 'wrong'],
    ['exitCode', 1],
    ['healthOk', false],
    ['mockDataOnly', false],
    ['isolatedUserDataOk', false],
    ['checks', { total: 10, failed: 1 }],
    ['finishedAt', 'not-a-date']
  ])('denies a stamp with bad %s', (key, value) => {
    putStamp({ [key as string]: value })
    expect(verdict(hook(`git merge ${FEATURE}`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
  })

  it('denies a malformed stamp JSON', () => {
    writeFileSync(join(stampDir, STAMP_FILENAME), '{broken', 'utf8')
    expect(verdict(hook(`git merge ${FEATURE}`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
  })

  it('allows a merge when the stamp matches the pending HEAD', () => {
    putStamp()
    expect(verdict(hook(`git merge ${FEATURE}`))).toBeNull()
    expect(readFileSync(join(stampDir, STAMP_FILENAME), 'utf8')).toContain(featureSha)
  })

  it('does not read the real settings.json (key override + missing HOME change nothing)', () => {
    putStamp()
    const extraEnv = {
      SETTINGS_ENCRYPTION_KEY: 'x'.repeat(32),
      HOME: join(tempRoot, 'nonexistent-home')
    }
    expect(verdict(hook(`git merge ${FEATURE}`, extraEnv))).toBeNull()
    invalidateStamp(stampDir)
    const result = hook(`git merge ${FEATURE}`, extraEnv)
    expect(result.status).toBe(0)
    expect(result.stdout).not.toMatch(/BLOCKED|fileSha256/)
    expect(result.stderr).not.toMatch(/BLOCKED|fileSha256/)
  })

  it('denies a merge with no resolvable ref without printing undefined', () => {
    putStamp()
    const output = verdict(hook('git merge'))
    expect(output?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(output?.systemMessage).not.toContain('undefined')
  })

  it('never lets a second merge hide behind a maintenance command or an octopus ref', () => {
    putStamp()
    expect(verdict(hook(`git merge ${FEATURE} other`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(verdict(hook(`git merge stamped && git merge ${FEATURE}`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
    // A maintenance command followed by the real merge still checks that merge.
    expect(verdict(hook(`git merge --abort && git merge ${FEATURE}`))).toBeNull()
  })

  it.each([
    'env GIT_TERMINAL_PROMPT=0 git merge gate-feature',
    'sudo git merge gate-feature'
  ])('checks wrapped git commands: %s', command => {
    putStamp()
    expect(verdict(hook(command))).toBeNull()
  })

  it('allows a merge in a different checkout whose HEAD is not main', () => {
    invalidateStamp(stampDir)
    expect(verdict(hook(`cd ${featureWorktree} && git merge ${FEATURE}`))).toBeNull()
  })

  it('still guards a merge issued from a subdirectory of the main repository', () => {
    invalidateStamp(stampDir)
    expect(verdict(hook(`cd ${join(tempRoot, 'worktrees')} && git merge ${FEATURE}`))
      ?.hookSpecificOutput?.permissionDecision).toBe('deny')
    putStamp()
    expect(verdict(hook(`cd ${join(tempRoot, 'worktrees')} && git merge ${FEATURE}`))).toBeNull()
  })

  it('does not let a cd after the merge change the gate scope', () => {
    invalidateStamp(stampDir)
    expect(verdict(hook(`git merge ${FEATURE}; cd /tmp`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
    putStamp()
    expect(verdict(hook(`git merge ${FEATURE}; cd /tmp`))).toBeNull()
  })

  it('uses git -C to scope the repository actually being merged into', () => {
    putStamp()
    expect(verdict(hook(`git -C ${tempRoot} merge ${FEATURE}`))).toBeNull()
    expect(verdict(hook(`git -C ${featureWorktree} merge ${FEATURE}`))).toBeNull()
  })

  it('denies when the worktree has uncommitted source changes', () => {
    putStamp()
    const dirty = join(featureWorktree, 'dirty-file.txt')
    writeFileSync(dirty, 'uncommitted', 'utf8')
    try {
      expect(verdict(hook(`git merge ${FEATURE}`))?.systemMessage).toContain('未提交改动')
    } finally {
      rmSync(dirty, { force: true })
    }
  })

  it('denies when the smoke log disagrees with the stamp', () => {
    putStamp()
    writeFileSync(join(stampDir, 'ui', 'console.log'), 'PASS only-one\n', 'utf8')
    expect(verdict(hook(`git merge ${FEATURE}`))?.systemMessage).toContain('冒烟日志与凭证不一致')
  })

  it('fails closed when git metadata cannot be read', () => {
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: `git merge ${FEATURE}` },
      cwd: join(tempRoot, 'not-a-repo')
    })
    const result = spawnSync(process.execPath, [SCRIPT], {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, CLAUDE_PROJECT_DIR: tempRoot }
    })
    const output = JSON.parse(result.stdout)
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(output.systemMessage).toContain('无法读取 git 仓库元数据')
  })

  it('allows maintenance merge commands', () => {
    expect(verdict(hook('git merge --abort'))).toBeNull()
  })

  it('allows merges outside the main branch', () => {
    git(['checkout', '-b', 'other'])
    try {
      expect(verdict(hook(`git merge ${FEATURE}`))).toBeNull()
    } finally {
      git(['checkout', 'main'])
    }
  })

  it('denies when the feature worktree is gone and never falls back to the main stamp', () => {
    putStamp()
    mkdirSync(join(tempRoot, 'artifacts'), { recursive: true })
    writeFileSync(join(tempRoot, 'artifacts', STAMP_FILENAME), JSON.stringify(goodStamp()), 'utf8')
    git(['worktree', 'remove', '--force', featureWorktree])
    // worktree list no longer has an entry; the fallback path points outside
    // this fixture, so the main repository's stamp must not be used either.
    expect(verdict(hook(`git merge ${FEATURE}`))?.hookSpecificOutput?.permissionDecision).toBe('deny')
    // Restore the worktree for afterAll cleanup.
    git(['worktree', 'add', featureWorktree, FEATURE])
  })
})
