[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$HomeRoot = (Join-Path $env:USERPROFILE '.agent-hub'),
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$HubArgs
)

$ErrorActionPreference = 'Stop'
$instancePath = Join-Path $HomeRoot 'instance.json'
$instance = $null
if (Test-Path -LiteralPath $instancePath) {
  $instance = Get-Content -LiteralPath $instancePath -Raw | ConvertFrom-Json
}
$app = if ($instance -and $instance.app) { $instance.app } else { Join-Path $HomeRoot 'app' }
$port = if ($instance -and $instance.port) { [int]$instance.port } else { 8793 }
$node = if ($instance -and $instance.node) { [string]$instance.node } else { $null }
if (-not $node -or -not (Test-Path -LiteralPath $node)) {
  $node = Join-Path $HomeRoot 'runtime\node.exe'
}
if (-not (Test-Path -LiteralPath $node)) {
  $node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
}
if (-not (Test-Path -LiteralPath $node)) {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { $node = $command.Source }
}
if (-not $node -or -not (Test-Path -LiteralPath $node)) {
  throw '未找到 Node.js；请先运行 Install-AgentRoom.ps1。'
}
$hub = Join-Path $app 'hub.mjs'
if (-not (Test-Path -LiteralPath $hub)) {
  throw 'Agent Room 尚未部署；请先运行 Install-AgentRoom.ps1。'
}
$env:HUB_HOME = $HomeRoot
$env:HUB_HOST = '127.0.0.1'
$env:HUB_PORT = [string]$port
$env:HUB_URL = "http://127.0.0.1:$port"
$env:AGENT_ROOM_DATA = $HomeRoot
& $node $hub @HubArgs
exit $LASTEXITCODE
