import QtQuick 2.15

Rectangle {
    id: button
    property string text: "按钮"
    property bool primary: true
    property int fontSize: 14
    signal clicked()

    implicitWidth: Math.max(96, label.implicitWidth + 32)
    implicitHeight: 42
    radius: 9
    color: !enabled ? "#243247"
           : mouse.pressed ? (primary ? "#1d4ed8" : "#25374f")
           : (primary ? "#2563eb" : "#1b2a41")
    border.width: 1
    border.color: primary ? "#4b8dfa" : "#334865"
    opacity: enabled ? 1 : 0.5

    Text {
        id: label
        anchors.centerIn: parent
        text: button.text
        color: button.primary ? "#ffffff" : "#d6e4ff"
        font.pixelSize: button.fontSize
        font.bold: button.primary
    }

    MouseArea {
        id: mouse
        anchors.fill: parent
        cursorShape: Qt.PointingHandCursor
        onClicked: button.clicked()
    }
}
