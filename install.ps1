# Installs the Gillie companion from a GitHub release (Windows PowerShell 5.1+ and pwsh):
#   irm https://github.com/SzymonSow/gillie/releases/latest/download/install.ps1 | iex
# Arguments for `gillie install` come from $args (powershell -ExecutionPolicy Bypass -File install.ps1 --no-claude) or,
# under iex, from $env:GILLIE_INSTALL_ARGS ("--no-claude"). $env:GILLIE_VERSION = "v0.1.0" picks a release; $env:GILLIE_BASE_URL
# (URL or local directory) replaces the download location.
# The script block keeps variables and preferences out of the caller's session under iex (only TLS 1.2 may be switched
# on, see below); errors throw, never exit.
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
        # no '/' or '..', so the value cannot walk the URL to another repo
        if ($v -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?\z' -or $v.Contains('..')) {
            throw "gillie-install: bad GILLIE_VERSION '$($env:GILLIE_VERSION)' (want e.g. v0.1.0)"
        }
        $base = "https://github.com/SzymonSow/gillie/releases/download/$v"
    } else {
        $base = 'https://github.com/SzymonSow/gillie/releases/latest/download'
    }

    if ($base -match '^http://') {
        Write-Warning "gillie-install: $base is plain http: the download and its SHA256SUMS are not protected by TLS"
    }

    # Windows PowerShell 5.1 on .NET before 4.7 does not offer TLS 1.2. The setting is process-wide, so it is only added
    # to an explicit list; SystemDefault (0, .NET 4.7+) already allows TLS 1.2 and 1.3 and stays as it is.
    $tls = [Net.ServicePointManager]::SecurityProtocol
    if ([int]$tls -ne 0 -and -not ($tls -band [Net.SecurityProtocolType]::Tls12)) {
        [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12
    }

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

        # exactly one line for the asset, and it is a sha256, as in install.sh
        $want = @(foreach ($line in Get-Content -LiteralPath $sums) {
            $f = -split $line
            if ($f.Count -eq 2 -and $f[1].TrimStart('*') -eq $asset) { $f[0] }
        })
        if ($want.Count -ne 1 -or $want[0] -cnotmatch '^[0-9a-f]{64}\z') {
            throw "gillie-install: SHA256SUMS needs exactly one sha256 line for $asset"
        }
        $want = $want[0]
        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
        if ($got -cne $want) {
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
