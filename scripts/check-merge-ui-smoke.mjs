#!/usr/bin/env node
/**
 * Claude Code PreToolUse hook: block `git merge <feature>` on main until the
 * feature worktree holds a UI smoke success stamp matching the pending HEAD.
 *
 * Read-only: git metadata + one artifacts JSON. Never launches Electron, never
 * calls runSettingsHealth(), never reads or writes the real settings.json
 * (AGENTS.md 配置安全). The smoke itself runs in the worktree after the human
 * confirmation required by that section; this hook only checks its receipt.
 *
 * stdin:  hook JSON ({ tool_name, tool_input.command, cwd, ... })
 * stdout: empty on allow (exit 0); one-line PreToolUse deny JSON on block.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertInside, readStamp, validateStamp } from './lib/ui-verify-stamp.mjs'

const GIT_TIMEOUT = 3000
/** Deliberately narrow: no rev syntax (^, ~, @{}), no shell metacharacters. */
const REF_RE = /^[A-Za-z0-9._/-]+$/
const MERGE_OPTIONS_WITH_VALUE = new Set([
  '-m', '-s', '--strategy', '-X', '--strategy-option', '--into-name'
])
const MAINTENANCE = new Set(['--abort', '--continue', '--quit'])

/** Lightweight lexer: keeps quoted words together, drops the quotes. */
export function tokenize(segment) {
  const tokens = []
  let current = ''
  let quote = null
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) tokens.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return tokens
}

/**
 * { kind: 'not-merge' | 'maintenance' | 'merge' | 'unresolvable', ref?, reason? }
 * 'unresolvable' is a recognised merge we cannot map to a pending HEAD, so the
 * caller must fail closed.
 */
export function parseMergeCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return { kind: 'not-merge' }
  for (const raw of command.split(/&&|\|\||;|\||\n/)) {
    const segment = raw.trim().replace(/&\s*$/, '').trim()
    if (!segment) continue
    let tokens = tokenize(segment)
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1)
    if (!tokens.length) continue
    // Only segments whose first token is git (or /…/git) are candidates.
    if (!(tokens[0] === 'git' || /\/git$/.test(tokens[0]))) continue
    let i = 1
    while (i < tokens.length && tokens[i].startsWith('-')) {
      i += tokens[i] === '-C' || tokens[i] === '-c' ? 2 : 1
    }
    if (tokens[i] !== 'merge') continue
    i += 1
    if (i < tokens.length && MAINTENANCE.has(tokens[i])) return { kind: 'maintenance' }
    while (i < tokens.length && tokens[i].startsWith('-')) {
      i += MERGE_OPTIONS_WITH_VALUE.has(tokens[i]) ? 2 : 1
    }
    const ref = tokens[i]
    if (!ref) return { kind: 'unresolvable', reason: 'git merge 未指定待合并分支' }
    if (ref.startsWith('-') || !REF_RE.test(ref) || ref.includes('..')) {
      return { kind: 'unresolvable', reason: 'git merge 的 ref 含非法字符' }
    }
    return { kind: 'merge', ref }
  }
  return { kind: 'not-merge' }
}

/** Parse `git worktree list --porcelain` into { worktree, HEAD, branch }[]. */
export function parseWorktreePorcelain(text) {
  const entries = []
  let current = null
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) {
      if (current) entries.push(current)
      current = null
      continue
    }
    const idx = line.indexOf(' ')
    const key = idx === -1 ? line : line.slice(0, idx)
    const value = idx === -1 ? '' : line.slice(idx + 1)
    if (key === 'worktree') {
      if (current) entries.push(current)
      current = { worktree: value, HEAD: '', branch: '' }
    } else if (current) {
      if (key === 'HEAD') current.HEAD = value
      else if (key === 'branch') current.branch = value
    }
  }
  if (current) entries.push(current)
  return entries
}

/** Array-form execFileSync (no shell); every ref is passed after --end-of-options. */
function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function instruction({ ref, feature, pendingSha, worktreePath, reason = '缺少有效 UI 冒烟凭证' }) {
  const where = worktreePath || `../super-cd-search_wt/${feature || ref}`
  const at = pendingSha ? `@${pendingSha.slice(0, 7)}` : ''
  return `[合并门禁] ${reason}（${feature || ref}${at}）。请按 AGENTS.md「配置安全」完成人工确认（pgrep / env / 用户 Cmd+Q）后，在 ${where} 运行 npm run verify:ui（只用 mock 数据），全绿生成 artifacts/ui-verify-stamp.json 后重试 git merge ${ref}；不允许跳过。`
}

/** { mergeSeen, decision: 'allow' | 'deny', message? } */
export function evaluate(input, env = process.env) {
  if (input?.tool_name !== 'Bash') return { mergeSeen: false, decision: 'allow' }
  const parsed = parseMergeCommand(input?.tool_input?.command)
  if (parsed.kind === 'not-merge' || parsed.kind === 'maintenance') {
    return { mergeSeen: false, decision: 'allow' }
  }
  const ref = parsed.ref
  const context = { ref }
  if (parsed.kind === 'unresolvable') {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: parsed.reason })
    }
  }

  const root = resolve(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd())
  // The gate only guards the main repository's main branch; everything else
  // (worktrees, detached HEADs, other repos) is out of scope.
  let branchOnHead = ''
  try {
    if (git(root, ['rev-parse', '--show-toplevel']) !== resolve(root)) {
      return { mergeSeen: true, decision: 'allow' }
    }
    branchOnHead = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  } catch {
    return { mergeSeen: true, decision: 'allow' }
  }
  if (branchOnHead !== 'main') return { mergeSeen: true, decision: 'allow' }

  let pendingSha
  try {
    pendingSha = git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: `无法解析 ${ref} 的提交` })
    }
  }
  let feature = ''
  try {
    const full = git(root, ['rev-parse', '--symbolic-full-name', '--verify', ref])
    if (full.startsWith('refs/heads/')) feature = full.slice('refs/heads/'.length)
  } catch {
    feature = ''
  }

  let entries = []
  try {
    entries = parseWorktreePorcelain(git(root, ['worktree', 'list', '--porcelain']))
  } catch {
    entries = []
  }
  let entry = feature
    ? entries.find(item => item.branch === `refs/heads/${feature}`)
    : undefined
  if (!entry) {
    entry = entries.find(item => item.HEAD === pendingSha && resolve(item.worktree) !== resolve(root))
  }
  if (entry && !feature && entry.branch.startsWith('refs/heads/')) {
    feature = entry.branch.slice('refs/heads/'.length)
  }
  context.feature = feature
  context.pendingSha = pendingSha

  let worktreePath = entry?.worktree ? resolve(entry.worktree) : ''
  if (!worktreePath && feature) {
    const wtRoot = resolve(root, '..', 'super-cd-search_wt')
    try {
      const candidate = assertInside(resolve(wtRoot, feature), wtRoot)
      if (git(candidate, ['rev-parse', '--show-toplevel']) === candidate) worktreePath = candidate
    } catch {
      // Fall through to the "no worktree" denial below.
    }
  }
  if (!worktreePath || !feature) {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '找不到对应的 worktree 或分支名' })
    }
  }
  context.worktreePath = worktreePath

  // Cross-check that the worktree has not moved since the stamp was written.
  try {
    if (git(worktreePath, ['rev-parse', 'HEAD']) !== pendingSha) {
      return {
        mergeSeen: true,
        decision: 'deny',
        message: instruction({ ...context, reason: 'worktree HEAD 已漂移' })
      }
    }
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '无法读取 worktree HEAD' })
    }
  }

  let stamp
  try {
    stamp = readStamp(join(worktreePath, 'artifacts'))
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '冒烟凭证无法读取' })
    }
  }
  if (!stamp) {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '缺少 UI 冒烟凭证（尚未运行或本次未全绿）' })
    }
  }
  const verdict = validateStamp(stamp, { headSha: pendingSha, branch: feature, repoRoot: worktreePath })
  if (!verdict.ok) {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: verdict.reason })
    }
  }
  return { mergeSeen: true, decision: 'allow' }
}

function denyJson(message) {
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    systemMessage: message
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = null
  try {
    input = JSON.parse(readFileSync(0, 'utf8').slice(0, 1024 * 1024))
  } catch {
    input = null
  }
  const quick = input?.tool_name === 'Bash'
    ? parseMergeCommand(input?.tool_input?.command)
    : { kind: 'not-merge' }
  const mergeSeen = quick.kind === 'merge' || quick.kind === 'unresolvable'
  try {
    const verdict = evaluate(input)
    if (verdict.decision === 'deny') {
      process.stdout.write(`${JSON.stringify(denyJson(verdict.message))}\n`)
    }
  } catch {
    // Fail closed on recognised merges; stay silent everywhere else so an
    // internal error can never lock the whole Bash tool via onFailure: block.
    if (mergeSeen) {
      process.stdout.write(`${JSON.stringify(denyJson(
        instruction({ ref: quick.ref ?? '<feature>', reason: '门禁脚本内部错误，按硬拦截处理' })
      ))}\n`)
    }
  }
  process.exit(0)
}
