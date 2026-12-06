## 思维方式
> 不清楚的地方要主动提问, 不要猜测, 确定好需求

## 分支与 worktree 约定

- 专用 worktree 容器目录：`../super-cd-search_wt/`（与主仓库同级，已创建）。每个新需求在此目录下单独开一个 worktree 子目录，主仓库工作区始终停留在 `main`。
- **当当前分支为 `main`（本仓库主干分支，无 `master` 分支）且需要开发新需求时，优先使用 `git worktree` 开发，不要在主仓库里直接切分支。**
  - 新建：`git worktree add ../super-cd-search_wt/<feature> -b <feature>`（`<feature>` 用简短需求名/分支名）。
  - 在该 worktree 内完成开发、提交与验证（`npm run typecheck` / `npm test` 等），再合并回 `main`。
- 收尾移除：`git worktree remove ../super-cd-search_wt/<feature>`；用 `git worktree list` 查看现有 worktree。
- 主仓库中未提交的改动会原样保留，不受新建 worktree 影响。

## 项目定位

Super CD Search 面向 **CD 卖家**：按目录号批量查询多平台 CD 信息，聚合详情、比价、智能搜索渠道内部 LLM 解析与详情补全，并支持把结果归档到飞书多维表格。

## 技术栈

- 语言：**TypeScript**（`strict`），少量 JavaScript（`scripts/*.mjs` 构建脚本、LAN 移动端内联页面脚本）。
- 桌面壳：**Electron**，三进程结构 —— 主进程 `src/main/`、预加载 `src/preload/`、渲染进程 `src/renderer/`，共享类型在 `src/shared/`，通过 IPC 通信。
- 构建/打包：**electron-vite**（Vite）+ `@vitejs/plugin-react`，产物 `out/`；打包用 **electron-builder**。
- 前端：**React 19**（函数组件 + Hooks），纯 CSS，无路由与状态管理库。
- 抓取/解析：**Puppeteer**（`puppeteer-extra` + stealth 插件、`socks-proxy-agent` 代理）、**jsdom** + `@mozilla/readability`；智能搜索的 4 个结构化日本二手站另用 **playwright-core**（系统 Chrome）+ **cheerio** 抓取/解析（`src/main/jp-market/`）。
- 主要依赖：`electron-store`（配置）、`electron-updater`（更新）、`zxing-wasm`（条码）、Node 内置 `http`（局域网移动端服务）。

## 日志规范

- 主进程统一用 `logger`（`src/main/logger.ts`），禁止直接 `console.*`。
- 级别：`debug` < `info` < `warn` < `error`。
- 格式：`logger.debug('module.tag', 'message', { meta })`。
- 开发默认 `debug`，打包默认 `info`；支持 `--log-level=debug` 和 `SUPER_CD_LOG_LEVEL`。
- 敏感信息（key/token/cookie）必须脱敏，长内容自动截断。
- 渲染进程日志用 `window.electronAPI.log(level, tag, message, meta)`。

## 测试规范

- 框架：Vitest，测试放在 `tests/*.test.ts`。
- Electron 依赖通过 `tests/setup.ts` mock。
- 纯函数必须直接单测，网络/浏览器逻辑用 mock。
- 覆盖率阈值：语句/分支/函数/行 ≥ 70%。
- 命令：
  - `npm test`
  - `npm run test:coverage`
  - `npm run typecheck`
  - `npm run verify:ui`（界面冒烟，触发时机与规则见 skill `verify-ui`；不在 `npm test` 内；**运行前必读下方「配置安全」章节**）

## UI 冒烟环境约定：宿主注入 `ELECTRON_RUN_AS_NODE`

`npm run verify:ui` 会在 WorkBuddy 这类 **Electron 宿主的子进程**里再启动一个 Electron（Playwright `electron.launch`）。

- **症状**：构建、`npm test` 都正常，但 `electron.launch()` 抛 `Error: Process failed to launch!`；用 `DEBUG=pw:browser node scripts/verify-ui.mjs` 可看到子进程真实 stderr：`.../Electron: bad option: --remote-debugging-port=0`。
- **根因**：宿主会向进程环境注入 `ELECTRON_RUN_AS_NODE=1`。脚本若用 `env: { ...process.env }` 原样继承，被测 Electron 会退化成普通 Node 启动，从而拒绝 Playwright 的 `--remote-debugging-port` / `--inspect` 等浏览器参数。**这是环境变量问题，不是应用代码 bug**；不要靠删 `--no-sandbox`、改全局环境或跳过冒烟来绕过。
- **解决方案**（已落地于 `scripts/verify-ui.mjs`，提交 `19fc75e`）：launch 前构造独立环境、剥离该变量，再传给 `env`：
  ```js
  const childEnv = { ...process.env, HOME: ISOLATED_HOME }
  delete childEnv.ELECTRON_RUN_AS_NODE

  app = await electron.launch({ cwd: REPO_ROOT, args: [/* ... */], env: childEnv, timeout: 60000 })
  ```
- **约定**：本仓库任何需要启动 Electron 子进程的脚本（新增 Playwright 冒烟、CLI 驱动、构建后自测等）都**不要直接透传 `process.env`**，必须显式剥离 `ELECTRON_RUN_AS_NODE`；其它环境变量（含 `NODE_OPTIONS` 的宿主 shim）保持原样，本次实测无需改动。
- **排查顺序**：`env | grep -i electron` 确认是否注入 → `DEBUG=pw:browser node scripts/verify-ui.mjs` 看 Electron stderr → 修复后 `npm run verify:ui` 应全部 PASS。

## 配置安全：启动 Electron 的脚本必须隔离 userData（2026-12-02 事故复盘）

**事故**：跑 `npm run verify:ui` 期间，用户本地的加密配置被重置为默认值，Discogs / eBay / 飞书 / Apify / LLM 凭据、代理、上架账号、品相历史全部清空。不是 git 造成的。应用侧机制在 `src/main/settings/index.ts`：

- 真实配置在 `app.getPath('userData')/settings.json`（macOS 为 `~/Library/Application Support/super-cd-search/settings.json`），AES-256-CBC 加密；密钥由 `os.userInfo().username` + `os.hostname()` 派生，也可用 `SETTINGS_ENCRYPTION_KEY` 覆盖。
- `migrateSettingsFile()` 解不开文件时，会把原文件另存为 `settings.json.unrecoverable-<时间戳>`；随后 `electron-store` 的 `clearInvalidConfig: true` 把**整份配置静默重置为默认**。半写入、并发写、密钥不一致都会触发，凭据不会有任何提示就消失。

**强制规则（任何启动 Electron 的脚本、任何配置排查都适用）**：

1. **先确认用户应用没在跑**：`pgrep -fl "Super CD Search"`。若已安装的应用正在运行，先请用户 `Cmd+Q` 完全退出，再启动第二个 Electron —— 两个实例并发写同一份加密配置是最高风险路径。
2. **隔离参数必须前置**：`--user-data-dir=<repo>/artifacts/ui-profile` 放在 app path（`.`）**之前**，放在后面可能被当作应用参数忽略。
3. **启动后自检，失败即中止**：用 `app.evaluate(({ app }) => app.getPath('userData'))` 校验等于隔离目录，并确认隔离目录里生成了 `settings.json`；任一不符立刻抛错退出，不做任何 UI 写操作（已落地于 `scripts/verify-ui.mjs`，提交 `dcd7cfe`）。`updateSettings` / `setListingAccounts` / 设置面板保存等写配置动作，只能在自检通过之后发生。
4. **删除临时目录前断言路径**：用 `path.relative` 确认目标在 `<repo>/artifacts/` 内，`rmSync` 绝不指向真实 userData；`childEnv` 只做必要修改（剥离 `ELECTRON_RUN_AS_NODE`、设置隔离 `HOME`），不要透传 `SETTINGS_ENCRYPTION_KEY` 之类会改变加密密钥的变量。
5. **加密配置对外只给结构**：排查时只输出键名 / 长度 / 是否存在，禁止把明文凭据打印到日志或对话。

**万一再发生，恢复流程**：

1. 立刻停止启动应用和跑冒烟；**绝对不要删除** `settings.json.unrecoverable-*`，那是唯一的恢复来源。
2. 只读复制全部 `settings*` 到安全目录（如 `/tmp/...`），逐个用当前机器密钥尝试解密，选字段最全的一份（含 `discogsToken` / `feishu` / `apify` / `llm` / `listingAccounts`）。
3. 让用户**完全退出应用**（否则运行中的实例会用内存里的默认配置覆盖恢复结果）；写回前备份当前 `settings.json`，用当前密钥重新加密、做解密往返自检，再覆盖写回；不删除任何原始文件。
4. 恢复后提醒用户立刻用「导出设置备份」存一份带密码的备份。

## 配置安全补充：2026-12-06 再次清空复盘与硬性门禁

**本次事故**：11:46 有一次应用启动（`logs/super-cd-20261206.log` 可见 `application ready`），当时的 1953 字节 `settings.json` 被另存为 `settings.json.unrecoverable-1796528774760`，随后被重置成 897 字节默认值。该备份用当前机器密钥及常见派生/算法变体都解不开，说明**写入方与启动方的加密密钥上下文不一致**（`SETTINGS_ENCRYPTION_KEY` 覆盖、不同宿主 env 注入是最可能原因）。已从最新可解密、字段最全的 `settings.json.unrecoverable-1796486828435` 恢复，全部原始文件保留。

**新增强制规则（与上方 1–5 同时生效）**：

6. **调试/agent 会话默认不启动真实应用**：未经用户明确要求，禁止 `npm run dev` / `electron-vite preview` / `npm run pack` 产物 / 双击已安装 App / 任何指向真实 userData 的 Electron。要跑主进程逻辑，优先用 Vitest 的 `tests/setup.ts` mock，或像 `scripts/bench-smart-search.mjs` 那样用 esbuild + `electron` / `electron-store` stub 的纯 Node 脚本（不读、不写真实配置）。
7. **启动前查环境**：`env | grep -iE 'encrypt|settings|electron'`；只要 `SETTINGS_ENCRYPTION_KEY` 存在，**禁止**启动使用真实 userData 的实例（先用 `unset` 再启动）。任何启动 Electron 子进程的脚本，`childEnv` 必须同时显式 `delete childEnv.ELECTRON_RUN_AS_NODE` 和 `delete childEnv.SETTINGS_ENCRYPTION_KEY`；只记录"剥离了哪些变量名"，不要记录变量值。`tests/setup.ts` 里的 `SETTINGS_ENCRYPTION_KEY = 'a'.repeat(32)` 只在 Vitest 进程内有效，绝不能在 shell 里 `export` 同名变量启动应用/冒烟。
8. **启动前后各做一次只读体检**：`npm run check:settings`（或 `node scripts/check-settings-health.mjs --json`）。比对 `fileSha256` 与 `present` 字段；若从 `healthy` 变 `unhealthy`、哈希变化、或 `missingCore` 非空，立即中止一切写配置动作并进入恢复流程。该脚本只输出键名 / 长度 / 是否存在 / 文件哈希，环境变量会改密钥时直接以退出码 2 拒绝判断。
9. **写配置动作要有门禁**：`updateSettings` / `setListingAccounts` / 设置面板保存等只在体检 `healthy` 且隔离自检通过后发生；冒烟脚本仍须满足上方规则 2、3（`--user-data-dir` 前置 + `app.getPath('userData')` 校验）。
10. **排查与恢复脚本放在 `/tmp`，不进仓库、不进 git**：只读复制 `settings*`；输出只给结构；禁止把明文凭据（含密钥、token、cookie）写进 `/tmp` 文件、日志或对话。恢复写回必须由用户明确要求，且按上方流程 1–4 执行（应用完全退出、备份当前、当前密钥重新加密、解密往返自检、不删原件）。
11. **无法解密的文件一律保留**：不要删 `settings*.unrecoverable-*` / `before-restore-*`；若最新备份解不开，选**最新可解密且字段最全**的一份恢复，并保留解不开的备份（可能含更多字段，将来密钥上下文明确后还能再取）。不要为了"解开"而暴力改密钥后直接覆盖真实配置。

**恢复后的第一件事**：提醒用户在应用里用「导出设置备份」生成带密码的备份文件，之后每次配置变更都重新导出一份。
