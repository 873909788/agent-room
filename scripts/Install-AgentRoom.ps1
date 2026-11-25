param(
  [string]$HomeRoot = (Join-Path $env:USERPROFILE '.agent-hub'),
  [int]$Port = 8793,
  [switch]$NoOpen,
  [switch]$SkipNodeDownload,
  [switch]$ForceNodeDownload
)

$ErrorActionPreference = 'Stop'
$SkillRoot = Split-Path -Parent $PSScriptRoot
$AssetRoot = Join-Path $SkillRoot 'assets\agent-hub'
$AppRoot = Join-Path $HomeRoot 'app'
$RuntimeRoot = Join-Path $HomeRoot 'runtime'
$NodeVersion = '24.22.3'

function Say([string]$Text) { [Console]::WriteLine($Text) }

function Test-Node([string]$Path) {
  if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $false }
  try {
    $raw = (& $Path -p 'process.versions.node' 2>$null | Select-Object -First 1)
    return [version]$raw -ge [version]'22.5.0'
  } catch { return $false }
}

function Find-Node {
  $candidates = @(
    $env:AGENT_ROOM_NODE,
    (Join-Path $RuntimeRoot 'node.exe'),
    (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
  )
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { $candidates += $command.Source }
  foreach ($candidate in $candidates) {
    if (Test-Node $candidate) { return $candidate }
  }
  return $null
}

function Install-Node {
  if ($SkipNodeDownload) { throw '未找到 Node.js 22.5+，且已指定 SkipNodeDownload。' }
  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw '自动安装目前仅支持 Windows x64；请安装 Node.js 22.5+ 后设置 AGENT_ROOM_NODE。' }
  $downloadRoot = Join-Path $HomeRoot 'downloads'
  $zip = Join-Path $downloadRoot "node-v$NodeVersion-win-x64.zip"
  $extracted = Join-Path $downloadRoot "node-v$NodeVersion-win-x64"
  New-Item -ItemType Directory -Force -Path $downloadRoot,$RuntimeRoot | Out-Null
  $validZip = $false
  if (Test-Path -LiteralPath $zip) {
    try {
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $archive = [IO.Compression.ZipFile]::OpenRead($zip)
      $validZip = $archive.Entries.Count -gt 0
      $archive.Dispose()
    } catch { $validZip = $false }
  }
  if (-not $validZip) {
    Say "未找到合适的 Node.js，正在下载官方便携版 $NodeVersion …"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-x64.zip" -OutFile $zip
  } else {
    Say "复用已下载的 Node.js $NodeVersion 安装包。"
  }
  if (Test-Path -LiteralPath $extracted) { Remove-Item -LiteralPath $extracted -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $downloadRoot -Force
  Copy-Item -Path (Join-Path $extracted '*') -Destination $RuntimeRoot -Recurse -Force
  Remove-Item -LiteralPath $zip,$extracted -Recurse -Force
  $node = Join-Path $RuntimeRoot 'node.exe'
  if (-not (Test-Node $node)) { throw 'Node.js 便携版安装后校验失败。' }
  return $node
}

if (-not (Test-Path -LiteralPath (Join-Path $AssetRoot 'hub-daemon.mjs'))) {
  throw "Skill 资源不完整：$AssetRoot"
}
New-Item -ItemType Directory -Force -Path $HomeRoot,$AppRoot | Out-Null

$node = if ($ForceNodeDownload) { $null } else { Find-Node }
if (-not $node) { $node = Install-Node }
$env:HUB_HOME = $HomeRoot
$env:HUB_HOST = '127.0.0.1'
$env:HUB_PORT = [string]$Port
$env:HUB_URL = "http://127.0.0.1:$Port"
$env:AGENT_ROOM_DATA = $HomeRoot
$env:AGENT_ROOM_NODE = $node

$existingHub = Join-Path $AppRoot 'hub.mjs'
if (Test-Path -LiteralPath $existingHub) {
  & $node $existingHub stop 2>$null | Out-Null
}

Copy-Item -Path (Join-Path $AssetRoot '*') -Destination $AppRoot -Recurse -Force
$instance = @{ node = $node; port = $Port; app = $AppRoot } | ConvertTo-Json
Set-Content -LiteralPath (Join-Path $HomeRoot 'instance.json') -Value $instance -Encoding UTF8

$hub = Join-Path $AppRoot 'hub.mjs'
& $node $hub start
if ($LASTEXITCODE -ne 0) { throw 'Agent Room 服务启动失败。' }

$ready = $false
for ($i = 0; $i -lt 20; $i++) {
  try {
    $null = Invoke-RestMethod -Uri "$env:HUB_URL/health" -TimeoutSec 2
    $ready = $true
    break
  } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $ready) { throw 'Agent Room 健康检查失败。' }

$cliStatus = @()
foreach ($name in @('codex','doubao','dsh','gemini')) {
  $known = $null
  if ($name -eq 'codex') { $known = Join-Path $env:LOCALAPPDATA 'codex-cli\node_modules\.bin\codex.cmd' }
  if ($name -eq 'doubao') { $known = Join-Path $env:LOCALAPPDATA 'doubao_cli\app\current\doubao.exe' }
  if ($name -eq 'dsh') { $known = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' }
  $found = Get-Command $name -ErrorAction SilentlyContinue
  if ($found -or ($known -and (Test-Path -LiteralPath $known))) { $cliStatus += "${name}=可用" }
  else { $cliStatus += "${name}=未安装" }
}

Say "Agent Room 已启用：$env:HUB_URL"
Say "程序目录：$AppRoot"
Say "数据目录：$HomeRoot（已有 hub.db、token、config.json 未被删除）"
Say ('Agent CLI：' + ($cliStatus -join '；'))

if (-not $NoOpen) {
  $tokenPath = Join-Path $HomeRoot 'token'
  $token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
  Start-Process -FilePath "$env:HUB_URL/?token=$token"
}
