# Super CD Search - Windows build script (PowerShell)
# Usage: .\super-cd.ps1 <command>   (fresh | win | help)
param(
    [Parameter(Position = 0)]
    [string]$Command = "help"
)

$ErrorActionPreference = "Stop"

function Info($msg) { Write-Host "[INFO] $msg" -ForegroundColor Green }
function Error($msg) { Write-Host "[ERROR] $msg" -ForegroundColor Red; exit 1 }

function Clean {
    Info "Cleaning build artifacts..."
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "out", "release"
}

switch ($Command.ToLower()) {
    "fresh" {
        # AGENTS.md 第 4 条：非 macOS 必须显式传 userData 目录。
        $userDataDir = Join-Path $env:APPDATA 'super-cd-search'
        node scripts/check-dev-launch.mjs before --user-data-dir="$userDataDir"
        if ($LASTEXITCODE -ne 0) { Error "配置安全守卫未通过，已取消启动" }
        Write-Host "[WARN] 守卫检查通过 ≠ 隔离生效：dev 路径 --user-data-dir 不生效，启动前请人工确认（docs/dev-launch-safety.md）"
        Clean
        Info "Building app..."
        npm run build
        if ($LASTEXITCODE -ne 0) { Error "Build failed" }
        Info "Starting dev server..."
        $devStatus = 0
        try {
            npm run dev
            $devStatus = $LASTEXITCODE
        } finally {
            # Ctrl+C 中断 dev 时也要跑 after 比对。
            node scripts/check-dev-launch.mjs after --user-data-dir="$userDataDir"
            if ($LASTEXITCODE -ne 0) { Error "真实配置发生变化，已停止；按 AGENTS.md 恢复流程人工介入" }
        }
        if ($devStatus -ne 0) { exit $devStatus }
    }
    "win" {
        Clean
        Info "Building app..."
        npm run build
        if ($LASTEXITCODE -ne 0) { Error "Build failed" }
        Info "Creating Windows ZIP..."
        npm run dist:win
        if ($LASTEXITCODE -ne 0) { Error "Packaging failed" }
        Info "Done. Output in .\release"
    }
    default {
        Write-Host @"
Super CD Search - Build Script (Windows)

Usage: .\super-cd.ps1 <command>

Commands:
  fresh  Clean + build + start dev server
  win    Clean + build + package as ZIP for Windows
  help   Show this help
"@
    }
}
