#!/usr/bin/env node
/**
 * 只读 dev 启动守卫：启动前/后核对真实配置结构。
 * 对应 AGENTS.md 配置安全第 1-5、7、10 条；逐项对齐 verify-ui.mjs 的
 * childEnv / 参数顺序 / 前后体检比对，体检逻辑全部复用 ./lib/launch-guard.mjs。
 *
 * 自身不启动 Electron、不写真实 settings.json、不自动还原、不停应用进程。
 *
 * Usage:
 *   node scripts/check-dev-launch.mjs before|after [--user-data-dir=<path>] [--json]
 *
 * 退出码: 0 通过; 1 配置漂移需人工介入; 2 前置条件不满足（拒绝启动）。
 *
 * 重要：守卫检查通过 ≠ 隔离生效。electron-vite 5 的 dev 用
 * `spawn(electronPath, [entry].concat(args))`
 * (node_modules/electron-vite/dist/chunks/lib-q6ns0vZr.js)，app path 恒在 argv
 * 最前，任何透传的 --user-data-dir 必排其后，按 AGENTS.md 第 6 条不生效。
 * HOME 隔离不改变密钥派生，且 migrateSettingsFile() 模块加载即执行，因此
 * 启动 dev 仍可能改写真实配置，启动前必须人工确认。详见 docs/dev-launch-safety.md。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import {
  BASELINE_FILE,
  ARTIFACTS_ROOT,
  runSettingsHealth,
  compareHealth,
  buildChildEnv,
  buildLaunchArgs,
  assertLaunchArgsOrder,
  assertArtifactPath,
  describeHealth,
  manualInterventionHint
} from './lib/launch-guard.mjs'

const TAG = '[dev-launch]'
const argv = process.argv.slice(2)
const mode = argv[0]
const arg = (name, fallback) => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const asJson = argv.includes('--json')
const userDataDir = arg('user-data-dir', undefined)

const DEV_ISOLATION_WARNING = [
  'WARN 守卫检查通过 ≠ 隔离生效：electron-vite 5 的 dev 把 app path 放在 argv 最前，',
  '透传的 --user-data-dir 排在其后，按 AGENTS.md 第 6 条不生效；HOME 隔离不改变密钥派生，',
  'migrateSettingsFile() 模块加载即执行仍可能改写真实配置。启动 dev 前请人工确认环境。'
].join('')

function emit(payload) {
  if (asJson) {
    console.log(JSON.stringify(payload))
    return
  }
  // 文本模式也要看得见结构字段，否则无法核对参数顺序（第 7 条）。
  const extras = []
  for (const key of ['names', 'warnings', 'isolatedHome', 'args']) {
    if (payload[key] !== undefined) extras.push(`${key}=${JSON.stringify(payload[key])}`)
  }
  console.log(`${TAG} ${payload.message}${extras.length > 0 ? ` — ${extras.join(' ')}` : ''}`)
}

function refuse(message) {
  emit({ status: 'blocked', message })
  process.exit(2)
}

/** 第 3 条：只记变量名，不记值。 */
function checkEnv() {
  const names = Object.keys(process.env).filter(name => /encrypt|settings|electron/i.test(name))
  emit({ status: 'env', message: `相关环境变量名: ${names.join(', ') || '(none)'}`, names })
  if (names.includes('SETTINGS_ENCRYPTION_KEY')) {
    refuse('SETTINGS_ENCRYPTION_KEY 存在，拒绝启动；请在同一条命令内 unset 后重试')
  }
  // dev 编排会直接透传 process.env（守卫不改变它），因此宿主注入的
  // ELECTRON_RUN_AS_NODE 必须在这里拒绝，而不是假装 childEnv 已隔离。
  if (names.includes('ELECTRON_RUN_AS_NODE')) {
    refuse('ELECTRON_RUN_AS_NODE 存在，dev 会把 Electron 当普通 Node 启动；请从普通终端运行或 unset 后重试')
  }
}

/** 第 2 条：要求用户 Cmd+Q 完全退出；宿主 Electron 进程需要人工分辨。 */
function checkRunningApps() {
  try {
    let output = ''
    if (process.platform === 'win32') {
      output = String(execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 15000 }))
      if (!/electron\.exe|Super CD Search/i.test(output)) return
    } else {
      try {
        output = String(execFileSync('pgrep', ['-fl', 'Super CD Search|Electron'], { encoding: 'utf8', timeout: 15000 }))
      } catch (error) {
        // pgrep 只在 exit 1 时表示「无匹配」；ENOENT / 超时 / 退出码 2
        // 等其它失败不能静默当作通过。
        if (error?.status === 1) return
        emit({ status: 'warn', message: `进程检查未可靠完成 (pgrep status=${error?.status ?? 'unknown'})，请人工确认无运行实例` })
        return
      }
    }
    if (output.trim()) {
      // 该模式也会命中 IDE / Agent 终端等 Electron 宿主；守卫不自动判定，
      // 交由人工确认（AGENTS.md 第 2 条要求用户 Cmd+Q 完全退出）。
      emit({ status: 'warn', message: '匹配到可能的 Electron 实例（也可能是 IDE/终端宿主）；请确认真实应用已 Cmd+Q 完全退出后再启动' })
    }
  } catch (error) {
    emit({ status: 'warn', message: `进程检查不可用，请人工确认无运行实例: ${error instanceof Error ? error.message : String(error)}` })
  }
}

/** 第 7 条：与 verify-ui.mjs 逐项对齐，但不启动 Electron。 */
function printAlignment() {
  const env = buildChildEnv(process.env)
  const args = buildLaunchArgs()
  assertLaunchArgsOrder(args, '.')
  emit({
    status: 'alignment',
    message: `childEnv 已删 ELECTRON_RUN_AS_NODE/SETTINGS_ENCRYPTION_KEY 并设隔离 HOME（仅结构核对，不用于 dev 编排）`,
    isolatedHome: env.HOME,
    args
  })
}

function baselineOf(report) {
  return {
    createdAt: new Date().toISOString(),
    fileSha256: report.fileSha256,
    present: report.present,
    decryptable: report.decryptable,
    status: report.status,
    missingCore: report.missingCore
  }
}

function before() {
  checkEnv()
  checkRunningApps()
  let report
  let warnings
  try {
    ;({ report, warnings } = runSettingsHealth({ userDataDir }))
  } catch (error) {
    refuse(`启动前体检被拒绝: ${error instanceof Error ? error.message : String(error)}`)
  }
  emit({ status: 'before', message: describeHealth(report), warnings })
  if (warnings.length > 0) {
    emit({ status: 'warn', message: `missingCore（不作为损坏判据）: ${warnings.join(',')}` })
  }
  printAlignment()
  assertArtifactPath(BASELINE_FILE)
  mkdirSync(ARTIFACTS_ROOT, { recursive: true })
  writeFileSync(BASELINE_FILE, JSON.stringify(baselineOf(report)), 'utf8')
  emit({ status: 'warn', message: DEV_ISOLATION_WARNING })
}

function after() {
  if (!existsSync(BASELINE_FILE)) refuse('缺少启动前基线，无法比对；请先运行 before')
  let baseline
  try {
    baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
    if (!baseline || typeof baseline.fileSha256 !== 'string' || !Array.isArray(baseline.present)) {
      throw new Error('基线缺少 fileSha256 / present 字段')
    }
  } catch (error) {
    emit({ status: 'blocked', message: `启动前基线不可用（不是配置漂移）: ${error instanceof Error ? error.message : String(error)}；请重跑 before` })
    process.exit(1)
  }
  emit({ status: 'info', message: `比对基线创建于 ${baseline.createdAt ?? '(unknown)'}` })
  let report
  try {
    ;({ report } = runSettingsHealth({ userDataDir }))
  } catch (error) {
    emit({ status: 'blocked', message: `启动后体检被拒绝: ${error instanceof Error ? error.message : String(error)}` })
    console.error(`${TAG} ${manualInterventionHint()}`)
    process.exit(1)
  }
  const verdict = compareHealth(baseline, report)
  if (!verdict.ok) {
    emit({
      status: 'drift',
      message: `真实配置发生变化: hashChanged=${verdict.hashChanged} lost=${verdict.lostPresent.join(',') || '(none)'} decryptableLost=${verdict.decryptableLost}`
    })
    console.error(`${TAG} ${manualInterventionHint()}`)
    process.exit(1)
  }
  emit({ status: 'ok', message: `真实配置未被改动: ${describeHealth(report)}` })
}

if (mode === 'before') before()
else if (mode === 'after') after()
else {
  console.error(`${TAG} Usage: node scripts/check-dev-launch.mjs before|after [--user-data-dir=<path>] [--json]`)
  process.exit(2)
}
