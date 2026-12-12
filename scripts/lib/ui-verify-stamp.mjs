/**
 * UI smoke success stamp shared by scripts/verify-ui.mjs (writer),
 * scripts/check-merge-ui-smoke.mjs (reader) and their tests.
 *
 * Pure file helpers: never launches Electron, never reads the real
 * settings.json, and never stores config hashes / present keys / credentials.
 * AGENTS.md 配置安全第 11 条：写入与删除前断言目标在 artifacts/ 内。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const STAMP_FILENAME = 'ui-verify-stamp.json'
export const RUN_FILENAME = 'ui-verify-run.json'
export const STAMP_SCHEMA = 'ui-smoke-stamp/v1'

const SHA_RE = /^[0-9a-f]{40}$/

/** Reject a target that escapes root before any read, write or delete. */
export function assertInside(target, root) {
  const rel = relative(resolve(root), resolve(target))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`refusing to touch a path outside ${root}: ${target}`)
  }
  return resolve(target)
}

export function stampPath(artifactsRoot) {
  return assertInside(join(artifactsRoot, STAMP_FILENAME), artifactsRoot)
}

/** Only structural / boolean fields; headSha is the sole freshness anchor. */
export function buildStamp({
  headSha,
  branch,
  repoRoot,
  mockDataOnly,
  isolatedUserDataOk,
  healthOk,
  checks,
  finishedAt = new Date().toISOString()
}) {
  return {
    schema: STAMP_SCHEMA,
    headSha,
    branch,
    repoRoot,
    mockDataOnly: mockDataOnly === true,
    isolatedUserDataOk: isolatedUserDataOk === true,
    healthOk: healthOk === true,
    checks: { total: checks?.total ?? 0, failed: checks?.failed ?? 0 },
    exitCode: 0,
    finishedAt
  }
}

export function writeStamp(artifactsRoot, stamp) {
  const file = stampPath(artifactsRoot)
  writeFileSync(file, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8')
  return file
}

export function invalidateStamp(artifactsRoot) {
  const file = stampPath(artifactsRoot)
  rmSync(file, { force: true })
  return file
}

/** Returns null when missing; throws on malformed JSON (caller decides deny). */
export function readStamp(artifactsRoot) {
  const file = stampPath(artifactsRoot)
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** 只忽略 <repo>/artifacts/ 下的产物，不误放含 artifacts/ 的源码路径。 */
export function dirtyLines(porcelain) {
  return String(porcelain ?? '').split('\n').filter(line => {
    const match = /^(.{2})\s+(.+)$/.exec(line)
    if (!match) return false
    const path = match[2]
    const target = path.includes(' -> ') ? path.split(' -> ')[1] : path
    return !(target === 'artifacts' || target.startsWith('artifacts/'))
  })
}

/** { ok, reason }; never touches the real settings.json. */
export function validateStamp(stamp, { headSha, branch, repoRoot }) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) {
    return { ok: false, reason: '凭证不是有效 JSON 对象' }
  }
  if (stamp.schema !== STAMP_SCHEMA) return { ok: false, reason: 'schema 不符' }
  if (stamp.exitCode !== 0) return { ok: false, reason: 'exitCode 非 0' }
  for (const key of ['healthOk', 'isolatedUserDataOk', 'mockDataOnly']) {
    if (stamp[key] !== true) return { ok: false, reason: `${key} 未通过` }
  }
  if (!stamp.checks || stamp.checks.failed !== 0 || !(stamp.checks.total > 0)) {
    return { ok: false, reason: '检查项计数异常' }
  }
  const finished = Date.parse(stamp.finishedAt)
  if (Number.isNaN(finished) || finished > Date.now() + 60_000) {
    return { ok: false, reason: 'finishedAt 无效' }
  }
  if (typeof stamp.headSha !== 'string' || !SHA_RE.test(stamp.headSha)) {
    return { ok: false, reason: 'headSha 格式无效' }
  }
  if (stamp.headSha !== headSha) return { ok: false, reason: 'headSha 与待合并 HEAD 不一致' }
  if (stamp.branch !== branch) return { ok: false, reason: 'branch 与待合并分支不一致' }
  if (resolve(String(stamp.repoRoot ?? '')) !== resolve(repoRoot)) {
    return { ok: false, reason: 'repoRoot 与 worktree 不一致' }
  }
  return { ok: true, reason: '' }
}

/**
 * `npm run verify:ui` calls --invalidate BEFORE `npm run build`: a build
 * failure must not leave the previous run's green stamp usable by the gate.
 * cwd is the npm script's repository root (main repo or worktree).
 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--invalidate')) {
    const artifactsRoot = resolve(process.cwd(), 'artifacts')
    const file = invalidateStamp(artifactsRoot)
    // A fresh worktree has no artifacts/ yet; create it before the marker.
    mkdirSync(assertInside(artifactsRoot, resolve(process.cwd())), { recursive: true })
    // Record the HEAD that `npm run build` is about to compile. verify-ui.mjs
    // reads this marker so an amend/commit during the build cannot be stamped.
    const gitArgs = { encoding: 'utf8', timeout: 5000 }
    const base = resolve(process.cwd())
    const marker = assertInside(join(artifactsRoot, RUN_FILENAME), artifactsRoot)
    writeFileSync(marker, `${JSON.stringify({
      headSha: execFileSync('git', ['-C', base, 'rev-parse', 'HEAD'], gitArgs).trim(),
      branch: execFileSync('git', ['-C', base, 'rev-parse', '--abbrev-ref', 'HEAD'], gitArgs).trim(),
      startedAt: new Date().toISOString()
    }, null, 2)}\n`, 'utf8')
    console.log(`[ui-verify-stamp] invalidated ${file}`)
  } else {
    console.error('[ui-verify-stamp] usage: --invalidate')
    process.exitCode = 2
  }
}
