## 思维方式
不清楚就提问。禁止猜测需求。

## 分支与 worktree 约定
- 主仓库停在 `main`（无 `master`）。新需求一律在 worktree 开发。
- 新建：`git worktree add ../super-cd-search_wt/<feature> -b <feature>`。
- 在 worktree 内开发、提交、验证（`npm run typecheck` / `npm test`），再合并回 `main`。
- 收尾：`git worktree remove ../super-cd-search_wt/<feature>`；用 `git worktree list` 查看。
- 主仓库未提交改动保持原样，不动。

## 项目定位与技术栈
- 面向 CD 卖家：按目录号批量查多平台 CD 信息、聚合详情比价、智能搜索 LLM 解析与补全、归档飞书多维表格。
- TypeScript（strict）+ Electron 三进程（`src/main/`、`src/preload/`、`src/renderer/`、`src/shared/`，IPC）；electron-vite 构建到 `out/`，electron-builder 打包；React 19 + 纯 CSS，无路由与状态管理库。
- 抓取解析用 Puppeteer（`puppeteer-extra` + stealth、`socks-proxy-agent`）、jsdom + `@mozilla/readability`；`scripts/verify-ui.mjs` 用 playwright-core 的 `_electron`。
- 依赖：`electron-store`（配置）、`electron-updater`、`zxing-wasm`、Node 内置 `http`（LAN 服务）。

## 日志规范
- 主进程只用 `logger`（`src/main/logger.ts`），禁止 `console.*`。
- 格式：`logger.debug('module.tag', 'message', { meta })`；级别 `debug < info < warn < error`。
- 开发默认 `debug`，打包默认 `info`；支持 `--log-level=debug` / `SUPER_CD_LOG_LEVEL`。
- 脱敏 key/token/cookie，截断长内容。
- 渲染进程用 `window.electronAPI.log(level, tag, message, meta)`。

## 测试规范
- Vitest，测试放 `tests/*.test.ts`；Electron 依赖由 `tests/setup.ts` mock。
- 纯函数直接单测；网络/浏览器逻辑用 mock。
- 覆盖率：语句/分支/函数/行 ≥ 70%。
- 命令：`npm test`、`npm run test:coverage`、`npm run typecheck`。
- `npm run verify:ui` 不在 `npm test` 内；运行前必读「配置安全」。

## 配置安全（最高优先级）

**策略：只隔离，不覆盖，不自动还原。** 解密失败即等于凭据全丢（`clearInvalidConfig: true` 静默重置全字段）。「覆盖再还原」要多写一次真实配置、多开一个并发窗口：运行中的应用会用内存默认值再次覆盖还原结果，崩溃时没有还原时机，且还原本身依赖已经失败的隔离前提。禁止脚本自动写回真实 `settings.json`；唯一写回路径是下方人工恢复流程。

机制：真实配置在 `app.getPath('userData')/settings.json`，AES-256-CBC；密钥由 `os.userInfo().username` + `hostname()` 派生，`SETTINGS_ENCRYPTION_KEY` 可覆盖。`migrateSettingsFile()` 解不开时另存 `.unrecoverable-<时间戳>`，随后 `electron-store` 把整份配置重置为 schema 默认值。文件不带密钥标识，密钥上下文不同即判为损坏。

### 启动 Electron 前
1. 默认不启动真实应用。用 Vitest mock 或 esbuild + `electron`/`electron-store` stub 的纯 Node 脚本验证主进程逻辑；用户明确要求才可例外。
2. `pgrep -fl "Super CD Search"`；有实例则要求用户 `Cmd+Q` 完全退出后继续。
3. `env | grep -iE 'encrypt|settings|electron'`；存在 `SETTINGS_ENCRYPTION_KEY` 则先 `unset`，否则禁止启动。
4. `npm run check:settings` 记录 `fileSha256` 与 `present`。
5. 构造 `childEnv`：复制 `process.env`，`delete childEnv.ELECTRON_RUN_AS_NODE`、`delete childEnv.SETTINGS_ENCRYPTION_KEY`，设置隔离 `HOME`。禁止直接透传 `process.env`；只记录剥离的变量名，不记录值。
6. 把 `--user-data-dir=<repo>/artifacts/ui-profile` 放在 app path（`.`）之前。
7. 新增启动 Electron 的脚本必须复用 `scripts/verify-ui.mjs` 的隔离与自检逻辑，不得另写一套。

### 启动 Electron 后
8. 用 `app.evaluate(({ app }) => app.getPath('userData'))` 校验等于隔离目录，并确认隔离目录内生成 `settings.json`；任一不符立即抛错退出。
9. 自检通过后，才允许 `updateSettings` / `setListingAccounts` / 设置面板保存等写配置动作。
10. 再跑 `npm run check:settings`，比对 `fileSha256`、`present`；哈希变化、`missingCore` 非空、`healthy → unhealthy` 即停止一切写配置动作，转入恢复流程。
11. 删临时目录前用 `path.relative` 断言目标在 `<repo>/artifacts/` 内；`rmSync` 绝不指向真实 userData。

### 排查与输出
12. 只输出配置结构（键名/长度/是否存在/哈希）。禁止打印明文凭据、密钥、token、cookie。
13. 排查与恢复脚本放 `/tmp`，不进仓库、不进 git；只读复制 `settings*`。
14. 保留全部 `settings*.unrecoverable-*` / `before-restore-*`。禁止删除，禁止暴力改密钥覆盖真实配置。
15. `SETTINGS_ENCRYPTION_KEY` 存在时体检脚本以退出码 2 拒绝判断；先 `unset` 再跑。

### 恢复（仅用户明确要求时）
1. 停止启动应用与冒烟；要求用户 `Cmd+Q` 完全退出真实应用。
2. 只读复制全部 `settings*` 到 `/tmp`，逐个用当前机器密钥试解密，选**最新可解密且字段最全**的一份（含 `discogsToken` / `feishu` / `apify` / `llm` / `listingAccounts`）；解不开的原件一律保留。
3. 备份当前 `settings.json`；用当前密钥重新加密、做解密往返自检，再覆盖写回；不删原件。
4. 提醒用户立刻「导出设置备份」；之后每次配置变更重新导出。
