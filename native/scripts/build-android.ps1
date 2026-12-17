param(
    [string]$QtAndroid = 'D:\Qt\5.15.2\android',
    [string]$QtMinGW = 'D:\Qt\Tools\mingw810_64',
    [string]$Sdk = 'D:\Android\Sdk',
    [string]$Ndk = 'D:\Android\Sdk\ndk\21.4.7075529',
    [string]$Jdk = 'D:\Android\toolchain\jdk11\jdk-11.0.33.1+1',
    [string]$Gradle = 'D:\Android\toolchain\gradle\gradle-5.6.4'
)

# Native tools (qmake/make/gradle) print warnings to stderr; with Windows
# PowerShell 5 'Stop' turns those into terminating errors even on success.
$ErrorActionPreference = 'Continue'
$native = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $native
$build = Join-Path $native 'build\gui-android-build'
$sodiumLib = Join-Path $native 'build\libsodium-android\install\lib\libsodium.a'

if (-not (Test-Path $sodiumLib)) {
    Write-Host 'libsodium (arm64) missing, building with Git Bash...'
    $bash = if (Test-Path 'D:\Git\bin\bash.exe') { 'D:\Git\bin\bash.exe' } else { 'bash' }
    $nativePosix = $native -replace '\\', '/'
    & $bash -lc "cd '$nativePosix' && sh scripts/build-libsodium-android.sh"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $sodiumLib)) { throw 'libsodium Android build failed' }
}

$env:ANDROID_SDK_ROOT = $Sdk
$env:ANDROID_HOME = $Sdk
$env:ANDROID_NDK_ROOT = $Ndk
$env:JAVA_HOME = $Jdk
$env:GRADLE_HOME = $Gradle
$env:PATH = "$Gradle\bin;$Jdk\bin;$QtAndroid\bin;$QtMinGW\bin;$Sdk\platform-tools;" + $env:PATH
# The Gradle 5.6 daemon inherits the redirected log handle and keeps the file
# locked after the build; run without a daemon so the script returns cleanly.
$env:GRADLE_OPTS = '-Dorg.gradle.daemon=false'

# Qt 5.15 androiddeployqt generates a Gradle 5.6.4 wrapper build. If the wrapper
# download stalls, seed its cache with the distribution zip from the toolchain.
$gradleZip = Join-Path $Gradle 'gradle-5.6.4-bin.zip'
if (-not (Test-Path $gradleZip)) { $gradleZip = 'D:\Android\toolchain\gradle-5.6.4-bin.zip' }
$cacheDir = Join-Path $env:USERPROFILE '.gradle\wrapper\dists\gradle-5.6.4-bin\bxirm19lnfz6nurbatndyydux'
if ((Test-Path $gradleZip) -and -not (Test-Path (Join-Path $cacheDir 'gradle-5.6.4-bin.zip'))) {
    New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
    Copy-Item $gradleZip (Join-Path $cacheDir 'gradle-5.6.4-bin.zip')
    Remove-Item (Join-Path $cacheDir 'gradle-5.6.4-bin.zip.part'), (Join-Path $cacheDir 'gradle-5.6.4-bin.zip.lck') -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Force -Path $build | Out-Null
# androiddeployqt reuses the output directory; stale jars/plugins from earlier
# builds would otherwise leak old permissions (CAMERA/RECORD_AUDIO) into the
# regenerated manifest. Always package from a clean output directory.
$androidOut = Join-Path $build 'android-build'
if (Test-Path $androidOut) { Remove-Item -Recurse -Force $androidOut }
Set-Location $build

& "$QtAndroid\bin\qmake.exe" "$native\whale_android.pro" ANDROID_ABIS=arm64-v8a CONFIG+=release
if ($LASTEXITCODE -ne 0) { throw 'qmake failed' }

& "$QtMinGW\bin\mingw32-make.exe" -j4
if ($LASTEXITCODE -ne 0) { throw 'native build failed' }

$log = Join-Path $native 'build\android-apk-build.log'
& "$QtMinGW\bin\mingw32-make.exe" apk *> $log
$code = $LASTEXITCODE
if ($code -ne 0) { throw "apk build failed (exit $code), see $log" }

$apk = Join-Path $build 'android-build\WhaleLink.apk'
if (-not (Test-Path $apk)) { throw "APK not found: $apk" }

# --- Release build with a real (non-debug) signing key ---------------------
# The key and its generated password live outside the project tree, in the
# user profile, so they are never packaged into dist/ or checked into docs.
$signDir = Join-Path $env:USERPROFILE '.whalelink'
$signProps = Join-Path $signDir 'android-signing.properties'
$keystore = Join-Path $signDir 'android-release.keystore'
New-Item -ItemType Directory -Force -Path $signDir | Out-Null

if (Test-Path $signProps) {
    if (-not (Test-Path $keystore)) { throw "Signing properties exist but keystore is missing: $keystore" }
    $cfg = @{}
    Get-Content -Encoding ASCII $signProps | ForEach-Object {
        if ($_ -match '^([^=]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2] }
    }
    if (-not $cfg['WHALELINK_ANDROID_STORE_PASSWORD'] -or -not $cfg['WHALELINK_ANDROID_KEY_ALIAS']) {
        throw "Invalid signing properties: $signProps"
    }
} else {
    if (Test-Path $keystore) { throw "Keystore exists but signing properties are missing: $signProps" }
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $pass = [Convert]::ToBase64String($bytes).Replace('+','A').Replace('/','B').Replace('=','')
    $alias = 'whalelink'
    & "$Jdk\bin\keytool.exe" -genkeypair -v -keystore $keystore -storetype PKCS12 `
        -alias $alias -keyalg RSA -keysize 4096 -validity 10000 `
        -storepass $pass -keypass $pass -dname 'CN=WhaleLink, O=WhaleLink, C=CN'
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $keystore)) { throw 'Failed to generate release keystore' }
    $lines = @(
        "WHALELINK_ANDROID_KEYSTORE=$keystore",
        "WHALELINK_ANDROID_KEY_ALIAS=$alias",
        "WHALELINK_ANDROID_STORE_PASSWORD=$pass",
        "WHALELINK_ANDROID_KEY_PASSWORD=$pass"
    )
    [IO.File]::WriteAllLines($signProps, $lines, (New-Object Text.ASCIIEncoding))
    $cfg = @{}
    $lines | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2] } }
    Write-Host "Generated release keystore: $keystore"
}

$env:WHALELINK_ANDROID_KEYSTORE = $cfg['WHALELINK_ANDROID_KEYSTORE']
$env:WHALELINK_ANDROID_KEY_ALIAS = $cfg['WHALELINK_ANDROID_KEY_ALIAS']
$env:WHALELINK_ANDROID_STORE_PASSWORD = $cfg['WHALELINK_ANDROID_STORE_PASSWORD']
$env:WHALELINK_ANDROID_KEY_PASSWORD = if ($cfg['WHALELINK_ANDROID_KEY_PASSWORD']) { $cfg['WHALELINK_ANDROID_KEY_PASSWORD'] } else { $cfg['WHALELINK_ANDROID_STORE_PASSWORD'] }

# androiddeployqt regenerates build.gradle on every run, so inject the signing
# configuration (reading secrets only from the environment) each time.
$gradleFile = Join-Path $build 'android-build\build.gradle'
$gradle = [IO.File]::ReadAllText($gradleFile, [Text.Encoding]::UTF8)
if ($gradle -notmatch 'signingConfigs') {
    $inject = @'
    signingConfigs {
        release {
            storeFile file(System.getenv("WHALELINK_ANDROID_KEYSTORE"))
            storePassword System.getenv("WHALELINK_ANDROID_STORE_PASSWORD")
            keyAlias System.getenv("WHALELINK_ANDROID_KEY_ALIAS")
            keyPassword System.getenv("WHALELINK_ANDROID_KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            signingConfig signingConfigs.release
            minifyEnabled false
            debuggable false
        }
    }

'@
    $gradle = $gradle -replace '    defaultConfig \{', ($inject + '    defaultConfig {')
    [IO.File]::WriteAllText($gradleFile, $gradle, (New-Object Text.UTF8Encoding($false)))
}

$gradleLog = Join-Path $native 'build\android-release-gradle.log'
Push-Location (Join-Path $build 'android-build')
Try {
    & .\gradlew.bat --no-daemon assembleRelease *> $gradleLog
    $code = $LASTEXITCODE
} Finally {
    Pop-Location
}
if ($code -ne 0) { throw "release build failed (exit $code), see $gradleLog" }

$releaseDir = Join-Path $build 'android-build\build\outputs\apk\release'
$releaseApk = Get-ChildItem -Path $releaseDir -Filter *.apk -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $releaseApk) { throw "release APK not found under $releaseDir" }

$apksigner = Join-Path $Sdk 'build-tools\29.0.3\apksigner.bat'
& $apksigner verify --print-certs $releaseApk.FullName
if ($LASTEXITCODE -ne 0) { throw 'release APK signature verification failed' }

$dist = Join-Path $native 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$out = Join-Path $dist 'WhaleLink-android-arm64.apk'
Copy-Item $releaseApk.FullName $out -Force
Get-Item $out | Select-Object FullName, Length, LastWriteTime
