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
 * This is a workflow gate, not a git-level security policy: shell-level
 * obfuscation (aliases, `sh -c`, indirection) is out of scope and documented.
 *
 * stdin:  hook JSON ({ tool_name, tool_input.command, cwd, ... })
 * stdout: empty on allow (exit 0); one-line PreToolUse deny JSON on block.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertInside, dirtyLines, readStamp, validateStamp } from './lib/ui-verify-stamp.mjs'

const GIT_TIMEOUT = 3000
/** Deliberately narrow: no rev syntax (^, ~, @{}), no shell metacharacters. */
const REF_RE = /^[A-Za-z0-9._/-]+$/
const MERGE_OPTIONS_WITH_VALUE = new Set([
  '-m', '-s', '--strategy', '-X', '--strategy-option', '--into-name'
])
const MAINTENANCE = new Set(['--abort', '--continue', '--quit'])
const WRAPPERS = new Set(['env', 'command', 'sudo', 'nice', 'time', 'nohup'])
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'eval'])
const MERGE_LITERAL = /\bgit\s+merge\b/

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

/** Strip shell syntax that would otherwise be mistaken for merge refs. */
function cleanSegment(raw) {
  return raw.trim()
    .replace(/&\s*$/, '')
    .replace(/#[^\n]*$/, '')
    .replace(/\d*>&\d+/g, ' ')
    .replace(/\d*>>?\s*\S+/g, ' ')
    .replace(/\d*<\s*\S+/g, ' ')
    .trim()
}

/**
 * { kind: 'not-merge' | 'merge' | 'unresolvable',
 *   ref?, reason?, cdChain?, gitRepo? }
 *
 * 'unresolvable' is a recognised merge we cannot map to a pending HEAD, so the
 * caller must fail closed. Every segment is scanned sequentially: a second
 * merge (including an octopus ref or one hidden behind `git merge --abort &&`)
 * must not bypass the gate, and a `cd` AFTER the merge must not change scope.
 */
export function parseMergeCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return { kind: 'not-merge' }
  // Join line continuations, then strip quoted words for literal checks.
  const normalized = command.replace(/\\\s*\n/g, ' ')
  const unquoted = normalized.replace(/"[^"]*"|'[^']*'/g, ' ')
  const merges = []
  const cwdChain = []
  let cdAtMerge = []
  let gitRepo = ''
  let sawMerge = false
  let sawMaintenance = false

  for (const raw of normalized.split(/&&|\|\||;|\||\n/)) {
    const segment = cleanSegment(raw)
    if (!segment) continue
    let tokens = tokenize(segment)
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1)
    if (tokens[0] === 'cd' && tokens[1]) {
      cwdChain.push(tokens[1])
      continue
    }
    // env VAR=... / command / sudo prefixes before the git executable.
    while (tokens.length && (WRAPPERS.has(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
      tokens = tokens.slice(1)
    }
    if (!tokens.length) continue
    // Inner commands (`bash -c "…"`) cannot be parsed safely; fail closed
    // instead of relying on a literal substring that shell quoting can split.
    if (SHELL_WRAPPERS.has(tokens[0])) {
      return { kind: 'unresolvable', reason: '无法安全解析 shell 包装的命令', cdChain: cdAtMerge }
    }
    if (/[`$]/.test(segment) && (MERGE_LITERAL.test(unquoted) || MERGE_LITERAL.test(segment))) {
      return { kind: 'unresolvable', reason: '无法安全解析 shell 替换', cdChain: cdAtMerge }
    }
    if (!(tokens[0] === 'git' || /\/git$/.test(tokens[0]))) continue
    let i = 1
    let repo = ''
    while (i < tokens.length && tokens[i].startsWith('-')) {
      if (tokens[i] === '-c' && /^alias\./.test(tokens[i + 1] ?? '')) {
        return { kind: 'unresolvable', reason: '无法安全解析 git 别名', cdChain: cdAtMerge }
      }
      if (tokens[i] === '-C') repo = tokens[i + 1] ?? ''
      i += tokens[i] === '-C' || tokens[i] === '-c' ? 2 : 1
    }
    if (tokens[i] !== 'merge') continue
    sawMerge = true
    cdAtMerge = [...cwdChain]
    gitRepo = repo
    // --git-dir / --work-tree / GIT_DIR overrides can retarget the merge to a
    // different checkout than the one we just scoped; fail closed.
    if (/--git-dir|--work-tree|GIT_(DIR|WORK_TREE)=/.test(segment)) {
      return { kind: 'unresolvable', reason: '无法安全解析 git 目录覆盖', cdChain: cdAtMerge }
    }
    i += 1
    if (i < tokens.length && MAINTENANCE.has(tokens[i])) {
      sawMaintenance = true
      continue
    }
    const refs = []
    while (i < tokens.length) {
      if (tokens[i].startsWith('-')) {
        i += MERGE_OPTIONS_WITH_VALUE.has(tokens[i]) ? 2 : 1
        continue
      }
      refs.push(tokens[i])
      i += 1
    }
    if (refs.length === 0) merges.push({ ref: null, reason: 'git merge 未指定待合并分支' })
    for (const ref of refs) {
      if (ref.startsWith('-') || !REF_RE.test(ref) || ref.includes('..')) {
        merges.push({ ref: null, reason: 'git merge 的 ref 含非法字符' })
      } else {
        merges.push({ ref, reason: '' })
      }
    }
  }

  if (merges.length === 0) {
    if (sawMerge && sawMaintenance) return { kind: 'not-merge', cdChain: cwdChain }
    // A literal `git merge` we could not attribute to a git segment is
    // suspicious; fail closed instead of silently allowing a wrapper bypass.
    if (MERGE_LITERAL.test(unquoted)) {
      return { kind: 'unresolvable', reason: '命令含 git merge 但无法解析', cdChain: cwdChain }
    }
    return { kind: 'not-merge', cdChain: cwdChain }
  }
  if (merges.length > 1) {
    return { kind: 'unresolvable', reason: '一次命令中的多个 git merge 不受支持', cdChain: cdAtMerge }
  }
  const only = merges[0]
  if (!only.ref) return { kind: 'unresolvable', reason: only.reason, cdChain: cdAtMerge, gitRepo }
  return { kind: 'merge', ref: only.ref, cdChain: cdAtMerge, gitRepo }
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
function git(root, args, { trim = true } = {}) {
  const output = execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return trim ? output.trim() : output
}

function instruction({
  ref = '<feature>',
  feature,
  pendingSha,
  worktreePath,
  reason = '缺少有效 UI 冒烟凭证'
}) {
  const label = feature || ref
  const where = worktreePath || `../super-cd-search_wt/${feature || ref}`
  const at = pendingSha ? `@${pendingSha.slice(0, 7)}` : ''
  const retry = ref === '<feature>' ? '重试合并命令' : `重试 git merge ${ref}`
  return `[合并门禁] ${reason}（${label}${at}）。请按 AGENTS.md「配置安全」完成人工确认（pgrep / env / 用户 Cmd+Q）后，在 ${where} 运行 npm run verify:ui（只用 mock 数据），全绿生成 artifacts/ui-verify-stamp.json 后${retry}；不允许跳过。`
}

/** { mergeSeen, decision: 'allow' | 'deny', message? } */
export function evaluate(input, env = process.env) {
  if (input?.tool_name !== 'Bash') return { mergeSeen: false, decision: 'allow' }
  const parsed = parseMergeCommand(input?.tool_input?.command)
  if (parsed.kind === 'not-merge') return { mergeSeen: false, decision: 'allow' }
  const ref = parsed.ref ?? '<feature>'
  const context = { ref }
  // input.cwd is the command's real working directory (Claude Code persists
  // cwd across Bash calls); CLAUDE_PROJECT_DIR is only a fallback.
  const baseRoot = resolve(input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd())
  const cwdFromCd = (parsed.cdChain || []).reduce((acc, dir) => resolve(acc, dir), baseRoot)
  const candidateRoot = resolve(cwdFromCd, parsed.gitRepo || '.')

  // Scope check first: use git's own toplevel so `cd <subdir> && git merge`
  // cannot slip out of the gate. Only a genuinely different checkout whose
  // HEAD is not main is out of scope. A git failure fails closed.
  let root
  let branchOnHead = ''
  try {
    root = resolve(git(candidateRoot, ['rev-parse', '--show-toplevel']))
    branchOnHead = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '无法读取 git 仓库元数据，按硬拦截处理' })
    }
  }
  if (branchOnHead !== 'main') return { mergeSeen: true, decision: 'allow' }
  if (parsed.kind === 'unresolvable') {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: parsed.reason })
    }
  }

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

  let entries
  try {
    entries = parseWorktreePorcelain(git(root, ['worktree', 'list', '--porcelain']))
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '无法读取 worktree 列表' })
    }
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

  // Cross-check HEAD, worktree cleanliness and the smoke's own console log.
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
  try {
    if (dirtyLines(git(worktreePath, ['status', '--porcelain'], { trim: false })).length > 0) {
      return {
        mergeSeen: true,
        decision: 'deny',
        message: instruction({ ...context, reason: 'worktree 有未提交改动，需重新冒烟' })
      }
    }
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '无法读取 worktree 状态' })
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
  // Defensive cross-check: the receipt must agree with the smoke's own log.
  try {
    const log = readFileSync(join(worktreePath, 'artifacts', 'ui', 'console.log'), 'utf8')
    // Only the leading results block is structured; appended process logs may
    // contain lines that happen to start with FAIL/PASS.
    const resultsBlock = log.split(/\n\s*\n/)[0]
    const passes = (resultsBlock.match(/^PASS /gm) || []).length
    if (/^FAIL /m.test(resultsBlock) || passes === 0 || passes !== stamp.checks.total) {
      return {
        mergeSeen: true,
        decision: 'deny',
        message: instruction({ ...context, reason: '冒烟日志与凭证不一致' })
      }
    }
  } catch {
    return {
      mergeSeen: true,
      decision: 'deny',
      message: instruction({ ...context, reason: '缺少冒烟日志' })
    }
  }
  return { mergeSeen: true, decision: 'allow' }
}

function denyJson(message) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: message
    },
    systemMessage: message
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = null
  let parseFailed = false
  try {
    input = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    parseFailed = true
  }
  const quick = input?.tool_name === 'Bash'
    ? parseMergeCommand(input?.tool_input?.command)
    : { kind: 'not-merge' }
  const mergeSeen = quick.kind === 'merge' || quick.kind === 'unresolvable'
  try {
    if (parseFailed) {
      // Unparsable input must not silently disable the gate; the script's
      // not-merge fast path keeps unrelated Bash calls cheap.
      writeSync(1, `${JSON.stringify(denyJson(
        instruction({ reason: 'hook 输入无法解析，按硬拦截处理' })
      ))}\n`)
    } else {
      const verdict = evaluate(input)
      if (verdict.decision === 'deny') {
        writeSync(1, `${JSON.stringify(denyJson(verdict.message))}\n`)
      }
    }
  } catch {
    // Fail closed on recognised merges / unparsable input; stay silent for
    // other commands so an internal error cannot lock the whole Bash tool.
    if (mergeSeen || parseFailed) {
      writeSync(1, `${JSON.stringify(denyJson(
        instruction({ ref: quick.ref ?? '<feature>', reason: '门禁脚本内部错误，按硬拦截处理' })
      ))}\n`)
    }
  }
  process.exit(0)
}
