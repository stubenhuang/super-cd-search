# fresh 命令强制 DEBUG 日志（设计）

日期：2026-12-12

## 目标

`./super-cd.sh fresh`（及别名 `refresh`）启动的开发版 Electron 应用，明确以 DEBUG 日志级别运行；脚本自身 `[INFO]` 输出、`mac` / `win` 命令行为不变。

## 背景与机制

- `src/main/index.ts` 的 `app.whenReady()` 在 dev（`VITE_DEV_SERVER_URL`）下给 `initLogger` 传 `defaultLevel: 'debug'`，打包版为 `'info'`。
- `src/main/logger.ts` 的 `initLogger` 取 `options.level ?? process.env.SUPER_CD_LOG_LEVEL`，`options.level` 优先；`parseLogLevel` 得到最终级别。因此环境中若设有 `SUPER_CD_LOG_LEVEL=warn` 等，dev 默认 DEBUG 会被压掉。
- `src/main/index.ts` 的 `cliLogLevel()` 支持 `--log-level=debug` 与 `--log-level debug` 两种 argv 形式，作为 `options.level` 传入，优先级最高。
- electron-vite 5.0.0 的 dev CLI 把字面量 `--` 之后的参数收进 `options['--']`，存为 `ELECTRON_CLI_ARGS`（`dist/cli.js:59`），`startElectron()` 将其拼进 `spawn(electronPath, [entry].concat(args))`。实测 `electron-vite dev -- --log-level=debug` 可透传；不带分隔符时 cac 把 `--log-level` 转成 `--logLevel` 并报 `Unknown option`。
- electron-vite 自带的 `-d/--debug` 只影响 Vite/构建器调试输出，不改变应用 logger 级别，不能替代上述参数。

## 方案

采用显式启动参数（方案 A）：`cmd_fresh()` 的启动行改为

```bash
npm run dev -- -- --log-level=debug
```

其中第一个 `--` 是 npm 的参数分隔符，第二个 `--` 是 electron-vite 的透传分隔符；`npm run dev -- -- --log-level=debug` 最终让 `--log-level=debug` 出现在 Electron 主进程的 `process.argv` 中。加一行注释解释两个 `--` 的用途。

对比后未采用：`SUPER_CD_LOG_LEVEL=debug npm run dev`（环境变量注入 dev 进程树，可被后续显式参数覆盖）；`electron-vite --debug`（不满足应用 DEBUG 需求）。

## 改动范围

- `super-cd.sh`：`cmd_fresh()` 启动行 + 注释；`usage()` 中 `fresh` 一行标注「DEBUG 日志」。
- 不改 `cmd_mac()` / `cmd_win()`、`README.md`、`package.json`、任何 TypeScript 源码。

## 验证

1. `bash -n super-cd.sh` 语法检查。
2. 把脚本复制到 `/tmp` 空目录，在 PATH 前置一个只回显参数的 `npm` stub，执行 `fresh`，确认 `npm run dev` 收到 `-- --log-level=debug`，且 `npm run build` 正常被调用。
3. 不启动真实 Electron 应用，不运行 `npm run verify:ui`，遵守仓库「配置安全」约定；不触碰主仓库 `settings.json`。
4. 需要时按项目约定执行 `npm run typecheck` / `npm test`。

## 风险

- 若 electron-vite 升级改变 `--` 透传语义，参数可能失效；stub 验证只能确认脚本侧参数，透传链路依赖 `cliLogLevel()` 与 `ELECTRON_CLI_ARGS` 的现有实现（本次不改）。
- DEBUG 日志量更大，但项目 logger 已做脱敏与截断。
