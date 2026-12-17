#include <QCoreApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QMap>
#include <QTextStream>

#include "v3_crypto.hpp"

using namespace whalelink::v3;

static QJsonObject objFromLine(const QByteArray& line) {
  QJsonParseError err;
  const QJsonDocument doc = QJsonDocument::fromJson(line, &err);
  if (err.error != QJsonParseError::NoError || !doc.isObject()) {
    throw Error(QStringLiteral("无效的 JSON 输入"));
  }
  return doc.object();
}

static QByteArray qjsonCompact(const QJsonObject& obj) {
  return QJsonDocument(obj).toJson(QJsonDocument::Compact);
}

int main(int argc, char** argv) {
  QCoreApplication app(argc, argv);
  QTextStream in(stdin);
  QTextStream out(stdout);
  in.setCodec("UTF-8");
  out.setCodec("UTF-8");

  RoomKeys root;
  ProfileKeys keys;
  QString sid;
  QString nick;
  QJsonObject profile;
  QMap<QString, DoubleRatchet> sessions;

  while (!in.atEnd()) {
    const QString qline = in.readLine();
    if (qline.isNull()) break;
    if (qline.trimmed().isEmpty()) continue;
    try {
      const QJsonObject req = objFromLine(qline.toUtf8());
      const QString cmd = req.value(QStringLiteral("cmd")).toString();
      QJsonObject res;
      res.insert(QStringLiteral("ok"), true);
      if (cmd == QStringLiteral("profile")) {
        root = deriveV3RoomKeys(req.value(QStringLiteral("room")).toString(),
                                req.value(QStringLiteral("passphrase")).toString());
        keys = createProfileKeys();
        sid = req.value(QStringLiteral("sid")).toString();
        nick = req.value(QStringLiteral("nick")).toString();
        profile = makePublicProfile(sid, nick, keys, root.authKey);
        res.insert(QStringLiteral("profile"), profile);
        res.insert(QStringLiteral("authKey"), QString::fromLatin1(root.authKey.toHex()));
        res.insert(QStringLiteral("roomTag"), root.roomTag);
      } else if (cmd == QStringLiteral("verify-profile")) {
        const QJsonObject p = req.value(QStringLiteral("profile")).toObject();
        const QByteArray ak = QByteArray::fromHex(req.value(QStringLiteral("authKey")).toString().toLatin1());
        res.insert(QStringLiteral("valid"), verifyProfileAuth(ak, p));
      } else if (cmd == QStringLiteral("initiate")) {
        const QJsonObject peer = req.value(QStringLiteral("peer")).toObject();
        const int epoch = req.value(QStringLiteral("epoch")).toInt(1);
        const InitiatorSession s = createInitiatorSession(keys, sid, peer, epoch, root.authKey);
        sessions.insert(peer.value(QStringLiteral("sid")).toString(), s.ratchet);
        res.insert(QStringLiteral("initPacket"), s.initPacket);
      } else if (cmd == QStringLiteral("accept")) {
        const QJsonObject peer = req.value(QStringLiteral("peer")).toObject();
        const int epoch = req.value(QStringLiteral("epoch")).toInt(1);
        const QJsonObject packet = req.value(QStringLiteral("initPacket")).toObject();
        const AcceptorSession s = acceptInitiatorSession(keys, sid, peer, epoch, root.authKey, packet);
        sessions.insert(peer.value(QStringLiteral("sid")).toString(), s.ratchet);
      } else if (cmd == QStringLiteral("encrypt")) {
        const QString peer = req.value(QStringLiteral("peer")).toString();
        auto it = sessions.find(peer);
        if (it == sessions.end()) throw Error(QStringLiteral("没有会话"));
        QByteArray plain;
        if (req.contains(QStringLiteral("plainB64"))) {
          plain = QByteArray::fromBase64(req.value(QStringLiteral("plainB64")).toString().toLatin1());
        } else {
          plain = req.value(QStringLiteral("plaintext")).toString().toUtf8();
        }
        const QJsonObject env = it.value().encrypt(
            plain,
            req.value(QStringLiteral("from")).toString(),
            req.value(QStringLiteral("to")).toString(),
            req.value(QStringLiteral("epoch")).toInt(1),
            req.value(QStringLiteral("kind")).toString(),
            req.value(QStringLiteral("id")).toString());
        res.insert(QStringLiteral("envelope"), env);
      } else if (cmd == QStringLiteral("decrypt")) {
        const QString peer = req.value(QStringLiteral("peer")).toString();
        auto it = sessions.find(peer);
        if (it == sessions.end()) throw Error(QStringLiteral("没有会话"));
        const QByteArray plain = it.value().decrypt(
            req.value(QStringLiteral("envelope")).toObject(),
            req.value(QStringLiteral("from")).toString(),
            req.value(QStringLiteral("to")).toString(),
            req.value(QStringLiteral("epoch")).toInt(1),
            req.value(QStringLiteral("kind")).toString(),
            req.value(QStringLiteral("id")).toString());
        res.insert(QStringLiteral("plaintext"), QString::fromUtf8(plain));
      } else if (cmd == QStringLiteral("filekey")) {
        const QByteArray key = QByteArray::fromBase64(req.value(QStringLiteral("fileKey")).toString().toLatin1());
        const QByteArray out = fileChunkKey(
            key, req.value(QStringLiteral("fileId")).toString(),
            req.value(QStringLiteral("from")).toString(),
            req.value(QStringLiteral("to")).toString(),
            req.value(QStringLiteral("index")).toInt());
        res.insert(QStringLiteral("key"), QString::fromLatin1(out.toHex()));
      } else {
        throw Error(QStringLiteral("未知命令"));
      }
      out << QString::fromUtf8(qjsonCompact(res)) << Qt::endl;
    } catch (const std::exception& e) {
      QJsonObject err;
      err.insert(QStringLiteral("ok"), false);
      err.insert(QStringLiteral("error"), QString::fromUtf8(e.what()));
      out << QString::fromUtf8(qjsonCompact(err)) << Qt::endl;
    }
    out.flush();
  }
  return 0;
}
