# Installs the Gillie companion from a GitHub release (Windows PowerShell 5.1+ and pwsh):
#   irm https://github.com/SzymonSow/gillie/releases/latest/download/install.ps1 | iex
# Arguments for `gillie install` come from $args (powershell -File install.ps1 --no-claude) or, under iex, from
# $env:GILLIE_INSTALL_ARGS ("--no-claude"). $env:GILLIE_VERSION = "v0.1.0" picks a release; $env:GILLIE_BASE_URL
# (URL or local directory) replaces the download location.
# The script block keeps every variable and preference out of the caller's session under iex; errors throw, never exit.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $installArgs = @($args)
    if ($installArgs.Count -eq 0 -and $env:GILLIE_INSTALL_ARGS) {
        $installArgs = -split $env:GILLIE_INSTALL_ARGS
    }
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'gillie-install: Gillie needs 64-bit Windows' }
    $asset = 'gillie-windows-x86_64.exe'

    if ($env:GILLIE_BASE_URL) {
        $base = $env:GILLIE_BASE_URL.TrimEnd('/', '\')
    } elseif ($env:GILLIE_VERSION) {
        $v = $env:GILLIE_VERSION
        if (-not $v.StartsWith('v')) { $v = "v$v" }
        $base = "https://github.com/SzymonSow/gillie/releases/download/$v"
    } else {
        $base = 'https://github.com/SzymonSow/gillie/releases/latest/download'
    }

    # Windows PowerShell 5.1 on older .NET does not offer TLS 1.2 by default
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    function Save-Download([string]$from, [string]$to) {
        if ($from -match '^https?://') {
            Invoke-WebRequest -UseBasicParsing -Uri $from -OutFile $to
        } else {
            Copy-Item -LiteralPath ($from -replace '^file:///?', '') -Destination $to
        }
    }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("gillie-install-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $exe = Join-Path $tmp 'gillie.exe'
        $sums = Join-Path $tmp 'SHA256SUMS'
        Write-Host "gillie-install: downloading $base/$asset"
        Save-Download "$base/$asset" $exe
        Save-Download "$base/SHA256SUMS" $sums

        $want = $null
        foreach ($line in Get-Content -LiteralPath $sums) {
            $f = -split $line
            if ($f.Count -eq 2 -and $f[1].TrimStart('*') -eq $asset) { $want = $f[0] }
        }
        if (-not $want) { throw "gillie-install: SHA256SUMS has no entry for $asset" }
        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
        if ($got -ne $want.ToLowerInvariant()) {
            throw "gillie-install: checksum mismatch for $asset (got $got, want $want); not installing"
        }
        Write-Host "gillie-install: sha256 ok: $got"

        # drops the downloaded-from-the-internet mark, so SmartScreen does not stop the copy that Firefox starts
        Unblock-File -LiteralPath $exe
        Write-Host "gillie-install: running: gillie install $installArgs"
        & $exe install @installArgs
        if ($LASTEXITCODE -ne 0) { throw "gillie-install: gillie install exited with $LASTEXITCODE" }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
} @args
