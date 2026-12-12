/**
 * Shared config-safety helpers for scripts that launch or guard Electron.
 *
 * AGENTS.md 配置安全第 5-11 条的唯一实现：childEnv、Chromium switch 顺序、
 * 只读体检复用、前后比对、隔离自检与 artifacts 删除约束。
 * `check-settings-health.mjs` 是独立 CLI（顶层 process.exit），本模块只以
 * `--json` 子进程方式复用它，不复制体检逻辑、不 import 它。
 *
 * 本模块不打印明文凭据、不写真实 settings.json、不启动 Electron。
 */
import { execFileSync } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB_DIR = dirname(fileURLToPath(import.meta.url))
const SCRIPTS_DIR = resolve(LIB_DIR, '..')

export const REPO_ROOT = resolve(SCRIPTS_DIR, '..')
export const HEALTH_CHECK = join(SCRIPTS_DIR, 'check-settings-health.mjs')
export const ARTIFACTS_ROOT = join(REPO_ROOT, 'artifacts')
export const PROFILE = join(ARTIFACTS_ROOT, 'ui-profile')
export const ISOLATED_HOME = join(ARTIFACTS_ROOT, 'ui-home')
export const BASELINE_FILE = join(ARTIFACTS_ROOT, 'dev-launch-baseline.json')

/** Switches that must appear BEFORE the app path (AGENTS.md 第 6 条). */
export const CHROMIUM_SWITCHES = [
  '--no-sandbox',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding'
]

/** 第 11 条：删临时目录前断言目标在 <repo>/artifacts/ 内。 */
export function assertArtifactPath(target, root = ARTIFACTS_ROOT) {
  const rel = relative(resolve(root), resolve(target))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`refusing to touch a path outside ${root}: ${target}`)
  }
  return resolve(target)
}

/** 第 5 条：复制 env、删两个宿主注入变量、设隔离 HOME；绝不传自定义密钥。 */
export function buildChildEnv(baseEnv = process.env, home = ISOLATED_HOME) {
  const env = { ...baseEnv }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.SETTINGS_ENCRYPTION_KEY
  env.HOME = home
  return env
}

/** 第 6 条的唯一参数顺序定义：所有 Chromium switch 在 app path 之前。 */
export function buildLaunchArgs({ profile = PROFILE, appPath = '.', switches = CHROMIUM_SWITCHES } = {}) {
  assertArtifactPath(profile)
  const args = [`--user-data-dir=${profile}`, ...switches, appPath]
  assertLaunchArgsOrder(args, appPath)
  return args
}

export function assertLaunchArgsOrder(args, appPath = '.') {
  const appIndex = args.indexOf(appPath)
  if (appIndex < 0) throw new Error(`app path ${appPath} is missing from launch args`)
  for (let index = appIndex + 1; index < args.length; index++) {
    if (args[index].startsWith('--')) {
      throw new Error(`Chromium switch ${args[index]} must be before the app path`)
    }
  }
}

/** 第 8 条：探针为空或不匹配一律抛错；隔离目录内必须生成 settings.json。 */
export function assertIsolatedUserData({ probe, profile = PROFILE, settingsExists }) {
  if (!probe) throw new Error('userData probe is empty; aborting before any config writes')
  if (resolve(probe) !== resolve(profile)) {
    throw new Error(`userData ${probe} is not the isolated profile ${profile}; aborting before any config writes`)
  }
  if (!settingsExists) {
    throw new Error('isolated profile did not generate settings.json; aborting before any config writes')
  }
}

export function parseHealthOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : ''
  if (!text.startsWith('{')) return null
  try {
    const report = JSON.parse(text)
    return report && typeof report === 'object' && 'fileSha256' in report ? report : null
  } catch {
    return null
  }
}

/**
 * 把体检 CLI 的退出码/输出归类为 ok / warn / blocked。
 * 关代理等正常配置 → unhealthy 但 decryptable=true，只 warn（第 10 条）。
 */
export function classifyHealthResult({ status, stdout = '', stderr = '' } = {}) {
  if (status === 2) {
    return { verdict: 'blocked', code: 'key-override' }
  }
  const report = parseHealthOutput(stdout)
  if (report) {
    if (report.decryptable !== true) return { verdict: 'blocked', code: 'undecryptable', report }
    if (status === 0) return { verdict: 'ok', report, warnings: [] }
    return {
      verdict: 'warn',
      report,
      warnings: Array.isArray(report.missingCore) ? report.missingCore : []
    }
  }
  if (status === 1 && /does not exist/i.test(String(stderr))) {
    return { verdict: 'blocked', code: 'no-settings-file' }
  }
  return { verdict: 'blocked', code: 'check-failed' }
}

export class SettingsHealthBlockedError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SettingsHealthBlockedError'
    this.code = code
  }
}

/** 以 `check-settings-health.mjs --json` 复用体检；blocked 一律抛错中止。 */
export function runSettingsHealth({ baseEnv = process.env, userDataDir, timeout = 15000, runner } = {}) {
  const env = { ...baseEnv }
  // 体检子进程必须不带 override，否则体检脚本会以退出码 2 拒绝判断；
  // 应用侧的 childEnv 同样由 buildChildEnv() 删掉它。父环境存在 override
  // 本身不代表体检被拒绝（沿用 verify-ui.mjs 原有 settingsHealth 的语义）。
  delete env.SETTINGS_ENCRYPTION_KEY
  const args = [HEALTH_CHECK, '--json']
  if (userDataDir) args.push(`--user-data-dir=${userDataDir}`)

  const invoke = runner || ((cmdArgs, options) => {
    try {
      return { status: 0, stdout: execFileSync(process.execPath, cmdArgs, options) }
    } catch (error) {
      return {
        status: error?.status ?? null,
        stdout: String(error?.stdout ?? ''),
        stderr: String(error?.stderr ?? '')
      }
    }
  })
  const outcome = invoke(args, { env, encoding: 'utf8', timeout })
  const result = classifyHealthResult(outcome)
  if (result.verdict === 'blocked') {
    throw new SettingsHealthBlockedError(result.code, `真实配置体检被拒绝 (${result.code})；${manualInterventionHint()}`)
  }
  return { report: result.report, warnings: result.warnings }
}

/** 第 10 条：只比对 fileSha256 / present / decryptable，不看 status/missingCore。 */
export function compareHealth(before, after) {
  const hashChanged = before?.fileSha256 !== after?.fileSha256
  const lostPresent = (before?.present || []).filter(key => !(after?.present || []).includes(key))
  const decryptableLost = before?.decryptable !== false && after?.decryptable === false
  return {
    ok: !hashChanged && lostPresent.length === 0 && !decryptableLost,
    hashChanged,
    lostPresent,
    decryptableLost
  }
}

/** 只输出结构（键名 / 指纹 / 是否存在 / 状态），绝不回显凭据值。 */
export function describeHealth(report) {
  if (!report) return '(no health report)'
  return [
    `sha=${report.fileSha256 ?? '(none)'}`,
    `status=${report.status ?? '(unknown)'}`,
    `decryptable=${report.decryptable === true}`,
    `present=${(report.present || []).join(',') || '(none)'}`,
    `missingCore=${(report.missingCore || []).join(',') || '(none)'}`
  ].join(' ')
}

export function manualInterventionHint() {
  return '立即停止一切写配置动作并人工介入：按 AGENTS.md 恢复流程处理，禁止自动写回或还原 settings.json，保留全部 settings*.unrecoverable-* 与 before-restore-*'
}
