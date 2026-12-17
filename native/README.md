# WhaleLink C++ 客户端（Windows EXE / Android APK）

同一套 Qt 5.15.2 QML + C++17 源码，构建 Windows 桌面客户端和 Android arm64 客户端。客户端使用 **WhaleLink v3 匿名安全房间协议**，经 v3 Hub（`/room`）与 Node/浏览器 v3 客户端互通；不再使用旧 v2 Noise/DHT/`/relay` 协议，两者不互通。

## 当前状态

已完成并验证：

- **Windows EXE**：`build/gui-windows/WhaleLink.exe`。可用参数直连 Hub 建房/加入；已通过 GUI 走真实界面创建 v3 房间并展示一次性管理员密钥（截图 `../docs/images/v3-client-join.png`、`../docs/images/v3-client-room2.png`），以及聊天背景水印的同意遮罩、会话 ID 与 IP|MAC 图案（截图 `../docs/images/v3-watermark-consent.png`、`../docs/images/v3-watermark-session.png`、`../docs/images/v3-watermark-room.png`）。
- **Android APK**：`dist/WhaleLink-android-arm64.apk`（arm64-v8a，minSdk 23，release 签名，仅声明 INTERNET + ACCESS_NETWORK_STATE 权限）。编译、打包、`apksigner` 校验通过；**未在真机/模拟器上启动验证**。
- **分发包**：
  - Windows：`dist/WhaleLink-windows-x64.zip`（解压后运行 `WhaleLink.exe`，无需装 Qt）
  - Android：`dist/WhaleLink-android-arm64.apk`
- **Node ↔ C++ 互通**：
  - `scripts/v3-crypto-interop.mjs`：混合握手（C++ 发起/应答双向）、Double Ratchet 双向及乱序消息、AAD 篡改拒绝、profile 篡改拒绝、文件分块密钥一致，PASS。
  - `scripts/v3-cpp-interop.mjs`：创建/加入密钥、双向聊天、管理员洋葱开关（本地与 Hub 拒绝）、Node↔C++ 双向加密文件、接收方 IP/MAC 水印、密钥 2 清史自动删除托管文件且保留已移动文件、C++ 经 Mock SOCKS5 加入并认领管理员，PASS。
- **JS 测试**：`node --test test/*.test.js` 29/29 通过，含 v3 文件水印、聊天水印与洋葱专项测试。

## v3 功能

- **匿名临时身份**：每次入房生成一次性 `sid` 与临时 X25519 / ML-KEM-768 密钥，不持久化用户 ID、不保存 v3 聊天记录。房间口令经 scrypt（N=32768, r=8, p=1）派生房间认证密钥，并校验成员 profile。
- **端到端加密**：X25519 + ML-KEM-768 混合握手 → Double Ratchet（DH + 对称棘轮）；聊天、历史、文件控制消息和文件块均用 AES-256-GCM，AAD 绑定发送者/接收者/epoch/kind/id 等字段。Hub 只转发密文。
- **管理员密钥**：创建者自动成为管理员并一次性获得 `WLA1_…`（密钥 1，可认领管理员）与 `WLA2_…`（密钥 2，可强制清史），只显示一次，Hub 仅保存哈希。成员可用密钥 1 认领管理员。
- **清史**：1/3 成员投票（向上取整）或管理员密钥 2 提升 epoch，所有在线端丢历史并重握手；新成员拿不到旧历史。管理员可用「向成员发历史」重发本机历史文字（不含文件）。
- **离房清理**：普通成员离房/断线即清历史并删除托管目录中仍关联的文件；管理员默认保留本机历史（可关），离房后仅在内存中保留，重新加入并用密钥 1 验证且 epoch 未变才恢复。被删除的只有仍在下载托管目录且大小/SHA-256 匹配的文件；已经移出、改名或修改的文件不追踪、不删除。
- **加入密钥与 IP 封禁**：创建时可要求加入密钥；管理员可生成/轮换/开关。管理员可开启 IP 封禁并按 IP/CIDR 封禁、解禁；开启后现有匹配连接会被断开。经 Tor/洋葱时 Hub 看到的是代理/回环地址，IP 封禁无法区分匿名成员。
- **洋葱聊天仅管理员可开启**：管理员在「管理」中勾选「仅允许通过洋葱网络聊天」后，Hub 会拒绝未标记为洋葱的成员经 `e2e` 发送（错误 `onion-required`），但允许其接收；非管理员无法关闭/开启。客户端填了 SOCKS5 代理或连接 `.onion` Hub 时自报 `onion=true`。**Hub 只能信任自报标记，无法验证流量真的经过 Tor**。
- **加密文件互传**：单接收者、显式接受、单文件 ≤512 MiB、64 KiB 分块、每文件随机 256-bit 密钥经端到端会话下发、AES-256-GCM、累计 ACK、接收方写 `.part` 并校验大小与 SHA-256 后重命名落盘；重名不覆盖。不支持离线、断点续传、多文件打包或广播。C++ 直接读取用户选择的本地文件发送（不经过暂存目录）；源文件发送后不删除。
- **接收文件水印**：接收方在校验通过、最终落盘前给文件尾部追加明文 trailer：
  `-----WHALELINK-WATERMARK-----` + `{v,ip,mac,fileId,receivedAt}` + `-----END-WHALELINK-WATERMARK-----`。`ip`/`mac` 取自接收机本机网卡（可用 `WHALELINK_WATERMARK_IP` / `WHALELINK_WATERMARK_MAC` 覆盖，主要供测试）。水印是溯源标记，不是 DRM；接收方可手动去掉，且修改文件内容后文件会不再被视为托管副本。
- **聊天背景水印（管理员设置）**：管理员在「管理」中的「聊天水印（全房间）」选择 `关闭 / 会话 ID / 本机 IP | MAC`（默认关闭），模式经 Hub `set-chat-watermark` 广播并持久化。`会话 ID` 用本次入房的随机 `sid` 自动生成；`本机 IP | MAC` 在每台客户端先显示同意遮罩，同意前聊天区与输入框保持遮挡，可直接离开房间；点击同意后 C++ 才在本机读取网卡 IP/MAC 并显示水印。缺失项为 `?`，水印值不发送给 Hub、不写日志。聊天区直接绘制共享的 320×320 静态 Canvas 瓦片（星场、深海等高线、纸纤维、20×21 方向点阵；点阵编码会话 ID 或 IP|MAC 并带 CRC16），按 320px 平铺，不随消息变化；Qt 与 Web 共用同一套 `public/chat-pattern.js` 编码/绘制逻辑。
- **SOCKS5 / Tor**：`--proxy socks5://127.0.0.1:9050` 或界面填写代理；Qt 的 `QWebSocket` 通过 `QNetworkProxy::Socks5Proxy` 走代理。客户端不内置 Tor，需自行运行 Tor/本地 SOCKS5。

## 安全加固与限制

- **wss**：远程 Hub 建议使用 `wss://`；TLS 证书按系统/OpenSSL 信任链校验。当前 C++ 客户端未提供证书 pin 选项（v2 的 `?pin=` 仅属于已移除的 `/relay` 模式）。
- **Android 清单收紧**：`usesCleartextTraffic=false`、`allowBackup=false`、`fullBackupContent=false`，只保留 `INTERNET` 与 `ACCESS_NETWORK_STATE`；release 构建 `debuggable=false`。
- **配置与下载位置**：设置存于 `QSettings` INI（可用 `WHALELINK_CONFIG_DIR` 覆盖配置目录）；房间口令只保存在内存。Windows 下载目录为系统下载目录下 `WhaleLink`，Android 为应用私有目录（`AppDataLocation/WhaleLink`），不需要存储权限。C++ 不再持久化 v2 `seed`；旧版 settings 中的 `seed`/`seed_protected` 不会被新版本使用，可手动清理。
- **无 DHT 直连**：C++ 只通过 v3 Hub WebSocket 连接，Hub 是中心协调者并可见成员 IP/时序/流量元数据；匿名仅指每会话一次性身份 + 无持久 ID。
- **洋葱开关是策略不是证明**：Hub 信任客户端自报 `onion`，不能阻止修改版客户端绕过；真实匿名需所有成员实际经 Tor 且使用洋葱服务。
- **水印可去除/伪造**：文件水印未加密、无签名，是可见溯源标记；不能防止截图、格式转换或恶意修改，也不应作为唯一取证依据。聊天背景水印是屏幕上的静态点阵，不是防截屏 DRM；截图/共享屏幕会包含水印，也可能被图像处理或修改版客户端干扰；网络水印的 IP/MAC 仅在用户明确同意后本地读取，缺失项显示 `?`。
- **仅记录内/托管目录内文件可删**：清史删除只对诚实客户端生效；已移到托管目录外、改名、修改、离线或被修改版客户端保存的文件无法强制删除。
- **其他**：Android 未真机/模拟器验证；未用真实 Tor 进程实测，只用 Mock SOCKS5 回归；C++ 手动重发历史只含文字不含文件。

## 界面与启动参数

`WhaleLink.exe` 支持：

```text
--nick <昵称> --room <房间名> --pass <口令>
--hub <ws://host:port/room>        （--relay 为别名）
--proxy <socks5://127.0.0.1:9050>
--join-key <WLJ_...>
--create [--require-joinkey]       （启动后自动创建房间）
--join                             （启动后自动加入房间）
--screenshot <path> --quit-ms <ms> （GUI 冒烟测试）
```

界面提供：创建安全房间、加入安全房间、成员列表/接收人选择、聊天、聊天背景水印（管理员选择模式；成员端网络水印需先明确同意）、加密文件发送与接受/拒绝、下载打开、管理员密钥展示与认领、密钥 2 清史、投票、加入密钥、IP 封禁、管理员历史保留开关、洋葱聊天开关、SOCKS5 代理设置。删除/清史、认领等敏感操作会要求确认或仅管理员可见。

## 源码结构

```
native/
  whale_desktop.pro / whale_android.pro   qmake 工程（Qt 5.15.2）
  whale_v3_node_cli.pro / whale_v3_interop.pro  纯 CLI 互操作/测试工程
  src/
    main.cpp              入口、命令行与 QML 加载
    v3_crypto.{hpp,cpp}   房间密钥、管理员/加入密钥、X25519+ML-KEM-768 握手、Double Ratchet、AES-GCM 与文件分块密钥
    v3_node.{hpp,cpp}     v3 节点：Hub WebSocket、成员/握手、聊天/历史、管理员操作、文件互传、水印、托管文件清理
    whale_controller.{hpp,cpp}  QML 控制器与设置/下载目录
    v2_crypto.{hpp,cpp}   AES-GCM/scrypt 等基础加密辅助（v3 仍复用 AES-GCM 与 scrypt）
    whale_node.{hpp,cpp}  旧 v2 节点源码（保留参考，不再编译进客户端）
  third_party/
    mlkem768/             PQClean ML-KEM-768 clean C 实现（随机源接 libsodium）
    libsodium/            libsodium 1.0.20 源码（Git 子模块；MinGW XGETBV 补丁见 patches/）
    openssl/              Windows TLS 运行库（分发时放入 libssl/libcrypto；不提交 DLL）
  qml/                    Main.qml、WhaleField.qml、WhaleButton.qml（qrc 内嵌）
  android/
    AndroidManifest.xml   收紧后的清单
    src/org/whalelink/SecretStore.java  Android Keystore AES-GCM 封装（旧 v2 种子保护，仍随包）
  tests/
    generate-v2-vectors.mjs / test_v2_crypto.cpp / interop_cli.cpp  旧 v2 测试
    mlkem_interop.cpp / v3_interop_cli.cpp  v3 密码学与 ML-KEM 互操作
    v3_node_cli.cpp       无 GUI 的 v3 节点 stdin/stdout 命令行（端到端测试用）
  scripts/
    build-libsodium.sh        Windows x64 静态 libsodium（Git Bash；自动应用补丁）
    build-libsodium-android.sh Android arm64 静态 libsodium（Git Bash）
    build-windows.ps1     Windows 构建 + Qt/OpenSSL 部署 + zip 打包
    build-android.ps1     Android 构建 + release 签名 + APK 复制
    js-peer-smoke.mjs     旧 v2 GUI 冒烟（仅参考）
  patches/
    libsodium-mingw-xgetbv.patch  MinGW GCC 的 XGETBV 内联汇编兼容补丁
  build/
    gui-windows/          Windows 运行目录（EXE + Qt DLL/插件）
    gui-android-build/    Android 构建目录
  dist/                   分发产物
```

## 重新构建

先克隆并拉取 libsodium 子模块：

```powershell
git clone --recurse-submodules https://github.com/meowohmeow114/whalelink.git
# 已克隆但缺子模块时：
git submodule update --init --recursive
```

Windows（PowerShell 执行策略可能禁止直接跑脚本，用 Bypass 调用）：

```powershell
# 首次需要静态 libsodium（Git Bash；也可先设置 WHALELINK_MINGW_BIN）
sh native/scripts/build-libsodium.sh
powershell -ExecutionPolicy Bypass -File native\scripts\build-windows.ps1
```

`wss://` 需要把 OpenSSL 1.1.x 的 `libssl-1_1-x64.dll` 与 `libcrypto-1_1-x64.dll` 放到 `native/third_party/openssl/`；它们不随仓库提交。只用 `ws://` 时不需要。

产物在 `native/build/gui-windows` 并打包为 `native/dist/WhaleLink-windows-x64.zip`。

Android：

```powershell
powershell -ExecutionPolicy Bypass -File native\scripts\build-android.ps1
```

Android 构建使用 Qt 5.15.2 android kit、NDK r21（`D:\Android\Sdk\ndk\21.4.7075529`）、JDK 11 与 Gradle 5.6.4；首次构建若缺少 arm64 libsodium 会自动用 Git Bash 构建。release 签名脚本首次运行会在 `%USERPROFILE%\.whalelink\` 生成 `android-release.keystore` 和 `android-signing.properties`（项目目录之外，不会打进 APK/zip）。最后用 `apksigner verify` 校验。

CLI/密码学测试工程（在同一机器上）：

```powershell
# v3 密码学 CLI
qmake native\whale_v3_interop.pro && mingw32-make -j4
# v3 节点 CLI（测试用）
qmake native\whale_v3_node_cli.pro && mingw32-make -j4
```

构建与运行前把 `D:\Qt\5.15.2\mingw81_64\bin` 与 `D:\Qt\Tools\mingw810_64\bin` 放进 PATH（否则可能加载不到 Qt5Core/MinGW 运行库）。仓库根目录脚本会用绝对 Node 路径与 Qt 路径自动完成这些步骤。

## 测试与互通证据

- `node scripts/v3-crypto-interop.mjs`：`RESULT: PASS v3 crypto interop (hybrid handshake both directions, double ratchet, AAD binding, file chunk key)`。
- `node scripts/v3-cpp-interop.mjs`：`PASS {"ok":true,...,"cppWatermark":{...},"nodeWatermark":{...},"afterWipe":{"cppManagedDeleted":true,"cppMovedPreserved":true,"nodeMovedPreserved":true}}`；覆盖 C++ 经 Mock SOCKS5 加入与认领管理员。
- JS 套件 29/29：`node --test test/*.test.js`。
- Web 聊天水印浏览器冒烟：`node scripts/v3-browser-chat-watermark-smoke.mjs` 通过（真实 headless Edge，1440×900）；会话 ID 自动显示、网络水印同意前遮罩、同意后显示 IP|MAC 并恢复输入、关闭清理，截图 `docs/images/v3-browser-watermark-{session,consent,network}.png`。
- GUI：`docs/images/v3-client-room2.png` 为重建后创建安全房间、显示一次性密钥、状态已清空的界面；`docs/images/v3-client-join.png` 为加入页面；`docs/images/v3-watermark-consent.png`、`v3-watermark-session.png`、`v3-watermark-room.png` 为聊天背景水印界面。
- Android：release APK 构建 + `apksigner verify` 通过；**没有在 Android 设备/模拟器上实际启动验证**。
