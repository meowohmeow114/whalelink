import QtQuick 2.15

Rectangle {
    id: field
    property alias text: input.text
    property string placeholderText: ""
    property bool password: false
    property alias inputItem: input
    signal edited(string value)
    signal accepted()

    implicitWidth: 260
    implicitHeight: 42
    radius: 9
    color: "#0c1626"
    border.width: 1
    border.color: input.activeFocus ? "#3b82f6" : "#26364f"

    TextInput {
        id: input
        anchors.fill: parent
        anchors.leftMargin: 12
        anchors.rightMargin: 12
        verticalAlignment: TextInput.AlignVCenter
        color: "#e8f0ff"
        font.pixelSize: 14
        selectionColor: "#2563eb"
        selectedTextColor: "#ffffff"
        echoMode: field.password ? TextInput.Password : TextInput.Normal
        selectByMouse: true
        clip: true
        onTextEdited: field.edited(text)
        onAccepted: field.accepted()
    }

    Text {
        visible: input.text.length === 0 && !input.activeFocus
        anchors.fill: parent
        anchors.leftMargin: 13
        verticalAlignment: Text.AlignVCenter
        text: field.placeholderText
        color: "#5b6e88"
        font.pixelSize: 14
        elide: Text.ElideRight
    }
}
