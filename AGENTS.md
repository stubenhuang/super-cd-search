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

Super CD Search 面向 **CD 卖家**：按目录号批量查询多平台 CD 信息，聚合详情、比价、LLM 补全，并支持把结果归档到飞书多维表格。

## 技术栈

- 语言：**TypeScript**（`strict`），少量 JavaScript（`scripts/*.mjs` 构建脚本、LAN 移动端内联页面脚本）。
- 桌面壳：**Electron**，三进程结构 —— 主进程 `src/main/`、预加载 `src/preload/`、渲染进程 `src/renderer/`，共享类型在 `src/shared/`，通过 IPC 通信。
- 构建/打包：**electron-vite**（Vite）+ `@vitejs/plugin-react`，产物 `out/`；打包用 **electron-builder**。
- 前端：**React 19**（函数组件 + Hooks），纯 CSS，无路由与状态管理库。
- 抓取/解析：**Puppeteer**（`puppeteer-extra` + stealth 插件、`socks-proxy-agent` 代理）、**jsdom** + `@mozilla/readability`。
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
  - `npm run verify:ui`（界面冒烟，触发时机与规则见 skill `verify-ui`；不在 `npm test` 内）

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
