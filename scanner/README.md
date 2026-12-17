# WhaleLink 水印扫描器（Windows EXE）

一个独立的 Qt 5 Widgets 桌面程序：选择、拖入或粘贴一张图片，在本机还原图中的两类水印信息：

1. **聊天背景点阵水印**：WhaleLink v3 聊天区 320×320 平铺背景里的 20×21 方向点阵，可还原会话 ID 或接收端本机 `IP | MAC`。
2. **接收文件水印**：扫描文件时还原嵌入的接收方 `IP`、`MAC`、`fileId`、`receivedAt` 及嵌入格式（PNG `tEXt`、JPEG COM、ZIP 注释、PDF 注释、通用 trailer）。

程序不联网、不读取水印之外的数据、不写操作日志。所有识别都在本机完成。

## 直接运行

解压 `scanner/dist/WhaleLinkWatermarkScanner.zip`，双击：

```text
WhaleLinkWatermarkScanner\WhaleLinkWatermarkScanner.exe
```

压缩包内已经带齐 Qt 运行库和图像格式插件，不需要另装 Qt。

界面操作：

- 点「选择图片」或「粘贴截图」，也可以把文件拖进窗口。
- 左侧显示原图和识别出的 20×21 点阵网格（`青=0`、`黄=1`、`橙=未采样`）；右侧显示还原出的字段，每个字段旁有「复制」按钮。
- 右下角可查看本次识别详情：图片尺寸、识别尺度、点阵行列偏移、点阵对比度/置信度、CRC 校验结果；同时上传聊天水印和文件水印时会分两栏展示。
- 图片里同时有聊天水印和文件水印时（例如把接收到的 PNG 再截图），两类都会还原。

## 能还原什么

### 聊天背景点阵

- 点阵为 `20 列 × 21 行`，共 420 位；点间距横向 16px、纵向约 15.24px，布满 320×320 瓦片并双向平铺。
- 位编码：前 18 字节为 `[版本, 模式, 数据 16 字节]`，末 2 字节为前 18 字节的 CRC16-CCITT（多项式 `0x1021`）；点阵从左上到右下、每字节高位在前。CRC 不通过不会当成有效水印。
- 模式 `1 = 本机 IP | MAC`：数据为 `IPv4|MAC`，缺失项为 `?`；模式 `2 = 会话 ID`：数据为 32 位十六进制匿名 `sid`。
- 支持常见截图缩放和 JPEG 重压缩。程序会先用图像自相关估算平铺周期，再在候选尺度上解码；本机回归覆盖 0.65×～2.3× 的任意缩放、0.94×～2.2× 的容差网格以及 1.5× JPEG 截图。
- 裁剪只要仍保留足够点阵也可识别（例如只截聊天区的一部分）。
- 不支持旋转、透视变形、严重模糊、过小的点阵区域；如果背景被聊天气泡大面积遮挡但仍保留足够点阵，一般仍可识别。

> 注意：`本机 IP | MAC` 是**查看/截图那台机器**的本机网卡地址（管理员开启网络水印且该用户点击同意后才会显示），不是发送者或房间管理员的地址。会话 ID 是每次入房随机生成的一次性 sid，不是持久身份。水印本身是可伪造、可去除的可见标记，不能作为身份证明。

### 接收文件水印

`--scan` 的文件可以是图片、PDF、ZIP 或其他任意格式：

- PNG：`tEXt` 块，keyword 为 `WhaleLink`。
- JPEG：COM 段（`WhaleLink-Watermark:`）。
- ZIP：EOCD 注释中的 `WhaleLink-Watermark:` 行。
- PDF：文件末尾的 `% WhaleLink-Watermark:` 注释。
- 其他二进制/文本格式：文件末尾的 `-----WHALELINK-WATERMARK-----` trailer（C++ 客户端接收文件统一使用这种格式）。

还原字段：`ip`、`mac`、`fileId`、`receivedAt`，并显示识别到的嵌入格式。水印声明版本目前为 `v=1`。只有文件里确实带有上述明文标记时才会命中；普通图片、PDF、压缩包不会误报。

## 命令行

```powershell
# 打开界面并扫描
scanner\dist\WhaleLinkWatermarkScanner\WhaleLinkWatermarkScanner.exe --scan D:\path\shot.png

# 无界面扫描，输出 JSON
scanner\dist\WhaleLinkWatermarkScanner\WhaleLinkWatermarkScanner.exe --scan D:\path\shot.png --report D:\path\report.json

# 扫描后显示点阵叠加并截图（用于自动化/回归）
scanner\dist\WhaleLinkWatermarkScanner\WhaleLinkWatermarkScanner.exe --scan D:\path\shot.png --show-grid --screenshot D:\path\scan.png
```

参数：

| 参数 | 说明 |
| --- | --- |
| `--scan <path>` | 启动时打开并扫描指定文件（图片、PDF、ZIP 或任意二进制文件） |
| `--report <json>` | 不打开窗口，扫描后写 JSON 报告并退出 |
| `--show-grid` | 识别到聊天点阵时在预览图上叠加采样网格 |
| `--screenshot <png>` | 扫描完成后把窗口保存为 PNG（不带 `--quit-ms` 时保存后自动退出） |
| `--quit-ms <ms>` | 打开窗口后指定毫秒自动退出 |

JSON 报告结构：

```json
{
  "ok": true,
  "path": "D:\\path\\shot.png",
  "image": { "width": 1440, "height": 900, "error": "" },
  "chat": {
    "found": true,
    "mode": "network",
    "sessionId": "",
    "ip": "10.26.14.87",
    "mac": "0C:91:60:7E:20:18",
    "label": "10.26.14.87|0C:91:60:7E:20:18",
    "scale": 1,
    "confidence": 85,
    "shiftCol": 18,
    "shiftRow": 3,
    "tileX": 299.5,
    "tileY": 46.7,
    "canonicalWidth": 1440,
    "canonicalHeight": 900,
    "avgMargin": 21.3
  },
  "file": {
    "found": true,
    "format": "PNG tEXt",
    "ip": "198.51.100.42",
    "mac": "AA:BB:CC:DD:EE:FF",
    "fileId": "0123456789abcdef0123456789abcdef",
    "receivedAt": "2026-12-17T06:00:00.000Z",
    "meta": { "v": 1, "ip": "198.51.100.42", "mac": "AA:BB:CC:DD:EE:FF", "fileId": "0123456789abcdef0123456789abcdef", "receivedAt": "2026-12-17T06:00:00.000Z" }
  }
}
```

没有找到聊天水印时 `chat` 只有 `{"found": false}`（或附带 `error`）；没有找到文件水印时 `file` 只有 `{"found": false}`。顶层 `ok` 表示至少命中一类。

## 构建

环境：Qt 5.15.2 MinGW 8.1.0（本机位于 `D:\Qt\5.15.2\mingw81_64` 与 `D:\Qt\Tools\mingw810_64`）。

```powershell
$env:PATH = 'D:\Qt\5.15.2\mingw81_64\bin;D:\Qt\Tools\mingw810_64\bin;' + $env:PATH
New-Item -ItemType Directory -Force D:\d2\whalelink\scanner\build | Out-Null
Set-Location D:\d2\whalelink\scanner\build
qmake ..\WatermarkScanner.pro
mingw32-make -j4
```

产物在 `scanner\dist\bin\WhaleLinkWatermarkScanner.exe`。分发目录 `scanner\dist\WhaleLinkWatermarkScanner\` 里已经带好运行库：

- `Qt5Core.dll`、`Qt5Gui.dll`、`Qt5Widgets.dll`、`Qt5Concurrent.dll`
- `libgcc_s_seh-1.dll`、`libstdc++-6.dll`、`libwinpthread-1.dll`
- `platforms\qwindows.dll`、`imageformats\q*.dll`

本机 Qt 安装的 `windeployqt` 会把所有插件误判为 debug 并报 `Unable to find the platform plugin.`，所以这里采用手工复制运行库；换机器重新打包时直接复用同一目录结构即可。

源码：

- `scanner/src/watermarkdecoder.hpp/.cpp`：点阵解码（颜色/亮度高通、尺度搜索、自相关尺度估计、网格相位搜索、CRC 校验）与文件水印提取。
- `scanner/src/imagecanvas.hpp/.cpp`：原图预览、点阵叠加与图例。
- `scanner/src/mainwindow.hpp/.cpp`：界面、文件选择/拖放/粘贴、结果卡片与复制。
- `scanner/src/main.cpp`：应用初始化、命令行与 JSON 报告。

## 回归测试

```powershell
node scanner\tests\test-scanner.mjs
```

需要先用上面的步骤构建并把 EXE 放到 `scanner\dist\WhaleLinkWatermarkScanner\`。当前 12 项全部通过：

- 1× 网络水印截图、仅会话 ID 截图
- 0.83× 与 2.3× 任意缩放截图、1.5× JPEG 截图
- PNG 文件（同时含聊天点阵与文件水印）、JPEG、ZIP、PDF、通用 trailer
- 无水印普通图片、随机噪声图片（不得误报）

测试夹具在 `scanner\tests\fixtures\`，由真实 WhaleLink 页面截图与 `src/v3/watermark.js` 生成的文件样本组成。另外在开发过程中对 50 个夹具做过一次完整回归（25 个尺度容差截图 + JPEG/PNG 缩放 + 裁剪 + 负例 + 五类文件水印 + 两张真实页面截图），全部通过。

## 已知限制

- 点阵识别面向 WhaleLink 320px 平铺背景的截图；要求至少保留一个可重复观测到的点阵区域。旋转、透视、强噪声、过度压缩或点阵几乎全被遮挡时可能失败。
- 文件水印只解析 WhaleLink 写入的五类标记（PNG/JPEG/ZIP/PDF/trailer）；其他工具写入的同名字段或自定义加密元数据不在识别范围内。
- 水印里的 IP/MAC 是写入方当时声称的本机信息（缺失时是 `?`），接收文件水印在 C++ 客户端是通用 trailer；本工具只忠实还原标记内容，不验证其真实性。
- 扫描器只读本地文件，不上传、不联网，也不会解密任何加密内容或还原被清史删除的聊天记录。
- 界面和 CLI 的测试在 Windows + Qt 5.15.2 上完成；未在无 Qt 的干净 Windows 机器上单独验证打包目录，但运行库与插件已随 ZIP 一起分发。
