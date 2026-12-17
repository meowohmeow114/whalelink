# 构建 WhaleLink Windows 桌面客户端（Qt 5.15.2 MinGW 8.1 + 静态 libsodium）
# 产物目录: native/build/gui-windows （整个目录可拷贝分发）
$ErrorActionPreference = 'Stop'
$native = Split-Path -Parent $PSScriptRoot
$qtBin = 'D:\Qt\5.15.2\mingw81_64\bin'
$qtDir = 'D:\Qt\5.15.2\mingw81_64'
$mingwBin = 'D:\Qt\Tools\mingw810_64\bin'
$buildDir = Join-Path $native 'build\gui-win-build'
$deployDir = Join-Path $native 'build\gui-windows'
$sodiumLib = Join-Path $native 'build\libsodium-win\install\lib\libsodium.a'
if (-not (Test-Path $sodiumLib)) {
    throw "缺少 $sodiumLib；先在 Git Bash 运行 sh native/scripts/build-libsodium.sh"
}

$env:PATH = "$qtBin;$mingwBin;" + $env:PATH
New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
Push-Location $buildDir
try {
    & "$qtBin\qmake.exe" '..\..\whale_desktop.pro' 'CONFIG+=release'
    if ($LASTEXITCODE -ne 0) { throw 'qmake.exe 失败' }
    & "$mingwBin\mingw32-make.exe" -j4
    if ($LASTEXITCODE -ne 0) { throw 'mingw32-make 失败' }
} finally {
    Pop-Location
}

if (-not (Test-Path (Join-Path $deployDir 'WhaleLink.exe'))) {
    throw "未找到 $(Join-Path $deployDir 'WhaleLink.exe')"
}

# Qt 运行库 + MinGW 运行库
Copy-Item "$qtBin\Qt5*.dll" $deployDir -Force
Copy-Item "$mingwBin\libgcc_s_seh-1.dll" $deployDir -Force
Copy-Item "$mingwBin\libstdc++-6.dll" $deployDir -Force
Copy-Item "$mingwBin\libwinpthread-1.dll" $deployDir -Force
# OpenSSL 1.1.x 运行库：Qt 5.15 的 wss:// TLS 后端运行时加载
$sslDir = Join-Path $native 'third_party\openssl'
if (Test-Path "$sslDir\libssl-1_1-x64.dll") {
    Copy-Item "$sslDir\libssl-1_1-x64.dll", "$sslDir\libcrypto-1_1-x64.dll" $deployDir -Force
} else {
    Write-Warning "缺少 $sslDir\libssl-1_1-x64.dll，wss:// 将不可用（ws:// 仍可用）"
}
# 平台插件 + 图片插件
New-Item -ItemType Directory -Force -Path "$deployDir\platforms", "$deployDir\imageformats" | Out-Null
Copy-Item "$qtDir\plugins\platforms\qwindows.dll" "$deployDir\platforms\" -Force
Copy-Item "$qtDir\plugins\imageformats\*.dll" "$deployDir\imageformats\" -Force
# QML 模块（整目录拷贝，避免漏 Qt5QmlWorkerScript 等依赖）
if (-not (Test-Path "$deployDir\qml")) {
    Copy-Item "$qtDir\qml" "$deployDir\qml" -Recurse -Force
}
Write-Host "完成: $deployDir\WhaleLink.exe"
# 分发压缩包（整个目录，解压即可运行）
$distDir = Join-Path $native 'dist'
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$zipPath = Join-Path $distDir 'WhaleLink-windows-x64.zip'
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($deployDir, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Write-Host "完成: $zipPath"
