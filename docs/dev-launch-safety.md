# dev 启动的配置安全残余风险

`./super-cd.sh fresh|refresh` 与 `./super-cd.ps1 fresh` 都会经 `npm run dev` 启动真实 Electron。按 `AGENTS.md` 配置安全章节，这两个入口与 `npm run verify:ui` 属于同类启动，但当前**只能做守卫检查，不能做到真正的配置隔离**。

## 为什么隔离不生效

`electron-vite@5` 的 dev 编排在 `node_modules/electron-vite/dist/chunks/lib-q6ns0vZr.js` 里用：

```js
const ps = spawn(electronPath, [entry].concat(args), { stdio: 'inherit' })
```

app path（`entry`）恒在 argv 最前，通过 `ELECTRON_CLI_ARGS` 或双 `--` 透传的参数全部拼在其后。按 `AGENTS.md` 第 6 条「所有 Chromium switch 放在 app path 之前；排在之后的按同一逻辑不生效」，给 dev 注入 `--user-data-dir` 不会生效。此外：

- 设置隔离 `HOME` 不改变密钥派生（`AGENTS.md` 第 5 条）。
- `src/main/settings/index.ts` 的 `migrateSettingsFile()` 在模块加载即执行，是应用自身唯一的自动写回路径；启动真实应用即可能改写真实 `settings.json`。
- 解密失败时 `clearInvalidConfig: true` 会让当前生效凭据全丢，原件另存 `.unrecoverable-<时间戳>`。

因此本轮**不重写 dev 编排**，也不改变 `package.json` 里 `dev|preview|start` 的裸 `electron-vite dev|preview`。启动前必须人工确认环境，不能把「守卫检查通过」当作「隔离生效」。

## 守卫做了什么

`scripts/check-dev-launch.mjs` 是只读的 `before|after` CLI，**自身不启动 Electron、不写真实 `settings.json`、不自动还原、不停应用进程**。它只 import `scripts/lib/launch-guard.mjs`，与 `scripts/verify-ui.mjs` 共用同一份 childEnv 构造、参数顺序、前后体检比对逻辑（`AGENTS.md` 第 7 条「不得另写一套」）。

```bash
node scripts/check-dev-launch.mjs before [--user-data-dir=<path>] [--json]
node scripts/check-dev-launch.mjs after  [--user-data-dir=<path>] [--json]
```

- `before`：只列出 `/encrypt|settings|electron/i` 匹配的**环境变量名**（不记值），`SETTINGS_ENCRYPTION_KEY` 或 `ELECTRON_RUN_AS_NODE` 存在即拒绝启动（dev 编排会直接透传 `process.env`，不存在可用的 childEnv）；以 `pgrep -fl 'Super CD Search|Electron'`（Windows 用 `tasklist`）检查实例。`pgrep` 只有 exit 1 才算「无匹配」，其它失败一律 WARN；匹配到进程也只 WARN 要求人工确认，因为该模式会命中 IDE / Agent 终端等 Electron 宿主，守卫无法自动分辨真实应用。以 `scripts/check-settings-health.mjs --json` 复用只读体检，记录 `fileSha256` / `present` / `status`；打印与 `verify-ui.mjs` 的对齐记录（含 args 顺序）；把**仅含结构字段**的基线写入 `artifacts/dev-launch-baseline.json`（写入前用 `path.relative` 断言目标在 `<repo>/artifacts/` 内，`artifacts/` 已被 `.gitignore` 忽略）。最后固定输出 WARN 说明上述残余风险。
- `after`：读基线（损坏或缺字段时报「基线不可用」而非误报配置漂移）→ 复跑体检 → 只比对 `fileSha256` / `present` / `decryptable`（不看 `status` 或 `missingCore`，因为 `missingCore` 含 `proxyEnabled`，关代理等正常配置也会 unhealthy）。漂移时打印人工介入提示并退出 1。
- 非 macOS 必须显式传 `--user-data-dir`（`AGENTS.md` 第 4 条）；`super-cd.ps1` 传 `$env:APPDATA\super-cd-search`。
- `super-cd.sh` 用 `EXIT` trap、`super-cd.ps1` 用 `try/finally` 包住 `npm run dev`，保证 Ctrl+C 中断 dev 时 `after` 比对仍会执行。

退出码：`0` 通过、`1` 配置漂移需人工介入、`2` 前置条件不满足（拒绝启动）。

`--json` 是给人工排查用的**逐行 JSON 事件流**（每行一个 `{status, ...}` 对象，不是单一 JSON 文档）；体检子进程的结构性 BLOCKED 行会走 stderr。两种输出都只含键名、指纹、状态与路径，不含凭据值。

## 判据说明

体检脚本的 `CORE` 含 `proxyEnabled`，`present` 判非空值，所以关代理时 `missingCore` 非空、`status` 为 `unhealthy`、退出码 1。公共模块用报告里的 `decryptable` 把它与「无法解密」区分开：前者只 warn 并继续，后者才 blocked 中止。这符合 `AGENTS.md` 第 10 条「别单独当损坏判据」。

## 人工介入

发现 `fileSha256` 变化或 `present` 减少时，立即停止一切写配置动作并人工介入：

1. 只读复制全部 `settings*` 到 `/tmp`，不进仓库、不进 git。
2. 保留全部 `settings*.unrecoverable-*` 与 `before-restore-*`，禁止删除、禁止暴力改密钥覆盖真实配置。
3. 要求用户 `Cmd+Q` 完全退出真实应用，按 `AGENTS.md` 恢复流程处理（优先用设置面板「导入设置备份」的密码备份让应用自己写回）。
4. 只输出配置结构（键名 / 长度 / 是否存在 / 哈希），禁止打印明文凭据、密钥、token、cookie。

守卫不会自动写回或还原真实配置。
