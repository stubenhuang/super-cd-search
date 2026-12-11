# fresh 命令强制 DEBUG 日志 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `./super-cd.sh fresh`（及 `refresh`）启动的开发版 Electron 应用明确以 DEBUG 级别记录日志。

**Architecture:** 只在 shell 启动脚本里给 `npm run dev` 追加 electron-vite 的 `--` 透传参数 `--log-level=debug`；应用侧 `cliLogLevel()` → `initLogger({ level })` → `parseLogLevel` 已有完整支持，无需改 TypeScript。开发工作在项目约定的 worktree `/Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log` 内进行。

**Tech Stack:** Bash 4+（macOS 自带 bash 3.2 亦可）、npm scripts、electron-vite 5.0.0 的 `ELECTRON_CLI_ARGS` 透传、项目自有 `src/main/logger.ts`。

---

### 文件结构

- 修改：`super-cd.sh:16-25`（`cmd_fresh()`）、`super-cd.sh:63-70`（`usage()`）
- 验证脚本（临时，不进仓库）：`/tmp/super-cd-fresh-check/npm`（stub 可执行文件）、`/tmp/super-cd-fresh-check/capture.log`
- 不改：`README.md`、`package.json`、`src/`、`tests/`、任何配置文件

工作区准备（若未做）：worktree 内无 `node_modules`，需要跑 `npm run typecheck` / `npm test` 时，用软链复用主仓库依赖，避免重复安装 783M：

```bash
ln -s /Users/stubenhuang/gitcode/super-cd-search/node_modules /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log/node_modules
```

### Task 1: 建立可失败的验证 harness 并确认当前行为失败

**Files:**
- Create: `/tmp/super-cd-fresh-check/npm`

- [ ] **Step 1: 建立 stub 目录与只回显参数的 npm stub**

```bash
mkdir -p /tmp/super-cd-fresh-check
cat > /tmp/super-cd-fresh-check/npm <<'EOF'
#!/usr/bin/env bash
printf 'npm %s\n' "$*" >> "$CAPTURE_FILE"
EOF
chmod +x /tmp/super-cd-fresh-check/npm
```

- [ ] **Step 2: 复制当前脚本到临时目录并执行 fresh，捕获实际参数**

```bash
cd /tmp/super-cd-fresh-check
cp /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log/super-cd.sh .
: > /tmp/super-cd-fresh-check/capture.log
CAPTURE_FILE=/tmp/super-cd-fresh-check/capture.log \
  PATH=/tmp/super-cd-fresh-check:$PATH \
  bash super-cd.sh fresh
cat /tmp/super-cd-fresh-check/capture.log
```

Expected 输出（当前未改的版本）：

```
[INFO] Cleaning build artifacts...
[INFO] Building app...
[INFO] Starting dev server...
npm run build
npm run dev
```

- [ ] **Step 3: 运行断言，确认失败**

```bash
grep -Fx 'npm run dev -- -- --log-level=debug' /tmp/super-cd-fresh-check/capture.log
```

Expected：退出码 1，无输出（当前脚本缺少 DEBUG 参数）。这就是本改动的「失败测试」。

### Task 2: 修改 super-cd.sh

**Files:**
- Modify: `super-cd.sh:16-25`
- Modify: `super-cd.sh:63-70`

- [ ] **Step 1: 改 `cmd_fresh()` 启动行并加注释**

把

```bash
  info "Starting dev server..."
  npm run dev
```

替换为

```bash
  info "Starting dev server..."
  # 强制应用 DEBUG 日志：第一个 -- 是 npm 的参数分隔符，第二个 -- 让 electron-vite
  # 把后续参数透传给 Electron 主进程的 process.argv（cliLogLevel 读取）。
  npm run dev -- -- --log-level=debug
```

- [ ] **Step 2: 更新 usage 中 fresh 的说明行**

把

```bash
  fresh    Clean + build + start dev server
```

替换为

```bash
  fresh    Clean + build + start dev server (DEBUG 日志)
```

并把示例行

```bash
  $(basename "$0") fresh    # 开发调试
```

替换为

```bash
  $(basename "$0") fresh    # 开发调试（DEBUG 日志）
```

`mac` / `win` / `refresh` 各行保持不变（`refresh` 是 `fresh` 的别名，自动生效）。

- [ ] **Step 3: 语法检查**

```bash
cd /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log
bash -n super-cd.sh
```

Expected：无输出，退出码 0。

### Task 3: 验证并提交

**Files:**
- Modify: `super-cd.sh`（已在 Task 2 修改，本任务只做验证与提交）

- [ ] **Step 1: 重跑 stub 验证**

```bash
cd /tmp/super-cd-fresh-check
cp /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log/super-cd.sh .
: > /tmp/super-cd-fresh-check/capture.log
CAPTURE_FILE=/tmp/super-cd-fresh-check/capture.log \
  PATH=/tmp/super-cd-fresh-check:$PATH \
  bash super-cd.sh fresh
grep -Fx 'npm run dev -- -- --log-level=debug' /tmp/super-cd-fresh-check/capture.log
```

Expected：最后一行断言打印 `npm run dev -- -- --log-level=debug`，退出码 0；capture.log 两行依次为 `npm run build`、`npm run dev -- -- --log-level=debug`。

- [ ] **Step 2: 验证别名 refresh 与 usage 文本**

```bash
cd /tmp/super-cd-fresh-check
: > capture.log
CAPTURE_FILE=/tmp/super-cd-fresh-check/capture.log PATH=/tmp/super-cd-fresh-check:$PATH bash super-cd.sh refresh
grep -Fx 'npm run dev -- -- --log-level=debug' capture.log
PATH=/tmp/super-cd-fresh-check:$PATH bash super-cd.sh help | grep -F 'DEBUG 日志'
```

Expected：两次都命中，退出码 0。

- [ ] **Step 3: 按项目约定跑类型检查与测试（shell 改动不影响，但确认基线）**

```bash
cd /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log
npm run typecheck
npm test
```

Expected：均通过；若 `node_modules` 软链缺失，先执行「工作区准备」里的 `ln -s`。**不启动真实 Electron、不运行 `npm run verify:ui`**（遵守仓库「配置安全」约定）。

- [ ] **Step 4: 提交计划文档与脚本改动**

```bash
cd /Users/stubenhuang/gitcode/super-cd-search_wt/fresh-debug-log
git add docs/superpowers/plans/2026-12-12-fresh-debug-log.md super-cd.sh
git commit -m 'feat(scripts): fresh 命令强制 DEBUG 日志' -m 'Co-Authored-By: Claude Code <noreply@anthropic.com>'
git status --short
```

Expected：`git status --short` 无输出（设计文档已提交），提交包含 `super-cd.sh` 与本计划文档。
