/**
 * 只读检查真实 userData 的加密配置是否健康。
 *
 * Usage: node scripts/check-settings-health.mjs [--user-data-dir=<path>] [--json]
 *
 * 只输出结构（键名 / 长度 / 是否存在 / 文件哈希），绝不打印明文凭据。
 * 退出码: 0 = 可解密且关键凭据齐全; 1 = 无法用当前机器密钥解密或凭据缺失;
 *         2 = 环境会改变加密密钥（SETTINGS_ENCRYPTION_KEY 等），拒绝判断。
 *
 * 任何启动 Electron 的脚本/会话应在启动前后各跑一次，比对输出中的
 * `fileSha256` 与 `present` 字段；发生变化立即中止并按 AGENTS.md 恢复流程处理。
 */
import { createHash, pbkdf2Sync, createDecipheriv } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { userInfo, hostname } from 'node:os'
import { join } from 'node:path'
import { homedir } from 'node:os'

const argv = process.argv.slice(2)
const arg = (name, fallback) => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const asJson = argv.includes('--json')
const defaultDir = join(homedir(), 'Library', 'Application Support', 'super-cd-search')
const dir = arg('user-data-dir', defaultDir)
const file = join(dir, 'settings.json')

// An override changes the key conf uses; a health check under such an env
// would report a false "healthy" or a false "unrecoverable".
if (process.env.SETTINGS_ENCRYPTION_KEY) {
  console.error('BLOCKED: SETTINGS_ENCRYPTION_KEY is set — unset it before checking or launching the app')
  process.exit(2)
}

const CORE = ['discogsToken', 'ebayClientId', 'ebayClientSecret', 'llm', 'feishu', 'apify', 'proxyEnabled']
const OPTIONAL = ['listingAccounts', 'conditionHistory', 'smartSearchCookies', 'lanToken']
const CREDENTIAL_KEYS = [...CORE, ...OPTIONAL]

function decrypt(raw) {
  if (raw.length < 18 || raw[16] !== 0x3a) return null
  const key = createHash('sha256')
    .update(`${userInfo().username}-${hostname()}-super-cd-search`)
    .digest('hex').slice(0, 32)
  const iv = raw.subarray(0, 16)
  const ct = raw.subarray(17)
  for (const salt of [iv, iv.toString('utf8')]) {
    try {
      const d = createDecipheriv('aes-256-cbc', pbkdf2Sync(key, salt, 10000, 32, 'sha512'), iv)
      return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'))
    } catch { /* try next salt */ }
  }
  return null
}

function shape(value) {
  if (typeof value === 'string') return `string(len=${value.length})`
  if (Array.isArray(value)) return `array(len=${value.length})`
  if (value && typeof value === 'object') return `object(keys=${Object.keys(value).length})`
  return typeof value
}

const report = { file, fileSha256: null, bytes: 0, decryptable: false, present: [], shapes: {}, missingCore: CORE, status: 'unhealthy' }
if (!existsSync(file)) {
  console.error(`BLOCKED: ${file} does not exist`)
  process.exit(1)
}
const raw = readFileSync(file)
report.bytes = raw.length
report.fileSha256 = createHash('sha256').update(raw).digest('hex').slice(0, 16)
const parsed = decrypt(raw)
if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
  console.log(asJson ? JSON.stringify(report) : `UNHEALTHY ${file} bytes=${report.bytes} sha=${report.fileSha256}\n当前机器密钥无法解密；不要启动应用，不要删除 settings.json.unrecoverable-*，按 AGENTS.md 恢复流程处理`)
  process.exit(1)
}
report.decryptable = true
for (const key of CREDENTIAL_KEYS) {
  const value = parsed[key]
  const usable = value !== undefined && value !== null && value !== '' && value !== false &&
    !(Array.isArray(value) && value.length === 0) &&
    !(typeof value === 'object' && Object.keys(value).length === 0)
  if (usable) {
    report.present.push(key)
    report.shapes[key] = shape(value)
  }
}
report.missingCore = CORE.filter(key => !report.present.includes(key))
report.status = report.missingCore.length === 0 ? 'healthy' : 'unhealthy'
report.keyCount = Object.keys(parsed).length

if (asJson) {
  console.log(JSON.stringify(report))
} else {
  console.log(`${report.status.toUpperCase()} ${file} bytes=${report.bytes} sha=${report.fileSha256} keys=${report.keyCount}`)
  console.log(`present: ${report.present.join(', ') || '(none)'}`)
  console.log(`shapes: ${Object.entries(report.shapes).map(([k, v]) => `${k}=${v}`).join('; ')}`)
  if (report.missingCore.length > 0) console.log(`missingCore: ${report.missingCore.join(', ')}`)
}
process.exit(report.status === 'healthy' ? 0 : 1)
