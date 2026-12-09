param(
  [string]$Destination = (Join-Path $env:USERPROFILE 'Desktop\agent-room-skill.zip')
)

$ErrorActionPreference = 'Stop'
$skillRoot = Split-Path -Parent $PSScriptRoot
$staging = Join-Path ([IO.Path]::GetTempPath()) ('agent-room-export-' + [guid]::NewGuid().ToString('N'))
$packageRoot = Join-Path $staging 'agent-room'
try {
  $scriptsOut = Join-Path $packageRoot 'scripts'
  $assetsOut = Join-Path $packageRoot 'assets\agent-hub'
  New-Item -ItemType Directory -Force -Path $scriptsOut,$assetsOut | Out-Null

  Copy-Item -LiteralPath (Join-Path $skillRoot 'SKILL.md') -Destination $packageRoot -Force
  Copy-Item -LiteralPath (Join-Path $skillRoot '一键安装并启动.cmd') -Destination $packageRoot -Force
  Copy-Item -Path (Join-Path $skillRoot 'scripts\*.ps1') -Destination $scriptsOut -Force

  $moduleFiles = @(
    'hub-daemon.mjs',
    'hub.mjs',
    'hub-mcp.mjs',
    'antigravity-adapter.mjs',
    'ui.html',
    'projects.html',
    'open-office-room.cmd',
    'hub.cmd',
    'dsh-headless.patch.yml',
    'README.md'
  )
  foreach ($name in $moduleFiles) {
    Copy-Item -LiteralPath (Join-Path $skillRoot "assets\agent-hub\$name") -Destination $assetsOut -Force
  }

  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Force }
  Compress-Archive -LiteralPath $packageRoot -DestinationPath $Destination -CompressionLevel Optimal
  [Console]::WriteLine("已导出 Agent Room Skill：$Destination")
} finally {
  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}
