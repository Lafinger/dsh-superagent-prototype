<#
.SYNOPSIS
  检查本机所有"发布到宿主"的端口是否真的可用（TCP + HTTP 两段）。

.DESCRIPTION
  Docker Desktop 在 Windows 上由 com.docker.backend 在宿主监听发布端口，再经 WSL2 通道转发进容器。
  `wsl --shutdown` 等操作会把通道拆掉，典型症状是"TCP 能连上、请求发出去、响应回不来"——
  只看 TCP 会误判为正常，所以这里以**真实 HTTP 响应**为准。

  每个服务检查四层：容器在跑 / 端口已发布 / 宿主 HTTP 可用 / 容器内应用自检。

.EXAMPLE
  pwsh -File docker/check-ports.ps1
#>
[CmdletBinding()]
param(
  [string]$HostIp = '192.168.2.170',
  [int]$TimeoutSec = 10
)

$ErrorActionPreference = 'Stop'

# 需要检查的发布端口：容器名 / 宿主端口 / 宿主访问路径 / 容器内自检地址 / 修复命令（相对仓库根）
$targets = @(
  @{ Name = '网关'; Container = 'dsh-timesheet-gateway-gateway-1'; Port = 3090; Path = '/healthz'; Probe = 'http://127.0.0.1:3090/healthz'; Compose = 'docker/docker-compose.gateway.yml' },
  @{ Name = '工时工作台'; Container = 'laborhours-workbench'; Port = 9014; Path = '/'; Probe = 'http://127.0.0.1:9014/'; Compose = 'docker/laborhours/docker-compose.yml' }
)

function Test-HostHttp([string]$url) {
  $started = Get-Date
  try {
    $response = Invoke-WebRequest -UseBasicParsing -TimeoutSec $TimeoutSec -NoProxy -Uri $url
    return @{ Ok = $true; Status = [int]$response.StatusCode; Ms = [math]::Round(((Get-Date) - $started).TotalMilliseconds) }
  } catch {
    $status = 0
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
    return @{ Ok = $false; Status = $status; Ms = [math]::Round(((Get-Date) - $started).TotalMilliseconds) }
  }
}

$rows = @()
foreach ($t in $targets) {
  $state = [ordered]@{ 服务 = $t.Name; 容器 = $t.Container; 端口 = $t.Port; 运行 = '-'; 映射 = '-'; 宿主HTTP = '-'; 容器自检 = '-'; 结论 = '' }

  $running = (docker ps --filter "name=$($t.Container)" --format '{{.Names}}') -match [regex]::Escape($t.Container)
  $state.运行 = if ($running) { 'ok' } else { 'DOWN' }

  $mapped = ''
  if ($running) { $mapped = (docker port $t.Container 2>$null | Out-String).Trim() }
  $state.映射 = if ($mapped -match ":$($t.Port)\b") { 'ok' } else { 'MISSING' }

  if ($state.映射 -eq 'ok') {
    # 0.0.0.0 发布的用回环测，绑定具体网卡的用该网卡地址测
    $probeHost = if ($mapped -match "0\.0\.0\.0:$($t.Port)") { '127.0.0.1' } else { $HostIp }
    $http = Test-HostHttp "http://${probeHost}:$($t.Port)$($t.Path)"
    $state.宿主HTTP = if ($http.Ok) { "ok $($http.Status) $($http.Ms)ms" }
      elseif ($http.Status -gt 0) { "HTTP $($http.Status)" } else { "FAIL ($($http.Ms)ms)" }
    $state.宿主HttpOk = $http.Ok
  }

  if ($running) {
    $inner = (docker exec $t.Container sh -c "wget -qO- --timeout=5 $($t.Probe) 2>/dev/null | head -c 40" 2>$null | Out-String).Trim()
    $state.容器自检 = if ($inner) { 'ok' } else { 'FAIL' }
  }

  $state.结论 = if ($state.运行 -ne 'ok') { "容器未运行：docker compose -f $($t.Compose) up -d" }
    elseif ($state.映射 -ne 'ok') { "端口未发布：检查 compose 的 ports 段" }
    elseif ($state.容器自检 -eq 'ok' -and -not $state.宿主HttpOk) { "转发层半坏（连得上、响应回不来）：docker compose -f $($t.Compose) up -d --force-recreate" }
    elseif ($state.容器自检 -ne 'ok' -and $state.宿主HttpOk) { "宿主可达但容器自检失败：看 docker logs $($t.Container) --tail 50" }
    elseif ($state.容器自检 -ne 'ok') { "应用没起来：docker logs $($t.Container) --tail 50" }
    else { 'ok' }

  $rows += [pscustomobject]$state
}

$rows | Select-Object 服务, 容器, 端口, 运行, 映射, 宿主HTTP, 容器自检, 结论 | Format-Table -AutoSize

$bad = $rows | Where-Object { $_.结论 -ne 'ok' }
if (-not $bad) { Write-Host "所有发布端口正常（HTTP 实测通过）。" -ForegroundColor Green; exit 0 }

Write-Host "发现问题：$($bad.Count) 个端口。" -ForegroundColor Yellow
Write-Host "若「容器自检 ok + 宿主HTTP 失败」，就是 WSL/Docker Desktop 的转发层残留，重建对应容器即可：" -ForegroundColor Yellow
Write-Host "  详见 docs/部署/端口映射与WSL重启.md" -ForegroundColor Yellow
exit 1
