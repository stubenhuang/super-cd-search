#!/usr/bin/env bash
set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[INFO]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_DIR"

cmd_fresh() {
  info "配置安全守卫（只读检查）..."
  if ! node scripts/check-dev-launch.mjs before; then
    error "配置安全守卫未通过，已取消启动"
  fi
  warn "守卫检查通过 ≠ 隔离生效：dev 路径 --user-data-dir 不生效，启动前请人工确认（docs/dev-launch-safety.md）"

  info "Cleaning build artifacts..."
  rm -rf out/ release/

  info "Building app..."
  npm run build

  info "Starting dev server..."
  # 强制应用 DEBUG 日志：第一个 -- 是 npm 的参数分隔符，第二个 -- 让 electron-vite
  # 把后续参数透传给 Electron 主进程的 process.argv（cliLogLevel 读取）。
  # 守卫只做启动前后比对；dev 编排下隔离参数不生效，详见 docs/dev-launch-safety.md。
  local dev_status=0
  guard_after() {
    trap - EXIT
    if ! node scripts/check-dev-launch.mjs after; then
      error "真实配置发生变化，已停止；按 AGENTS.md 恢复流程人工介入"
    fi
  }
  # Ctrl+C 会给整个前台进程组 SIGINT；用 EXIT trap 保证 after 比对仍会执行。
  trap guard_after EXIT
  set +e
  npm run dev -- -- --log-level=debug
  dev_status=$?
  set -e
  guard_after
  return "$dev_status"
}

cmd_mac() {
  info "Cleaning..."
  rm -rf out/ release/

  info "Building app..."
  npm run build

  info "Creating macOS DMG..."
  npm run dist

  info "Done. Output:"
  ls -lh release/*.dmg 2>/dev/null || true
}

cmd_win() {
  info "Cleaning..."
  rm -rf out/ release/

  info "Building app..."
  npm run build

  info "Creating Windows ZIP..."
  npm run dist:win

  info "Done. Output:"
  ls -lh release/*.zip 2>/dev/null || true
}

usage() {
  cat <<EOF
Super CD Search - Build Script

Usage: $(basename "$0") <command>

Commands:
  fresh    Clean + build + start dev server (DEBUG 日志)
  refresh  Alias for fresh
  mac      Build and package as DMG for macOS
  win      Build and package as ZIP for Windows

Examples:
  $(basename "$0") fresh    # 开发调试（DEBUG 日志）
  $(basename "$0") mac      # 打包 macOS DMG
  $(basename "$0") win      # 打包 Windows ZIP
EOF
}

case "${1:-}" in
  fresh|refresh) cmd_fresh ;;
  mac)   cmd_mac ;;
  win)   cmd_win ;;
  -h|--help|help) usage ;;
  *)     error "Unknown command: ${1:-}. Run '$(basename "$0") help' for usage." ;;
esac
