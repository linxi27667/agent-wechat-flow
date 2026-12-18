# One-command Windows onboarding script for wx / wecom CLI-First engine.
# ASCII-only on purpose so Windows PowerShell 5.1 and PowerShell 7 parse it identically.

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Msg) {
    Write-Host "[setup-wecom] $Msg" -ForegroundColor Cyan
}

function Write-Warn([string]$Msg) {
    Write-Host "[setup-wecom] WARN: $Msg" -ForegroundColor Yellow
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function ConvertTo-PosixPath([string]$WinPath) {
    $p = $WinPath -replace '\\', '/'
    if ($p -match '^([A-Za-z]):/(.*)$') {
        return '/' + $matches[1].ToLowerInvariant() + '/' + $matches[2]
    }
    return $p
}

$repoRoot = Split-Path -Parent $PSScriptRoot
Write-Step "Repository root: $repoRoot"

# 1. Check Node.js (>= 22.13)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host '[setup-wecom] ERROR: Node.js (>= 22.13.0) is not installed or not in PATH.' -ForegroundColor Red
    Write-Host '  Install via winget: winget install OpenJS.NodeJS.LTS'
    Write-Host '  Or download from:   https://nodejs.org/'
    exit 1
}

$nodeExe = $nodeCmd.Source
$nodeVerRaw = (& $nodeExe -p "process.versions.node").Trim()
$verParts = $nodeVerRaw.Split('.')
$nodeMajor = [int]$verParts[0]
$nodeMinor = [int]$verParts[1]
if (($nodeMajor -lt 22) -or ($nodeMajor -eq 22 -and $nodeMinor -lt 13)) {
    Write-Host "[setup-wecom] ERROR: Node.js $nodeVerRaw is too old. Require >= 22.13.0." -ForegroundColor Red
    Write-Host '  Upgrade via winget: winget upgrade OpenJS.NodeJS.LTS'
    exit 1
}
Write-Step "Node.js $nodeVerRaw ($nodeExe)"

# 2. Check Cargo (optional for wx, required for native wecom-bridge.exe build)
$cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
if (-not $cargoCmd) {
    $defaultCargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
    if (Test-Path (Join-Path $defaultCargoBin 'cargo.exe')) {
        $env:Path = "$defaultCargoBin;$env:Path"
        $cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
    }
}

$hasCargo = $null -ne $cargoCmd
if ($hasCargo) {
    $cargoVer = (& $cargoCmd.Source --version).Trim()
    Write-Step "Cargo detected: $cargoVer"
} else {
    Write-Warn 'Cargo (Rust toolchain) not found. TypeScript setup will continue, but native wecom-bridge.exe build will be skipped.'
    Write-Host '  To enable wecom native build later:' -ForegroundColor Gray
    Write-Host '    1) Install Rust: winget install Rustlang.Rustup  (or https://rustup.rs/)' -ForegroundColor Gray
    Write-Host '    2) Ensure Visual Studio C++ Build Tools is installed' -ForegroundColor Gray
    Write-Host '    3) Re-run: powershell -ExecutionPolicy Bypass -File scripts/setup-wecom.ps1' -ForegroundColor Gray
}

# 3. Install Node dependencies & build TypeScript
Push-Location $repoRoot
try {
    $lockFile = Join-Path $repoRoot 'package-lock.json'
    if (Test-Path $lockFile) {
        Write-Step 'Installing Node dependencies (npm ci)...'
        & npm ci
        if ($LASTEXITCODE -ne 0) {
            Write-Warn 'npm ci failed; falling back to npm install...'
            & npm install
            if ($LASTEXITCODE -ne 0) {
                throw "npm install failed with exit code $LASTEXITCODE"
            }
        }
    } else {
        Write-Step 'Installing Node dependencies (npm install)...'
        & npm install
        if ($LASTEXITCODE -ne 0) {
            throw "npm install failed with exit code $LASTEXITCODE"
        }
    }

    Write-Step 'Building TypeScript (npm run build)...'
    & npm run build
    if ($LASTEXITCODE -ne 0) {
        throw "npm run build failed with exit code $LASTEXITCODE"
    }

    # 4. Build native/wecom-bridge if Cargo is available
    $bridgeCrateDir = Join-Path $repoRoot 'native\wecom-bridge'
    $bridgeExeTarget = Join-Path $repoRoot 'native\bin\wecom-bridge.exe'
    if ($hasCargo -and (Test-Path (Join-Path $bridgeCrateDir 'Cargo.toml'))) {
        Write-Step 'Building native wecom-bridge (cargo build --release)...'
        Push-Location $bridgeCrateDir
        try {
            & cargo build --release
            if ($LASTEXITCODE -ne 0) {
                throw "cargo build --release failed with exit code $LASTEXITCODE"
            }
        } finally {
            Pop-Location
        }
        $builtExe = Join-Path $bridgeCrateDir 'target\release\wecom-bridge.exe'
        if (-not (Test-Path $builtExe)) {
            throw "Expected native binary not found at $builtExe"
        }
        $binDir = Split-Path -Parent $bridgeExeTarget
        if (-not (Test-Path $binDir)) {
            New-Item -ItemType Directory -Path $binDir -Force | Out-Null
        }
        Copy-Item -Path $builtExe -Destination $bridgeExeTarget -Force
        Write-Step "Installed native binary: $bridgeExeTarget"
    } elseif (-not (Test-Path $bridgeExeTarget)) {
        Write-Warn "wecom-bridge.exe not present at $bridgeExeTarget (install Rust and re-run to build it)."
    }
} finally {
    Pop-Location
}

# 5. Generate Windows .cmd & Git Bash wrappers in %USERPROFILE%\.local\bin
$localBin = Join-Path $env:USERPROFILE '.local\bin'
if (-not (Test-Path $localBin)) {
    New-Item -ItemType Directory -Path $localBin -Force | Out-Null
}

$nodePosix = ConvertTo-PosixPath $nodeExe
$wxEntryWin = Join-Path $repoRoot 'wx.cjs'
$wecomEntryWin = Join-Path $repoRoot 'wecom.cjs'
$imEntryWin = Join-Path $repoRoot 'im.cjs'
$wxEntryPosix = ConvertTo-PosixPath $wxEntryWin
$wecomEntryPosix = ConvertTo-PosixPath $wecomEntryWin
$imEntryPosix = ConvertTo-PosixPath $imEntryWin

$wrappers = @(
    @{ Name = 'wx'; EntryWin = $wxEntryWin; EntryPosix = $wxEntryPosix },
    @{ Name = 'agent-wechat'; EntryWin = $wxEntryWin; EntryPosix = $wxEntryPosix },
    @{ Name = 'wecom'; EntryWin = $wecomEntryWin; EntryPosix = $wecomEntryPosix },
    @{ Name = 'im'; EntryWin = $imEntryWin; EntryPosix = $imEntryPosix }
)

foreach ($w in $wrappers) {
    $cmdPath = Join-Path $localBin ($w.Name + '.cmd')
    $shPath = Join-Path $localBin $w.Name

    $cmdBody = "@echo off`r`n`"$nodeExe`" --no-warnings=ExperimentalWarning `"$($w.EntryWin)`" %*`r`n"
    $shBody = "#!/usr/bin/env sh`nexec `"$nodePosix`" --no-warnings=ExperimentalWarning `"$($w.EntryPosix)`" `"`$@`"`n"

    Write-Utf8NoBom -Path $cmdPath -Content $cmdBody
    Write-Utf8NoBom -Path $shPath -Content $shBody
}
Write-Step "Generated CLI wrappers in $localBin (wx, wecom, im, agent-wechat)"

# 6. Check and update User PATH
$normalizedTarget = $localBin.TrimEnd('\').ToLowerInvariant()
$userPathRaw = [Environment]::GetEnvironmentVariable('Path', 'User')
$userPathParts = @()
if ($userPathRaw) {
    $userPathParts = $userPathRaw -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
}
$inUserPath = $false
foreach ($part in $userPathParts) {
    if ($part.Trim().TrimEnd('\').ToLowerInvariant() -eq $normalizedTarget) {
        $inUserPath = $true
        break
    }
}

if (-not $inUserPath) {
    try {
        $updatedParts = @($localBin) + $userPathParts
        [Environment]::SetEnvironmentVariable('Path', ($updatedParts -join ';'), 'User')
        $env:Path = "$localBin;$env:Path"
        Write-Step "Added $localBin to User PATH (open a new terminal if commands are not immediately found)."
    } catch {
        Write-Warn "Could not automatically add $localBin to User PATH: $($_.Exception.Message)"
        Write-Host "  Please add '$localBin' to your User PATH manually." -ForegroundColor Yellow
    }
} else {
    Write-Step "User PATH already contains $localBin"
}

# 7. Install agent-wechat SKILL.md for Gemini/Antigravity and Agents
$skillSrc = Join-Path $repoRoot 'skills\agent-wechat\SKILL.md'
if (Test-Path $skillSrc) {
    $skillTargets = @(
        (Join-Path $env:USERPROFILE '.gemini\config\skills\agent-wechat'),
        (Join-Path $env:USERPROFILE '.agents\skills\agent-wechat')
    )
    foreach ($dir in $skillTargets) {
        if (-not (Test-Path $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        Copy-Item -Path $skillSrc -Destination (Join-Path $dir 'SKILL.md') -Force
    }
    Write-Step 'Installed agent-wechat SKILL.md to .gemini\config\skills and .agents\skills'
} else {
    Write-Warn "Skill source not found at $skillSrc; skipped skill installation."
}

# 8. Optional capability probes (Python PDF engine & desktop chat bridge, non-blocking)
$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pyCmd) {
    $hasFitz = (& $pyCmd.Source -c "import importlib.util; print('1' if importlib.util.find_spec('fitz') else '0')" 2>$null).Trim()
    if ($hasFitz -eq '1') {
        Write-Step 'Optional multimodal probe: Python fitz (PyMuPDF) ready for PDF / scanned doc rendering'
    } else {
        Write-Host '[setup-wecom] Info: Python fitz (PyMuPDF) not found; scanned PDF PNG rendering requires pymupdf.' -ForegroundColor Gray
    }
}

$bridgeCandidates = @(
    (Join-Path $env:USERPROFILE 'Desktop\AgentBrowserBridge-CrossBrowser'),
    (Join-Path $env:USERPROFILE 'Desktop\agent-browser-bridge'),
    (Join-Path (Split-Path -Parent $repoRoot) 'agent-browser-bridge')
)
$foundBridge = $null
foreach ($bc in $bridgeCandidates) {
    if ((Test-Path (Join-Path $bc 'cli\agent.cjs')) -and (Test-Path (Join-Path $bc 'lib\automation\scenes\desktopChat.js'))) {
        $foundBridge = $bc
        break
    }
}
if ($foundBridge) {
    Write-Step "Optional desktop bridge detected: $foundBridge"
} else {
    Write-Host '[setup-wecom] Info: No desktop chat bridge detected (optional; pass --bridge-dir or use --via webhook).' -ForegroundColor Gray
}

# 9. Next steps
Write-Host ''
Write-Host '=== Setup Complete (v4.0) ===' -ForegroundColor Green
Write-Host 'Next steps (keep WeChat / WXWork logged in on this PC):'
Write-Host '  wecom ready              # Extract WXWork key (DPAPI), sync 4-DB WAL snapshot, build FTS index'
Write-Host '  wx ready                 # Setup WeChat 4.x venv, scan key, build FTS index'
Write-Host '  im doctor                # Unified health + multimodal + delivery capabilities probe'
Write-Host '  im briefing --since 24h  # Cross-app decisions, @mentions, blockers & action items'
Write-Host '  im read "ChatA,ChatB" --with-media   # Concurrent multi-group read + media paths'
Write-Host '  im doc "<keyword>"       # Extract PDF/Office text (or --render-scanned for scanned PDFs)'
Write-Host '  im voice "<talker>"      # Collect native transcripts + .silk/.opus audio paths'
Write-Host '  im send "<target>" -m "hi"           # Safe --dry-run check (add --execute to deliver)'
Write-Host '  im send-log              # Read local delivery ledger'
if (-not $hasCargo) {
    Write-Host ''
    Write-Warn 'Reminder: Cargo was missing, so native/bin/wecom-bridge.exe was not built yet.'
}
