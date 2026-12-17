# WhaleLink 项目结构文档

> 本文是源码地图和开发手册：告诉你要找的功能在哪里、模块如何配合、怎么构建与测试。设计理念与安全模型见 [项目设计文档](PROJECT_DESIGN.md)。

## 1. 仓库总览

```text
whalelink/
├─ src/                    Node 守护进程、v2 P2P/中继、v3 Hub/客户端
│  ├─ index.js             本地守护进程命令行入口
│  ├─ server.js            静态页面、HTTP API、本地 WebSocket 桥
│  ├─ room.js              v2 RoomNode：DHT/Noise/聊天 gossip/文件/中继
│  ├─ relay.js             v2 盲中继 + 挂载 v3 /room
│  ├─ relay-cli.js         中继/Hub 命令行入口
│  └─ v3/
│     ├─ crypto.js         密钥派生、混合握手、Double Ratchet、AEAD 等
│     ├─ client.js         v3 客户端状态机、聊天、管理、文件、历史
│     ├─ hub.js            v3 Hub：房间/成员/epoch/投票/封禁/转发
│     ├─ files.js          文件名清洗、路径边界、SHA-256、托管文件校验
│     ├─ watermark.js      v3 文件水印嵌入/提取
│     └─ socks.js          无认证 SOCKS5 CONNECT 代理（Tor）
├─ public/                 浏览器前端
│  ├─ index.html           页面结构（v2 + v3 面板 + 管理对话框）
│  ├─ style.css            深色主题和响应式布局
│  ├─ chat-pattern.js      320×320 聊天水印瓦片与点阵编码
│  └─ app.js               WS 重连、上传/下载、状态渲染、水印同意遮罩
├─ test/                   node:test 单元/集成/端到端测试（12 个文件）
├─ scripts/                浏览器/原生互操作/公网 DHT 冒烟脚本
├─ native/                 Qt 5.15 QML + C++17 原生客户端
│  ├─ src/                 主程序、v3 节点/密码学、v2 兼容密码学、控制器
│  ├─ qml/                 Main.qml、WhaleButton.qml、WhaleField.qml
│  ├─ android/             Manifest 与 Android SecretStore（保留的兼容源码）
│  ├─ tests/               密码学测试向量、interop CLI、v3 headless CLI
│  ├─ scripts/             Windows/Android 构建脚本、JS 对端冒烟
│  ├─ third_party/         libsodium、PQClean ML-KEM-768、OpenSSL 等
│  ├─ *.pro                桌面/Android/测试工程（共 6 个）
│  └─ README.md            原生客户端构建、使用与限制
├─ scanner/                Qt 5 Widgets 水印扫描器
│  ├─ src/                 main、mainwindow、imagecanvas、watermarkdecoder
│  ├─ tests/               test-scanner.mjs 与 fixtures（12 个夹具）
│  ├─ resources/           应用图标
│  ├─ WatermarkScanner.pro
│  └─ README.md
├─ docs/                   项目设计、结构文档和精选截图
├─ start-whalelink.cmd     Windows 本地启动脚本
├─ package.json            Node 依赖与脚本
├─ pnpm-lock.yaml          依赖锁文件
├─ WhaleLink_架构与流程.*   根目录架构图（与 docs/images 同步保留）
└─ README.md               用户入口文档
```

**不提交到 Git 的目录**：`node_modules/`、`data/`、`downloads/`、`native/build/`、`native/dist/`、`scanner/build/`、`scanner/dist/`、`.v3data/`、`*.log`、临时/测试配置目录。源码、测试夹具、文档和精选截图提交；可执行分发包通过 Release 或本地构建产生。

## 2. Node 后端

### 2.1 `src/index.js`

解析命令行参数（`--port/-p`、`--host`、`--data`、`--downloads`、`--bootstrap`、`--relay`、`--help`），合并环境变量（`WHALELINK_PORT/HOST/DATA/DOWNLOADS/BOOTSTRAP/RELAY`），调用 `startWhaleLinkServer` 启动本地守护进程。

### 2.2 `src/server.js`

本地守护进程，负责浏览器与节点之间的一切桥接：

- 静态资源：`index.html`、`app.js`、`style.css`、`chat-pattern.js` 等，注入会话 token。
- 本地 API（除静态资源外均校验 Host/Origin/token，具体实现见源码）：
  - `GET /api/status`：当前房间/节点状态。
  - `POST /api/upload`：v2 文件上传（落本地数据目录暂存）。
  - `POST /api/v3/upload`：v3 加密文件上传到本机暂存目录，返回上传 ID。
  - `GET /api/v3/download`：下载已接收/托管的 v3 文件（带本地 token）。
  - `POST /api/v3/chat-watermark`：仅回环可用，需要本地 token 与明确的同意请求头；同意后返回本机 `{ip, mac, label}`，不写日志、不转发 Hub。
- WebSocket 桥：把浏览器 op 映射到 `RoomNode`（v2）或 `V3Client`（v3）；把节点事件映射回 UI 消息（聊天、成员、房间配置、投票、文件事件、历史事件、错误等）。
- 上传/下载临时目录管理：v2 上传暂存；v3 文件暂存与下载访问检查；退出时清理未发送上传。

### 2.3 `src/room.js`（v2）

`RoomNode` 是 v2 的核心：

- 密钥派生/房间 topic；
- Hyperswarm DHT 加入与直连；
- Noise SecretStream 连接认证与帧编解码（4 字节长度 + 1 字节类型 + 载荷）；
- 聊天广播、AES-256-GCM 应用层加解密、接收去重与 gossip；
- 文件 offer/accept/reject、256 KiB 分块发送接收、`.incoming` 临时文件、SHA-256 校验与唯一命名；
- WebSocket 盲中继通道：`hello`/`peers`/`dial`/`dial-ok`/`incoming`，与 Noise 流复用。

### 2.4 `src/relay.js` 与 `src/relay-cli.js`

同一个 HTTP/WebSocket 服务同时提供：

- `/relay`：v2 盲中继（按 topic 分组配对，转发 Noise 密文；限流、Origin 白名单、可选 TLS）。
- `/room`：v3 房间 Hub（除非 `--no-v3`）。

命令行：`--port/-p`、`--host`、`--cert`/`--key`（TLS）、`--allow-origin`、`--data`（v3 持久化目录，保存房间密钥哈希/封禁列表/epoch 等）、`--no-v3`。环境变量见 `relay-cli.js`。

### 2.5 `src/v3/` 模块

| 文件 | 核心职责 | 关键接口/数据 |
| --- | --- | --- |
| `crypto.js` | 房间密钥派生、管理员/加入密钥、X25519 + ML-KEM-768、混合握手认证、Double Ratchet、AES-256-GCM、AAD/文件块密钥 | `deriveV3RoomKeys`、`generateAdminKey`、`generateJoinKey`、`hashSecret`、`createInitiatorSession`、`acceptInitiatorSession`、`DoubleRatchet`、`buildMessageAad`、`fileChunkAad`、`fileChunkKey` |
| `client.js` | 浏览器/Node 的 v3 状态机 | `V3Client`：`create/join/leave/close`、`sendChat`、`sendHistoryTo`、`offerFile/acceptFile/rejectFile/cancelFile`、`claimAdmin/deleteWithKey2/voteWipe`、加入密钥/封禁/保留历史/洋葱开关、`restoreAdminHistory` |
| `hub.js` | 房间协调与密文转发 | `createRoomHub`：`create/join/e2e/leave/admin-claim/admin-key2/vote-wipe/set-admin-keep/set-join-key/set-ip-ban-enabled/ban-ip/unban-ip/ban-member/list-ip-bans/set-onion-only`；状态持久化 `v3-rooms.json` |
| `files.js` | 文件辅助 | 文件名清洗、路径边界判断、SHA-256、受管文件校验/删除 |
| `watermark.js` | 接收文件水印 | `getLocalWatermarkInfo`、`createWatermarkMeta`、`applyWatermark`、`embedWatermark`、`extractWatermark`；PNG/JPEG/ZIP/PDF/trailer |
| `socks.js` | 无认证 SOCKS5 CONNECT | 供 WebSocket 客户端访问 `.onion` 地址 |

**v3 客户端关键状态**（概念模型）：

```text
room        { tag, epoch, joinKeyRequired, adminKeepHistory, ipBanEnabled, onionOnly, ... }
self        { sid, nick, isAdmin, onion }
members     sid → { sid, nick, x25519, mlkem, auth, isAdmin, onion, profile }
sessions    sid → { ratchet, pendingMessages, ... }
history     当前 epoch 的聊天/文件卡片（最多 500 条）
transfers   fileId → { direction, status, chunk 进度, fileKey, stagingPath, ... }
managedDownloads  fileId → { path, size, sha256, ... }（磁盘水印后版本）
```

**v3 服务端关键状态**：

```text
room = {
  tag, master? (不保存),
  adminSalt1/2 + adminKey1Hash/2Hash,
  joinKey { required, salt, hash } | null,
  members (内存), votes, epoch,
  adminKeepHistory, ipBanEnabled, onionOnly,
  ipBans [IPv4/IPv6/CIDR...]
}
```

Hub 只持久化房间配置/密钥哈希/IP 封禁列表/epoch，不持久化成员与聊天。

## 3. 浏览器前端 `public/`

- **`index.html`**：v2 的昵称/房间/口令/中继面板 + v3「安全房间」面板（创建/加入/密钥/成员/管理工具/聊天区/文件区）；以及聊天水印遮罩层、同意按钮、文件选择器。
- **`app.js`**：
  - 与本地守护进程的 WebSocket 通信、重连和状态渲染；
  - 房间创建/加入、一次性密钥展示/隐藏、管理员工具（投票、保留开关、加入密钥、IP 封禁、洋葱开关、聊天水印模式）；
  - 文件选择、发送、接受/拒绝/取消、进度和下载；
  - 聊天背景水印：按 `room.chatWatermarkMode` 显示会话 ID 或弹出网络水印同意遮罩；通过本地 API 获取本机 IP/MAC；切换/离房/断线取消旧请求；
  - 不把 v3 聊天/密钥写入 `localStorage`。
- **`chat-pattern.js`**：与 Qt 共用的聊天水印编码/瓦片绘制。对外概念上提供把 `session` 或 `network` 值编码成 20×21 点阵、生成 320×320 静态瓦片并交给 Canvas 绘制的能力；具体导出名以源码为准。
- **`style.css`**：深色主题、两栏布局、聊天气泡、文件卡片、水印点阵层、遮罩层和响应式规则。

## 4. 原生客户端 `native/`

### 4.1 源码分工

| 文件 | 作用 |
| --- | --- |
| `src/main.cpp` | Qt GUI 入口；解析 `--nick --room --pass --hub/--relay --proxy --join-key --create --require-joinkey --join --screenshot --quit-ms`；注入 `controller` 到 QML |
| `src/v3_crypto.hpp/.cpp` | 与 JS 对齐的 v3 密码学：房间密钥、管理员/加入密钥哈希、X25519/ML-KEM-768 档案、混合握手、Double Ratchet、AAD/文件块 KDF |
| `src/v3_node.hpp/.cpp` | `V3Node`：QtWebSocket 连 Hub、SOCKS5 代理、房间/成员/会话、聊天、管理操作、文件传输、水印、清理与管理员保留 |
| `src/whale_controller.hpp/.cpp` | `WhaleController`：QML 可绑定的属性/信号/方法；设置持久化只保存非敏感项 |
| `src/v2_crypto.hpp/.cpp` | 保留的 libsodium 基础封装（AES-GCM 等；旧 v2 C++ 节点不再参与构建） |
| `src/whale_node.hpp/.cpp` | 历史 v2 节点源码，保留在仓库作为旧协议参考，未加入当前 `.pro` |
| `qml/Main.qml` | 加入/创建页、房间页、成员条、聊天列表、文件卡片、管理员面板、确认/密钥/文件对话框、水印同意遮罩 |
| `qml/WhaleButton.qml` / `WhaleField.qml` | 通用按钮/输入框组件 |
| `tests/v3_node_cli.cpp` | headless v3 节点，stdin 读取 JSON 命令、stdout 输出 JSON 事件（用于 `scripts/v3-cpp-interop.mjs`） |
| `tests/v3_interop_cli.cpp` | 密码学互操作 CLI（用于 `scripts/v3-crypto-interop.mjs`） |
| `tests/interop_cli.cpp`、`test_v2_crypto.cpp`、`mlkem_interop.cpp` | 旧 v2/ML-KEM 测试与向量生成 |
| `scripts/build-windows.ps1` | Windows 构建 + Qt/MinGW 运行库部署 + 打包 |
| `scripts/build-android.ps1` | Android arm64 release 构建与签名校验 |
| `scripts/build-libsodium.sh` / `build-libsodium-android.sh` | 用 Git Bash 构建 Windows x64 / Android arm64 静态 libsodium；Windows 脚本会自动应用补丁 |
| `patches/libsodium-mingw-xgetbv.patch` | libsodium 1.0.20 在 MinGW GCC 下的 XGETBV 内联汇编兼容补丁 |
| `android/AndroidManifest.xml` | 权限（INTERNET、ACCESS_NETWORK_STATE）、关闭明文流量与备份等 |
| `third_party/` | 第三方依赖：`libsodium` 为 Git 子模块（1.0.20 源码，克隆需 `--recurse-submodules`）；`mlkem768` 为随仓库提交的 PQClean 源码；`openssl` 目录保留说明，Windows TLS DLL 需自备、不入库 |

### 4.2 `V3Node` 状态机（阅读代码的顺序）

1. `prepareSession()`：清理上一次房间的 transfers/history/sessions，生成 `sid`、X25519/ML-KEM 档案和房间派生密钥。
2. `createRoom()` / `joinRoom()`：校验参数，自动检测 `onion`（有 SOCKS5 代理或 Hub 域名以 `.onion` 结尾），`openSocket()`。
3. `openSocket()`：`QWebSocket` 连接 `ws(s)://.../room`；可选 `QNetworkProxy::Socks5Proxy`；发送 `create` 或 `join`。
4. `handleJoined()`：校验 self/profile，记录房间/成员/epoch；对字典序更小的 peer 用 `createInitiatorSession` 发起握手；其他 peer 等 `init`。
5. `handleE2E()`：`init` → `acceptInitiatorSession`；`msg` → 选 session，按 `from/to/epoch/kind/id/header` 解密；`seen` 去重，pending 缓存乱序握手前消息。
6. `sendChat()` → `sendEncrypted(..., "chat", ...)`：禁止仅洋葱模式下本地/未授权发送；对每个已就绪 session 棘轮加密后用 `e2e` 发给 Hub。
7. 管理操作：`claimAdmin`、`deleteWithKey2`、`voteWipe`、`setAdminKeepHistory`、`enableJoinKey/disableJoinKey`、`setOnionOnly`、`setIpBanEnabled/banIp/unbanIp/banMember/listIpBans` 直接构造 Hub op。
8. `handleHistoryWipe()`：更新 epoch、清理历史/文件/会话/pending/seen、重新发起握手；管理员保留副本在 epoch 前进时作废。
9. `offerFile()`/`handleFileOffer()`/`acceptFile()`/`startSending()`/`handleFileManifest()`/`handleFileChunk()`/`completeIncoming()`：与 JS 对齐的 offer→accept→manifest→chunk→ack 流程。
10. `applyWatermarkFile()`：校验完成后追加 trailer 水印（IP/MAC 读取顺序：`WHALELINK_WATERMARK_IP/MAC` 环境变量 → 非回环 IPv4 对应接口 → `127.0.0.1` / 全零 MAC），再原子改名并记录受管文件水印后 size/SHA。
11. `leave()`/`close()` 与析构清理：普通成员/不保留时删除聊天、文件与受管下载；管理员保留时只保留仍被历史文件卡片引用且 size/SHA 匹配的文件。

### 4.3 构建环境（本机开发配置）

- Qt 5.15.2 MinGW 8.1：`D:\Qt\5.15.2\mingw81_64`、`D:\Qt\Tools\mingw810_64`（路径可按自己环境替换）。
- 静态 libsodium：`native/build/libsodium-win/install`（Windows）与 `native/build/libsodium-android/install`（Android）；首次由 `sh native/scripts/build-libsodium.sh` / `sh native/scripts/build-libsodium-android.sh` 构建（Git Bash，可用 `WHALELINK_MINGW_BIN`、`WHALELINK_NDK` 覆盖工具目录）。
- 桌面 qmake 工程：`native/whale_desktop.pro`（`QT += core gui qml quick websockets network`；含 v3_crypto/v3_node/ML-KEM C 源）。
- Android 工程：`native/whale_android.pro`（arm64-v8a，minSdk 23）。
- 测试 CLI 工程：`native/whale_v3_node_cli.pro`、`native/whale_v3_interop.pro`。

```powershell
# 桌面（在构建目录执行 qmake 时，PATH 同时置前 Qt 与 MinGW）
$env:PATH = 'D:\Qt\5.15.2\mingw81_64\bin;D:\Qt\Tools\mingw810_64\bin;' + $env:PATH
New-Item -ItemType Directory -Force D:\d2\whalelink\native\build\gui-win-build | Out-Null
Set-Location D:\d2\whalelink\native\build\gui-win-build
qmake ..\..\whale_desktop.pro CONFIG+=release
mingw32-make -j4
```

`native/scripts/build-windows.ps1` 与 `native/scripts/build-android.ps1` 封装了完整构建、运行库复制和校验；Android 构建还需要 Qt for Android/JDK/Android SDK/NDK 与签名配置。构建产物位于 `native/build/gui-windows/`，分发包在 `native/dist/`（不提交到 Git）。

## 5. 水印扫描器 `scanner/`

- `src/watermarkdecoder.hpp/.cpp`：点阵/文件水印解码核心。
  - 点阵：亮度/颜色高通、自相关尺度估计、候选尺度与网格相位搜索、20×21 采样、CRC16-CCITT 校验。
  - 文件：PNG `tEXt`、JPEG COM、ZIP 注释、PDF 注释、通用 trailer 解析。
  - 结果结构包含 `found`、`mode`、`ip`、`mac`、`sessionId`、`scale`、`confidence`、采样偏移/瓦片位置、`file.format` 等。
- `src/imagecanvas.hpp/.cpp`：原图缩放预览、点阵采样网格与图例绘制。
- `src/mainwindow.hpp/.cpp`：主窗口；选择/粘贴/拖放文件；结果卡片/复制按钮；识别详情；`--scan/--show-grid/--screenshot` 等交互。
- `src/main.cpp`：QApplication、命令行解析、无界面 `--report` JSON 输出。
- `tests/test-scanner.mjs`：Node 脚本，用 `spawnSync` 调 EXE 并解析报告；夹具在 `tests/fixtures/`（聊天截图/缩放/JPEG、文件水印五类、负例）。
- `WatermarkScanner.pro`：Widgets 工程；依赖 Qt5Core/Gui/Widgets/Concurrent。

构建见 [`scanner/README.md`](../scanner/README.md)；本机 Qt 的 `windeployqt` 误判插件，分发目录采用手工复制 Qt DLL/插件的方式。

## 6. 测试与脚本

### 6.1 根目录测试

```powershell
node --test test/*.test.js
```

覆盖点：

| 文件 | 关注点 |
| --- | --- |
| `unit.test.js` | v2 scrypt/域分离/AES-GCM/AAD、房间名、文件名、帧编码等 |
| `integration.test.js` | 本地 DHT testnet 下 RoomNode 发现/聊天 gossip/文件/错误口令；无 DHT 时 WebSocket 中继聊天与文件 |
| `server.test.js` | 两个守护进程 + WS 客户端；上传、聊天、文件、清理、token/Origin |
| `security.test.js` | 中继 Origin 白名单、每 IP 连接上限、限速 |
| `v3.test.js` | 混合握手、密钥、加密聊天、投票/密钥 2 清史、加入密钥、IP 封禁/解禁、Hub 重启持久化 |
| `v3-server.test.js` | WS + 守护进程 + Hub；创建/加入/聊天/管理员/清史/加入密钥/离房清理/管理员历史保留与恢复 |
| `v3-files.test.js` | v3 文件端到端、清史删除托管文件、移出目录保留、管理员保留后恢复 |
| `v3-server-files.test.js` | WS + 守护进程文件互传、下载、清史删除、移走保留、水印 |
| `v3-tor.test.js` | Mock SOCKS5 下聊天 |
| `v3-onion.test.js` | 管理员专属 onionOnly：权限、拒绝、接收、关闭恢复 |
| `v3-watermark.test.js` | trailer/PNG/JPEG/ZIP/PDF 水印嵌入/提取、重复嵌入替换 |
| `v3-chat-watermark.test.js` | 点阵图案编码/CRC/IPv6/缺失项；Hub 默认关闭、仅管理员设置、模式广播 |

### 6.2 互操作与浏览器冒烟脚本

| 脚本 | 依赖/说明 |
| --- | --- |
| `scripts/v3-crypto-interop.mjs` | Node ↔ C++ 密码学；需要先构建 `v3_interop_cli.exe` 并把 Qt/MinGW DLL 加入 PATH |
| `scripts/v3-cpp-interop.mjs` | Node ↔ C++ 全流程；需要先构建 `v3_node_cli.exe`；含 Mock SOCKS5 场景，会启动本地 Hub 和子进程 |
| `scripts/v3-browser-smoke.mjs` | 浏览器 v3 基础冒烟；需本地服务与 Edge 调试端口（脚本会说明） |
| `scripts/v3-browser-file-smoke.mjs` | 自动启动服务/中继/headless Edge 的 v3 文件互传冒烟 |
| `scripts/v3-browser-chat-watermark-smoke.mjs` | 自动启动服务并验证聊天背景水印会话/网络同意/关闭 |
| `scripts/native-interop.mjs`、`scripts/public-dht-smoke.mjs` | 旧 v2 原生互操作/公网 DHT 冒烟 |
| `scripts/gen-noise-vectors.mjs`、`native/tests/generate-v2-vectors.mjs` | 旧 v2 测试向量生成 |
| `scanner/tests/test-scanner.mjs` | 扫描器 EXE 回归（12 项）；需先准备 `scanner/dist/WhaleLinkWatermarkScanner/` |

脚本中的 Edge/CDP 调用、Qt/MinGW/Node 路径可能需要按本机环境调整；不要把本机私有路径当作仓库的通用默认值。

## 7. 环境变量与配置速查

| 变量 | 适用 | 作用 |
| --- | --- | --- |
| `WHALELINK_PORT`, `-p` | 本地守护进程 | 本地页面/WS 端口，默认 8787 |
| `WHALELINK_HOST` | 本地守护进程 | 监听地址，默认 127.0.0.1 |
| `WHALELINK_DATA` | 本地守护进程 | 数据/身份/上传暂存目录 |
| `WHALELINK_DOWNLOADS` | 本地守护进程 | v2 接收目录 |
| `WHALELINK_BOOTSTRAP` | v2 节点 | DHT bootstrap 列表 |
| `WHALELINK_RELAY` | v2 节点 | 中继 URL 列表 |
| `WHALELINK_RELAY_PORT/HOST/CERT/KEY` | 中继 CLI | 中继监听/TLS |
| `WHALELINK_RELAY_ORIGINS` | 中继 | 允许带 Origin 的浏览器来源 |
| `WHALELINK_SOCKS5_PROXY` | 浏览器/Node v3 | `socks5://` 或 `socks5h://` 代理 |
| `WHALELINK_WATERMARK_IP` / `WHALELINK_WATERMARK_MAC` | 文件水印（Node/C++） | 覆盖本机读取值（测试/指定出口） |
| `WHALELINK_CONFIG_DIR` | C++ 客户端 | 覆盖 QSettings INI 配置目录 |
| `WHALELINK_GUI_LOG` | C++ 客户端 | 可选调试日志文件（不要放敏感信息） |

## 8. 构建与发布产物

| 产物 | 构建位置 | 说明 |
| --- | --- | --- |
| Node 本地守护进程 | 源码直接运行 | `node src/index.js` |
| v2/v3 中继与 Hub | 源码直接运行 | `node src/relay-cli.js` |
| Windows C++ 客户端 | `native/scripts/build-windows.ps1` | `native/dist/WhaleLink-windows-x64.zip`（Qt DLL/插件已带） |
| Android C++ 客户端 | `native/scripts/build-android.ps1` | `native/dist/WhaleLink-android-arm64.apk`（release 签名、未真机验证） |
| 水印扫描器 | `scanner/WatermarkScanner.pro` + 手工部署 Qt 运行库 | `scanner/dist/WhaleLinkWatermarkScanner.zip`（约 12 MB） |
| 项目文档 | 本目录 + README | GitHub 页面直接阅读 |

本仓库不提交 `dist/` 和 `build/` 中的二进制大文件；Release 页面（若已创建）用于分发包。当前源码验证状态以 [设计文档第 9 节](PROJECT_DESIGN.md#9-验证与回归) 为准。

## 9. 开发约定与修改指南

1. **先改协议不变量再改 UI**：新增消息类型时，同时更新 `src/v3/crypto.js`/`client.js`、Hub 转发校验（如需要）、`native/src/v3_crypto.*`/`v3_node.*`，并在 `scripts/v3-crypto-interop.mjs` 或 `v3-cpp-interop.mjs` 加断言。
2. **AAD 字段顺序是不可随意改动的一部分**：`from/to/epoch/kind/id/header`、文件分块 KDF/AAD 必须与 C++ 完全一致；否则浏览器与 C++ 无法互通。
3. **文件清理要幂等且保守**：只在路径位于托管目录且大小/SHA 匹配时删除；新逻辑要同步更新 `client.js`/`native v3_node.cpp` 和文件测试。
4. **水印模式只广播模式**：不要在 Hub 消息中加入本机 IP/MAC；任何本机信息获取都要用户同意、仅回环可用、不写日志、不传 Hub。
5. **不把密钥/聊天写入磁盘日志**：v3 聊天不写 localStorage；调试日志不要打印 token、密钥、水印值或明文聊天。
6. **测试命名与分类**：单元/集成放 `test/*.test.js`，端到端互操作脚本放 `scripts/`，扫描器放 `scanner/tests/`；新增夹具时不要提交真实个人 IP/MAC（用 `WHALELINK_WATERMARK_IP/MAC` 覆盖）。
7. **代码风格**：Node ESM，4 空格/两空格沿用各文件现状；C++ 源码 UTF-8；QML 深色主题变量沿用 `Main.qml`；提交说明使用简洁的中文/英文祈使句。

## 10. 文档索引

- [项目设计文档](PROJECT_DESIGN.md)
- [根 README](../README.md)
- [原生客户端说明](../native/README.md)
- [水印扫描器说明](../scanner/README.md)
- [架构图 PNG](images/WhaleLink_架构与流程.png) / [SVG](images/WhaleLink_架构与流程.svg)
