# IMVU Radar - supervisor local
# Mantem o backend Node rodando e expoe via Cloudflare Quick Tunnel.
# Quando o tunel sobe com URL nova, atualiza frontend/config.js e faz push
# (GitHub Pages republica sozinho). Roda via Task Scheduler no logon.
#
# Por que local: o IMVU bloqueia a saida do Fly.io (TCP 443 timeout) e o
# Render do dono esta suspenso por billing. A internet da maquina alcanca o IMVU.

$ErrorActionPreference = 'Continue'

# instancia unica
$mutex = New-Object System.Threading.Mutex($false, 'Global\IMVURadarLocalSupervisor')
if (-not $mutex.WaitOne(0)) { exit 0 }

$root     = Split-Path -Parent $PSScriptRoot
$backend  = Join-Path $root 'backend'
$configJs = Join-Path $root 'frontend\config.js'
$logDir   = Join-Path $root 'logs'
$port     = 8080
$cfExe    = Join-Path $env:LOCALAPPDATA 'Programs\cloudflared\cloudflared.exe'
$nodeExe  = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) { $nodeExe = 'C:\Program Files\nodejs\node.exe' }

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$supLog = Join-Path $logDir 'supervisor.log'

function Log($msg) {
    $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -Path $supLog -Value $line -Encoding utf8
}

function Test-Port([int]$p) {
    # Get-NetTCPConnection falha em algumas sessoes; TcpClient e confiavel.
    $c = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $c.BeginConnect('127.0.0.1', $p, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(800)) { $c.EndConnect($iar); return $true }
        return $false
    } catch { return $false } finally { $c.Close() }
}

function Test-TunnelUrlAlive([string]$url) {
    # Quick tunnel morto ("Tunnel not found") faz o hostname parar de
    # resolver, mas o processo cloudflared continua vivo retentando. Sem
    # isso o supervisor nunca trocava o tunel e o site ficava fora do ar.
    if (-not $url) { return $false }
    try {
        $hostName = ([Uri]$url).Host
        $null = [System.Net.Dns]::GetHostAddresses($hostName)
        return $true
    } catch { return $false }
}

function Get-BackendProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'server\.js' })
}

function Start-Backend {
    if (-not (Test-Path $nodeExe)) { Log 'node nao encontrado'; return $false }
    Log "iniciando backend na porta $port"
    Start-Process -FilePath $nodeExe `
        -ArgumentList 'server.js' `
        -WorkingDirectory $backend `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $logDir 'backend.out.log') `
        -RedirectStandardError  (Join-Path $logDir 'backend.err.log') | Out-Null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 2
        if (Test-Port $port) { Log 'backend no ar'; return $true }
    }
    Log 'backend nao subiu'
    return $false
}

function ConfigHasUrl([string]$url) {
    if (-not (Test-Path $configJs)) { return $false }
    return (Get-Content $configJs -Raw) -match [regex]::Escape('window.RADAR_BACKEND = "' + $url + '"')
}

function Update-ConfigAndPush([string]$url) {
    if (-not (Test-Path $configJs)) { return $false }
    if (ConfigHasUrl $url) { return $true }

    $current = Get-Content $configJs -Raw
    $new = [regex]::Replace($current, '(?m)^window\.RADAR_BACKEND\s*=\s*"[^"]*";', ('window.RADAR_BACKEND = "' + $url + '";'))
    if ($new -eq $current) { return $false }

    Set-Content -Path $configJs -Value $new -NoNewline -Encoding utf8
    Log "config.js -> $url"

    & git -C $root add frontend/config.js        *> $null
    & git -C $root commit -m 'chore: point frontend to local tunnel' *> $null
    $push = & git -C $root push origin main 2>&1
    if ($LASTEXITCODE -ne 0) {
        Log ('git push falhou: ' + ($push -join ' | '))
        & git -C $root reset --soft 'HEAD~1' *> $null
        & git -C $root checkout -- frontend/config.js *> $null
        return $false
    }
    Log 'git push ok'
    return $true
}

function Start-Tunnel {
    if (-not (Test-Path $cfExe)) { Log "cloudflared nao encontrado em $cfExe"; return $null }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = Join-Path $logDir "tunnel-$stamp.out.log"
    $err = Join-Path $logDir "tunnel-$stamp.err.log"
    Log "abrindo tunel para http://localhost:$port"
    $proc = Start-Process -FilePath $cfExe `
        -ArgumentList @('tunnel', '--url', "http://localhost:$port", '--no-autoupdate') `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $url = $null
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Seconds 2
        if (Test-Path $err) {
            $m = Select-String -Path $err -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction SilentlyContinue | Select-Object -Last 1
            if ($m) { $url = $m.Matches[0].Value; break }
        }
        if ($proc.HasExited) { break }
    }
    if (-not $url) {
        Log 'tunel nao retornou URL; reiniciando'
        try { if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force } } catch {}
        return $null
    }
    Log "tunel: $url"
    $script:currentUrl = $url
    Update-ConfigAndPush $url | Out-Null
    return $proc
}

$script:currentUrl = $null
$tunnelProc = $null
$tunnelFailures = 0
$backendMissingSince = $null

while ($true) {
    $portUp  = Test-Port $port
    $procs   = @(Get-BackendProcesses)

    if (-not $portUp) {
        if ($procs.Count -eq 0) {
            Start-Backend | Out-Null
            $backendMissingSince = $null
        } else {
            if ($null -eq $backendMissingSince) { $backendMissingSince = Get-Date }
            elseif (((Get-Date) - $backendMissingSince).TotalSeconds -gt 120) {
                Log 'backend sem porta ha 2min; reiniciando'
                $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
                $backendMissingSince = $null
            }
        }
    } else {
        $backendMissingSince = $null
    }

    if ($null -eq $tunnelProc -or $tunnelProc.HasExited) {
        $tunnelFailures = 0
        $tunnelProc = Start-Tunnel
    } elseif ($script:currentUrl) {
        if (Test-TunnelUrlAlive $script:currentUrl) {
            $tunnelFailures = 0
        } else {
            $tunnelFailures += 1
            Log "tunel sem DNS ($tunnelFailures/3): $($script:currentUrl)"
            if ($tunnelFailures -ge 3) {
                Log 'tunel morto; reiniciando cloudflared'
                try { if (-not $tunnelProc.HasExited) { Stop-Process -Id $tunnelProc.Id -Force } } catch {}
                $tunnelProc = $null
                $tunnelFailures = 0
            }
        }
    }

    # se o push falhou antes, tenta de novo a cada ciclo
    if ($script:currentUrl -and -not (ConfigHasUrl $script:currentUrl)) {
        Update-ConfigAndPush $script:currentUrl | Out-Null
    }

    Start-Sleep -Seconds 20
}
