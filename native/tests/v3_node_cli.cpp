#include <QCoreApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaObject>
#include <QString>
#include <QTextCodec>
#include <QVariantList>
#include <QVariantMap>

#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <string>
#include <thread>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "v3_node.hpp"

using whalelink::v3::V3Node;

namespace {

void writeLine(const QJsonObject& obj) {
  static std::mutex outMutex;
  std::lock_guard<std::mutex> lock(outMutex);
  const QByteArray bytes = QJsonDocument(obj).toJson(QJsonDocument::Compact);
  std::fwrite(bytes.constData(), 1, static_cast<size_t>(bytes.size()), stdout);
  std::fwrite("\n", 1, 1, stdout);
  std::fflush(stdout);
}

QJsonValue jnum(qint64 v) { return QJsonValue(static_cast<double>(v)); }

}  // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  QCoreApplication app(argc, argv);
  QCoreApplication::setApplicationName(QStringLiteral("whalelink-v3-node-cli"));

  QString hub = QStringLiteral("ws://127.0.0.1:8788/room");
  QString room, pass, nick, joinKey, proxy, downloads;
  bool create = false;
  bool requireJoinKey = false;
  const QStringList args = QCoreApplication::arguments();
  for (int i = 1; i < args.size(); ++i) {
    const QString& a = args.at(i);
    auto next = [&]() -> QString { return i + 1 < args.size() ? args.at(++i) : QString(); };
    if (a == QStringLiteral("--hub") || a == QStringLiteral("--relay")) hub = next();
    else if (a == QStringLiteral("--room")) room = next();
    else if (a == QStringLiteral("--pass")) pass = next();
    else if (a == QStringLiteral("--nick")) nick = next();
    else if (a == QStringLiteral("--join-key")) joinKey = next();
    else if (a == QStringLiteral("--proxy")) proxy = next();
    else if (a == QStringLiteral("--downloads")) downloads = next();
    else if (a == QStringLiteral("--create")) create = true;
    else if (a == QStringLiteral("--require-joinkey")) requireJoinKey = true;
  }

  V3Node node;
  if (!downloads.isEmpty()) node.setDownloadsDir(downloads);
  node.setHubUrl(hub);
  node.setNickname(nick);
  if (!proxy.isEmpty()) node.setSocksProxy(proxy);

  QObject::connect(&node, &V3Node::connectedChanged, [](bool connected) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("connected")},
                          {QStringLiteral("connected"), connected}});
  });
  QObject::connect(&node, &V3Node::joinedChanged, [&node]() {
    if (!node.joined()) return;
    QJsonArray members;
    for (const QVariant& v : node.members()) members.append(QJsonValue::fromVariant(v));
    QJsonObject obj{{QStringLiteral("event"), QStringLiteral("joined")},
                    {QStringLiteral("sid"), node.sid()},
                    {QStringLiteral("nick"), node.nickname()},
                    {QStringLiteral("isAdmin"), node.isAdmin()},
                    {QStringLiteral("onion"), node.onion()},
                    {QStringLiteral("epoch"), node.epoch()},
                    {QStringLiteral("chatWatermark"), node.chatWatermark()},
                    {QStringLiteral("onionOnly"), node.onionOnly()},
                    {QStringLiteral("adminKeepHistory"), node.adminKeepHistory()},
                    {QStringLiteral("joinKeyRequired"), node.joinKeyRequired()},
                    {QStringLiteral("members"), members}};
    writeLine(obj);
  });
  QObject::connect(&node, &V3Node::left, [&node](bool keep) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("left")},
                          {QStringLiteral("chatWatermark"), node.chatWatermark()},
                          {QStringLiteral("isAdmin"), node.isAdmin()},
                          {QStringLiteral("keepHistory"), keep}});
  });
  QObject::connect(&node, &V3Node::errorMessage, [](const QString& code, const QString& message) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                          {QStringLiteral("code"), code},
                          {QStringLiteral("message"), message}});
  });
  QObject::connect(&node, &V3Node::systemMessage, [](const QString& message) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("system")},
                          {QStringLiteral("message"), message}});
  });
  QObject::connect(&node, &V3Node::keysCreated,
                   [](const QString& key1, const QString& key2, const QString& key) {
                     writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("keys")},
                                           {QStringLiteral("key1"), key1},
                                           {QStringLiteral("key2"), key2},
                                           {QStringLiteral("joinKey"), key}});
                   });
  QObject::connect(&node, &V3Node::memberJoined,
                   [](const QString& sid, const QString& nick, bool isAdmin, bool onion) {
                     writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("member")},
                                           {QStringLiteral("sid"), sid},
                                           {QStringLiteral("nick"), nick},
                                           {QStringLiteral("isAdmin"), isAdmin},
                                           {QStringLiteral("onion"), onion}});
                   });
  QObject::connect(&node, &V3Node::memberLeft, [](const QString& sid, const QString& nick) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("member-left")},
                          {QStringLiteral("sid"), sid},
                          {QStringLiteral("nick"), nick}});
  });
  QObject::connect(&node, &V3Node::chatMessage,
                   [](const QString& id, const QString& from, const QString& nick,
                      const QString& text, qint64 ts, bool mine) {
                     writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("chat")},
                                           {QStringLiteral("id"), id},
                                           {QStringLiteral("from"), from},
                                           {QStringLiteral("nick"), nick},
                                           {QStringLiteral("text"), text},
                                           {QStringLiteral("ts"), jnum(ts)},
                                           {QStringLiteral("mine"), mine}});
                   });
  QObject::connect(&node, &V3Node::historyReceived,
                   [](const QString& peerSid, const QString& peerNick, const QVariantList& items) {
                     writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("history")},
                                           {QStringLiteral("peerSid"), peerSid},
                                           {QStringLiteral("peerNick"), peerNick},
                                           {QStringLiteral("items"), QJsonArray::fromVariantList(items)}});
                   });
  QObject::connect(&node, &V3Node::historyRestored, [](const QVariantList& items) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("history-restored")},
                          {QStringLiteral("items"), QJsonArray::fromVariantList(items)}});
  });
  QObject::connect(&node, &V3Node::historyWiped, [](int epoch, const QString& reason) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("history-wiped")},
                          {QStringLiteral("epoch"), epoch},
                          {QStringLiteral("reason"), reason}});
  });
  QObject::connect(&node, &V3Node::roomConfigChanged, [&node]() {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("room-config")},
                          {QStringLiteral("epoch"), node.epoch()},
                          {QStringLiteral("chatWatermark"), node.chatWatermark()},
                          {QStringLiteral("isAdmin"), node.isAdmin()},
                          {QStringLiteral("onionOnly"), node.onionOnly()},
                          {QStringLiteral("adminKeepHistory"), node.adminKeepHistory()},
                          {QStringLiteral("joinKeyRequired"), node.joinKeyRequired()},
                          {QStringLiteral("ipBanEnabled"), node.ipBanEnabled()}});
  });
  QObject::connect(&node, &V3Node::voteUpdate,
                   [](int votes, int needed, int total, bool alreadyVoted) {
                     writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("vote")},
                                           {QStringLiteral("votes"), votes},
                                           {QStringLiteral("needed"), needed},
                                           {QStringLiteral("total"), total},
                                           {QStringLiteral("alreadyVoted"), alreadyVoted}});
                   });
  QObject::connect(&node, &V3Node::adminClaimResult, [](bool ok, const QString& message) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("admin-claim-result")},
                          {QStringLiteral("ok"), ok},
                          {QStringLiteral("message"), message}});
  });
  QObject::connect(&node, &V3Node::ipBans, [](bool enabled, const QStringList& bans) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("ip-bans")},
                          {QStringLiteral("enabled"), enabled},
                          {QStringLiteral("bans"), QJsonArray::fromStringList(bans)}});
  });
  QObject::connect(&node, &V3Node::joinKeyResult, [](bool ok, bool required) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("join-key-result")},
                          {QStringLiteral("ok"), ok},
                          {QStringLiteral("joinKeyRequired"), required}});
  });
  QObject::connect(&node, &V3Node::fileEvent, [](const QVariantMap& info) {
    writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("file")},
                          {QStringLiteral("info"), QJsonObject::fromVariantMap(info)}});
  });

  auto handleCommand = [&node](const QJsonObject& cmd) {
    const QString c = cmd.value(QStringLiteral("cmd")).toString();
    const auto getStr = [&](const QString& key) { return cmd.value(key).toString(); };
    if (c == QStringLiteral("chat")) {
      QString err;
      const QString id = node.sendChat(getStr(QStringLiteral("text")), &err);
      if (!err.isEmpty()) writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                                                {QStringLiteral("code"), QStringLiteral("chat-failed")},
                                                {QStringLiteral("message"), err}});
      else writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("chat-sent")},
                                 {QStringLiteral("id"), id}});
    } else if (c == QStringLiteral("offer")) {
      QString err;
      const QString id = node.offerFile(getStr(QStringLiteral("path")), getStr(QStringLiteral("to")), &err);
      if (!err.isEmpty()) writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                                                {QStringLiteral("code"), QStringLiteral("offer-failed")},
                                                {QStringLiteral("message"), err}});
      else writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("offer-started")},
                                 {QStringLiteral("fileId"), id}});
    } else if (c == QStringLiteral("accept")) {
      QString err;
      node.acceptFile(getStr(QStringLiteral("fileId")), &err);
      if (!err.isEmpty()) writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                                                {QStringLiteral("code"), QStringLiteral("accept-failed")},
                                                {QStringLiteral("message"), err}});
    } else if (c == QStringLiteral("reject")) {
      node.rejectFile(getStr(QStringLiteral("fileId")));
    } else if (c == QStringLiteral("cancel")) {
      node.cancelFile(getStr(QStringLiteral("fileId")));
    } else if (c == QStringLiteral("send-history")) {
      node.sendHistoryTo(getStr(QStringLiteral("to")));
    } else if (c == QStringLiteral("claim")) {
      node.claimAdmin(getStr(QStringLiteral("key")));
    } else if (c == QStringLiteral("key2")) {
      node.deleteWithKey2(getStr(QStringLiteral("key")));
    } else if (c == QStringLiteral("vote")) {
      node.voteWipe();
    } else if (c == QStringLiteral("set-admin-keep")) {
      node.setAdminKeepHistory(cmd.value(QStringLiteral("enabled")).toBool());
    } else if (c == QStringLiteral("enable-join-key")) {
      QString err;
      const QString key = node.enableJoinKey(&err);
      if (!err.isEmpty()) writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                                                {QStringLiteral("code"), QStringLiteral("join-key-failed")},
                                                {QStringLiteral("message"), err}});
      else writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("join-key-created")},
                                 {QStringLiteral("key"), key}});
    } else if (c == QStringLiteral("disable-join-key")) {
      node.disableJoinKey();
    } else if (c == QStringLiteral("set-chat-watermark")) {
      node.setChatWatermark(cmd.value(QStringLiteral("mode")).toString());
    } else if (c == QStringLiteral("set-onion-only")) {
      node.setOnionOnly(cmd.value(QStringLiteral("enabled")).toBool());
    } else if (c == QStringLiteral("set-ip-ban-enabled")) {
      node.setIpBanEnabled(cmd.value(QStringLiteral("enabled")).toBool());
    } else if (c == QStringLiteral("ban-ip")) {
      node.banIp(getStr(QStringLiteral("ip")));
    } else if (c == QStringLiteral("unban-ip")) {
      node.unbanIp(getStr(QStringLiteral("ip")));
    } else if (c == QStringLiteral("ban-member")) {
      node.banMember(getStr(QStringLiteral("sid")));
    } else if (c == QStringLiteral("list-ip-bans")) {
      node.listIpBans();
    } else if (c == QStringLiteral("leave")) {
      node.leave();
    } else if (c == QStringLiteral("quit")) {
      node.close();
      QCoreApplication::exit(0);
    }
  };

  std::thread reader([&node, &handleCommand]() {
    char buffer[65536];
    while (std::fgets(buffer, sizeof(buffer), stdin)) {
      QByteArray line(buffer);
      line = line.trimmed();
      if (line.isEmpty()) continue;
      QJsonParseError err{};
      const QJsonDocument doc = QJsonDocument::fromJson(line, &err);
      if (err.error != QJsonParseError::NoError || !doc.isObject()) {
        writeLine(QJsonObject{{QStringLiteral("event"), QStringLiteral("error")},
                              {QStringLiteral("code"), QStringLiteral("bad-command")},
                              {QStringLiteral("message"), QString::fromUtf8(line)}});
        continue;
      }
      const QJsonObject cmd = doc.object();
      QMetaObject::invokeMethod(&node, [&handleCommand, cmd]() { handleCommand(cmd); },
                                Qt::QueuedConnection);
    }
    QMetaObject::invokeMethod(&node, []() {
      QCoreApplication::exit(0);
    }, Qt::QueuedConnection);
  });
  reader.detach();

  if (create) node.createRoom(room, pass, nick, requireJoinKey);
  else node.joinRoom(room, pass, nick, joinKey);
  return app.exec();
}
