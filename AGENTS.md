## 思维方式
不清楚就提问。禁止猜测需求。

## 分支与 worktree 约定
- 主仓库停在 `main`（无 `master`）。新需求一律在 worktree 开发。
- 新建：`git worktree add ../super-cd-search_wt/<feature> -b <feature>`；worktree 无 `node_modules` 时先软链，否则 `npm run typecheck` / `npm test` / `npm run build` 找不到依赖。
- 在 worktree 内开发、提交、验证（`npm run typecheck` / `npm test`，两者独立，CI 不代跑），再合并回 `main`。
- 合并回 `main` 前用内置 `/code-review` slash command 审查 diff，不用 `code-review:code-review` PR 版（后者走 `gh` PR 流程、固定 5 个并行 reviewer 加每条 finding 一个打分 agent，本仓库本地分支合并不适用）：显式给出 effort 与分支 target，如 `/code-review medium <feature> --max-findings default`；effort 是首个位置参数 `low|medium|high|xhigh|max`，不传会沿用上次 level，`max` 仅在用户明确要求时使用；`--max-findings` 只限制报告条数、`default` 用于清除上次持久化的条数上限，两者都不是深度。
- 勿用裸调用，默认 base `origin/HEAD` 可能滞后于本地 `main` 而审查到空 diff；显式指定分支后仍须人工核对实际 diff 范围，确认没把 `main` 上已合入的改动算进来。
- 以 `AGENTS.md` 为约定清单（本仓库无 `CLAUDE.md`，skill 不会自动检查它）时只喂与代码产物直接相关的条目：日志规范、测试规范、项目技术栈约束、配置安全里的代码约束；分支 / worktree、合并门禁、冒烟凭证等流程性条目由 hook 与人工复核保证，不进审查清单，避免流程描述被当成 finding。
- 只修高置信且影响正确性（或违反上条代码产物约定）的 finding；低置信 / 风格类只记录，不为它触发新一轮。审查总共最多 2 次（首审 + 对最终 HEAD 的一次复审），用完即止，不再有「超出先向用户说明再继续」的口子；复审若仍有需修的 finding，停止合并流程并向用户说明，不自行再改 HEAD。修复尽量合并成一个提交，减少 HEAD 变化次数。
- 首审若有多条 finding 落在同一状态机 / 不变量上（并发锁、超时、CDP 回调、缓存清理、队列等），先归并为一个设计决策：写死不变量、一次改到位并补针对不变量的测试，再进复审；禁止把 finding 拆成逐轮补边界的补丁。这类高风险改动若预计首审会在同一状态机产出多条 important，先做设计确认或拆小提交使 diff 可穷尽分析，再进合并流程。
- 复审结论须逐条核对是否落在本次修复引入的变化上，并显式带上首审已记录不修的 finding 与用户已接受的取舍，避免旧问题换说法被当成新发现；base 固定本地 `main`，跑审查前用 `git diff main...<feature> --name-only` 机械核对 diff 范围（不只看人工核对），不在修复 diff 上的既有代码问题只记录，不作为再改 HEAD 的理由；同一模块 / 不变量上第 2 次出现同族 finding 即判为设计问题，停止合并流程并向用户说明，不再补边界。次数用尽后记录的未修 important 由用户决定另开需求，不在本轮流程里顺手修。
- 修复审查发现的问题后重跑 `npm run typecheck` / `npm test` 并对最终 HEAD 复审（即第 2 次、也是最后一次审查），沿用相同 effort 与 `--max-findings`，确认审查、验证与待合并的是同一个提交，再合并。
- 合并门禁由主仓库 `.claude/settings.json` 的 `PreToolUse` hook 硬拦截（无跳过开关），凭证校验条件见「测试规范」。
- 冒烟只在 worktree 内做：先按「配置安全」完成人工确认（`pgrep` / `env` / 用户 `Cmd+Q` 与明确要求），再跑 `npm run verify:ui`；输入只能是隔离 profile 的 mock 数据（种子缓存、占位配置、IPC 桩），禁止把真实 userData 配置或凭据当测试输入。凭证由 `scripts/verify-ui.mjs` 的 finally 写出，启动前与失败时作废旧凭证。
- 复审最终 HEAD 时一并复核凭证 `headSha`：审查、`npm run typecheck` / `npm test`、冒烟必须指向同一个提交；`git commit --amend`、rebase 或任何 HEAD 变化后必须重新人工确认并重跑 `npm run verify:ui`，凭证不能跨 HEAD 复用；次数用尽后不得以改 HEAD 再复审的方式绕开 2 次上限。
- 门禁脚本 `scripts/check-merge-ui-smoke.mjs` 只读 git 元数据与 worktree 的 `artifacts/` 凭证，不启动 Electron、不跑体检、不读也不写真实 `settings.json`；hook 不代替也不豁免「配置安全」的人工确认要求。
- 凭证是 `artifacts/` 下明文 JSON，可手工伪造；这是流程门禁而非安全边界：终端手动合并、`git pull`、`git rebase` / `cherry-pick` / `reset --hard`、git 别名、`sh -c` 等 shell 层变形不在覆盖范围内。
- `.claude/settings.json` 被 `.gitignore:50` 忽略、不进任何分支与 worktree；换机器或新 clone 需按 `update-config` skill 重装 hook 并用 `jq` 校验，`code-review` skill 看不到它，须人工复核配置。
- 收尾：`git worktree remove ../super-cd-search_wt/<feature>`；用 `git worktree list` 查看。
- 此路径与 `EnterWorktree` 默认的 `.claude/worktrees/` 不同；用该工具时须显式指定路径。
- 主仓库未提交改动保持原样，不动。

## 项目定位与技术栈
- 面向 CD 卖家：按目录号批量查多平台 CD 信息、聚合详情比价、智能搜索 LLM 解析与补全、归档飞书多维表格。
- TypeScript（strict）+ Electron 主/预加载/渲染三进程（`src/main/`、`src/preload/`、`src/renderer/`，IPC），`src/shared/` 仅放共享类型与常量；electron-vite 构建到 `out/`，electron-builder 打包；React 19 + 纯 CSS，无路由与状态管理库。
- 抓取解析用 Puppeteer（`puppeteer-extra` + stealth、`socks-proxy-agent`）、jsdom + `@mozilla/readability`；`scripts/verify-ui.mjs` 用 playwright-core 的 `_electron`。
- 运行时依赖 `electron-store`（配置）、`electron-updater`；`esbuild` 是 devDependency，供 `scripts/verify-search-urls.mjs` 使用。

## 日志规范
- 业务代码只用 `logger`（`src/main/logger.ts`），禁止裸 `console.*`；logger 自身除外。
- 格式：`logger.debug('module.tag', 'message', { meta })`；级别 `debug < info < warn < error`。
- 默认级别按 `VITE_DEV_SERVER_URL` 判定：开发 `debug`、打包 `info`，初始化前为 `warn`；支持 `--log-level=debug` / `SUPER_CD_LOG_LEVEL`。
- 脱敏 key/token/cookie，截断长内容。
- 渲染进程用 `window.electronAPI.log(level, tag, message, meta)`。

## 测试规范
- Vitest，测试匹配 `tests/**/*.test.ts`；Electron 依赖由 `tests/setup.ts` mock（内存态，不落盘）。
- 纯函数直接单测；网络/浏览器逻辑用 mock。
- `vitest.config.ts` 已设语句/分支/函数/行 ≥ 70% 门禁；命令 `npm test`、`npm run test:coverage`、`npm run typecheck`。
- `npm run lint` 目前是占位脚本（`echo "No lint configured yet"`），不构成检查门禁。
- 常用命令：`npm install`、`npm run build`、`./super-cd.sh fresh`（会启动真实应用，先过「配置安全」）。
- `npm run verify:ui` 不在 `npm test` 内；运行前必读「配置安全」，只在 worktree 内取得用户明确的人工确认后运行，成功后才生成 `artifacts/ui-verify-stamp.json`。
- 合并门禁的触发条件（勿删）：主仓库 `main` 上每次 `git merge <feature>` 前，`PreToolUse` hook 自动检查 `../super-cd-search_wt/<feature>/artifacts/ui-verify-stamp.json`；凭证缺失、schema / HEAD / 分支 / `repoRoot` 不符，或 `exitCode` / `healthOk` / `isolatedUserDataOk` / `mockDataOnly` 未全通过一律拒绝并提示重跑冒烟，不允许跳过；操作顺序见「分支与 worktree 约定」。
- 门禁自身用 `tests/merge-ui-smoke.test.ts` 覆盖：合成 stdin 子进程调 `scripts/check-merge-ui-smoke.mjs`、临时 git 仓与合成凭证，不启动 Electron、不读真实配置；`npm test` 不代跑 hook 配置，配置按 `update-config` skill 流程用 `jq` / pipe-test / sentinel 验证后清理。

## 配置安全（本文件内最高优先级；用户明确要求方可例外）

**只隔离，不覆盖，不自动还原。** 解密失败即当前生效凭据全丢（`clearInvalidConfig: true` → conf 返回空 store、回落 schema 默认值），原件另存 `settings.json.unrecoverable-<时间戳>` 并 `logger.error` 告警。「覆盖再还原」依赖已失败的隔离前提且多开一个并发写窗口，故禁止会话与脚本自动写回真实 `settings.json`，唯一例外是下方人工恢复流程。

机制：真实配置在 `app.getPath('userData')/settings.json`，AES-256-CBC；密钥由 `sha256(username-hostname-super-cd-search)` 前 32 位经 pbkdf2 派生，`SETTINGS_ENCRYPTION_KEY` 可覆盖，另有 legacy 机器 ID 与 `USER/HOSTNAME` 回退；文件不带密钥标识。`migrateSettingsFile()` 模块加载即执行：legacy 密钥能解开就用当前密钥**重加密覆盖原文件**（应用自身唯一的自动写回路径），全解不开才另存 `.unrecoverable-*`。体检脚本独立复算密钥、无回退分支，回退场景判断可能失真。启动真实应用即可能改写真实配置，这是必须隔离的根本原因。

### 启动 Electron 前
1. 默认不启动真实应用，用 Vitest mock 或 esbuild + `electron`/`electron-store` stub 验证主进程逻辑。`super-cd.sh fresh` / `super-cd.ps1 fresh` / `npm run dev|preview|start` 均属启动真实应用，同受本节约束。
2. `pgrep -fl 'Super CD Search|Electron'`（dev 进程名是 `Electron`）；有实例则要求用户 `Cmd+Q` 完全退出。
3. `env | grep -iE 'encrypt|settings|electron'`；存在 `SETTINGS_ENCRYPTION_KEY` 则禁止启动，或同一条命令内 `unset`（跨 shell 无效，以第 5 条 childEnv 为准）。只记变量名，不记值。
4. 未设隔离 HOME 时跑 `npm run check:settings`，记录 `fileSha256`（16 位指纹）/ `present` / `status`；脚本用 `homedir()` + 默认 macOS 路径、受 HOME 影响，非 macOS 传 `--user-data-dir=<path>`；`SETTINGS_ENCRYPTION_KEY` 存在时以退出码 2 拒绝判断。
5. 构造 `childEnv`：复制 `process.env`，`delete childEnv.ELECTRON_RUN_AS_NODE`、`delete childEnv.SETTINGS_ENCRYPTION_KEY`，设置隔离 `HOME`（不改密钥派生）；禁止直接透传 `process.env`。
6. 所有 Chromium switch（含 `--user-data-dir=<repo>/artifacts/ui-profile`）放在 app path（`.`）之前；现行脚本 `--no-sandbox` 等排在 `.` 之后，按同一逻辑不生效。密钥不受 HOME 影响，隔离唯一有效支点是 `--user-data-dir`，第 7 条自检不可省。
7. 新增启动 Electron 的脚本必须调用 `scripts/check-settings-health.mjs --json` 复用体检，并逐项对齐 `scripts/verify-ui.mjs` 的 `childEnv` / 参数顺序 / 前后比对，不得另写一套；该脚本无导出，如需 import 应先抽公共模块并让 `verify-ui.mjs` 一并改用。

### 启动 Electron 后
8. `app.evaluate(({ app }) => app.getPath('userData'))` 断言等于隔离目录，并确认隔离目录内生成 `settings.json`；探针为空或不匹配一律抛错退出（现行脚本探针为空时跳过路径断言并记 PASS，需收紧）。
9. 自检通过前禁止任何写配置动作：设置面板保存、导入备份、`updateSettings` / `setListingAccounts`、上架页触发的写入均在内；入口分散在 `ipc/settings.ts`、`settings/backup.ts` 与多个 renderer 页面，勿把几个名字当白名单。
10. `verify-ui.mjs` 在 finally 复跑体检比对 `fileSha256` / `present`，变化时只记 FAIL 后退出、不会自动停应用：发现哈希变化或 `present` 减少立即停止一切写配置动作并人工介入。`missingCore` 含 `proxyEnabled` 且 `present` 判非空值，关代理等正常配置也会 `unhealthy`，别单独当损坏判据。
11. 删临时目录前用 `path.relative` 断言目标在 `<repo>/artifacts/` 内；`rmSync` 绝不指向真实 userData。

### 排查与输出
- 第 4/10 条的只读体检是防覆盖探针、不是测试输入：其结构输出不得作为冒烟输入、不得写入合并凭证；合并门禁 hook 不调用体检、不读真实 `settings.json`。真实配置若发生漂移，按本节人工介入处理，不由合并门禁推断或代劳。
- 只输出配置结构（键名/长度/是否存在/哈希），禁止打印明文凭据、密钥、token、cookie。
- 排查与恢复脚本放 `/tmp`，不进仓库、不进 git；只读复制 `settings*`。
- 保留全部 `settings*.unrecoverable-*` 与 `before-restore-*`（后者是人工备份命名）。禁止删除，禁止暴力改密钥覆盖真实配置。

### 恢复（仅用户明确要求时）
- 停止启动应用与冒烟；要求用户 `Cmd+Q` 完全退出真实应用。
- 只读复制全部 `settings*` 到 `/tmp`。优先用设置面板「导入设置备份」的密码备份让应用自己写回（`src/main/settings/backup.ts`），选最新且字段最全的一份（含 `discogsToken` / `feishu` / `apify` / `llm` / `listingAccounts`）；`.unrecoverable-*` 按定义当前与 legacy 密钥都解不开，只保留、不要反复试解，解不开的原件一律保留。
- 若必须手工写回：先备份当前 `settings.json` 为 `before-restore-*`，再从密码备份取明文、用当前密钥重新加密并做解密往返自检，最后覆盖写回；不删原件。
- 提醒用户立刻「导出设置备份」；之后每次配置变更重新导出。
