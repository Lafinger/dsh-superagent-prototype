<#
.SYNOPSIS
  检查本机所有"发布到宿主"的端口是否真的可达。

.DESCRIPTION
  Docker Desktop 在 Windows 上由 com.docker.backend 在宿主监听发布端口，再经 WSL2 通道转发进容器。
  `wsl --shutdown` 等操作会把通道拆掉，但宿主监听可能残留：docker port 仍显示映射、容器仍 Up，
  外部却连不通。本脚本按三层检查，指出到底是哪一层坏了，并打印对应的修复命令。

.EXAMPLE
  pwsh -File docker/check-ports.ps1
#>
[CmdletBinding()]
param(
  [string]$HostIp = '192.168.2.170'
)

$ErrorActionPreference = 'Stop'

# 需要检查的发布端口：容器名 / 宿主端口 / 容器内自检地址 / 修复命令（在哪个目录执行）
$targets = @(
  @{ Name = '网关';           Container = 'dsh-timesheet-gateway-gateway-1'; Port = 3090; Probe = 'http://127.0.0.1:3090/healthz'; Compose = 'docker/docker-compose.gateway.yml' },
  @{ Name = '工时工作台';     Container = 'laborhours-workbench';           Port = 9014; Probe = 'http://127.0.0.1:9014/';        Compose = 'docker/laborhours/docker-compose.yml' }
)

$rows = @()
foreach ($t in $targets) {
  $state = [ordered]@{ 服务 = $t.Name; 容器 = $t.Container; 端口 = $t.Port; 运行 = '-'; 映射 = '-'; 宿主可达 = '-'; 容器自检 = '-'; 结论 = '' }

  $running = (docker ps --filter "name=$($t.Container)" --format '{{.Names}}') -match [regex]::Escape($t.Container)
  $state.运行 = if ($running) { 'ok' } else { 'DOWN' }

  $mapped = ''
  if ($running) { $mapped = (docker port $t.Container 2>$null | Out-String).Trim() }
  $state.映射 = if ($mapped -match ":$($t.Port)\b") { 'ok' } else { 'MISSING' }

  # 宿主侧：0.0.0.0 发布的用回环测，绑定具体网卡用该网卡地址测
  $probeHost = if ($mapped -match "0\.0\.0\.0:$($t.Port)") { '127.0.0.1' } else { $HostIp }
  if ($state.映射 -eq 'ok') {
    $tcp = Test-NetConnection -ComputerName $probeHost -Port $t.Port -InformationLevel Quiet -WarningAction SilentlyContinue
    $state.宿主可达 = if ($tcp) { 'ok' } else { 'FAIL' }
  }

  if ($running) {
    $inner = (docker exec $t.Container sh -c "wget -qO- --timeout=5 $($t.Probe) 2>/dev/null | head -c 40" 2>$null | Out-String).Trim()
    $state.容器自检 = if ($inner) { 'ok' } else { 'FAIL' }
  }

  $state.结论 = if ($state.运行 -ne 'ok') { "容器未运行：docker compose -f $($t.Compose) up -d" }
    elseif ($state.映射 -ne 'ok') { "端口未发布：检查 compose 的 ports 段" }
    elseif ($state.容器自检 -eq 'ok' -and $state.宿主可达 -ne 'ok') { "转发层坏了：docker compose -f $($t.Compose) up -d --force-recreate" }
    elseif ($state.容器自检 -ne 'ok') { "应用没起来：docker logs $($t.Container) --tail 50" }
    else { 'ok' }

  $rows += [pscustomobject]$state
}

$rows | Format-Table -AutoSize

$bad = $rows | Where-Object { $_.结论 -ne 'ok' }
if (-not $bad) { Write-Host "所有发布端口正常。" -ForegroundColor Green; exit 0 }

Write-Host "发现问题：$($bad.Count) 个端口不通。" -ForegroundColor Yellow
Write-Host "若容器内部自检 ok、宿主不可达，基本就是 WSL/Docker Desktop 的转发层残留（见 docs/部署/端口映射与WSL重启.md），重跑一次 --force-recreate 即可。" -ForegroundColor Yellow
exit 1
