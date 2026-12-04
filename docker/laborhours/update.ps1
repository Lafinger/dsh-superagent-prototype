<#
.SYNOPSIS
  更新 LaborHours 工时工作台：拉取仓库最新提交 → 重启容器（容器内重新构建）→ 等健康。

.DESCRIPTION
  不重建镜像：镜像只是 node:22-alpine，应用代码从宿主挂载、在容器启动时 umi build。
  依赖只在 pnpm-lock.yaml 变化时才重新安装。

.PARAMETER Source
  LaborHours 仓库路径，默认相对本脚本：..\..\..\..\LaborHours

.PARAMETER HealthTimeoutSec
  等待容器健康的上限秒数，默认 420（首次装依赖会久一些）

.EXAMPLE
  pwsh -File docker/laborhours/update.ps1
#>
[CmdletBinding()]
param(
  [string]$Source,
  [string]$Repo = 'https://github.com/Lafinger/LaborHours.git',
  [string]$Container = 'laborhours-workbench',
  [string]$Url = 'http://127.0.0.1:9014/',
  [int]$HealthTimeoutSec = 420
)

$ErrorActionPreference = 'Stop'
if (-not $Source) { $Source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '.src')) }
$compose = Join-Path $PSScriptRoot 'docker-compose.yml'

function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Fail($text) { Write-Host $text -ForegroundColor Red; exit 1 }

if (-not (Test-Path (Join-Path $Source '.git'))) {
  Step "克隆源码到 $Source "
  New-Item -ItemType Directory -Path (Split-Path $Source) -Force | Out-Null
  git clone --quiet $Repo $Source
  if ($LASTEXITCODE -ne 0) { Fail "git clone 失败：$Repo" }
}

Step "拉取 $Source"
$before = (git -C $Source rev-parse --short HEAD).Trim()
$branch = (git -C $Source rev-parse --abbrev-ref HEAD).Trim()
git -C $Source fetch --quiet origin
$pull = git -C $Source pull --ff-only 2>&1
if ($LASTEXITCODE -ne 0) { Fail "git pull 失败（可能有本地改动或非快进）。先人工处理后重试：`n$pull" }
$after = (git -C $Source rev-parse --short HEAD).Trim()
if ($before -eq $after) { Write-Host "已是最新：$after（$branch）" -ForegroundColor DarkGray }
else { Write-Host "更新：$before → $after（$branch）" -ForegroundColor Green }
git -C $Source log --oneline "$before..$after" 2>$null | ForEach-Object { Write-Host "  $_" }

Step '重启容器（容器内构建，不重建镜像）'
$started = Get-Date
$out = docker compose -f $compose up -d --force-recreate 2>&1
if ($LASTEXITCODE -ne 0) { Fail "docker compose 失败：`n$out" }

Step '等待健康'
$deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
$health = 'unknown'
while ((Get-Date) -lt $deadline) {
  $health = (docker inspect --format '{{.State.Health.Status}}' $Container 2>$null)
  if ($health -eq 'healthy') { break }
  if ($health -eq 'unhealthy') { break }
  Start-Sleep -Seconds 5
}
$elapsed = [math]::Round(((Get-Date) - $started).TotalSeconds)
if ($health -ne 'healthy') {
  Write-Host "容器状态：$health（等待 ${elapsed}s）" -ForegroundColor Yellow
  Write-Host "最近日志："
  docker logs $Container --tail 25 2>&1 | ForEach-Object { Write-Host "  $_" }
  exit 1
}

Step '验证页面'
try { $response = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 $Url }
catch { Fail "页面不可访问：$Url`n$($_.Exception.Message)" }
$title = [regex]::Match($response.Content, '<title>(.*?)</title>').Groups[1].Value

Write-Host ''
Write-Host ('{0,-12}{1}' -f '提交', "$before → $after") -ForegroundColor Green
Write-Host ('{0,-12}{1}' -f '容器', "$Container（healthy，${elapsed}s）") -ForegroundColor Green
Write-Host ('{0,-12}{1}' -f '页面', "$Url → HTTP $($response.StatusCode) · $title") -ForegroundColor Green

