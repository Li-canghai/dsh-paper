#Requires -Version 7.0
param(
    [string]$ProfileDirectory = (Join-Path $env:USERPROFILE '.dsh/profiles/desktop'),
    [switch]$SyncOnly
)

$ErrorActionPreference = 'Stop'
$Source = Split-Path -Parent $PSScriptRoot
$ProfileRoot = [System.IO.Path]::GetFullPath($ProfileDirectory)
$Target = Join-Path $ProfileRoot 'local-plugins/dsh-paper'
$Manifest = Join-Path $ProfileRoot 'package.json'
$Resources = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources'
$Node = Join-Path $Resources 'runtime/primary-runtime/dependencies/node/bin/node.exe'
$Pnpm = @(
    (Join-Path $Resources 'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'),
    (Join-Path $Resources 'app.asar.unpacked/dsh/pnpm/bin/pnpm.mjs'),
    (Join-Path $Resources 'runtime/pnpm/bin/pnpm.mjs')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $Pnpm) { throw '找不到 DSH Desktop 内置 pnpm，未执行同步。' }
if (-not (Test-Path -LiteralPath $Node -PathType Leaf)) { throw '找不到 DSH Desktop 内置 Node，未执行同步。' }
if (-not (Test-Path -LiteralPath $Manifest -PathType Leaf)) { throw '找不到 desktop profile，未执行同步。' }

$Package = Get-Content -LiteralPath (Join-Path $Source 'package.json') -Raw | ConvertFrom-Json
$Profile = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
if ($Profile.dependencies.'dsh-paper' -ne 'link:./local-plugins/dsh-paper') {
    throw 'dsh-paper 的 desktop 注册路径与同步目标不符，未修改 profile。'
}
$Dependencies = @($Package.dependencies.PSObject.Properties.Name)
$Specifications = foreach ($Name in $Dependencies) {
    $Version = $Package.dependencies.$Name
    if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "源码依赖版本无效：$Name" }
    $Existing = $Profile.dependencies.$Name
    if ($Existing -and $Existing -ne $Version) {
        throw "profile 已声明不同版本的 $Name；请先核对其他插件的依赖，未修改 profile。"
    }
    if ($SyncOnly -and $Existing -ne $Version) {
        throw "profile 缺少 $Name；请去掉 -SyncOnly 安装依赖后同步。"
    }
    "$Name@$Version"
}

# link: packages do not install their own dependencies; resolve them from the profile root.
if (-not $SyncOnly) {
    $Stamp = [Guid]::NewGuid().ToString('N')
    Copy-Item -LiteralPath $Manifest -Destination "$Manifest.dsh-paper-$Stamp.bak"
    $Lock = Join-Path $ProfileRoot 'pnpm-lock.yaml'
    if (Test-Path -LiteralPath $Lock -PathType Leaf) {
        Copy-Item -LiteralPath $Lock -Destination "$Lock.dsh-paper-$Stamp.bak"
    }
    & $Node $Pnpm --dir $ProfileRoot add --save-exact --ignore-scripts @Specifications
    if ($LASTEXITCODE -ne 0) { throw '依赖安装失败，尚未同步源码；manifest 与 lock 的备份已保留。' }
}

robocopy $Source $Target /E /XD node_modules .git .codegraph trash tmp .tmp .vite /R:2 /W:1 /NFL /NDL /NJH
if ($LASTEXITCODE -ge 8) { throw "同步失败，退出码：$LASTEXITCODE" }
$Files = @('package.json', 'cordis.patch.yml') + @(
    Get-ChildItem -LiteralPath (Join-Path $Source 'lib'), (Join-Path $Source 'scripts') -Recurse -File |
        Where-Object { $_.Extension -in '.js', '.mjs', '.py', '.ps1', '.csl', '.xml' } |
        ForEach-Object { [System.IO.Path]::GetRelativePath($Source, $_.FullName) }
)
foreach ($File in $Files) {
    $SourceHash = (Get-FileHash -LiteralPath (Join-Path $Source $File)).Hash
    $TargetHash = (Get-FileHash -LiteralPath (Join-Path $Target $File)).Hash
    if ($SourceHash -ne $TargetHash) { throw "文件校验失败：$File" }
}
@'
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const { join } = require('node:path')
let input = ''
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', async () => {
  try {
    const requireFromPlugin = createRequire(join(JSON.parse(input), 'package.json'))
    for (const name of Object.keys(requireFromPlugin('./package.json').dependencies)) await import(pathToFileURL(requireFromPlugin.resolve(name)).href)
    console.log('部署副本依赖加载通过')
  } catch { console.error('部署副本依赖加载失败'); process.exitCode = 1 }
})
'@ | ForEach-Object {
    $Target | ConvertTo-Json -Compress | & $Node -e $_
}
if ($LASTEXITCODE -ne 0) { throw '依赖校验失败，请保留安装输出进行排查。' }
Write-Host '代码同步及依赖校验通过。刷新文献库页面；升级或删除已加载的依赖后须完全退出并重开 DSH。无需重新解析 PDF。'
