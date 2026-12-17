#include "../src/whale_node.hpp"

#include <QCommandLineParser>
#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTextStream>
#include <QTimer>

#include <cstring>

using namespace whalelink;

static QTextStream& out() {
  static QTextStream s(stdout);
  return s;
}

static void emitEvent(const QString& event, const QJsonObject& fields = {}) {
  QJsonObject o = fields;
  o.insert(QStringLiteral("event"), event);
  out() << QString::fromUtf8(QJsonDocument(o).toJson(QJsonDocument::Compact)) << "\n";
  out().flush();
}

int main(int argc, char** argv) {
  QCoreApplication app(argc, argv);
  out().setCodec("UTF-8");
  QCommandLineParser parser;
  parser.addHelpOption();
  parser.addOption({{QStringLiteral("relay")}, QStringLiteral("Relay ws URL"), QStringLiteral("url")});
  parser.addOption({{QStringLiteral("room")}, QStringLiteral("Room name"), QStringLiteral("name")});
  parser.addOption({{QStringLiteral("pass")}, QStringLiteral("Room passphrase"), QStringLiteral("pass")});
  parser.addOption({{QStringLiteral("nick")}, QStringLiteral("Nickname"), QStringLiteral("nick")});
  parser.addOption({{QStringLiteral("seed")}, QStringLiteral("32-byte seed hex"), QStringLiteral("hex")});
  parser.addOption({{QStringLiteral("downloads")}, QStringLiteral("Downloads directory"), QStringLiteral("dir"), QStringLiteral("downloads")});
  parser.addOption({{QStringLiteral("accept")}, QStringLiteral("Auto-accept incoming files")});
  parser.addOption({{QStringLiteral("auto-chat")}, QStringLiteral("Send this chat after a peer joins"), QStringLiteral("text")});
  parser.addOption({{QStringLiteral("auto-file")}, QStringLiteral("Offer this file after a peer joins"), QStringLiteral("path")});
  parser.addOption({{QStringLiteral("timeout")}, QStringLiteral("Exit after N seconds"), QStringLiteral("seconds"), QStringLiteral("20")});
  parser.process(app);

  QString seedHex = parser.value(QStringLiteral("seed"));
  NoiseKeyPair kp;
  if (seedHex.size() == 64) {
    const QByteArray raw = QByteArray::fromHex(seedHex.toLatin1());
    std::array<unsigned char, 32> seed{};
    std::memcpy(seed.data(), raw.constData(), 32);
    kp = noiseKeyPairFromSeed(seed);
  } else {
    kp = generateNoiseKeyPair();
  }
  const QString downloads = QDir(parser.value(QStringLiteral("downloads"))).absolutePath();
  QDir().mkpath(downloads);
  WhaleNode node(kp.seed, parser.value(QStringLiteral("nick")), downloads);
  emitEvent(QStringLiteral("start"),
            {{QStringLiteral("peerId"), node.peerId()},
             {QStringLiteral("downloads"), downloads}});

  bool sentChat = false;
  bool sentFile = false;
  const QString autoChat = parser.value(QStringLiteral("auto-chat"));
  const QString autoFile = parser.value(QStringLiteral("auto-file"));
  const bool accept = parser.isSet(QStringLiteral("accept"));

  QObject::connect(&node, &WhaleNode::joined, [](const QString& room, const QString& peerId) {
    emitEvent(QStringLiteral("joined"), {{QStringLiteral("room"), room}, {QStringLiteral("peerId"), peerId}});
  });
  QObject::connect(&node, &WhaleNode::relayState, [](bool connected) {
    emitEvent(QStringLiteral("relay"), {{QStringLiteral("connected"), connected}});
  });
  QObject::connect(&node, &WhaleNode::peerJoined, [&](const QString& peerId, const QString& nick) {
    emitEvent(QStringLiteral("peer"), {{QStringLiteral("peerId"), peerId}, {QStringLiteral("nick"), nick}});
    if (!sentChat && !autoChat.isEmpty()) {
      QString err;
      const QString id = node.sendChat(autoChat, &err);
      emitEvent(QStringLiteral("sentChat"), {{QStringLiteral("id"), id}, {QStringLiteral("error"), err}});
      sentChat = !id.isEmpty();
    }
    if (!sentFile && !autoFile.isEmpty()) {
      QString err;
      const QString id = node.offerFile(autoFile, &err);
      emitEvent(QStringLiteral("sentFile"), {{QStringLiteral("offerId"), id}, {QStringLiteral("error"), err}});
      sentFile = !id.isEmpty();
    }
  });
  QObject::connect(&node, &WhaleNode::chat,
                   [](const QString& id, const QString& from, const QString& nick,
                      const QString& text, qint64 ts, bool self) {
    emitEvent(QStringLiteral("chat"),
              {{QStringLiteral("id"), id}, {QStringLiteral("from"), from},
               {QStringLiteral("nick"), nick}, {QStringLiteral("text"), text},
               {QStringLiteral("ts"), ts}, {QStringLiteral("self"), self}});
  });
  QObject::connect(&node, &WhaleNode::fileOffer,
                   [&](const QString& offerId, const QString& from, const QString& nick,
                       const QString& name, qint64 size, const QString& mime,
                       const QString& sha256) {
    emitEvent(QStringLiteral("fileOffer"),
              {{QStringLiteral("offerId"), offerId}, {QStringLiteral("from"), from},
               {QStringLiteral("nick"), nick}, {QStringLiteral("name"), name},
               {QStringLiteral("size"), size}, {QStringLiteral("mime"), mime},
               {QStringLiteral("sha256"), sha256}});
    if (accept) {
      node.respondFile(from, offerId, true);
      emitEvent(QStringLiteral("accepted"), {{QStringLiteral("offerId"), offerId}});
    }
  });
  QObject::connect(&node, &WhaleNode::fileDone,
                   [](const QString& offerId, const QString& peerId, const QString& nick,
                      const QString& name, qint64 size, bool incoming, bool ok,
                      const QString& error, const QString& savedPath) {
    emitEvent(QStringLiteral("fileDone"),
              {{QStringLiteral("offerId"), offerId}, {QStringLiteral("peerId"), peerId},
               {QStringLiteral("nick"), nick}, {QStringLiteral("name"), name},
               {QStringLiteral("size"), size}, {QStringLiteral("incoming"), incoming},
               {QStringLiteral("ok"), ok}, {QStringLiteral("error"), error},
               {QStringLiteral("savedPath"), savedPath}});
  });
  QObject::connect(&node, &WhaleNode::error, [](const QString& message) {
    emitEvent(QStringLiteral("error"), {{QStringLiteral("message"), message}});
  });

  const QStringList relays = parser.value(QStringLiteral("relay")).split(',', Qt::SkipEmptyParts);
  node.join(parser.value(QStringLiteral("room")), parser.value(QStringLiteral("pass")), relays);

  bool timedOut = false;
  QTimer::singleShot(parser.value(QStringLiteral("timeout")).toInt() * 1000, [&]() {
    timedOut = true;
    emitEvent(QStringLiteral("timeout"));
    app.quit();
  });
  QTimer::singleShot(200, [&]() {});
  const int rc = app.exec();
  node.leave();
  return timedOut || rc == 0 ? 0 : rc;
}
