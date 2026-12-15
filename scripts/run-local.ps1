# IMVU Radar - supervisor local (hardened)
# Mantem o backend Node rodando na porta 8080 e expoe via Cloudflare Quick Tunnel.
# Quando o tunel sobe com URL nova, publica no frontend/config.js do GitHub via
# API de contents (sem depender de git local) e confere o que esta realmente
# publicado. Roda via Task Scheduler no logon.
#
# Por que local: o IMVU bloqueia a saida do Fly.io (TCP 443 timeout) e o
# Render do dono esta suspenso por billing. A internet da maquina alcanca o IMVU.

$ErrorActionPreference = 'Continue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'

# instancia unica
$mutex = New-Object System.Threading.Mutex($false, 'Global\IMVURadarLocalSupervisor')
if (-not $mutex.WaitOne(0)) { exit 0 }

$root       = Split-Path -Parent $PSScriptRoot
$backend    = Join-Path $root 'backend'
$configJs   = Join-Path $root 'frontend\config.js'
$logDir     = Join-Path $root 'logs'
$statusFile = Join-Path $logDir 'supervisor-status.json'
$port       = 8080
$cfExe      = Join-Path $env:LOCALAPPDATA 'Programs\cloudflared\cloudflared.exe'
$nodeExe    = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe) { $nodeExe = 'C:\Program Files\nodejs\node.exe' }

$repoApi     = 'https://api.github.com/repos/ronilsondesouza045-beep/imvu-site/contents/frontend/config.js'
$pagesConfig = 'https://ronilsondesouza045-beep.github.io/imvu-site/config.js'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$supLog = Join-Path $logDir 'supervisor.log'

$script:ghToken              = $null
$script:currentUrl           = $null
$script:tunnelProc           = $null
$script:tunnelFailures       = 0
$script:tunnelCooldownUntil  = [datetime]::MinValue
$script:tunnel429Count       = 0
$script:backendMissingSince  = $null
$script:remoteOkUrl          = $null
$script:lastRemoteCheck      = [datetime]::MinValue
$script:pagesVerifiedUrl     = $null
$script:lastPagesCheck       = [datetime]::MinValue
$script:lastPagesLog         = [datetime]::MinValue
$script:lastBackendOk        = $false
$script:lastTunnelOk         = $false

function Log($msg) {
    $line = "{0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    try { Add-Content -Path $supLog -Value $line -Encoding utf8 } catch {}
}

# Mantem o PC acordado enquanto o supervisor roda (evita o servidor cair por
# suspensao ociosa). Reversivel: some quando o processo termina.
try {
    if (-not ('ImvuRadarAwake' -as [type])) {
        Add-Type -Namespace '' -Name 'ImvuRadarAwake' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern uint SetThreadExecutionState(uint esFlags);
'@
    }
    # ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
    [void][ImvuRadarAwake]::SetThreadExecutionState([uint32]2147483649)
} catch { Log ('keep-awake indisponivel: ' + $_.Exception.Message) }

function Get-WebText([string]$url, [int]$timeoutSec = 8) {
    try {
        $req = [System.Net.HttpWebRequest]::Create($url)
        $req.Timeout = $timeoutSec * 1000
        $req.ReadWriteTimeout = $timeoutSec * 1000
        $req.Method = 'GET'
        $req.KeepAlive = $false
        $req.UserAgent = 'imvu-radar-supervisor'
        $req.CachePolicy = New-Object System.Net.Cache.RequestCachePolicy([System.Net.Cache.RequestCacheLevel]::NoCache)
        $resp = $req.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
            return $reader.ReadToEnd()
        } finally { $resp.Close() }
    } catch { return $null }
}

function Test-HealthJson([string]$url, [int]$timeoutSec = 6) {
    $text = Get-WebText $url $timeoutSec
    if (-not $text) { return $false }
    return [bool]($text -match '"ok"\s*:\s*true')
}

function Test-BackendHealth([int]$timeoutSec = 4) {
    return (Test-HealthJson ("http://127.0.0.1:$port/health?t=" + [DateTime]::UtcNow.Ticks) $timeoutSec)
}

function Test-TunnelHealth([string]$url, [int]$timeoutSec = 8) {
    if (-not $url) { return $false }
    return (Test-HealthJson ("$url/health?t=" + [DateTime]::UtcNow.Ticks) $timeoutSec)
}

function Test-TunnelUrlShape([string]$url) {
    # Quick tunnel real tem hostname com 3+ palavras: a-b-c.trycloudflare.com.
    # "api.trycloudflare.com" (que aparece em mensagens de erro/429) nao passa.
    if (-not $url) { return $false }
    try {
        $u = [Uri]$url
        if ($u.Scheme -ne 'https') { return $false }
        if ($u.Host -notmatch '^[a-z0-9]+(-[a-z0-9]+){2,}\.trycloudflare\.com$') { return $false }
        return $true
    } catch { return $false }
}

function Get-BackendProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'server\.js' })
}

function Get-OwnTunnelProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'tunnel\s+--url\s+https?://(localhost|127\.0\.0\.1):8080(\s|$)' })
}

function Stop-OwnTunnels {
    foreach ($p in @(Get-OwnTunnelProcesses)) {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
}

function Start-Backend {
    if (-not (Test-Path $nodeExe)) { Log 'node nao encontrado'; return $false }
    foreach ($name in @('backend.out.log', 'backend.err.log')) {
        $f = Join-Path $logDir $name
        try {
            if ((Test-Path $f) -and ((Get-Item $f).Length -gt 8MB)) {
                Move-Item -Force $f ($f + '.old')
            }
        } catch {}
    }
    Log "iniciando backend na porta $port"
    Start-Process -FilePath $nodeExe `
        -ArgumentList 'server.js' `
        -WorkingDirectory $backend `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $logDir 'backend.out.log') `
        -RedirectStandardError  (Join-Path $logDir 'backend.err.log') | Out-Null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 1500
        if (Test-BackendHealth 4) { Log 'backend no ar'; return $true }
    }
    Log 'backend nao subiu'
    return $false
}

function Get-GitHubToken {
    if ($script:ghToken) { return $script:ghToken }
    try {
        $cred = "protocol=https`nhost=github.com`n`n" | & git credential fill 2>$null
        $token = ($cred | Where-Object { $_ -like 'password=*' }) -replace '^password=', ''
        if ($token) { $script:ghToken = $token; return $token }
    } catch {}
    return $null
}

function Get-RemoteConfig {
    $headers = @{
        'User-Agent' = 'imvu-radar-supervisor'
        Accept       = 'application/vnd.github+json'
    }
    $token = Get-GitHubToken
    if ($token) { $headers['Authorization'] = "token $token" }
    try {
        $r = Invoke-RestMethod -Uri ("$repoApi`?ref=main&t=" + [DateTime]::UtcNow.Ticks) -Headers $headers -TimeoutSec 15
        if (-not $r.content) { return $null }
        $bytes = [Convert]::FromBase64String(($r.content -replace '\s', ''))
        return [Text.Encoding]::UTF8.GetString($bytes)
    } catch {
        Log ('consulta config remoto falhou: ' + $_.Exception.Message)
        return $null
    }
}

function Set-RemoteConfig([string]$content, [string]$url) {
    $token = Get-GitHubToken
    if (-not $token) { Log 'sem token do GitHub (git credential fill vazio)'; return $false }
    $headers = @{
        Authorization = "token $token"
        'User-Agent'  = 'imvu-radar-supervisor'
        Accept        = 'application/vnd.github+json'
    }
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $cur = Invoke-RestMethod -Uri ("$repoApi`?ref=main&t=" + [DateTime]::UtcNow.Ticks) -Headers $headers -TimeoutSec 15
            $body = @{
                message = "chore: point frontend to local tunnel ($url)"
                content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($content))
                sha     = $cur.sha
                branch  = 'main'
            } | ConvertTo-Json -Depth 3
            $null = Invoke-RestMethod -Method Put -Uri $repoApi -Headers $headers -Body $body -ContentType 'application/json; charset=utf-8' -TimeoutSec 25
            Log "config.js publicado no GitHub via API ($url)"
            return $true
        } catch {
            Log ("publish api tentativa $attempt falhou: " + $_.Exception.Message)
            Start-Sleep -Seconds 3
        }
    }
    return $false
}

function Update-LocalConfig([string]$url) {
    if (-not (Test-Path $configJs)) { return }
    try {
        $current = [IO.File]::ReadAllText($configJs)
        if ($current -match [regex]::Escape('window.RADAR_BACKEND = "' + $url + '"')) { return }
        $new = [regex]::Replace($current, '(?m)^window\.RADAR_BACKEND\s*=\s*"[^"]*";', ('window.RADAR_BACKEND = "' + $url + '";'))
        if ($new -eq $current) { return }
        [IO.File]::WriteAllText($configJs, $new, (New-Object Text.UTF8Encoding($false)))
        Log "config.js local -> $url"
    } catch { Log ('erro ao atualizar config local: ' + $_.Exception.Message) }
}

function Ensure-Published([string]$url, [bool]$forceCheck = $false) {
    $now = Get-Date
    if (-not $forceCheck -and $script:remoteOkUrl -eq $url) {
        if (($now - $script:lastRemoteCheck).TotalSeconds -lt 90) { return $true }
    }
    $script:lastRemoteCheck = $now
    $remote = Get-RemoteConfig
    if ($remote -and ($remote -match [regex]::Escape('window.RADAR_BACKEND = "' + $url + '"'))) {
        if ($script:remoteOkUrl -ne $url) { Log "config remoto confere ($url)" }
        $script:remoteOkUrl = $url
        return $true
    }
    if ($null -eq $remote) { return $false }
    $new = [regex]::Replace($remote, '(?m)^window\.RADAR_BACKEND\s*=\s*"[^"]*";', ('window.RADAR_BACKEND = "' + $url + '";'))
    if ($new -notmatch [regex]::Escape($url)) {
        $new = "window.RADAR_BACKEND = `"$url`";`n"
    }
    if (Set-RemoteConfig $new $url) {
        $script:remoteOkUrl = $url
        $script:pagesVerifiedUrl = $null
        $script:lastPagesCheck = [datetime]::MinValue
        Update-LocalConfig $url
        return $true
    }
    return $false
}

function Find-LastTunnelUrlFromLogs {
    $files = @(Get-ChildItem -Path $logDir -Filter 'tunnel-*.err.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 4)
    foreach ($f in $files) {
        try {
            $m = Select-String -Path $f.FullName -Pattern 'https://[a-z0-9]+(-[a-z0-9]+){2,}\.trycloudflare\.com' -ErrorAction SilentlyContinue |
                Select-Object -Last 1
            if ($m) {
                $u = $m.Matches[0].Value
                if (Test-TunnelUrlShape $u) { return $u }
            }
        } catch {}
    }
    return $null
}

function Try-AdoptTunnel {
    $procs = @(Get-OwnTunnelProcesses)
    if ($procs.Count -eq 0) { return $false }
    $url = Find-LastTunnelUrlFromLogs
    if (-not $url) { return $false }
    if (-not (Test-TunnelHealth $url 8)) { return $false }
    $newest = $procs | Sort-Object CreationDate -Descending | Select-Object -First 1
    try { $script:tunnelProc = Get-Process -Id $newest.ProcessId -ErrorAction Stop } catch { return $false }
    $script:currentUrl = $url
    $script:tunnelFailures = 0
    $script:lastTunnelOk = $true
    Log "tunel existente reaproveitado: $url (pid $($newest.ProcessId))"
    return $true
}

function Start-Tunnel {
    if (-not (Test-Path $cfExe)) { Log "cloudflared nao encontrado em $cfExe"; return $null }
    if ((Get-Date) -lt $script:tunnelCooldownUntil) { return $null }
    Stop-OwnTunnels
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = Join-Path $logDir "tunnel-$stamp.out.log"
    $err = Join-Path $logDir "tunnel-$stamp.err.log"
    Log "abrindo tunel para http://localhost:$port"
    $proc = Start-Process -FilePath $cfExe `
        -ArgumentList @('tunnel', '--url', "http://localhost:$port", '--no-autoupdate') `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $url = $null
    for ($i = 0; $i -lt 45; $i++) {
        Start-Sleep -Milliseconds 1000
        if (Test-Path $err) {
            $m = Select-String -Path $err -Pattern 'https://[a-z0-9]+(-[a-z0-9]+){2,}\.trycloudflare\.com' -ErrorAction SilentlyContinue |
                Select-Object -Last 1
            if ($m) {
                $candidate = $m.Matches[0].Value
                if (Test-TunnelUrlShape $candidate) { $url = $candidate; break }
            }
        }
        if ($proc.HasExited) { break }
    }
    if (-not $url) {
        $errText = ''
        if (Test-Path $err) { $errText = (Get-Content $err -Tail 40 -ErrorAction SilentlyContinue) -join "`n" }
        if ($errText -match '429|Tunnelstore request failed|rate limit') {
            $script:tunnel429Count += 1
            $exp = [Math]::Min($script:tunnel429Count - 1, 2)
            $mins = [int](3 * [Math]::Pow(2, $exp))
            $script:tunnelCooldownUntil = (Get-Date).AddMinutes($mins)
            Log "cloudflare 429/limite de quick tunnels (tentativa $($script:tunnel429Count)); aguardando $mins min"
        } else {
            Log 'tunel nao retornou URL valida; reiniciando'
        }
        try { if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force } } catch {}
        return $null
    }
    # so publica depois que o endpoint publico responde /health de verdade
    $healthy = $false
    for ($i = 0; $i -lt 30; $i++) {
        if ($proc.HasExited) { break }
        if (Test-TunnelHealth $url 6) { $healthy = $true; break }
        Start-Sleep -Seconds 2
    }
    if (-not $healthy) {
        Log "tunel $url subiu mas nao passou no /health; descartando"
        try { if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force } } catch {}
        return $null
    }
    $script:tunnel429Count = 0
    Log "tunel: $url (health ok)"
    $script:currentUrl = $url
    $script:tunnelFailures = 0
    $script:lastTunnelOk = $true
    $script:remoteOkUrl = $null
    $script:lastRemoteCheck = [datetime]::MinValue
    $script:pagesVerifiedUrl = $null
    $script:lastPagesCheck = [datetime]::MinValue
    Update-LocalConfig $url
    Ensure-Published $url $true | Out-Null
    return $proc
}

# limpeza de logs antigos de tunel
try {
    Get-ChildItem -Path $logDir -Filter 'tunnel-*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
} catch {}

Log 'supervisor iniciado'

while ($true) {
    try {
        $now = Get-Date

        # 1. backend: processo + /health de verdade (porta aberta com event loop travado nao passa)
        $backendOk = Test-BackendHealth 5
        $procs = @(Get-BackendProcesses)
        if ($backendOk) {
            $script:backendMissingSince = $null
            foreach ($p in $procs) {
                try {
                    $wp = Get-Process -Id $p.ProcessId -ErrorAction Stop
                    $mb = [math]::Round($wp.WorkingSet64 / 1MB)
                    if ($mb -gt 1600) {
                        Log "backend usando ${mb}MB; reiniciando por seguranca"
                        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
                    }
                } catch {}
            }
        } else {
            if ($procs.Count -eq 0) {
                if ($null -ne $script:backendMissingSince) { Log 'backend caiu; reiniciando' }
                $script:backendMissingSince = $null
                Start-Backend | Out-Null
                $backendOk = Test-BackendHealth 5
            } else {
                if ($null -eq $script:backendMissingSince) {
                    $script:backendMissingSince = $now
                    Log 'backend sem responder /health; aguardando'
                } elseif (($now - $script:backendMissingSince).TotalSeconds -gt 90) {
                    Log 'backend sem saude ha 90s; reiniciando processo'
                    $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
                    $script:backendMissingSince = $null
                    Start-Backend | Out-Null
                    $backendOk = Test-BackendHealth 5
                }
            }
        }
        $script:lastBackendOk = [bool]$backendOk

        # 2. tunel
        $tunnelGone = ($null -eq $script:tunnelProc) -or ($script:tunnelProc.HasExited)
        if ($tunnelGone) {
            if ($script:tunnelProc) { Log 'processo cloudflared terminou' }
            $script:tunnelProc = $null
            $script:currentUrl = $null
            $script:tunnelFailures = 0
            $script:lastTunnelOk = $false
            if ($backendOk) {
                if (-not (Try-AdoptTunnel)) {
                    $script:tunnelProc = Start-Tunnel
                }
            }
        } elseif ($script:currentUrl) {
            if ($backendOk) {
                if (Test-TunnelHealth $script:currentUrl 8) {
                    if ($script:tunnelFailures -ge 3) { Log "tunel voltou a responder: $($script:currentUrl)" }
                    $script:tunnelFailures = 0
                    $script:lastTunnelOk = $true
                } else {
                    $script:lastTunnelOk = $false
                    $script:tunnelFailures += 1
                    Log "tunel sem resposta ($($script:tunnelFailures)/3): $($script:currentUrl)"
                    if ($script:tunnelFailures -ge 3) {
                        Log 'tunel morto; reiniciando cloudflared'
                        try { if (-not $script:tunnelProc.HasExited) { Stop-Process -Id $script:tunnelProc.Id -Force } } catch {}
                        Stop-OwnTunnels
                        $script:tunnelProc = $null
                        $script:currentUrl = $null
                        $script:tunnelFailures = 0
                        $script:lastTunnelOk = $false
                        $script:tunnelProc = Start-Tunnel
                    }
                }
            }
        } else {
            if (-not (Try-AdoptTunnel)) {
                try { Stop-Process -Id $script:tunnelProc.Id -Force -ErrorAction SilentlyContinue } catch {}
                Stop-OwnTunnels
                $script:tunnelProc = $null
                if ($backendOk) { $script:tunnelProc = Start-Tunnel }
            }
        }

        # 3. publicacao: garante que o config.js remoto (main) aponta para o tunel vivo
        if ($script:currentUrl) {
            $published = Ensure-Published $script:currentUrl $false
            if ($published -and ($script:pagesVerifiedUrl -ne $script:currentUrl)) {
                if (($now - $script:lastPagesCheck).TotalSeconds -ge 40) {
                    $script:lastPagesCheck = $now
                    $txt = Get-WebText ("$pagesConfig`?t=" + [DateTime]::UtcNow.Ticks) 12
                    if ($txt -and ($txt -match [regex]::Escape('window.RADAR_BACKEND = "' + $script:currentUrl + '"'))) {
                        $script:pagesVerifiedUrl = $script:currentUrl
                        Log 'GitHub Pages ja esta servindo a URL nova'
                    } elseif (($now - $script:lastPagesLog).TotalSeconds -ge 120) {
                        $script:lastPagesLog = $now
                        Log 'GitHub Pages ainda propagando o config.js novo (API ja esta correta)'
                    }
                }
            }
        }

        # 4. status para diagnostico
        try {
            $liveProcs = @(Get-BackendProcesses)
            $status = [ordered]@{
                updatedAt      = (Get-Date).ToString('o')
                backendOk      = [bool]$backendOk
                tunnelUrl      = [string]$script:currentUrl
                tunnelOk       = [bool]$script:lastTunnelOk
                remoteConfigOk = ([bool]$script:currentUrl -and ($script:remoteOkUrl -eq $script:currentUrl))
                pagesOk        = ([bool]$script:currentUrl -and ($script:pagesVerifiedUrl -eq $script:currentUrl))
                backendPids    = @($liveProcs | ForEach-Object { $_.ProcessId })
            }
            [IO.File]::WriteAllText($statusFile, ($status | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
        } catch {}
    } catch {
        Log ('erro no loop: ' + $_.Exception.Message)
    }
    Start-Sleep -Seconds 15
}
