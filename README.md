# WhaleLink

本地优先的端到端加密聊天与文件传输项目，包含 Node/浏览器客户端、Qt C++ 桌面/Android 客户端和水印扫描器。项目从 v2 的去中心化 DHT/Noise 直连起步，现已实现 v3 匿名安全房间：Hub 只转发密文，客户端完成 X25519 + ML-KEM-768 混合握手与 Double Ratchet，并提供管理员密钥、清史、加入密钥、IP 封禁、管理员专属洋葱聊天开关、加密文件互传以及接收文件和聊天背景水印。v2 与 v3 协议不互通，详见[项目设计文档](docs/PROJECT_DESIGN.md)。

## 项目文档

- [项目设计文档](docs/PROJECT_DESIGN.md)：项目思路、协议演进、v2/v3 架构、安全模型、关键取舍、限制与路线图
- [项目结构文档](docs/PROJECT_STRUCTURE.md)：源码地图、模块职责、状态机、构建测试命令与开发约定
- 架构与流程图：[PNG](docs/images/WhaleLink_架构与流程.png) / [SVG](docs/images/WhaleLink_架构与流程.svg)
- 界面示例：[浏览器 v3 聊天背景水印](docs/images/v3-browser-watermark-network.png)、[C++ 客户端房间](docs/images/v3-client-room2.png)、[水印扫描器](docs/images/v3-scanner-ui.png)
- 子项目说明：[原生客户端](native/README.md)、[水印扫描器](scanner/README.md)

## 功能

- **去中心化发现**：房间名 + 口令派生 32 字节 topic，相同 topic 的节点经 Hyperswarm DHT 自动找到彼此，并打洞直连。
- **房间聊天**：消息广播到全房间，节点间 gossip 转发并按消息 ID 去重。
- **文件互传**：浏览器上传给本地节点后，本地节点向每位在线成员发出文件请求；对方接受后按 256 KiB 分块点对点传输，SHA-256 校验完整，重名自动重命名，临时文件在 `.incoming` 中且完成后清理。
- **端到端加密**：节点之间的连接使用 Hyperswarm Noise 握手（公钥即节点身份）；房间口令经 scrypt 派生，再用 HMAC 域分离出 topic / 握手认证密钥 / 聊天内容密钥。聊天内容另加一层 **AES-256-GCM** 应用层加密（AAD 绑定消息 id、发送者 peerId、时间戳），传输层被攻破也不会暴露明文；连错口令的节点无法完成握手。
- **本地界面**：深色网页 UI，支持拖拽/多选上传、上传与传输进度、每位接收方的等待/传输中/完成/拒绝状态、消息历史（每房间最近 300 条，localStorage）与自动重连。
- **防火墙绕行**：UDP/DHT 被拦截时可配置一个自建的 WebSocket 中继（支持 `wss://`/TLS），节点经 TCP 443 等常规端口中转，中继只转发 Noise + AES-GCM 密文，无法读取内容。
- **匿名安全房间 v3（浏览器 / Node 守护进程 / Windows EXE / Android APK）**：创建者自动成为管理员，并获得一次性展示的管理员密钥 1 / 密钥 2；每次入房生成临时身份，X25519 + ML-KEM-768 混合密钥协商后进入 Double Ratchet，每条消息用 AES-256-GCM 独立密钥加密；支持 1/3 成员投票清史、密钥 2 强制清史、加入密钥、管理员 IP 封禁、普通成员离房自动清史、管理员可控历史保留、加密单文件互传、管理员专属「仅允许洋葱网络聊天」开关、接收文件自动嵌入含接收方 IP/MAC 的可见数字水印，聊天背景水印（关闭 / 随机会话 ID / 本机 IP|MAC，星海·等高线·纸纹静态点阵图案）、以及经 SOCKS5（Tor）连接 `.onion` Hub。v3 与 v2 协议不互通。

## 快速开始

要求 Node.js >= 24（v3 使用 Node 内置的 ML-KEM-768；之前的 v2 功能也请使用 Node 24 或更高版本）。

```powershell
cd D:\d2\whalelink
pnpm install            # 或 npm install
node src/index.js       # 默认 http://127.0.0.1:8787
```

Windows 也可双击 `start-whalelink.cmd`（依次查找 PATH、`ProgramFiles\nodejs`；也可用环境变量 `WHALELINK_NODE` 指定 `node.exe` 路径）。

启动后浏览器打开 `http://127.0.0.1:8787`，填昵称、房间名、口令（可选）→ 加入房间。另一个节点（同一台机器再起一个实例，或另一台联网电脑）用**相同的房间名和口令**加入后即可看到彼此，开始聊天和互发文件。

### 选项

```
node src/index.js [--port 8787] [--host 127.0.0.1] [--data <dir>] [--downloads <dir>] [--bootstrap host:port,host:port] [--relay ws://host:port/relay,wss://...]
```

| 选项 | 说明 | 默认 |
| --- | --- | --- |
| `--port`, `-p` | 本地网页/WS 端口 | `8787` |
| `--host` | 本地监听地址 | `127.0.0.1` |
| `--data` | 身份（`identity.json`）与上传临时目录 | `./data` |
| `--downloads` | 接收文件保存目录 | `./downloads` |
| `--bootstrap` | 自定义 DHT bootstrap 节点（测试网/私有 DHT） | 公网默认 |
| `--relay` | 中继服务器 URL，`ws://`/`wss://`，逗号分隔多个 | 无（仅 DHT 直连） |

对应环境变量：`WHALELINK_PORT`、`WHALELINK_HOST`、`WHALELINK_DATA`、`WHALELINK_DOWNLOADS`、`WHALELINK_BOOTSTRAP`、`WHALELINK_RELAY`。

## 使用说明

- **同一台机器多开**：第二个实例要换端口和数据目录，例如
  `node src/index.js --port 8788 --data data2 --downloads downloads2`。
- **跨机器**：两台都运行本程序并加入相同房间名/口令；DHT 发现后自动连接。若双方都在 NAT 后，Hyperswarm 会尝试打洞；UDP 被完全阻断或对称 NAT 环境下直连可能失败，此时配置中继（见下节）。
- **房间与口令**：口令是可选的；不设口令时任何知道房间名的人都能加入。房间名/口令只决定发现与握手，不提供成员审核。
- **接收文件**：收到文件请求后需要在传输列表点「接受」，文件保存到 `--downloads` 目录并显示完整路径。

## 防火墙环境与中继绕行

中继与 DHT 通道**同时尝试**：能直连时仍走 DHT 打洞，中继只在直连失败时提供备用通路。

### 1. 在可达的服务器上启动中继

```powershell
# 明文 ws（内网/测试用）
node src/relay-cli.js --port 8788 --host 0.0.0.0

# 推荐：TLS/wss，端口用 443（防火墙通常放行 TCP 443）
node src/relay-cli.js --port 443 --host 0.0.0.0 --cert cert.pem --key key.pem
```

中继源码在 `src/relay.js`，入口 `src/relay-cli.js`；`npm run relay -- --port 8788` 等价。健康检查：`GET http://<server>:<port>/health` 返回 `{ ok: true, service: "whalelink-relay", topics, peers }`。

中继也可以放到 Nginx/Caddy 等 TLS 反向代理后面（把 `/relay` 的 WebSocket 升级转发到中继的明文端口），效果相同。

中继加固：默认拒绝带浏览器 `Origin` 的 WebSocket 连接（非浏览器客户端不带 Origin，不受影响）；需要允许浏览器直连时用 `WHALELINK_RELAY_ORIGINS=https://a.example,https://b.example` 配置白名单。另有每 IP 32 连接、全局 4096、每 topic 128、15 秒 handshake 超时、无效控制消息 10 条断开、消息 400 突发/150 条每秒与 dial 60 突发/20 次每秒的限速。生产环境请优先使用 `wss://` 与受信任证书。

### 2. 节点连接中继

```powershell
node src/index.js --relay wss://your-domain.example/relay
# 多个中继（逗号分隔）：
node src/index.js --relay ws://relay1:8788/relay,wss://relay2.example/relay
```

或设置环境变量 `WHALELINK_RELAY=wss://your-domain.example/relay`。加入房间后，界面左下角会显示「中继通道: x/y 已连接」。

### 3. 其他受限网络建议

- 企业/校园网仅放行 TCP 80/443：优先用 `wss://...:443/relay`；仍有 DNS 限制时可用中继服务器的 IP 证书或内网反向代理。
- 内网自建 DHT：给所有节点传同一个 `--bootstrap <host:port,...>`，避免依赖公网 bootstrap 节点。
- 中继只转发密文，但能看到连接时间、topic 哈希与 peerId；对匿名性要求高时请自建并限制访问，或优先使用直连。
- 中继不持有房间口令，因此不能伪造 Noise 握手，也不能解密聊天（AES-256-GCM）或文件内容。

### 限制

- 单条聊天消息最多 4000 字符；昵称最多 24 字符；房间名最多 48 字符；口令最多 128 字符。
- v2：单文件上限 512 MiB（HTTP 上传与节点收发一致）；单帧上限 1 MiB，文件块 256 KiB；JS 节点每对端最多 16 个待处理 offer，全局同时最多接收 2 个文件。
- v2 聊天历史只存在浏览器 localStorage（每房间 300 条），不落盘同步；v3 聊天不写 localStorage，管理员保留历史只暂存在本地守护进程内存中。
- 中继默认限制：单 IP 32 连接、全局 4096、每 topic 128；15 秒内未 hello 断开；消息与 dial 有令牌桶限速；默认拒绝带浏览器 Origin 的 WebSocket（见 `安全与隐私`）。

## 安全与隐私

- **密钥派生**：房间口令用 `scrypt`（N=32768, r=8, p=1，盐 = SHA-256("whalelink/kdf-salt/v2\0" + 归一化房间名)）派生出 32 字节主密钥，再由 HMAC-SHA256 域分离出 `topic`、`authKey`、`chatKey`；口令不发送到网络。scrypt 让离线猜测口令的成本显著高于原先的 SHA-256。
- **双端认证**：DHT 直连与中继通道都使用 Noise 握手（Curve25519 + 认证加密），hello 中声称的 peerId 必须等于 Noise 握手得到的对端公钥；握手认证为 `HMAC-SHA256(authKey, "whalelink/2\0" + peerId + "\0" + nick)`。
- **聊天应用层加密**：每条聊天消息用 `chatKey` 做 AES-256-GCM（12 字节随机 nonce，16 字节 tag），AAD = `whalelink/2\0chat\0<id>\0<from>\0<ts>`；中转 gossip 只转发密文并保留原始 `from`/`id`/`ts`，篡改、换 id/发送者/时间戳或换房间密钥都会解密失败并被丢弃。消息按 id 去重。
- **中继盲转发**：中继只看到 topic 哈希、peerId 和连接时序，不接触口令与明文；中继与节点之间仍叠加 Noise，且聊天另有 AES-GCM。
- **传输完整性**：文件按 256 KiB 分块，经 Noise 加密传输；保存前做 SHA-256 校验，拒绝/校验失败的文件不会留在下载目录。
- **本地守护进程鉴权**：页面注入随机 256-bit 会话 token；`/api/status`、`/api/upload` 需要 `X-WhaleLink-Token`，WS 与上传可用 `?token=`；同时校验 `Host` 与同源 `Origin`，阻止恶意网页 CSRF / DNS rebinding。HTTP 上传上限 512 MiB、最多 4 个并发，本地 WS 客户端上限 32。
- **中继限流与资源上限**：每 IP 32 连接、全局 4096、每 topic 128；15 秒内未 hello 断开；无效控制消息超过 10 条断开；消息与 dial 令牌桶限速。默认拒绝带浏览器 `Origin` 的 WebSocket，白名单用 `WHALELINK_RELAY_ORIGINS` 配置。
- **文件接收限制**：v2 为 512 MiB 上限、每对端 16 个待处理 offer、全局 2 个正在接收的文件；写临时文件校验大小与 SHA-256 后才移动到下载目录，重名不覆盖。v3 单文件上限 512 MiB、64 KiB 分块、单接收者、每会话最多 16 个活动入站/8 个活动出站。
- **身份密钥**：v2 JS 版 `identity.json` 仍以明文 seed 保存，请限制数据目录权限；C++ 客户端已切到 v3，每次入房使用一次性临时身份（不再持久化 seed/peerId）；Android 清单收紧与网络权限见 `native/README.md`。
- DHT 是公开网络，房间 topic 的查询元数据对 DHT 节点可见；文件内容本身不经过 DHT，只在节点间直传。
- 当前协议版本为 `whalelink/2`：v1 节点会因 topic 派生方式与握手 proto 不同而无法互通，所有节点需升级到本版本。

## 匿名安全房间 v3（浏览器 / Node 守护进程 / C++ 客户端）

v3 是独立于 v2 的一套「房间 Hub + 端到端加密」模式，入口在页面左侧 **「安全房间 v3 · 匿名」** 面板。启动方式：

```powershell
# 1) 启动同时提供 v2 /relay 与 v3 /room 的中继/Hub（生产环境请用 wss 或洋葱服务）
node src/relay-cli.js --port 8788 --host 127.0.0.1 --data D:\whalelink-hub-data

# 2) 启动本地界面（--relay 可选，只影响 v2；v3 的 Hub 地址在界面里填写）
node src/index.js --port 8787
```

在页面填写「安全房间 v3」的房间名、房间口令与房间 Hub 地址（默认 `ws://127.0.0.1:8788/room`，经 `relay-cli.js` 启动时即此地址）：
- **创建安全房间**：创建者自动成为管理员；服务端返回 `WLA1_…`（管理员密钥 1）和 `WLA2_…`（管理员密钥 2），页面只展示一次，可复制，关闭或刷新页面后无法再次获取。任何保存了密钥 1 的成员可通过「已有管理员密钥 1？→ 成为管理员」获得管理员权限；密钥 2 可随时强制清空全房间历史。请离房前自行保存密钥；Hub 只保存哈希，无法找回明文。
- **匿名**：每次入房生成一次性会话标识与临时 X25519 / ML-KEM-768 密钥，不持久化用户 ID，不把 v3 聊天写入浏览器 localStorage；成员以昵称/代号显示，同一人下次入房即换新代号。Hub 仍能看到连接 IP、时间与流量元数据。
- **加密**：成员两两执行 X25519（经典 ECDH）+ ML-KEM-768 混合密钥协商，再运行 Double Ratchet（DH 棘轮 + 对称棘轮）；每条聊天/历史消息使用 AES-256-GCM、独立消息密钥与 AEAD AAD。房间口令经 scrypt 派生房间认证密钥并校验成员档案，避免房间外人员注入消息。Hub 只转发密文与做匿名成员/管理状态协调。房间口令请使用高熵随机串。
- **清史**：任意成员可点「投票删除全部历史」，当同意人数达到当前房间人数至少 1/3（向上取整）时，Hub 提升 epoch，所有在线设备立即丢弃本地历史并重新握手；管理员输入密钥 2 也可直接强制清史。离线设备下次上线时 Hub 会告知当前 epoch，旧 epoch 的历史不再被接受。清史同时删除仍在聊天记录/托管目录内的文件；用户已经移动到托管目录外的文件不处理。
- **加入密钥**：创建时可勾选「创建时启用加入密钥」，创建响应中的 `WLJ_…` 只显示一次；管理员可随时「生成/轮换加入密钥」并开关该要求。未携带/携带错误加入密钥的加入请求会被 Hub 拒绝。
- **IP 封禁**：管理员在「管理员工具」开启 IP 封禁后，可输入单个 IP 或 CIDR（如 `203.0.113.7`、`2001:db8::/32`）封禁；现有来自该 IP 的连接立即被断开，之后来自该 IP 的加入请求被拒绝，管理员可随时解禁。Hub 持久化封禁列表。通过 Tor 的用户不会暴露真实 IP（Hub 看到的是 Tor 出口/洋葱连接），因此 IP 封禁不能约束用 Tor 的匿名成员。
- **离房清史**：普通成员点击「离开」、关闭页面或断线后，本机该房间聊天记录立即清空，仍在该房间聊天记录/托管目录内的文件也一并删除。管理员默认保留本机历史（可用「管理员保留本机历史」开关关闭，关闭后管理员离房/断线也清空；托管目录内仍与历史关联的文件在保留期内保留）。管理员离房后历史只保留在本地守护进程内存中，重新加入并用密钥 1 验证管理员身份后才会恢复到界面；如果离房期间房间因投票或密钥 2 清史而提升了 epoch，这份保留副本会立即作废，不再恢复。新成员进入房间后拿不到此前历史；管理员可在成员列表中主动向某个成员发送管理员本机保存的历史文字记录（不含文件）。
- **文件**：v3 支持把本机文件加密后定向发给房间内某一位成员，不广播、不经 Hub 明文：文件先上传到本机守护进程的暂存目录（C++ 客户端直接选择本机文件），发送方选择接收方并发出加密文件邀请（文件名、大小、MIME、SHA-256、分块数），接收方显式接受后，文件内容按 64 KiB 分块用每文件随机密钥派生的 AES-256-GCM 密钥加密，经既有端到端会话发送并带滑动窗口/累计确认；接收方写入托管目录中的 `.part`，校验每块认证标签、总大小与 SHA-256 后才原子重命名为 `下载目录/WhaleLink-files/v3/` 中的最终文件（C++ 客户端为下载目录 `WhaleLink`），重名不覆盖。单文件上限 512 MiB，不支持离线/断点续传，取消或失败会删除未完成文件。
- **接收文件水印**：接收方在文件通过 SHA-256 校验后、最终落盘前，自动把 `{v, ip, mac, fileId, receivedAt}`（接收方本机网卡 IP 与 MAC）嵌入文件。浏览器/Node 按格式写入 PNG `tEXt`、JPEG COM、ZIP 注释、PDF 注释或通用尾部 trailer；C++ 客户端写通用尾部 trailer（`-----WHALELINK-WATERMARK-----`）。水印是明文可读的溯源标记，不是 DRM，也不加密；接收方若手动修改文件可去掉标记，压缩包/文档编辑器也可能保留或重写元数据。可用环境变量 `WHALELINK_WATERMARK_IP` / `WHALELINK_WATERMARK_MAC` 覆盖本机值（测试或指定出口用）。
- **聊天背景水印（仅管理员设置）**：管理员的「聊天水印（全房间）」提供三种模式：`关闭`、`会话 ID`、`本机 IP | MAC`（默认关闭）。设置只广播模式，不广播水印值。`会话 ID` 使用每台客户端本次入房的随机 `sid` 自动生成，无需确认；`本机 IP | MAC` 会在每台接收端弹出明确同意，同意前聊天消息与输入框保持遮挡、可直接离房，只有点击同意后才在本机读取网卡地址。浏览器通过仅回环可用的 `POST /api/v3/chat-watermark`（需本地 token 与同意头）取得本机 `IP|MAC`，C++ 直接本地读取；缺失项显示 `?`，水印值不发往 Hub、不写日志。图案由共享的 `public/chat-pattern.js` 生成 320×320 静态瓦片平铺（星场、深海等高线、纸纤维与 20×21 方向点阵；点阵编码对应值并带 CRC16），不随消息或鼠标变化；Web 与 C++ 使用同一套点阵编码与图案。水印是屏幕可见的静态标记，不是防截屏 DRM；截图、共享屏幕会包含水印，也可通过图像处理干扰。切换模式、离房或断线会立即清除并隔离旧异步结果。
- **洋葱聊天仅管理员可开启**：管理员在「管理员工具」勾选「仅允许通过洋葱网络聊天」后，Hub 会对未通过 SOCKS5 接入（`onion` 标记为 false）的成员拒绝 `e2e` 发送（错误码 `onion-required`），但允许其继续接收消息；非管理员无法开启/关闭。客户端通过 SOCKS5 代理或连接 `.onion` Hub 时自报 `onion=true`。**Hub 只能信任客户端自报的标记，不能密码学验证流量确实经过 Tor**；这属于访问策略而非强匿名保证。
- **文件删除策略**：清史（投票/密钥 2）、普通成员离房、管理员关闭保留后离房，或历史记录因 500 条上限淘汰文件卡片时，自动删除仍在聊天记录管理范围内（托管目录、且大小与 SHA-256 仍匹配）的文件；如果用户已经把文件移出该托管目录、改名或修改内容，本机不会追踪也不会删除或改动它。管理员离房且保留历史时，托管目录内仍关联的文件会随保留副本保存，重新验证管理员后恢复文件卡片（已移动/修改的文件显示为不在托管目录）。离线设备、截图或修改版客户端上的文件无法被协议强制删除。v3 与 v2 房间互不连通。

### 经 Tor / 洋葱网络连接 Hub

同一条 WebSocket 通道可以直接走 Tor 的 SOCKS5 端口（支持 `socks5://` / `socks5h://`，`socks5h` 与默认行为都会把 `.onion` 主机名交给代理解析）：

```powershell
$env:WHALELINK_SOCKS5_PROXY = "socks5h://127.0.0.1:9050"   # Tor 默认 SOCKS 端口
node src/index.js --port 8787
```

然后在界面的「房间 Hub 地址」填 `ws://<你的v3hub>.onion/room`（或 `.onion` 的 HiddenServicePort 对应端口）。Hub 侧的示例 `torrc`：

```text
HiddenServiceDir C:\tor\whalelink-hs
HiddenServicePort 8788 127.0.0.1:8788
```

启动 Hub 时建议只监听 `127.0.0.1`（由 Tor 隐藏服务转发）；所有客户端统一经 Tor 连接 `.onion` 时，Hub 看不到成员真实 IP。如果只有部分成员用 Tor，Hub 仍能看到其余成员的真实 IP，此时单靠 IP 封禁不能覆盖匿名成员。如果 Hub 作为 Tor 隐藏服务后端，Tor 转发到 `127.0.0.1:8788`，Hub 看到的来源地址都变成回环地址：此时 IP 封禁无法区分成员，请不要依赖该功能（建议关闭），改用加入密钥和管理员密钥控制访问。未安装/未运行 Tor 时该环境变量不会生效，普通 `ws://`/`wss://` 直连不受影响。浏览器/Node 守护进程用 `WHALELINK_SOCKS5_PROXY` 或界面填写 Hub 地址；C++ 客户端支持 `--proxy socks5://127.0.0.1:9050` 或在界面填写 SOCKS5 代理。C++ 的 SOCKS5 路径仅用本地 Mock SOCKS5 回归验证，未在真实 Tor 环境中运行。

## 项目结构

```
whalelink/
├── src/
│   ├── index.js     命令行入口与参数解析
│   ├── server.js    本地守护进程：静态页、HTTP 上传、WebSocket 桥、RoomNode 事件转发
│   ├── room.js      P2P 房间节点：Hyperswarm 连接、Noise 加密流、帧协议、聊天 AEAD gossip、文件分块收发、中继通道
│   ├── relay.js     盲中继服务器（WebSocket + 可选 TLS，按 topic 分组配对/转发密文；同端口挂载 v3 /room）
│   ├── v3/
│   │   ├── crypto.js  v3 密钥派生、管理员/加入密钥、X25519+ML-KEM-768、Double Ratchet、AES-256-GCM
│   │   ├── client.js  v3 客户端：匿名会话、握手、投票/密钥2清史、IP 封禁、加入密钥、向成员发送历史、加密文件互传
│   │   ├── files.js   v3 文件工具：文件名清洗/路径边界、SHA-256、托管文件校验与删除
│   │   ├── watermark.js v3 接收文件 IP/MAC 水印嵌入与提取（PNG/JPEG/ZIP/PDF/trailer）
│   │   ├── hub.js     v3 房间 Hub：匿名成员协调、密文转发、epoch/投票/封禁/密钥哈希/onionOnly 持久化
│   │   └── socks.js   SOCKS5（Tor）CONNECT 代理，用于连接 .onion Hub
│   └── relay-cli.js 中继命令行入口
├── public/
│   ├── index.html   界面结构
│   ├── style.css    样式
│   ├── chat-pattern.js  Web 与 Qt 共用的 320×320 聊天水印点阵图案
│   └── app.js       前端逻辑（WS 重连、上传、传输状态、历史记录、聊天水印遮罩与同意）
├── scanner/         Windows 水印扫描器（Qt 5 Widgets EXE）：还原聊天点阵水印与文件水印
├── test/            node:test 单元/集成/端到端测试
├── start-whalelink.cmd
└── package.json
```

## 协议概要

连接建立后双方立即发送 hello 帧（`peerId`、`nick`、`auth` = HMAC-SHA256(authKey, proto\0peerId\0nick)），验证通过后才接受其他消息。帧格式：4 字节大端长度 + 1 字节类型 + 载荷；类型 `0` 为 JSON 控制消息（chat、file-offer、file-accept、file-reject、file-end、file-done、file-cancel），类型 `1` 为文件块（8 字节 ascii offerId + 数据）。聊天消息不携带明文 `text`，而是带 `nonce` + `data` 的 AES-256-GCM 密文，按消息 ID 去重并转发给其他同伴；文件请求逐同伴撮合，各自独立接受/拒绝。

中继协议：`ws(s)://host/relay`；首帧 JSON `{type:'hello', topic, peerId}`；中继按 topic 分组并下发 `peers`/`peer-joined`/`peer-left`；需要配对的一方发 `{type:'dial', target}`，中继给双方下发 `dial-ok`/`incoming`，之后双方在 WS 二进制帧上用 Noise SecretStream 建流（二进制帧前 64 字节 ascii 为路由目标/来源 peerId，其余是 Noise 密文）。节点字典序较小的一方作为 Noise 发起方。

## 测试

```powershell
node --test test/*.test.js
```

当前全套 29 项测试通过（约 13 秒）。

- `test/unit.test.js`：scrypt 口令派生与域分离、聊天 AES-256-GCM 加解密/篡改/AAD 绑定、房间名校验、文件名清洗、帧编码、哈希等。
- `test/integration.test.js`：用本地 `hyperdht` testnet 启动三个真实 RoomNode，验证互相发现、聊天 gossip 去重、文件接受/拒绝、SHA-256 校验、`.incoming` 清理、错误口令不可见；另有一组「黑洞 bootstrap + WebSocket 中继」测试，验证 DHT 不可用时经中继完成聊天与文件传输。
- `test/server.test.js`：两个守护进程 + 两个 WebSocket 客户端，覆盖 HTTP 上传、WS 聊天、P2P 文件接收、上传临时文件清理、离开房间；并验证本地 token / Origin 校验。
- `test/security.test.js`：中继 Origin 白名单、每 IP 连接上限（429）、消息超速关闭（4008）。
- `test/v3.test.js`：v3 混合握手、密钥、加密聊天、1/3 投票清史、密钥 2 清史、加入密钥、IP 封禁与解禁、Hub 重启后密钥哈希仍有效。
- `test/v3-server.test.js`：浏览器 WS + 本地守护进程 + Hub 全链路（创建/加入/聊天/管理员/清史/加入密钥/离房清史/管理员离房历史保留与验证后恢复/epoch 前进后保留副本作废）。
- `test/v3-files.test.js`：v3 文件端到端传输、清史自动删除仍与历史关联的托管文件、已移出托管目录的文件保持不变；普通成员离房删除托管文件，管理员保留文件重新验证后可恢复。
- `test/v3-server-files.test.js`：浏览器 WS + 本地守护进程的 v3 加密文件互传、下载、清史自动删除受管文件但保留已移动文件。
- `test/v3-tor.test.js`：Mock SOCKS5 代理（Tor 同接口）端到端聊天。
- `test/v3-onion.test.js`：管理员专属洋葱聊天开关（非管理员被 Hub 拒、非洋葱成员发送被拒但可接收、洋葱成员可发送、关闭后恢复）。
- `test/v3-watermark.test.js`：通用 trailer 与 PNG/JPEG/ZIP/PDF 水印嵌入/提取、重复嵌入替换。
- `test/v3-chat-watermark.test.js`：聊天水印点阵图案（会话 ID、IP|MAC、IPv6、缺失项、CRC/非法参数）及 Hub 默认关闭、仅管理员可设置、`off/session/network` 广播与未加入连接拒绝。
- `test/v3-files.test.js` / `test/v3-server-files.test.js`：同时断言接收文件带本机 IP/MAC 水印，且托管文件大小/SHA 以水印后磁盘文件为准。
- `scripts/v3-crypto-interop.mjs`：Node ↔ C++ v3 密码学互操作（双向混合握手、Double Ratchet、AAD 绑定、文件分块密钥）。
- `scripts/v3-cpp-interop.mjs`：Node ↔ C++ 完整联调（建房/加入密钥、双向聊天、洋葱开关、双向加密文件与水印、密钥 2 清史删除托管文件/保留已移动文件、C++ 经 Mock SOCKS5 加入并认领管理员）。
- `scripts/v3-browser-smoke.mjs`：用 Edge DevTools 实际操作页面，验证创建 v3 房间、一次性密钥展示、加入密钥、不写 localStorage（截图脚本，需先启动 Edge `--remote-debugging-port=9333` 与本地服务）。
- `scripts/v3-browser-file-smoke.mjs`：自动启动两个本地守护进程、中继和 headless Edge，实际走页面完成 v3 加密文件发送/接收/下载/清史，验证托管文件被删除、移出托管目录的文件保留（截图 `docs/images/v3-file-browser-smoke.png`）。
- `scripts/v3-browser-chat-watermark-smoke.mjs`：自动启动中继、本地守护进程和 headless Edge（1440×900），实际切换会话 ID 水印（自动显示、320px 平铺）、网络水印（同意前聊天与输入遮挡、点击同意后显示 IP|MAC 水印并恢复输入）、关闭后清理；截图 `docs/images/v3-browser-watermark-session.png`、`docs/images/v3-browser-watermark-consent.png`、`docs/images/v3-browser-watermark-network.png`。
- `scanner/tests/test-scanner.mjs`：水印扫描器 EXE 回归（12 项：1× 网络/会话截图、0.83×/2.3× 任意缩放、1.5× JPEG、PNG/JPEG/ZIP/PDF/trailer 文件水印、无水印图片与随机噪声负例）；运行 `node scanner/tests/test-scanner.mjs`。
- 公网 DHT 冒烟：`node scripts/public-dht-smoke.mjs`（可选加中继 URL 需自行改参数，当前脚本走公网 DHT 双节点）。

## 迁移/兼容提示

- 升级到 `whalelink/2` 后房间 topic 与握手协议都变了：所有节点必须同时升级，旧房间会话需要重新加入。
- 中继是可选组件；不使用 `--relay` 时行为与原 DHT 直连模式一致。

## C++ 客户端（Windows EXE / Android APK）

`native/` 下是同一套 Qt 5.15.2 QML + C++17 客户端源码，已切换到 **WhaleLink v3**：经 v3 Hub `/room` 连接，每次入房生成临时 X25519 + ML-KEM-768 身份，与 Node/浏览器 v3 客户端互通（v3 与旧 v2 `/relay` 协议不互通）。支持管理员密钥 1/2、1/3 投票清史、密钥 2 强制清史、加入密钥、IP 封禁、离房清史/管理员保留历史、加密单文件互传、接收文件 IP/MAC 水印、SOCKS5（Tor）代理与管理员专属洋葱聊天开关。详细构建、界面、测试与已知限制见 [`native/README.md`](native/README.md)。

- Windows 分发包：`native/dist/WhaleLink-windows-x64.zip`（解压运行 `WhaleLink.exe`）
- Android APK：`native/dist/WhaleLink-android-arm64.apk`（arm64-v8a，minSdk 23，release 签名，仅 INTERNET + ACCESS_NETWORK_STATE；未实机验证）
- Node ↔ C++ v3 密码学与全流程互通分别由 `scripts/v3-crypto-interop.mjs`、`scripts/v3-cpp-interop.mjs` 验证通过（`PASS`，覆盖混合握手、Double Ratchet、文件水印、清史清理与 SOCKS5 路径）。
- 安全：v3 每会话匿名临时身份，无持久用户 ID 落盘；Android 清单关闭明文流量与备份、去掉多余权限；单文件 512 MiB 上限与并发接收限制。C++ 的 SOCKS5 仅用本地 Mock SOCKS5 验证，未跑真实 Tor；水印的 IP/MAC 由本机网卡读取，可被修改文件或客户端伪造。

## 水印扫描器（Windows EXE）

`scanner/` 下是一个独立的本机 Qt 5 Widgets 扫描工具，用于从图片/文件中还原 WhaleLink 水印：

- 支持扫描聊天背景的 20×21 点阵水印（320×320 平铺瓦片、CRC16 校验），还原 `会话 ID` 或 `本机 IP | MAC`；会先通过图像自相关估计平铺周期再解码，适配任意截图缩放和 JPEG 重压缩（实测 0.65×～2.3× 任意缩放，0.94×～2.2× 尺度容差网格通过）。
- 同时支持扫描接收文件水印：PNG `tEXt`、JPEG COM、ZIP 注释、PDF 注释与通用 trailer，还原 `ip`、`mac`、`fileId`、`receivedAt` 和嵌入格式。
- 全部在本机完成，不联网、不写操作日志；可复制字段、叠加显示识别到的点阵网格，并提供 `--scan` / `--report` JSON 命令行模式。
- 分发包：`scanner/dist/WhaleLinkWatermarkScanner.zip`（解压运行 `WhaleLinkWatermarkScanner.exe`，已带 Qt 运行库与平台/图像插件）。
- 界面截图：`docs/images/v3-scanner-ui.png`（网络水印识别与点阵叠加）、`docs/images/v3-scanner-file.png`（同时还原聊天水印与文件水印）。
- 回归测试：`node scanner/tests/test-scanner.mjs`，当前 12/12 通过。详细用法、报告字段、构建与限制见 [`scanner/README.md`](scanner/README.md)。

扫描器还原的是水印中写入的声明信息：聊天背景里的 `IP | MAC` 是截图端本机地址（仅管理员开启网络水印且用户同意后出现），会话 ID 是一次性随机编号；水印可被伪造或去除，不代表真实身份。

## 已知限制

- C++ 客户端已切到 v3，仅通过 v3 Hub `/room` 连接（不再兼容旧 v2 `/relay`）；公网使用需部署 v3 Hub 或 `.onion` 服务；Android APK 未在真机/模拟器上启动验证。
- 目前每个本地守护进程同时只加入一个房间；离开/切换会断开旧房间连接并清理未发送的上传。
- 未实现聊天记录跨设备同步、离线消息、断点续传、多设备同一身份并发（同一 seed 开多个实例时同房间会互相替换连接）。
- v2 模式仍只支持房间内广播发送文件；v3 支持定向单接收者加密文件，但不支持离线文件、断点续传、多文件打包或向房间广播；新成员拿不到旧文件，管理员手动重发历史目前只含文字。C++ 与浏览器 v3 文件路径互通，C++ 接收文件统一用通用尾部水印。
- v3 Hub 能看到成员 IP 与流量元数据（用 Tor `.onion` Hub 可隐藏真实 IP，但未在本机实际运行 Tor 验证，只用 Mock SOCKS5 做了协议回归）；管理员密钥 1/2 与加入密钥明文只返回一次，Hub 只保存哈希，丢失无法恢复；v3 匿名是「每会话一次性身份 + 无持久 ID」，不是对 Hub 的强匿名，Hub 仍是中心协调者与单点。洋葱聊天开关依赖客户端自报 `onion` 标记，不能密码学证明流量经过 Tor。水印是明文可见标记而非 DRM，接收方可手动去掉或修改；清史删除受管文件只对诚实客户端生效；已移到托管目录外的文件、离线/被修改的客户端、截图等无法被强制删除。站点/服务端管理员层面的联邦/去中心化 Hub 尚未实现。
