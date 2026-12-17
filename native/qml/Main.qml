import QtQuick 2.15
import QtQuick.Window 2.15
import QtQuick.Controls 2.15
import QtQuick.Layouts 1.15
import QtQuick.Dialogs 1.3 as Dialogs
import "chat-pattern.js" as Pattern

ApplicationWindow {
    id: window
    visible: true
    width: 620
    height: 860
    minimumWidth: 480
    minimumHeight: 640
    title: "WhaleLink"
    color: "#0b1424"

    property color bgColor: "#0b1424"
    property color panelColor: "#132036"
    property color cardColor: "#16253d"
    property color textColor: "#e8f0ff"
    property color mutedColor: "#8ba0be"
    property color accentColor: "#3b82f6"

    property string selectedSid: ""
    property string selectedNick: ""
    property string key1Value: ""
    property string key2Value: ""
    property string joinKeyValue: ""
    readonly property bool readOnlyRoom: controller.onionOnly && !controller.onion
    property var fileRows: ({})
    property var pendingProgress: ({})
    property bool followTail: true
    property string watermarkMode: "off"
    property string watermarkLabel: ""
    readonly property bool watermarkBlocked: controller.joined
        && controller.chatWatermark === "network"
        && watermarkLabel.length === 0

    Timer {
        id: progressTimer
        interval: 100
        onTriggered: {
            var batch = pendingProgress
            pendingProgress = ({})
            for (var key in batch) upsertFile(batch[key])
        }
    }

    ListModel { id: messages }

    function fmtSize(n) {
        if (n === undefined || n === null) return "";
        if (n < 1024) return n + " B";
        if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
        if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
        return (n / 1073741824).toFixed(2) + " GB";
    }

    function fmtTime(ts) {
        var d = new Date(ts);
        function pad(x) { return x < 10 ? "0" + x : "" + x; }
        return pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    function shortId(id) {
        return id && id.length > 8 ? id.substring(0, 8) + "…" : (id || "");
    }

    function resetMessages() {
        progressTimer.stop()
        pendingProgress = ({})
        fileRows = ({})
        followTail = true
        messages.clear()
    }

    function scrollToTail() {
        if (followTail && !chatList.moving && messages.count) {
            chatList.forceLayout()
            chatList.positionViewAtEnd()
        }
    }

    function appendMessage(item) {
        // Evict in batches. Keep actionable file rows even during long chats.
        if (messages.count >= 550) {
            var removed = 0
            for (var i = 0; i < messages.count && removed < 50;) {
                var row = messages.get(i)
                if (row.kind === "file" && /^(offering|offered|accepted|sending|receiving)$/.test(row.fileStatus)) {
                    ++i
                    continue
                }
                messages.remove(i)
                ++removed
            }
            fileRows = ({})
            for (var j = 0; j < messages.count; ++j) {
                var r = messages.get(j)
                if (r.kind === "file") fileRows[r.fileId] = j
            }
        }
        if (item.kind === "file") fileRows[item.fileId] = messages.count
        messages.append(item)
        if (followTail) Qt.callLater(scrollToTail)
    }

    function appendSystem(text) {
        if (text) appendMessage({kind: "sys", text: text, mine: false, nick: "", ts: Date.now()})
    }

    function appendChat(id, from, nick, text, ts, mine) {
        appendMessage({kind: "chat", mine: mine === true, nick: nick || "",
                       text: text || "", ts: ts || Date.now()})
    }

    function upsertFile(info) {
        if (!info || !info.fileId) return;
        var idx = fileRows[info.fileId]
        var isMine = info.mine === true || info.direction === "out";
        var dir = info.direction || (isMine ? "out" : "in");
        if (idx === undefined) {
            appendMessage({
                kind: "file", id: info.offerId || ("file-" + info.fileId),
                mine: isMine, nick: info.nick || (isMine ? controller.nickname : (info.peerNick || "")),
                fromSid: info.peerSid || "", text: "", ts: info.ts || Date.now(),
                fileId: info.fileId, fileName: info.name || "", fileSize: info.size || 0,
                fileMime: info.mime || "", fileSha: info.sha256 || "",
                fileDirection: dir, filePeerSid: info.peerSid || "",
                filePeerNick: info.peerNick || "", fileStatus: info.status || "offered",
                fileError: info.error || "", fileTransferred: info.transferred || 0,
                fileSavedPath: info.savedPath || "", fileWatermark: info.watermark || "",
                fileMode: info.fileMode || "live"
            });
            return
        }
        var current = messages.get(idx)
        function setIf(key, value) {
            if (value !== undefined && value !== null && current[key] !== value)
                messages.setProperty(idx, key, value);
        }
        setIf("fileStatus", info.status);
        setIf("fileError", info.error);
        setIf("fileTransferred", info.transferred);
        setIf("fileSavedPath", info.savedPath);
        setIf("fileWatermark", info.watermark);

    }

    function appendHistoryItem(item) {
        if (!item) return;
        if (item.kind === "file") {
            upsertFile({
                fileId: item.fileId, offerId: item.id, name: item.name, size: item.size,
                mime: item.mime, sha256: item.sha256, direction: item.direction,
                mine: item.mine === true, peerSid: item.peerSid, peerNick: item.peerNick,
                status: item.status, error: item.error, savedPath: item.savedPath || "",
                ts: item.ts, fileMode: "history"
            });
            return;
        }
        if (item.text) {
            appendChat(item.id || "", item.from || "", item.nick || "成员", item.text,
                       item.ts || Date.now(), item.mine === true);
        }
    }

    function fileStateText(status, error) {
        if (status === "offering" || status === "offered") return "等待对方接受";
        if (status === "accepted") return "已接受，准备传输";
        if (status === "sending") return "发送中";
        if (status === "sent") return "已发送";
        if (status === "receiving") return "接收中";
        if (status === "saved") return "已接收并校验通过，保存在本机托管目录";
        if (status === "missing") return "文件已不在托管目录（可能已移动或删除）";
        if (status === "rejected") return "已拒绝" + (error ? "：" + error : "");
        if (status === "cancelled") return "已取消";
        if (status === "failed") return "失败" + (error ? "：" + error : "");
        if (status === "interrupted") return "已中断";
        return status || "";
    }

    function selectMember(sid, nick) {
        selectedSid = sid || "";
        selectedNick = nick || "";
    }

    function pruneSelectedMember() {
        var list = controller.members;
        var found = false;
        var others = [];
        for (var i = 0; i < list.length; ++i) {
            var m = list[i];
            if (m.isSelf) continue;
            others.push(m);
            if (m.sid === selectedSid) {
                found = true;
                selectedNick = m.nick;
            }
        }
        if (!found) {
            selectedSid = "";
            selectedNick = "";
            if (others.length === 1) selectMember(others[0].sid, others[0].nick);
        }
    }

    function requestWatermarkPaint() {
        watermarkBackground.requestPaint()
    }

    function syncWatermark() {
        var next = controller.joined ? controller.chatWatermark : "off"
        if (next !== window.watermarkMode) {
            // Re-entering network mode always requires fresh explicit consent.
            window.watermarkMode = next
            window.watermarkLabel = ""
        }
        if (next === "off") {
            window.watermarkLabel = ""
            return
        }
        if (next === "session") {
            if (window.watermarkLabel !== controller.sid) {
                window.watermarkLabel = controller.sid
            }
            requestWatermarkPaint()
        } else if (next === "network" && window.watermarkLabel.length) {
            requestWatermarkPaint()
        }
    }

    function consentNetworkWatermark() {
        if (controller.chatWatermark !== "network") return
        var label = controller.localWatermarkLabel()
        if (!label) {
            window.appendSystem("无法读取本机水印标识，请重试或离开房间")
            return
        }
        window.watermarkLabel = label
        requestWatermarkPaint()
    }

    function syncToggles() {
        keepCheck.checked = controller.adminKeepHistory;
        onionCheck.checked = controller.onionOnly;
        ipBanCheck.checked = controller.ipBanEnabled;
        var modes = ["off", "session", "network"];
        var watermarkIndex = modes.indexOf(controller.chatWatermark);
        chatWatermarkCombo.currentIndex = watermarkIndex < 0 ? 0 : watermarkIndex;
        pruneSelectedMember();
    }

    function askConfirm(text, action) {
        confirmDialog.confirmText = text;
        confirmDialog.confirmAction = action;
        confirmDialog.open();
    }

    function clearKeys() {
        key1Value = "";
        key2Value = "";
        joinKeyValue = "";
    }

    function copyEdit(edit) {
        if (!edit) return;
        edit.selectAll();
        edit.copy();
        edit.deselect();
        appendSystem("已复制到剪贴板");
    }

    function sendCurrent() {
        var text = chatInput.text;
        if (!text || !text.trim()) return;
        if (controller.sendChat(text) !== "") chatInput.text = "";
    }


    function openFileForTarget() {
        if (!selectedSid) {
            appendSystem("请先点击上方成员选择文件接收人");
            return;
        }
        fileDialog.open();
    }

    function startCreate() {
        resetMessages();
        clearKeys();
        controller.nickname = nickField.text;
        controller.room = roomField.text;
        controller.passphrase = passField.text;
        controller.hubUrl = hubField.text;
        controller.socksProxy = socksField.text;
        controller.createRoom(requireJoinKeyCheck.checked);
    }

    function startJoin() {
        resetMessages();
        clearKeys();
        controller.nickname = nickField.text;
        controller.room = roomField.text;
        controller.passphrase = passField.text;
        controller.hubUrl = hubField.text;
        controller.socksProxy = socksField.text;
        controller.joinKey = joinKeyField.text;
        controller.joinRoom();
    }

    Connections {
        target: controller

        function onJoinedChanged() {
            if (!controller.joined) {
                resetMessages();
                selectedSid = "";
                selectedNick = "";
                clearKeys();
            } else {
                appendSystem("已进入「" + controller.room + "」 · 本次身份 " + shortId(controller.sid))
            }
            syncWatermark();
        }

        function onRoomStateChanged() {
            syncToggles();
            syncWatermark();
        }

        function onSystemMessage(message) {
            appendSystem(message);
        }

        function onChatMessage(id, from, nick, text, ts, self) {
            appendChat(id, from, nick, text, ts, self);
        }

        function onHistoryReceived(peerSid, peerNick, items) {
            appendSystem("收到来自 " + (peerNick || "成员") + " 的历史记录（" + items.length + " 条）");
            for (var i = 0; i < items.length; ++i) appendHistoryItem(items[i]);
        }

        function onHistoryRestored(items) {
            appendSystem("管理员历史已恢复（" + items.length + " 条）");
            for (var i = 0; i < items.length; ++i) appendHistoryItem(items[i]);
        }

        function onHistoryWiped(epoch, reason) {
            resetMessages();
            appendSystem("房间历史已被删除（epoch " + epoch + "，原因：" + (reason || "投票/管理员密钥2")
                         + "）。聊天记录托管的文件已自动删除；已移出托管目录的文件未处理。");
        }

        function onKeysCreated(k1, k2, jk) {
            key1Value = k1 || "";
            key2Value = k2 || "";
            joinKeyValue = jk || "";
            keysDialog.open();
        }

        function onJoinKeyCreated(key) {
            joinKeyValue = key || "";
        }

        function onAdminClaimResult(ok, message) {
            appendSystem(ok ? "管理员身份认领成功" : ("管理员认领失败：" + (message || "密钥错误")));
        }

        function onFileEvent(info) {
            var id = info.fileId
            var index = fileRows[id]
            if ((info.status === "sending" || info.status === "receiving") &&
                    index !== undefined && messages.get(index).fileStatus === info.status) {
                pendingProgress[id] = info
                if (!progressTimer.running) progressTimer.start()
                return
            }
            // Terminal events must win over any queued progress.
            delete pendingProgress[id]
            upsertFile(info)
        }

        function onErrorOccurred(code, message) {
            appendSystem("错误：" + message);
        }
    }

    // ---------- join view ----------
    Rectangle {
        id: joinView
        anchors.fill: parent
        visible: !controller.joined
        color: bgColor


        Flickable {
            anchors.fill: parent
            contentWidth: width
            contentHeight: joinColumn.height + 56
            boundsBehavior: Flickable.StopAtBounds
            clip: true

            ColumnLayout {
                id: joinColumn
                width: Math.min(parent.width - 40, 460)
                anchors.horizontalCenter: parent.horizontalCenter
                anchors.top: parent.top
                anchors.topMargin: 34
                spacing: 12

                Text { text: "WhaleLink"; color: textColor; font.pixelSize: 26; font.bold: true }
                Text {
                    Layout.fillWidth: true; wrapMode: Text.Wrap
                    text: "匿名加密房间  ·  接收文件会写入本机 IP/MAC 水印"
                    color: mutedColor; font.pixelSize: 12
                }
                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: joinFields.implicitHeight + 32
                    radius: 16
                    color: cardColor
                    border.width: 1; border.color: "#22354f"

                    ColumnLayout {
                        id: joinFields
                        anchors.fill: parent
                        anchors.margins: 16
                        spacing: 9

                        Text { text: "昵称（留空会自动生成匿名昵称）"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: nickField
                            Layout.fillWidth: true
                            placeholderText: "昵称"
                        }
                        Text { text: "房间名"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: roomField
                            Layout.fillWidth: true
                            placeholderText: "例如 whale-night"
                        }
                        Text { text: "房间口令（同一房间必须一致）"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: passField
                            Layout.fillWidth: true
                            password: true
                            placeholderText: "房间口令"
                        }
                        Text { text: "Hub 地址"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: hubField
                            Layout.fillWidth: true
                            placeholderText: "ws://127.0.0.1:8788/room 或 ws://xxx.onion/room"
                        }
                        Text { text: "SOCKS5 代理（可选）"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: socksField
                            Layout.fillWidth: true
                            placeholderText: "socks5://127.0.0.1:9050"
                        }
                        Text { text: "加入密钥（可选）"; color: mutedColor; font.pixelSize: 12 }
                        WhaleField {
                            id: joinKeyField
                            Layout.fillWidth: true
                            placeholderText: "WLJ_…"
                        }
                        CheckBox {
                            id: requireJoinKeyCheck
                            text: "创建时生成加入密钥（仅显示一次）"
                            font.pixelSize: 12
                            padding: 0
                            palette.windowText: "#e8f0ff"
                            palette.text: "#e8f0ff"
                            palette.buttonText: "#e8f0ff"
                        }
                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 10
                            WhaleButton {
                                Layout.fillWidth: true
                                text: "创建安全房间"
                                onClicked: startCreate()
                            }
                            WhaleButton {
                                Layout.fillWidth: true
                                text: "加入安全房间"
                                primary: false
                                onClicked: startJoin()
                            }
                        }
                    }
                }

                Rectangle {
                    Layout.fillWidth: true
                    visible: controller.status.length > 0
                    implicitHeight: statusJoin.implicitHeight + 20
                    radius: 10
                    color: "#1b2d46"
                    border.width: 1; border.color: "#33527a"
                    Text {
                        id: statusJoin
                        anchors.fill: parent; anchors.margins: 10
                        text: controller.status
                        color: "#cfe0ff"; font.pixelSize: 12; wrapMode: Text.Wrap
                    }
                }

                Text {
                    Layout.fillWidth: true
                    text: "接收文件托管目录：" + controller.downloadsDir
                    color: "#6e85a2"; font.pixelSize: 11; wrapMode: Text.Wrap
                }

            }
        }
    }

    // ---------- room view ----------
    Rectangle {
        id: roomView
        anchors.fill: parent
        visible: controller.joined
        color: bgColor

        ColumnLayout {
            id: roomLayout
            anchors.fill: parent
            spacing: 0

            Rectangle {
                Layout.fillWidth: true
                Layout.preferredHeight: 64
                color: panelColor
                border.width: 1; border.color: "#22354f"

                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 16; anchors.rightMargin: 16
                    spacing: 8

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 1
                        Text {
                            Layout.fillWidth: true; elide: Text.ElideRight; textFormat: Text.PlainText
                            text: controller.room + (controller.isAdmin ? " · 管理员" : "") + (controller.onion ? " · 洋葱" : "")
                            color: textColor; font.pixelSize: 16; font.bold: true
                        }
                        Text {
                            text: "epoch " + controller.epoch + " · 匿名会话 " + shortId(controller.sid)
                                  + (controller.connected ? " · 已连接" : " · 连接中")
                                  + " · 背景水印：" + (controller.chatWatermark === "off" ? "关"
                                      : (controller.chatWatermark === "session" ? "会话ID" : "IP|MAC"))
                            color: mutedColor; font.pixelSize: 11
                        }
                    }

                    WhaleButton {
                        Layout.preferredWidth: 54; Layout.preferredHeight: 34; fontSize: 12
                        text: "密钥"
                        visible: key1Value.length > 0 || key2Value.length > 0 || joinKeyValue.length > 0
                        primary: false
                        onClicked: keysDialog.open()
                    }
                    WhaleButton {
                        Layout.preferredWidth: 54; Layout.preferredHeight: 34; fontSize: 12
                        text: "管理"
                        primary: false
                        onClicked: adminDialog.open()
                    }
                    WhaleButton {
                        Layout.preferredWidth: 54; Layout.preferredHeight: 34; fontSize: 12
                        text: "离开"
                        primary: false
                        onClicked: window.askConfirm("离开房间会清空本会话历史；托管目录内仍关联的文件会按规则删除，已移动的文件不处理。确定离开？", function() { controller.leave() })
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                visible: controller.status.length > 0
                Layout.preferredHeight: visible ? statusBarText.implicitHeight + 16 : 0
                color: "#172b46"
                RowLayout {
                    anchors.fill: parent
                    anchors.leftMargin: 14; anchors.rightMargin: 8
                    spacing: 8
                    Text {
                        id: statusBarText
                        Layout.fillWidth: true
                        text: controller.status
                        color: "#d4e4ff"; font.pixelSize: 12; wrapMode: Text.Wrap
                    }
                    WhaleButton {
                        width: 30; height: 26; fontSize: 12; primary: false; text: "×"
                        onClicked: controller.clearStatus()
                    }
                }
            }

            Rectangle {
                Layout.fillWidth: true
                visible: controller.onionOnly && !controller.onion
                Layout.preferredHeight: visible ? 46 : 0
                color: "#4b2a16"
                border.width: 1; border.color: "#9a5a2a"
                Text {
                    anchors.fill: parent; anchors.margins: 8
                    text: "管理员已开启仅限洋葱网络聊天：当前连接未走 SOCKS5/洋葱代理，只能接收，不能发送聊天或文件。"
                    color: "#ffd9b0"; font.pixelSize: 12; wrapMode: Text.Wrap
                    verticalAlignment: Text.AlignVCenter
                }
            }

            RowLayout {
                Layout.fillWidth: true; Layout.preferredHeight: 48
                Layout.minimumHeight: 48; Layout.maximumHeight: 48
                Layout.leftMargin: 10; Layout.rightMargin: 10; spacing: 6
                ListView {
                    id: memberList
                    Layout.fillWidth: true; Layout.fillHeight: true
                    orientation: ListView.Horizontal; clip: true; spacing: 4
                    model: controller.members
                    delegate: Rectangle {
                        width: 122; height: 36; y: 6; radius: 5
                        color: selectedSid === modelData.sid ? "#244a79" : panelColor
                        Text {
                            anchors.fill: parent; anchors.margins: 6; verticalAlignment: Text.AlignVCenter
                            textFormat: Text.PlainText; elide: Text.ElideRight; color: textColor; font.pixelSize: 12
                            text: (modelData.isSelf ? "我 · " : "") + (modelData.isAdmin ? "管 · " : "")
                                  + (modelData.onion ? "洋葱 · " : "") + modelData.nick
                        }
                        MouseArea {
                            anchors.fill: parent; enabled: !modelData.isSelf
                            onClicked: window.selectMember(modelData.sid, modelData.nick)
                        }
                    }
                }
                WhaleButton {
                    visible: controller.isAdmin && !!selectedSid; enabled: !readOnlyRoom
                    Layout.preferredWidth: 72; Layout.preferredHeight: 32; primary: false; fontSize: 12
                    text: "发历史"
                    onClicked: {
                        var target = selectedSid
                        window.askConfirm("向 " + selectedNick + "（" + shortId(target) + "）发送文字历史？", function() { controller.sendHistoryTo(target) })
                    }
                }
                WhaleButton {
                    visible: controller.isAdmin && !!selectedSid
                    Layout.preferredWidth: 54; Layout.preferredHeight: 32; primary: false; fontSize: 12
                    text: "封禁"
                    onClicked: {
                        var target = selectedSid
                        window.askConfirm("封禁并踢出 " + selectedNick + "（" + shortId(target) + "）？", function() { controller.banMember(target) })
                    }
                }
            }

            Rectangle {
                id: chatContainer
                Layout.fillWidth: true
                Layout.fillHeight: true
                visible: !window.watermarkBlocked
                color: bgColor

                Canvas {
                    id: watermarkBackground
                    anchors.fill: parent
                    visible: window.watermarkMode !== "off" && window.watermarkLabel.length > 0
                    renderStrategy: Canvas.Immediate
                    renderTarget: Canvas.Image
                    onWidthChanged: requestPaint()
                    onHeightChanged: requestPaint()
                    onVisibleChanged: if (visible) requestPaint()
                    onPaint: {
                        var ctx = getContext("2d")
                        ctx.clearRect(0, 0, width, height)
                        if (!visible) return
                        try {
                            for (var ty = 0; ty < height; ty += 320) {
                                for (var tx = 0; tx < width; tx += 320) {
                                    ctx.save()
                                    ctx.translate(tx, ty)
                                    Pattern.drawChatPattern(ctx, window.watermarkMode, window.watermarkLabel, false)
                                    ctx.restore()
                                }
                            }
                        } catch (e) {
                            // Invalid or missing watermark labels never draw a substitute pattern.
                        }
                    }
                }

                ListView {
                    id: chatList
                    anchors.fill: parent
                    anchors.leftMargin: 10; anchors.rightMargin: 10
                    anchors.topMargin: 6; anchors.bottomMargin: 6
                    spacing: 4
                    clip: true
                    model: messages
                    reuseItems: true
                    onContentHeightChanged: if (window.followTail && !atYEnd) Qt.callLater(window.scrollToTail)
                    onMovementStarted: window.followTail = false
                    onMovementEnded: window.followTail = atYEnd
                    delegate: Column {
                        width: chatList.width
                        spacing: 3; topPadding: 4; bottomPadding: 4
                        Text {
                            visible: kind === "chat"; width: parent.width
                            text: visible ? nick + " · " + fmtTime(ts) : ""
                            textFormat: Text.PlainText; elide: Text.ElideRight
                            color: mine ? "#94bfff" : mutedColor; font.pixelSize: 11
                            horizontalAlignment: mine ? Text.AlignRight : Text.AlignLeft
                        }
                        Text {
                            visible: kind !== "file"; width: parent.width
                            text: model.text; textFormat: Text.PlainText
                            color: kind === "sys" ? mutedColor : textColor
                            font.pixelSize: kind === "sys" ? 12 : 15
                            horizontalAlignment: kind === "sys" ? Text.AlignHCenter : (mine ? Text.AlignRight : Text.AlignLeft)
                            wrapMode: Text.WrapAtWordBoundaryOrAnywhere
                        }
                        Loader {
                            active: kind === "file"; visible: active
                            width: Math.min(parent.width, 520)
                            x: (parent.width - width) / 2
                            sourceComponent: Rectangle {

                                height: fileCol.height + 22
                                radius: 10
                                color: "#16253d"
                                border.width: 1
                                border.color: mine ? "#31588d" : "#26364f"

                                ColumnLayout {
                                    id: fileCol
                                    x: 12; y: 11
                                    width: parent.width - 24
                                    spacing: 5

                                    RowLayout {
                                        Layout.fillWidth: true
                                        spacing: 6
                                        Text {
                                            Layout.fillWidth: true
                                            text: (fileDirection === "out" ? "发送文件：" : "接收文件：") + fileName
                                            color: "#e8f0ff"; font.pixelSize: 13; font.bold: true
                                            elide: Text.ElideMiddle
                                        }
                                        Text {
                                            text: fmtSize(fileSize)
                                            color: "#8ba0be"; font.pixelSize: 11
                                        }
                                    }
                                    Text {
                                        Layout.fillWidth: true
                                        text: (fileDirection === "out" ? "接收人：" + filePeerNick : "发送人：" + filePeerNick)
                                              + " · " + fileStateText(fileStatus, fileError)
                                        color: fileStatus === "failed" || fileStatus === "rejected" ? "#ff9b8f"
                                               : (fileStatus === "saved" || fileStatus === "sent" ? "#9be3b4" : "#a9bdd8")
                                        font.pixelSize: 11; wrapMode: Text.Wrap
                                    }
                                    Rectangle {
                                        visible: fileStatus === "sending" || fileStatus === "receiving"
                                        Layout.fillWidth: true
                                        implicitHeight: 6; radius: 3
                                        color: "#0c1626"
                                        Rectangle {
                                            width: parent.width * (fileSize > 0 ? Math.min(1, (fileTransferred || 0) / fileSize) : 0)
                                            height: parent.height; radius: 3; color: "#3b82f6"
                                        }
                                    }
                                    Text {
                                        visible: fileStatus === "sending" || fileStatus === "receiving"
                                        Layout.fillWidth: true
                                        text: Math.round(fileSize > 0 ? (fileTransferred || 0) * 100 / fileSize : 0) + "%"
                                        color: "#8ba0be"; font.pixelSize: 10
                                    }
                                    Text {
                                        visible: fileStatus === "saved" && !!fileSavedPath
                                        Layout.fillWidth: true
                                        text: "保存路径：" + fileSavedPath
                                        color: "#8ba0be"; font.pixelSize: 10; wrapMode: Text.Wrap
                                    }
                                    Text {
                                        visible: !!fileWatermark
                                        Layout.fillWidth: true
                                        text: "已嵌入接收方 IP/MAC 水印（" + fileWatermark + "）"
                                        color: "#6f8fb5"; font.pixelSize: 10
                                    }
                                    Row {
                                        visible: (fileDirection === "in" && fileStatus === "offered")
                                                 || (fileDirection === "in" && (fileStatus === "accepted" || fileStatus === "receiving"))
                                                 || (fileDirection === "out" && (fileStatus === "offering" || fileStatus === "offered"
                                                                                  || fileStatus === "accepted" || fileStatus === "sending"))
                                        spacing: 8
                                        WhaleButton {
                                            visible: fileDirection === "in" && fileStatus === "offered"
                                            width: 64; height: 30; fontSize: 11
                                            text: "接受"
                                            onClicked: controller.acceptFile(fileId)
                                        }
                                        WhaleButton {
                                            visible: fileDirection === "in" && fileStatus === "offered"
                                            width: 64; height: 30; fontSize: 11
                                            primary: false; text: "拒绝"
                                            onClicked: controller.rejectFile(fileId)
                                        }
                                        WhaleButton {
                                            visible: (fileDirection === "in" && (fileStatus === "accepted" || fileStatus === "receiving"))
                                                     || (fileDirection === "out" && (fileStatus === "offering" || fileStatus === "offered"
                                                                                      || fileStatus === "accepted" || fileStatus === "sending"))
                                            width: 64; height: 30; fontSize: 11
                                            primary: false; text: "取消"
                                            onClicked: controller.cancelFile(fileId)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Text {
                    anchors.centerIn: parent
                    visible: messages.count === 0
                    text: "还没有消息，发一句开始加密聊天吧"
                    color: "#5d7390"; font.pixelSize: 13
                }
            }

            Rectangle {
                id: composerBar
                Layout.fillWidth: true
                visible: !window.watermarkBlocked
                color: panelColor
                border.width: 1; border.color: "#22354f"
                implicitHeight: composer.implicitHeight + 22

                RowLayout {
                    id: composer
                    anchors.fill: parent
                    anchors.leftMargin: 12; anchors.rightMargin: 12
                    anchors.topMargin: 9; anchors.bottomMargin: 9
                    spacing: 8

                    WhaleButton {
                        Layout.preferredWidth: 94; Layout.preferredHeight: 40; fontSize: 12
                        enabled: !readOnlyRoom
                        text: selectedSid ? "文件 → " + selectedNick.slice(0, 4) : "发文件"
                        onClicked: window.openFileForTarget()
                    }
                    WhaleField {
                        id: chatInput
                        Layout.fillWidth: true
                        enabled: !readOnlyRoom
                        placeholderText: readOnlyRoom ? "当前仅可接收" : "发送到房间…"
                        onAccepted: window.sendCurrent()
                    }
                    WhaleButton {
                        width: 70; height: 40; fontSize: 12
                        text: "发送"
                        enabled: !readOnlyRoom
                        onClicked: window.sendCurrent()
                    }
                }
            }
        }

        // Full-room opaque cover: before consent neither chat nor composer is
        // visible or accepts input. Leaving is available directly on the card.
        Rectangle {
            id: watermarkConsentOverlay
            anchors.fill: parent
            z: 100
            visible: window.watermarkBlocked
            color: bgColor

            Rectangle {
                anchors.centerIn: parent
                width: Math.min(parent.width - 48, 430)
                height: consentCol.height + 40
                radius: 12
                color: cardColor
                border.width: 1; border.color: "#33527a"

                Column {
                    id: consentCol
                    x: 20; y: 20
                    width: parent.width - 40
                    spacing: 12
                    Text {
                        width: parent.width
                        text: "管理员已开启本机 IP | MAC 背景水印"
                        color: textColor; font.pixelSize: 16; font.bold: true
                        wrapMode: Text.Wrap
                    }
                    Text {
                        width: parent.width
                        text: "同意后，本地服务会读取本机网卡 IP 和 MAC，并作为水印显示在聊天区。"
                              + "缺失项显示 ?。水印信息不发往 Hub，也不写日志；截图或共享屏幕可能泄露这些信息。"
                        color: mutedColor; font.pixelSize: 13; wrapMode: Text.Wrap
                    }
                    Text {
                        width: parent.width
                        text: "同意前聊天内容与输入框保持遮挡。你可以直接离开房间。"
                        color: mutedColor; font.pixelSize: 12; wrapMode: Text.Wrap
                    }
                    Row {
                        spacing: 10
                        WhaleButton {
                            objectName: "consentNetworkWatermarkButton"
                            text: "同意并显示水印"
                            onClicked: window.consentNetworkWatermark()
                        }
                        WhaleButton {
                            text: "离开房间"
                            primary: false
                            onClicked: controller.leave()
                        }
                    }
                }
            }
        }

        DropArea {
            anchors.fill: parent
            onDropped: {
                if (!drop.hasUrls || drop.urls.length === 0) return;
                if (!window.selectedSid) {
                    window.appendSystem("请先点击上方成员选择文件接收人");
                    return;
                }
                for (var i = 0; i < drop.urls.length; ++i)
                    controller.offerFile(drop.urls[i], window.selectedSid);
            }
        }
    }

    // ---------- dialogs ----------
    Dialog {
        id: confirmDialog
        modal: true
        title: "确认操作"
        width: 360
        x: (window.width - width) / 2
        y: (window.height - height) / 2
        standardButtons: Dialog.Yes | Dialog.No
        property string confirmText: ""
        property var confirmAction: null
        contentItem: Text {
            text: confirmDialog.confirmText
            color: textColor; font.pixelSize: 13; wrapMode: Text.Wrap
            padding: 16
        }
        background: Rectangle {
            color: "#132036"; radius: 12
            border.width: 1; border.color: "#33527a"
        }
        onAccepted: {
            if (confirmAction) confirmAction();
            confirmAction = null;
        }
        onRejected: { confirmAction = null; }
    }

    Dialog {
        id: keysDialog
        modal: true
        title: "本次会话密钥（只显示一次）"
        width: Math.min(560, window.width - 36)
        height: Math.min(580, window.height - 60)
        x: (window.width - width) / 2
        y: (window.height - height) / 2
        contentItem: Flickable {
            contentWidth: width
            contentHeight: keysCol.implicitHeight + 28
            clip: true
            ColumnLayout {
                id: keysCol
                x: 16; y: 12
                width: parent.width - 32
                spacing: 8
                Text {
                    Layout.fillWidth: true
                    text: "以下密钥只在本次创建时显示一次，Hub 只保存哈希，无法找回，请离线保存。"
                    color: "#ffd9b0"; font.pixelSize: 12; wrapMode: Text.Wrap
                }
                Text { text: "管理员密钥 1（认领管理员）"; color: mutedColor; font.pixelSize: 12 }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    TextEdit {
                        id: key1Edit
                        Layout.fillWidth: true
                        Layout.preferredHeight: 54
                        readOnly: true; selectByMouse: true
                        text: key1Value; color: "#e8f0ff"; font.family: "Consolas"; font.pixelSize: 12
                        wrapMode: TextEdit.WrapAnywhere
                    }
                    WhaleButton { width: 56; height: 32; fontSize: 11; primary: false; text: "复制"; onClicked: window.copyEdit(key1Edit) }
                }
                Text { text: "管理员密钥 2（强制清空历史）"; color: mutedColor; font.pixelSize: 12 }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    TextEdit {
                        id: key2Edit
                        Layout.fillWidth: true
                        Layout.preferredHeight: 54
                        readOnly: true; selectByMouse: true
                        text: key2Value; color: "#e8f0ff"; font.family: "Consolas"; font.pixelSize: 12
                        wrapMode: TextEdit.WrapAnywhere
                    }
                    WhaleButton { width: 56; height: 32; fontSize: 11; primary: false; text: "复制"; onClicked: window.copyEdit(key2Edit) }
                }
                Text {
                    visible: joinKeyValue.length > 0
                    text: "加入密钥（发给要加入的成员）"; color: mutedColor; font.pixelSize: 12
                }
                RowLayout {
                    visible: joinKeyValue.length > 0
                    Layout.fillWidth: true; spacing: 8
                    TextEdit {
                        id: joinKeyEdit
                        Layout.fillWidth: true
                        Layout.preferredHeight: 40
                        readOnly: true; selectByMouse: true
                        text: joinKeyValue; color: "#e8f0ff"; font.family: "Consolas"; font.pixelSize: 12
                        wrapMode: TextEdit.WrapAnywhere
                    }
                    WhaleButton { width: 56; height: 32; fontSize: 11; primary: false; text: "复制"; onClicked: window.copyEdit(joinKeyEdit) }
                }
                WhaleButton {
                    Layout.alignment: Qt.AlignRight
                    text: "我已保存，关闭"
                    onClicked: keysDialog.close()
                }
            }
        }
        background: Rectangle {
            color: "#132036"; radius: 12
            border.width: 1; border.color: "#33527a"
        }
    }

    Dialog {
        id: adminDialog
        modal: true
        title: "房间管理"
        width: Math.min(580, window.width - 32)
        height: Math.min(740, window.height - 50)
        x: (window.width - width) / 2
        y: (window.height - height) / 2
        contentItem: Flickable {
            contentWidth: width
            contentHeight: adminCol.implicitHeight + 28
            clip: true
            ColumnLayout {
                id: adminCol
                x: 16; y: 12
                width: parent.width - 32
                spacing: 9

                Text {
                    visible: !controller.isAdmin
                    text: "认领管理员身份"
                    color: textColor; font.pixelSize: 13; font.bold: true
                }
                RowLayout {
                    visible: !controller.isAdmin
                    Layout.fillWidth: true; spacing: 8
                    WhaleField {
                        id: claimField
                        Layout.fillWidth: true
                        placeholderText: "管理员密钥 1（WLA1_…）"
                    }
                    WhaleButton {
                        text: "认领"
                        onClicked: controller.claimAdmin(claimField.text)
                    }
                }

                Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#26364f" }
                Text { text: "投票清除全房历史"; color: textColor; font.pixelSize: 13; font.bold: true }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    WhaleButton {
                        text: "发起投票"
                        onClicked: window.askConfirm("投票通过后会清空全房历史与聊天记录托管的受管文件，且不可恢复。确定投票？",
                            function() { controller.voteWipe() })
                    }
                    Text {
                        Layout.fillWidth: true
                        text: controller.voteText || "至少 1/3 成员同意即可清史"
                        color: mutedColor; font.pixelSize: 11; wrapMode: Text.Wrap
                    }
                }

                Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#26364f" }
                ColumnLayout {
                    visible: controller.isAdmin
                    Layout.fillWidth: true
                    spacing: 8
                    Text { text: "管理员工具"; color: textColor; font.pixelSize: 13; font.bold: true }

                    CheckBox {
                        id: keepCheck
                        text: "离房时保留历史与托管文件（重新验证管理员后可恢复）"
                        font.pixelSize: 12
                        padding: 0
                        palette.windowText: "#e8f0ff"
                        palette.text: "#e8f0ff"
                        palette.buttonText: "#e8f0ff"
                        onClicked: controller.setAdminKeepHistory(checked)
                    }
                    CheckBox {
                        id: onionCheck
                        text: "仅允许通过洋葱网络聊天（只有管理员能开启）"
                        font.pixelSize: 12
                        padding: 0
                        palette.windowText: "#e8f0ff"
                        palette.text: "#e8f0ff"
                        palette.buttonText: "#e8f0ff"
                        onClicked: controller.setOnionOnly(checked)
                    }
                    Text {
                        Layout.fillWidth: true
                        text: controller.onion
                              ? "当前连接：已通过 SOCKS5/洋葱代理"
                              : (controller.onionOnly
                                 ? "当前连接：未走代理，已禁止发送聊天与文件（仍可接收）"
                                 : "当前连接：未走代理；管理员可开启仅洋葱聊天")
                        color: controller.onionOnly && !controller.onion ? "#ffd9b0" : mutedColor
                        font.pixelSize: 11; wrapMode: Text.Wrap
                    }
                    Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#26364f" }
                    Text {
                        Layout.fillWidth: true
                        text: "聊天背景水印（管理员设置，静态图包含星点、等高线、纸纹与隐藏点阵）"
                        color: textColor; font.pixelSize: 12; font.bold: true; wrapMode: Text.Wrap
                    }
                    ComboBox {
                        id: chatWatermarkCombo
                        Layout.fillWidth: true
                        palette.buttonText: "#cfe0ff"
                        model: ["关闭（无水印）", "会话随机 ID", "本机 IP | MAC（成员需同意）"]
                        onActivated: {
                            var modes = ["off", "session", "network"]
                            controller.setChatWatermark(modes[currentIndex])
                        }
                    }
                    Text {
                        Layout.fillWidth: true
                        text: controller.chatWatermark === "session"
                              ? "当前：会话 ID 水印。ID 不出现在文字中，仅用于背景点阵。"
                              : (controller.chatWatermark === "network"
                                 ? "当前：IP | MAC 水印。成员每次经管理端访问此模式须先同意；标识只在本机获取，不上传 Hub。"
                                 : "当前：关闭。水印仅用于阻吓截屏/拍照，无法阻止拍摄或去除，也不是 DRM。")
                        color: mutedColor; font.pixelSize: 11; wrapMode: Text.Wrap
                    }
                    Text {
                        Layout.fillWidth: true
                        text: "加入密钥状态：" + (controller.joinKeyRequired ? "已启用" : "未启用")
                        color: mutedColor; font.pixelSize: 11
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 8
                        WhaleButton {
                            text: "生成加入密钥并启用"
                            onClicked: controller.enableJoinKey()
                        }
                        WhaleButton {
                            text: "关闭加入密钥"
                            primary: false
                            enabled: controller.joinKeyRequired
                            onClicked: { controller.disableJoinKey(); window.joinKeyValue = ""; }
                        }
                    }
                    Text {
                        visible: joinKeyValue.length > 0
                        Layout.fillWidth: true
                        text: "本次加入密钥：" + joinKeyValue
                        color: "#cfe0ff"; font.pixelSize: 11; wrapMode: Text.WrapAnywhere
                    }

                    Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#26364f" }
                    Text { text: "用管理员密钥 2 强制清除历史"; color: textColor; font.pixelSize: 12; font.bold: true }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 8
                        WhaleField {
                            id: key2Input
                            Layout.fillWidth: true
                            placeholderText: "管理员密钥 2（WLA2_…）"
                        }
                        WhaleButton {
                            text: "强制清史"
                            onClicked: {
                                var k = key2Input.text;
                                window.askConfirm("将用管理员密钥 2 立即清空全房历史与托管文件，不可恢复。确定继续？",
                                    function() { controller.deleteWithKey2(k); });
                            }
                        }
                    }

                    Rectangle { Layout.fillWidth: true; implicitHeight: 1; color: "#26364f" }
                    Text { text: "IP/CIDR 封禁"; color: textColor; font.pixelSize: 12; font.bold: true }
                    CheckBox {
                        id: ipBanCheck
                        text: "启用 IP 封禁（踢出匹配成员并拒绝新连接）"
                        font.pixelSize: 12
                        padding: 0
                        palette.windowText: "#e8f0ff"
                        palette.text: "#e8f0ff"
                        palette.buttonText: "#e8f0ff"
                        onClicked: controller.setIpBanEnabled(checked)
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 8
                        WhaleField {
                            id: banIpField
                            Layout.fillWidth: true
                            placeholderText: "IPv4 / IPv6 / CIDR，例如 203.0.113.7 或 203.0.113.0/24"
                        }
                        WhaleButton {
                            width: 64; text: "封禁"
                            onClicked: controller.banIp(banIpField.text)
                        }
                        WhaleButton {
                            width: 64; text: "解禁"; primary: false
                            onClicked: controller.unbanIp(banIpField.text)
                        }
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 8
                        Text {
                            Layout.fillWidth: true
                            text: controller.ipBans.length > 0 ? controller.ipBans.join("\n") : "暂无封禁条目"
                            color: mutedColor; font.pixelSize: 11; wrapMode: Text.WrapAnywhere
                        }
                        WhaleButton {
                            width: 64; height: 30; fontSize: 11; primary: false; text: "刷新"
                            onClicked: controller.listIpBans()
                        }
                    }
                }
            }
        }
        background: Rectangle {
            color: "#132036"; radius: 12
            border.width: 1; border.color: "#33527a"
        }
    }

    Dialogs.FileDialog {
        id: fileDialog
        title: "选择要发送的文件（≤ 512 MiB）"
        folder: shortcuts.home
        selectExisting: true
        selectMultiple: false
        onAccepted: {
            if (fileUrl && window.selectedSid)
                controller.offerFile(fileUrl.toString(), window.selectedSid);
        }
    }

    Component.onCompleted: {
        nickField.text = controller.nickname;
        roomField.text = controller.room;
        hubField.text = controller.hubUrl;
        socksField.text = controller.socksProxy;
        syncToggles();
        syncWatermark();
    }
}
