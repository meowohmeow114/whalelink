#include "v3_node.hpp"

#include <QAbstractSocket>
#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDebug>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QNetworkInterface>
#include <QNetworkProxy>
#include <QRegularExpression>
#include <QTimer>
#include <QUrl>
#include <QWebSocket>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

#include <cstring>
#include <array>

#include "v2_crypto.hpp"

namespace whalelink {
namespace v3 {

using Member = V3Member;
using Session = V3Session;
using Transfer = V3Transfer;
using ManagedFile = V3ManagedFile;

namespace {

QJsonValue jnum(qint64 value) { return QJsonValue(static_cast<double>(value)); }

bool isHex32(const QString& s) {
  if (s.size() != 32) return false;
  for (const QChar c : s) {
    const ushort u = c.unicode();
    if (!((u >= '0' && u <= '9') || (u >= 'a' && u <= 'f'))) return false;
  }
  return true;
}

QString normalizeHubUrl(const QString& raw) {
  QString s = raw.trimmed();
  if (s.isEmpty()) throw Error(QStringLiteral("请填写房间 Hub 地址"));
  if (s.startsWith(QStringLiteral("http://"), Qt::CaseInsensitive)) s = QStringLiteral("ws://") + s.mid(7);
  else if (s.startsWith(QStringLiteral("https://"), Qt::CaseInsensitive)) s = QStringLiteral("wss://") + s.mid(8);
  if (!s.startsWith(QStringLiteral("ws://"), Qt::CaseInsensitive) &&
      !s.startsWith(QStringLiteral("wss://"), Qt::CaseInsensitive)) {
    throw Error(QStringLiteral("Hub 地址必须是 ws:// 或 wss://"));
  }
  QUrl url(s);
  if (!url.isValid() || url.host().isEmpty()) throw Error(QStringLiteral("Hub 地址格式不正确"));
  if (url.path().isEmpty() || url.path() == QStringLiteral("/")) url.setPath(QStringLiteral("/room"));
  QString out = url.toString(QUrl::FullyEncoded);
  if (out.endsWith(QLatin1Char('/'))) out.chop(1);
  return out;
}

bool isInsideDir(const QString& root, const QString& target) {
  if (root.isEmpty() || target.isEmpty()) return false;
  QString r = QDir::cleanPath(QDir(root).absolutePath());
  QString t = QDir::cleanPath(QFileInfo(target).absoluteFilePath());
  if (!r.endsWith(QLatin1Char('/'))) r += QLatin1Char('/');
  return t.startsWith(r, Qt::CaseInsensitive);
}

QString sha256File(const QString& path, bool* ok = nullptr) {
  QFile f(path);
  if (!f.open(QIODevice::ReadOnly)) {
    if (ok) *ok = false;
    return QString();
  }
  QCryptographicHash hash(QCryptographicHash::Sha256);
  if (!hash.addData(&f)) {
    if (ok) *ok = false;
    return QString();
  }
  if (ok) *ok = true;
  return QString::fromLatin1(hash.result().toHex());
}

bool activeFileStatus(const QString& s) {
  return s == QStringLiteral("offering") || s == QStringLiteral("offered") ||
         s == QStringLiteral("accepted") || s == QStringLiteral("sending") ||
         s == QStringLiteral("receiving");
}

QByteArray randomBytes(int n) {
  return QByteArray::fromHex(randomHex(n).toLatin1());
}

QByteArray aesGcmEncryptChunk(const QByteArray& keyBytes, const QByteArray& nonce,
                              const QByteArray& aad, const QByteArray& plain,
                              bool* ok) {
  if (ok) *ok = false;
  if (keyBytes.size() != 32 || nonce.size() != 12) return QByteArray();
  std::array<unsigned char, 32> key{};
  std::array<unsigned char, 12> n{};
  std::memcpy(key.data(), keyBytes.constData(), 32);
  std::memcpy(n.data(), nonce.constData(), 12);
  AesGcmCiphertext ct;
  if (!aes256GcmEncrypt(key, n, std::string(aad.constData(), aad.size()),
                        std::string(plain.constData(), plain.size()), ct)) {
    return QByteArray();
  }
  QByteArray out;
  out.append(reinterpret_cast<const char*>(ct.ciphertext.data()), int(ct.ciphertext.size()));
  out.append(reinterpret_cast<const char*>(ct.tag.data()), 16);
  if (ok) *ok = true;
  return out;
}

QByteArray aesGcmDecryptChunk(const QByteArray& keyBytes, const QByteArray& nonce,
                              const QByteArray& aad, const QByteArray& data,
                              bool* ok) {
  if (ok) *ok = false;
  if (keyBytes.size() != 32 || nonce.size() != 12 || data.size() < 16) return QByteArray();
  std::array<unsigned char, 32> key{};
  std::array<unsigned char, 12> n{};
  std::memcpy(key.data(), keyBytes.constData(), 32);
  std::memcpy(n.data(), nonce.constData(), 12);
  AesGcmCiphertext ct;
  ct.ciphertext.assign(reinterpret_cast<const unsigned char*>(data.constData()),
                       reinterpret_cast<const unsigned char*>(data.constData()) + data.size() - 16);
  std::memcpy(ct.tag.data(), data.constData() + data.size() - 16, 16);
  std::string plain;
  if (!aes256GcmDecrypt(key, n, std::string(aad.constData(), aad.size()), ct, plain)) {
    return QByteArray();
  }
  if (ok) *ok = true;
  return QByteArray(plain.data(), int(plain.size()));
}

QString normalizeMac(QString mac) {
  mac.remove(QRegularExpression(QStringLiteral("[^0-9a-fA-F]")));
  mac = mac.toUpper();
  if (mac.size() != 12) return QStringLiteral("00:00:00:00:00:00");
  QStringList parts;
  for (int i = 0; i < 12; i += 2) parts << mac.mid(i, 2);
  return parts.join(QLatin1Char(':'));
}

QString normalizeIp(QString ip) {
  ip = ip.trimmed();
  if (ip.startsWith(QLatin1Char('[')) && ip.endsWith(QLatin1Char(']'))) ip = ip.mid(1, ip.size() - 2);
  if (ip.startsWith(QStringLiteral("::ffff:"), Qt::CaseInsensitive)) ip = ip.mid(7);
  return ip.isEmpty() ? QStringLiteral("0.0.0.0") : ip;
}

void localWatermarkInfo(QString* ip, QString* mac) {
  const QString envIp = qEnvironmentVariable("WHALELINK_WATERMARK_IP").trimmed();
  const QString envMac = qEnvironmentVariable("WHALELINK_WATERMARK_MAC").trimmed();
  if (!envIp.isEmpty() || !envMac.isEmpty()) {
    *ip = normalizeIp(envIp.isEmpty() ? QStringLiteral("127.0.0.1") : envIp);
    *mac = normalizeMac(envMac.isEmpty() ? QStringLiteral("00:00:00:00:00:00") : envMac);
    return;
  }
  QString fallbackIp;
  QString fallbackMac;
  const QList<QNetworkInterface> interfaces = QNetworkInterface::allInterfaces();
  for (const QNetworkInterface& iface : interfaces) {
    const QNetworkInterface::InterfaceFlags flags = iface.flags();
    if (!(flags & QNetworkInterface::IsUp) || !(flags & QNetworkInterface::IsRunning)) continue;
    if (flags & QNetworkInterface::IsLoopBack) continue;
    const QString hw = iface.hardwareAddress();
    if (hw.isEmpty() || hw == QStringLiteral("00:00:00:00:00:00")) continue;
    const QList<QNetworkAddressEntry> entries = iface.addressEntries();
    for (const QNetworkAddressEntry& entry : entries) {
      const QHostAddress addr = entry.ip();
      if (addr.protocol() == QAbstractSocket::IPv4Protocol && !addr.isLoopback()) {
        *ip = normalizeIp(addr.toString());
        *mac = normalizeMac(hw);
        return;
      }
      if (fallbackIp.isEmpty() && !addr.isLoopback()) {
        fallbackIp = normalizeIp(addr.toString());
        fallbackMac = normalizeMac(hw);
      }
    }
  }
  if (!fallbackIp.isEmpty()) {
    *ip = fallbackIp;
    *mac = fallbackMac;
    return;
  }
  *ip = QStringLiteral("127.0.0.1");
  *mac = QStringLiteral("00:00:00:00:00:00");
}

bool applyWatermarkFile(const QString& path, const QString& fileId, qint64* newSize,
                        QString* newSha) {
  QString ip;
  QString mac;
  localWatermarkInfo(&ip, &mac);
  QJsonObject meta;
  meta.insert(QStringLiteral("v"), 1);
  meta.insert(QStringLiteral("ip"), ip);
  meta.insert(QStringLiteral("mac"), mac);
  meta.insert(QStringLiteral("fileId"), fileId);
  meta.insert(QStringLiteral("receivedAt"),
              QDateTime::currentDateTimeUtc().toString(Qt::ISODateWithMs));
  const QByteArray payload = QJsonDocument(meta).toJson(QJsonDocument::Compact);
  const QByteArray trailer = QByteArrayLiteral("\n-----WHALELINK-WATERMARK-----\n") + payload +
                             QByteArrayLiteral("\n-----END-WHALELINK-WATERMARK-----\n");
  QFile file(path);
  if (!file.open(QIODevice::ReadWrite)) return false;
  if (!file.seek(file.size())) return false;
  if (file.write(trailer) != trailer.size()) return false;
  if (!file.flush()) return false;
  *newSize = file.size();
  file.close();
  bool ok = false;
  const QString sha = sha256File(path, &ok);
  if (!ok) return false;
  *newSha = sha;
  return true;
}

}  // namespace

V3Node::V3Node(QObject* parent) : QObject(parent) {
  nick_ = QStringLiteral("鲸友");
  downloadsDir_ = QDir::home().filePath(QStringLiteral("Downloads"));
  const QString config = qEnvironmentVariable("WHALELINK_CONFIG_DIR").trimmed();
  Q_UNUSED(config);
}

V3Node::~V3Node() {
  intentionalLeave_ = true;
  if (ws_) {
    ws_->disconnect(this);
    ws_->close();
    ws_->deleteLater();
    ws_ = nullptr;
  }
  for (Transfer* t : transfers_) {
    cleanupTransferFiles(t);
    delete t;
  }
  transfers_.clear();
}

QStringList V3Node::memberSids() const {
  QStringList out;
  for (auto it = members_.constBegin(); it != members_.constEnd(); ++it) out << it.key();
  return out;
}

void V3Node::setNickname(const QString& nick) { nick_ = nick; }
void V3Node::setHubUrl(const QString& url) { hubUrl_ = url.trimmed(); }
void V3Node::setSocksProxy(const QString& proxy) { socksProxy_ = proxy.trimmed(); }

void V3Node::resetTransportState() {
  members_.clear();
  sessions_.clear();
  pendingMessages_.clear();
  seenIds_.clear();
  room_ = QJsonObject();
  epoch_ = 0;
  isAdmin_ = false;
}

void V3Node::prepareSession(const QString& room, const QString& passphrase,
                            const QString& nick) {
  cleanupFileState(false);
  resetTransportState();
  history_.clear();
  if (ws_) {
    ws_->disconnect(this);
    ws_->close();
    ws_->deleteLater();
    ws_ = nullptr;
  }
  connected_ = false;
  joined_ = false;
  intentionalLeave_ = false;
  connecting_ = true;
  roomName_ = room.trimmed();
  if (roomName_.isEmpty()) throw Error(QStringLiteral("请填写房间名"));
  if (passphrase.isEmpty()) throw Error(QStringLiteral("请填写房间口令"));
  keys_ = deriveV3RoomKeys(roomName_, passphrase);
  profileKeys_ = createProfileKeys();
  sid_ = randomHex(16);
  QString useNick = sanitizeNick(nick);
  if (useNick.isEmpty()) useNick = generateAnonymousNick();
  nick_ = useNick;
  profile_ = makePublicProfile(sid_, nick_, profileKeys_, keys_.authKey);
  profile_.insert(QStringLiteral("onion"), onion_);
}

bool V3Node::canSend(QString* err) const {
  if (!joined_) {
    if (err) *err = QStringLiteral("请先加入房间");
    return false;
  }
  if (room_.value(QStringLiteral("onionOnly")).toBool() && !onion_) {
    if (err) *err = QStringLiteral("管理员已开启仅限洋葱网络聊天，请通过 Tor/SOCKS5 连接后再发送");
    return false;
  }
  return true;
}

void V3Node::openSocket() {
  ws_ = new QWebSocket(QString(), QWebSocketProtocol::VersionLatest, this);
  if (!socksProxy_.isEmpty()) {
    QUrl proxyUrl(socksProxy_);
    if (proxyUrl.scheme().startsWith(QStringLiteral("socks"), Qt::CaseInsensitive) &&
        !proxyUrl.host().isEmpty()) {
      const int port = proxyUrl.port() > 0 ? proxyUrl.port() : 1080;
      ws_->setProxy(QNetworkProxy(QNetworkProxy::Socks5Proxy, proxyUrl.host(), port));
    } else {
      emit errorMessage(QStringLiteral("invalid-proxy"),
                        QStringLiteral("SOCKS5 代理格式应为 socks5://host:port"));
      connecting_ = false;
      return;
    }
  }
  connect(ws_, &QWebSocket::connected, this, [this]() {
    connected_ = true;
    emit connectedChanged(true);
    if (creating_) {
      QJsonObject admin1;
      admin1.insert(QStringLiteral("type"), QStringLiteral("init"));
      (void)admin1;
      QJsonObject joinKeyPayload;
      if (!pendingJoinKey_.isEmpty()) {
        const QString salt = randomHex(16);
        joinKeyPayload.insert(QStringLiteral("required"), true);
        joinKeyPayload.insert(QStringLiteral("salt"), salt);
        joinKeyPayload.insert(QStringLiteral("hash"), hashSecret(pendingJoinKey_, salt));
      }
      QJsonObject msg;
      msg.insert(QStringLiteral("op"), QStringLiteral("create"));
      msg.insert(QStringLiteral("tag"), keys_.roomTag);
      msg.insert(QStringLiteral("profile"), profile_);
      const QString salt1 = randomHex(16);
      const QString salt2 = randomHex(16);
      msg.insert(QStringLiteral("adminSalt1"), salt1);
      msg.insert(QStringLiteral("adminKey1Hash"), hashSecret(pendingKey1_, salt1));
      msg.insert(QStringLiteral("adminSalt2"), salt2);
      msg.insert(QStringLiteral("adminKey2Hash"), hashSecret(pendingKey2_, salt2));
      if (!pendingJoinKey_.isEmpty()) msg.insert(QStringLiteral("joinKey"), joinKeyPayload);
      msg.insert(QStringLiteral("onion"), onion_);
      sendJson(msg);
    } else {
      QJsonObject msg;
      msg.insert(QStringLiteral("op"), QStringLiteral("join"));
      msg.insert(QStringLiteral("tag"), keys_.roomTag);
      msg.insert(QStringLiteral("profile"), profile_);
      if (!joinKeyInput_.isEmpty()) msg.insert(QStringLiteral("joinKey"), joinKeyInput_);
      msg.insert(QStringLiteral("onion"), onion_);
      sendJson(msg);
    }
  });
  connect(ws_, &QWebSocket::textMessageReceived, this,
          [this](const QString& text) { handleText(text); });
  connect(ws_, &QWebSocket::disconnected, this, [this]() {
    const bool wasJoined = joined_;
    connected_ = false;
    emit connectedChanged(false);
    if (intentionalLeave_) return;
    if (connecting_ && !wasJoined) {
      connecting_ = false;
      emit errorMessage(QStringLiteral("disconnected"), QStringLiteral("与房间 Hub 的连接已断开"));
    }
    if (!wasJoined) return;
    joined_ = false;
    const bool keep = isAdmin_ && room_.value(QStringLiteral("adminKeepHistory")).toBool();
    if (keep) {
      cleanupFileState(true);
      retainHistorySnapshot();
    } else {
      cleanupFileState(false);
    }
    resetTransportState();
    if (!keep) history_.clear();
    emit left(keep);
    emit joinedChanged();
  });
  connect(ws_, QOverload<QAbstractSocket::SocketError>::of(&QWebSocket::error), this,
          [this](QAbstractSocket::SocketError) {
            if (!joined_) {
              emit errorMessage(QStringLiteral("socket-error"),
                                ws_ ? ws_->errorString() : QStringLiteral("连接失败"));
            }
          });
  ws_->open(QUrl(hubUrl_));
}

void V3Node::createRoom(const QString& room, const QString& passphrase,
                        const QString& nick, bool joinKeyRequired) {
  try {
    onion_ = !socksProxy_.trimmed().isEmpty() ||
             QUrl(hubUrl_.trimmed()).host().endsWith(QStringLiteral(".onion"), Qt::CaseInsensitive);
    hubUrl_ = normalizeHubUrl(hubUrl_);
    prepareSession(room, passphrase, nick);
    creating_ = true;
    pendingKey1_ = generateAdminKey(QStringLiteral("WLA1"));
    pendingKey2_ = generateAdminKey(QStringLiteral("WLA2"));
    pendingJoinKey_ = joinKeyRequired ? generateJoinKey() : QString();
    openSocket();
  } catch (const std::exception& e) {
    connecting_ = false;
    creating_ = false;
    emit errorMessage(QStringLiteral("create-failed"), QString::fromUtf8(e.what()));
  }
}

void V3Node::joinRoom(const QString& room, const QString& passphrase,
                      const QString& nick, const QString& joinKey) {
  try {
    onion_ = !socksProxy_.trimmed().isEmpty() ||
             QUrl(hubUrl_.trimmed()).host().endsWith(QStringLiteral(".onion"), Qt::CaseInsensitive);
    hubUrl_ = normalizeHubUrl(hubUrl_);
    joinKeyInput_ = joinKey.trimmed();
    prepareSession(room, passphrase, nick);
    creating_ = false;
    openSocket();
  } catch (const std::exception& e) {
    connecting_ = false;
    emit errorMessage(QStringLiteral("join-failed"), QString::fromUtf8(e.what()));
  }
}

void V3Node::sendJson(const QJsonObject& obj) {
  if (!ws_) return;
  ws_->sendTextMessage(QString::fromUtf8(QJsonDocument(obj).toJson(QJsonDocument::Compact)));
}

void V3Node::sendEncrypted(const QString& peerSid, const QString& kind,
                           const QJsonObject& payload, const QString& idIn) {
  QString err;
  if (!canSend(&err)) throw Error(err);
  auto it = sessions_.find(peerSid);
  if (it == sessions_.end()) throw Error(QStringLiteral("接收方不在线或安全握手尚未完成"));
  const QString id = idIn.isEmpty() ? randomHex(16) : idIn;
  const QByteArray plain = QJsonDocument(payload).toJson(QJsonDocument::Compact);
  const QJsonObject encrypted = it.value().ratchet.encrypt(plain, sid_, peerSid, epoch_, kind, id);
  QJsonObject inner;
  inner.insert(QStringLiteral("type"), QStringLiteral("msg"));
  inner.insert(QStringLiteral("id"), id);
  inner.insert(QStringLiteral("from"), sid_);
  inner.insert(QStringLiteral("to"), peerSid);
  inner.insert(QStringLiteral("epoch"), epoch_);
  inner.insert(QStringLiteral("kind"), kind);
  inner.insert(QStringLiteral("header"), encrypted.value(QStringLiteral("header")));
  inner.insert(QStringLiteral("nonce"), encrypted.value(QStringLiteral("nonce")));
  inner.insert(QStringLiteral("data"), encrypted.value(QStringLiteral("data")));
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("e2e"));
  msg.insert(QStringLiteral("to"), peerSid);
  msg.insert(QStringLiteral("payload"), inner);
  sendJson(msg);
}

void V3Node::handleText(const QString& text) {
  if (intentionalLeave_ || !connected_) return;
  QJsonParseError err{};
  const QJsonDocument doc = QJsonDocument::fromJson(text.toUtf8(), &err);
  if (err.error != QJsonParseError::NoError || !doc.isObject()) return;
  handleHubMessage(doc.object());
}

void V3Node::handleHubMessage(const QJsonObject& msg) {
  const QString type = msg.value(QStringLiteral("type")).toString();
  if (type == QStringLiteral("joined")) {
    handleJoined(msg);
  } else if (type == QStringLiteral("member-joined")) {
    const QJsonObject p = msg.value(QStringLiteral("member")).toObject();
    const QString psid = p.value(QStringLiteral("sid")).toString();
    const bool isNew = !members_.contains(psid);
    addMember(p, p.value(QStringLiteral("isAdmin")).toBool());
    if (isNew && members_.contains(psid)) {
      const Member m = members_.value(psid);
      emit memberJoined(m.sid, m.nick, m.isAdmin, m.onion);
      emit systemMessage(m.nick + QStringLiteral(" 加入了房间"));
    }
  } else if (type == QStringLiteral("member-left")) {
    const QString psid = msg.value(QStringLiteral("sid")).toString();
    const Member m = members_.value(psid);
    const QString nick = m.nick.isEmpty() ? QStringLiteral("成员") : m.nick;
    dropPeerTransfers(psid);
    members_.remove(psid);
    sessions_.remove(psid);
    pendingMessages_.remove(psid);
    emit memberLeft(psid, nick);
    emit systemMessage(nick + QStringLiteral(" 离开了房间"));
  } else if (type == QStringLiteral("e2e")) {
    handleE2E(msg);
  } else if (type == QStringLiteral("history-wipe")) {
    const int newEpoch = msg.value(QStringLiteral("epoch")).toInt(epoch_ + 1);
    handleHistoryWipe(newEpoch, msg.value(QStringLiteral("reason")).toString(QStringLiteral("vote")));
  } else if (type == QStringLiteral("vote-update")) {
    emit voteUpdate(msg.value(QStringLiteral("votes")).toInt(0),
                    msg.value(QStringLiteral("needed")).toInt(1),
                    msg.value(QStringLiteral("total")).toInt(members_.size() + 1),
                    msg.value(QStringLiteral("alreadyVoted")).toBool(false));
  } else if (type == QStringLiteral("admin-claim-result")) {
    if (msg.value(QStringLiteral("ok")).toBool(false)) {
      isAdmin_ = true;
      emit adminClaimResult(true, QString());
      restoreRetainedIfPossible();
      emit roomConfigChanged();
    } else {
      emit adminClaimResult(false, msg.value(QStringLiteral("message")).toString(QStringLiteral("管理员密钥错误")));
    }
  } else if (type == QStringLiteral("admin-granted")) {
    const QString psid = msg.value(QStringLiteral("sid")).toString();
    if (psid == sid_) {
      isAdmin_ = true;
    } else if (members_.contains(psid)) {
      Member m = members_.value(psid);
      m.isAdmin = true;
      members_.insert(psid, m);
    }
    emit roomConfigChanged();
  } else if (type == QStringLiteral("room-config")) {
    QJsonObject merged = room_;
    for (auto it = msg.constBegin(); it != msg.constEnd(); ++it) {
      if (it.key() != QStringLiteral("type")) merged.insert(it.key(), it.value());
    }
    room_ = merged;
    if (!room_.value(QStringLiteral("adminKeepHistory")).toBool(false) && hasRetained_) {
      discardRetained();
    }
    emit roomConfigChanged();
  } else if (type == QStringLiteral("ip-bans")) {
    QStringList bans;
    const QJsonArray arr = msg.value(QStringLiteral("bans")).toArray();
    for (const QJsonValue& v : arr) bans << v.toString();
    emit ipBans(msg.value(QStringLiteral("enabled")).toBool(false), bans);
  } else if (type == QStringLiteral("join-key-result")) {
    emit joinKeyResult(msg.value(QStringLiteral("ok")).toBool(false),
                       msg.value(QStringLiteral("joinKeyRequired")).toBool(false));
  } else if (type == QStringLiteral("error")) {
    const QString code = msg.value(QStringLiteral("code")).toString(QStringLiteral("error"));
    const QString message = msg.value(QStringLiteral("message")).toString(QStringLiteral("房间 Hub 出错"));
    if (connecting_ && !joined_) {
      connecting_ = false;
      emit errorMessage(code, message);
    } else {
      emit errorMessage(code, message);
    }
  } else if (type == QStringLiteral("left")) {
    // handled by local leave()/close()
  }
}

void V3Node::handleJoined(const QJsonObject& msg) {
  const QJsonObject self = msg.value(QStringLiteral("self")).toObject();
  if (self.value(QStringLiteral("sid")).toString() != sid_) {
    emit errorMessage(QStringLiteral("sid-mismatch"), QStringLiteral("房间 Hub 返回的会话 ID 不匹配"));
    return;
  }
  connecting_ = false;
  joined_ = true;
  room_ = msg.value(QStringLiteral("room")).toObject();
  epoch_ = room_.value(QStringLiteral("epoch")).toInt(1);
  isAdmin_ = self.value(QStringLiteral("isAdmin")).toBool(false);
  members_.clear();
  sessions_.clear();
  pendingMessages_.clear();
  const QJsonArray arr = msg.value(QStringLiteral("members")).toArray();
  for (const QJsonValue& v : arr) {
    const QJsonObject p = v.toObject();
    if (p.value(QStringLiteral("sid")).toString() == sid_) continue;
    addMember(p, p.value(QStringLiteral("isAdmin")).toBool(false));
  }
  emit joinedChanged();
  if (creating_) {
    creating_ = false;
    discardRetained();
    emit keysCreated(pendingKey1_, pendingKey2_, pendingJoinKey_);
    pendingKey1_.clear();
    pendingKey2_.clear();
    pendingJoinKey_.clear();
  } else if (hasRetained_) {
    if (roomName_ != retainedRoom_ || epoch_ != retainedEpoch_ ||
        !room_.value(QStringLiteral("adminKeepHistory")).toBool(false)) {
      discardRetained();
    } else if (isAdmin_) {
      restoreRetainedIfPossible();
    }
  }
  initiateAll();
  emit roomConfigChanged();
}

void V3Node::addMember(const QJsonObject& profile, bool isAdmin) {
  const QString psid = profile.value(QStringLiteral("sid")).toString();
  if (psid.isEmpty() || psid == sid_ || !isHex32(psid)) return;
  if (!verifyProfileAuth(keys_.authKey, profile)) {
    emit errorMessage(QStringLiteral("profile-auth-failed"), QStringLiteral("成员资料认证失败，已忽略该成员"));
    return;
  }
  const QString pnick = sanitizeNick(profile.value(QStringLiteral("nick")).toString());
  const bool onion = profile.value(QStringLiteral("onion")).toBool(false);
  if (members_.contains(psid)) {
    Member m = members_.value(psid);
    m.isAdmin = isAdmin;
    m.onion = onion;
    members_.insert(psid, m);
    return;
  }
  Member m;
  m.sid = psid;
  m.nick = pnick;
  m.profile = profile;
  m.profile.insert(QStringLiteral("nick"), pnick);
  m.isAdmin = isAdmin;
  m.onion = onion;
  members_.insert(psid, m);
  maybeInitiate(m);
}

void V3Node::initiateAll() {
  const QList<Member> list = members_.values();
  for (const Member& m : list) maybeInitiate(m);
}

void V3Node::maybeInitiate(const Member& peer) {
  if (peer.sid.isEmpty() || peer.sid == sid_) return;
  if (sessions_.contains(peer.sid)) return;
  if (!(sid_ < peer.sid)) return;
  if (room_.value(QStringLiteral("onionOnly")).toBool() && !onion_) return;
  try {
    InitiatorSession init = createInitiatorSession(profileKeys_, sid_, peer.profile, epoch_, keys_.authKey);
    Session s;
    s.peer = peer;
    s.ratchet = init.ratchet;
    sessions_.insert(peer.sid, s);
    QJsonObject msg;
    msg.insert(QStringLiteral("op"), QStringLiteral("e2e"));
    msg.insert(QStringLiteral("to"), peer.sid);
    msg.insert(QStringLiteral("payload"), init.initPacket);
    sendJson(msg);
    emit systemMessage(QStringLiteral("与 ") + peer.nick + QStringLiteral(" 的安全握手已发起"));
  } catch (const std::exception& e) {
    emit errorMessage(QStringLiteral("handshake-failed"),
                      QStringLiteral("握手失败：") + QString::fromUtf8(e.what()));
  }
}

void V3Node::handleE2E(const QJsonObject& msg) {
  if (!joined_) return;
  const QString from = msg.value(QStringLiteral("from")).toString();
  const QString to = msg.value(QStringLiteral("to")).toString();
  if (from.isEmpty() || to != sid_) return;
  if (!members_.contains(from)) return;
  const Member peer = members_.value(from);
  const QJsonObject payload = msg.value(QStringLiteral("payload")).toObject();
  if (payload.isEmpty()) return;
  const QString ptype = payload.value(QStringLiteral("type")).toString();
  if (ptype == QStringLiteral("init")) {
    if (sessions_.contains(peer.sid)) return;
    try {
      AcceptorSession accepted = acceptInitiatorSession(profileKeys_, sid_, peer.profile, epoch_, keys_.authKey, payload);
      Session s;
      s.peer = peer;
      s.ratchet = accepted.ratchet;
      sessions_.insert(peer.sid, s);
      const QList<QJsonObject> queued = pendingMessages_.take(peer.sid);
      for (const QJsonObject& q : queued) handleMessagePayload(peer, q);
      emit systemMessage(QStringLiteral("与 ") + peer.nick + QStringLiteral(" 的安全握手已完成"));
    } catch (const std::exception& e) {
      emit errorMessage(QStringLiteral("handshake-invalid"),
                        QStringLiteral("拒绝无效握手：") + QString::fromUtf8(e.what()));
    }
    return;
  }
  if (ptype == QStringLiteral("msg")) {
    if (!sessions_.contains(peer.sid)) {
      QList<QJsonObject> queue = pendingMessages_.value(peer.sid);
      if (queue.size() >= 200) return;
      queue.append(payload);
      pendingMessages_.insert(peer.sid, queue);
      return;
    }
    handleMessagePayload(peer, payload);
  }
}

void V3Node::handleMessagePayload(const Member& peer, const QJsonObject& payload) {
  auto it = sessions_.find(peer.sid);
  if (it == sessions_.end()) return;
  const QString id = payload.value(QStringLiteral("id")).toString();
  const QString from = payload.value(QStringLiteral("from")).toString();
  const QString to = payload.value(QStringLiteral("to")).toString();
  const int epoch = payload.value(QStringLiteral("epoch")).toInt(-1);
  const QString kind = payload.value(QStringLiteral("kind")).toString();
  const QJsonObject header = payload.value(QStringLiteral("header")).toObject();
  if (from != peer.sid || to != sid_) return;
  if (epoch != epoch_) return;
  if (!isHex32(id) || header.isEmpty()) return;
  static const QStringList kinds = {
      QStringLiteral("chat"), QStringLiteral("history"),
      QStringLiteral("file-offer"), QStringLiteral("file-accept"),
      QStringLiteral("file-reject"), QStringLiteral("file-cancel"),
      QStringLiteral("file-manifest"), QStringLiteral("file-chunk"),
      QStringLiteral("file-ack")};
  if (!kinds.contains(kind)) return;
  const QString seenKey = QString::number(epoch_) + QLatin1Char(':') + from + QLatin1Char(':') + id;
  if (seenIds_.contains(seenKey)) return;
  QJsonObject env;
  env.insert(QStringLiteral("header"), header);
  env.insert(QStringLiteral("nonce"), payload.value(QStringLiteral("nonce")));
  env.insert(QStringLiteral("data"), payload.value(QStringLiteral("data")));
  QByteArray plain;
  try {
    plain = it.value().ratchet.decrypt(env, from, to, epoch_, kind, id);
  } catch (const std::exception&) {
    return;
  }
  rememberSeen(seenKey);
  QJsonParseError perr{};
  const QJsonDocument pd = QJsonDocument::fromJson(plain, &perr);
  if (perr.error != QJsonParseError::NoError || !pd.isObject()) return;
  const QJsonObject obj = pd.object();
  if (kind == QStringLiteral("chat")) {
    const QString text = obj.value(QStringLiteral("text")).toString();
    if (text.isEmpty() || text.size() > 4000) return;
    const qint64 ts = static_cast<qint64>(obj.value(QStringLiteral("ts")).toDouble(0));
    const qint64 useTs = ts > 0 ? ts : QDateTime::currentMSecsSinceEpoch();
    QJsonObject item;
    item.insert(QStringLiteral("id"), id);
    item.insert(QStringLiteral("kind"), QStringLiteral("chat"));
    item.insert(QStringLiteral("from"), from);
    item.insert(QStringLiteral("nick"), peer.nick);
    item.insert(QStringLiteral("text"), text);
    item.insert(QStringLiteral("ts"), jnum(useTs));
    item.insert(QStringLiteral("mine"), false);
    appendHistory(item);
    emit chatMessage(id, from, peer.nick, text, useTs, false);
    return;
  }
  if (kind == QStringLiteral("history")) {
    const QJsonArray arr = obj.value(QStringLiteral("items")).toArray();
    if (arr.size() > 200) return;
    QVariantList items;
    int index = 0;
    for (const QJsonValue& v : arr) {
      ++index;
      const QJsonObject item = v.toObject();
      const QString text = item.value(QStringLiteral("text")).toString();
      if (text.isEmpty() || text.size() > 4000) continue;
      const qint64 ts = static_cast<qint64>(item.value(QStringLiteral("ts")).toDouble(0));
      const qint64 useTs = ts > 0 ? ts : QDateTime::currentMSecsSinceEpoch();
      QString itemNick = sanitizeNick(item.value(QStringLiteral("nick")).toString(peer.nick));
      if (itemNick.isEmpty()) itemNick = peer.nick;
      QJsonObject h;
      h.insert(QStringLiteral("id"), QStringLiteral("h-") + id + QLatin1Char('-') + QString::number(index));
      h.insert(QStringLiteral("kind"), QStringLiteral("chat"));
      h.insert(QStringLiteral("from"), peer.sid);
      h.insert(QStringLiteral("nick"), itemNick);
      h.insert(QStringLiteral("text"), text);
      h.insert(QStringLiteral("ts"), jnum(useTs));
      h.insert(QStringLiteral("mine"), false);
      h.insert(QStringLiteral("historical"), true);
      appendHistory(h);
      QVariantMap map;
      map.insert(QStringLiteral("nick"), itemNick);
      map.insert(QStringLiteral("text"), text);
      map.insert(QStringLiteral("ts"), useTs);
      items.append(map);
    }
    if (!items.isEmpty()) emit historyReceived(peer.sid, peer.nick, items);
    return;
  }
  handleFilePayload(peer, kind, obj, id);
}

void V3Node::rememberSeen(const QString& key) {
  seenIds_.insert(key);
  // Keep the set bounded; arbitrary removal is safe for a session-local cache.
  while (seenIds_.size() > 5000) {
    auto it = seenIds_.begin();
    seenIds_.erase(it);
  }
}

void V3Node::appendHistory(const QJsonObject& item) {
  history_.append(item);
  while (history_.size() > 500) {
    const QJsonObject removed = history_.takeFirst();
    if (removed.value(QStringLiteral("kind")).toString() == QStringLiteral("file")) {
      const QString fileId = removed.value(QStringLiteral("fileId")).toString();
      bool referenced = false;
      for (const QJsonObject& m : history_) {
        if (m.value(QStringLiteral("kind")).toString() == QStringLiteral("file") &&
            m.value(QStringLiteral("fileId")).toString() == fileId) {
          referenced = true;
          break;
        }
      }
      if (!referenced) deleteManagedDownload(fileId);
    }
  }
}

void V3Node::syncHistoryFile(const QString& fileId, const QJsonObject& patch) {
  for (int i = 0; i < history_.size(); ++i) {
    QJsonObject item = history_.at(i);
    if (item.value(QStringLiteral("kind")).toString() == QStringLiteral("file") &&
        item.value(QStringLiteral("fileId")).toString() == fileId) {
      for (auto it = patch.constBegin(); it != patch.constEnd(); ++it) item.insert(it.key(), it.value());
      history_[i] = item;
    }
  }
}

QString V3Node::sendChat(const QString& text, QString* err) {
  QString e;
  if (!canSend(&e)) {
    if (err) *err = e;
    return QString();
  }
  const QString msg = text.trimmed();
  if (msg.isEmpty()) {
    if (err) *err = QStringLiteral("消息不能为空");
    return QString();
  }
  if (msg.size() > 4000) {
    if (err) *err = QStringLiteral("消息过长（最多 4000 字符）");
    return QString();
  }
  const QString id = randomHex(16);
  const qint64 ts = QDateTime::currentMSecsSinceEpoch();
  QJsonObject payload;
  payload.insert(QStringLiteral("type"), QStringLiteral("chat"));
  payload.insert(QStringLiteral("text"), msg);
  payload.insert(QStringLiteral("ts"), jnum(ts));
  for (auto it = sessions_.constBegin(); it != sessions_.constEnd(); ++it) {
    try {
      sendEncrypted(it.key(), QStringLiteral("chat"), payload, id);
    } catch (const std::exception& ex) {
      if (err) *err = QString::fromUtf8(ex.what());
    }
  }
  QJsonObject item;
  item.insert(QStringLiteral("id"), id);
  item.insert(QStringLiteral("kind"), QStringLiteral("chat"));
  item.insert(QStringLiteral("from"), sid_);
  item.insert(QStringLiteral("nick"), nick_);
  item.insert(QStringLiteral("text"), msg);
  item.insert(QStringLiteral("ts"), jnum(ts));
  item.insert(QStringLiteral("mine"), true);
  appendHistory(item);
  emit chatMessage(id, sid_, nick_, msg, ts, true);
  return id;
}

void V3Node::sendHistoryTo(const QString& peerSid) {
  if (!isAdmin_ || !joined_ || !sessions_.contains(peerSid)) return;
  QJsonArray items;
  int count = 0;
  for (const QJsonObject& m : history_) {
    if (m.value(QStringLiteral("kind")).toString() != QStringLiteral("chat")) continue;
    const QString text = m.value(QStringLiteral("text")).toString();
    if (text.isEmpty() || text.size() > 4000) continue;
    QJsonObject item;
    item.insert(QStringLiteral("nick"), m.value(QStringLiteral("nick")).toString());
    item.insert(QStringLiteral("text"), text);
    item.insert(QStringLiteral("ts"), m.value(QStringLiteral("ts")));
    items.append(item);
    if (++count >= 200) break;
  }
  if (items.isEmpty()) return;
  QJsonObject payload;
  payload.insert(QStringLiteral("type"), QStringLiteral("history"));
  payload.insert(QStringLiteral("items"), items);
  try {
    sendEncrypted(peerSid, QStringLiteral("history"), payload);
  } catch (const std::exception& e) {
    emit errorMessage(QStringLiteral("history-send-failed"), QString::fromUtf8(e.what()));
  }
}

// -------------------- file protocol --------------------

QString V3Node::sanitizeFileName(const QString& raw) {
  QString name = raw;
  name.replace(QLatin1Char('\\'), QLatin1Char('/'));
  name = name.section(QLatin1Char('/'), -1);
  QString out;
  for (const QChar c : name) {
    const ushort u = c.unicode();
    if (u < 0x20 || u == 0x7f || QStringLiteral("<>:\"|?*").contains(c)) out += QLatin1Char('_');
    else out += c;
  }
  while (out.endsWith(QLatin1Char('.')) || out.endsWith(QLatin1Char(' '))) out.chop(1);
  out = out.trimmed();
  if (out.size() > 180) {
    const int dot = out.lastIndexOf(QLatin1Char('.'));
    QString ext = dot > 0 ? out.mid(dot) : QString();
    if (ext.size() > 24) ext.clear();
    out = out.left(180 - ext.size()) + ext;
  }
  if (out.isEmpty() || out == QStringLiteral(".") || out == QStringLiteral("..")) out = QStringLiteral("file.bin");
  const QString base = out.section(QLatin1Char('.'), 0, 0).toUpper();
  static const QRegularExpression reserved(QStringLiteral("^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$"));
  if (reserved.match(base).hasMatch()) out = QStringLiteral("_") + out;
  return out;
}

QString V3Node::sanitizeMime(const QString& raw) {
  QString s = raw.trimmed();
  s.remove(QRegularExpression(QStringLiteral("[\\x00-\\x1f\\x7f]")));
  if (s.isEmpty() || s.size() > 120) return QStringLiteral("application/octet-stream");
  return s;
}

QString V3Node::uniqueDestination(const QString& rawName) const {
  const QString safe = sanitizeFileName(rawName);
  const int dot = safe.lastIndexOf(QLatin1Char('.'));
  const QString ext = dot > 0 ? safe.mid(dot) : QString();
  const QString base = dot > 0 ? safe.left(dot) : safe;
  QString candidate = QDir(downloadsDir()).filePath(safe);
  int n = 1;
  while (QFileInfo::exists(candidate)) {
    candidate = QDir(downloadsDir()).filePath(base + QStringLiteral(" (") + QString::number(n++) + QLatin1Char(')') + ext);
    if (n > 100000) break;
  }
  return candidate;
}

QVariantMap V3Node::publicFileInfo(Transfer* t) const {
  QVariantMap info;
  if (!t) return info;
  const qint64 transferred = t->direction == QStringLiteral("out")
                                 ? qMin<qint64>(t->size, qint64(t->ackedChunks) * t->chunkSize)
                                 : qMin<qint64>(t->size, t->receivedBytes);
  const bool downloadable = t->direction == QStringLiteral("in") &&
                            t->status == QStringLiteral("saved") && hasManagedDownload(t->fileId);
  const ManagedFile entry = managedDownloads_.value(t->fileId);
  info.insert(QStringLiteral("fileId"), t->fileId);
  info.insert(QStringLiteral("offerId"), t->fileId);
  info.insert(QStringLiteral("kind"), QStringLiteral("file"));
  info.insert(QStringLiteral("direction"), t->direction);
  info.insert(QStringLiteral("mine"), t->direction == QStringLiteral("out"));
  info.insert(QStringLiteral("peerSid"), t->peerSid);
  info.insert(QStringLiteral("peerNick"), t->peerNick);
  info.insert(QStringLiteral("name"), t->name);
  info.insert(QStringLiteral("size"), t->size);
  info.insert(QStringLiteral("mime"), t->mime);
  info.insert(QStringLiteral("sha256"), t->sha256);
  info.insert(QStringLiteral("chunkCount"), t->chunkCount);
  info.insert(QStringLiteral("chunkSize"), t->chunkSize);
  info.insert(QStringLiteral("transferred"), transferred);
  info.insert(QStringLiteral("status"), t->status);
  info.insert(QStringLiteral("error"), t->error);
  info.insert(QStringLiteral("ts"), t->ts);
  info.insert(QStringLiteral("downloadable"), downloadable);
  info.insert(QStringLiteral("savedPath"), downloadable ? entry.path : QString());
  info.insert(QStringLiteral("savedName"), downloadable ? entry.name : QString());
  info.insert(QStringLiteral("watermark"), t->watermarkKind);
  return info;
}

void V3Node::emitFile(Transfer* t) { emit fileEvent(publicFileInfo(t)); }

QString V3Node::offerFile(const QString& path, const QString& toSid, QString* err) {
  QString e;
  if (!canSend(&e)) {
    if (err) *err = e;
    return QString();
  }
  if (!members_.contains(toSid) || !sessions_.contains(toSid)) {
    if (err) *err = QStringLiteral("接收方不在线或安全握手尚未完成");
    return QString();
  }
  QFileInfo fi(path);
  if (!fi.exists() || !fi.isFile()) {
    if (err) *err = QStringLiteral("文件不存在：") + path;
    return QString();
  }
  const qint64 size = fi.size();
  if (size < 0 || size > MaxFileSize) {
    if (err) *err = QStringLiteral("文件大小必须在 0 到 512 MiB 之间");
    return QString();
  }
  bool hashOk = false;
  const QString sha = sha256File(fi.absoluteFilePath(), &hashOk);
  if (!hashOk) {
    if (err) *err = QStringLiteral("无法读取文件");
    return QString();
  }
  int activeOut = 0;
  for (Transfer* other : transfers_) {
    if (other->direction == QStringLiteral("out") && activeFileStatus(other->status)) ++activeOut;
  }
  if (activeOut >= 8) {
    if (err) *err = QStringLiteral("同时发送的文件过多，请等待现有传输结束");
    return QString();
  }
  const Member peer = members_.value(toSid);
  const QString fileId = randomHex(16);
  const QString offerId = randomHex(16);
  const qint64 ts = QDateTime::currentMSecsSinceEpoch();
  Transfer* t = new Transfer;
  t->fileId = fileId;
  t->direction = QStringLiteral("out");
  t->peerSid = toSid;
  t->peerNick = peer.nick;
  t->name = sanitizeFileName(fi.fileName());
  t->size = size;
  t->mime = sanitizeMime(QStringLiteral("application/octet-stream"));
  t->sha256 = sha;
  t->chunkCount = size == 0 ? 0 : int((size + t->chunkSize - 1) / t->chunkSize);
  t->ts = ts;
  t->expiresAt = ts + 60LL * 60 * 1000;
  t->status = QStringLiteral("offering");
  t->sourcePath = fi.absoluteFilePath();
  transfers_.insert(fileId, t);

  QJsonObject card;
  card.insert(QStringLiteral("id"), offerId);
  card.insert(QStringLiteral("kind"), QStringLiteral("file"));
  card.insert(QStringLiteral("fileId"), fileId);
  card.insert(QStringLiteral("from"), sid_);
  card.insert(QStringLiteral("nick"), nick_);
  card.insert(QStringLiteral("peerNick"), peer.nick);
  card.insert(QStringLiteral("peerSid"), toSid);
  card.insert(QStringLiteral("mine"), true);
  card.insert(QStringLiteral("direction"), QStringLiteral("out"));
  card.insert(QStringLiteral("name"), t->name);
  card.insert(QStringLiteral("size"), jnum(size));
  card.insert(QStringLiteral("mime"), t->mime);
  card.insert(QStringLiteral("sha256"), sha);
  card.insert(QStringLiteral("chunkCount"), t->chunkCount);
  card.insert(QStringLiteral("ts"), jnum(ts));
  card.insert(QStringLiteral("status"), QStringLiteral("offering"));
  appendHistory(card);

  QJsonObject payload;
  payload.insert(QStringLiteral("type"), QStringLiteral("file-offer"));
  payload.insert(QStringLiteral("fileId"), fileId);
  payload.insert(QStringLiteral("name"), t->name);
  payload.insert(QStringLiteral("size"), jnum(size));
  payload.insert(QStringLiteral("mime"), t->mime);
  payload.insert(QStringLiteral("sha256"), sha);
  payload.insert(QStringLiteral("chunkCount"), t->chunkCount);
  payload.insert(QStringLiteral("chunkSize"), t->chunkSize);
  payload.insert(QStringLiteral("expiresAt"), jnum(t->expiresAt));
  payload.insert(QStringLiteral("ts"), jnum(ts));
  try {
    sendEncrypted(toSid, QStringLiteral("file-offer"), payload, offerId);
  } catch (const std::exception& ex) {
    abortTransfer(t, false, QStringLiteral("file-cancel"), QStringLiteral("failed"),
                  QString::fromUtf8(ex.what()));
    if (err) *err = QString::fromUtf8(ex.what());
    return QString();
  }
  emitFile(t);
  return fileId;
}

void V3Node::acceptFile(const QString& fileId, QString* err) {
  Transfer* t = transfers_.value(fileId, nullptr);
  if (!t || t->direction != QStringLiteral("in")) {
    if (err) *err = QStringLiteral("文件邀请不存在");
    return;
  }
  if (t->status != QStringLiteral("offered")) {
    if (err) *err = QStringLiteral("该文件邀请已处理");
    return;
  }
  if (QDateTime::currentMSecsSinceEpoch() > t->expiresAt) {
    abortTransfer(t, true, QStringLiteral("file-reject"), QStringLiteral("failed"),
                  QStringLiteral("文件邀请已过期"));
    if (err) *err = QStringLiteral("文件邀请已过期");
    return;
  }
  try {
    QJsonObject payload;
    payload.insert(QStringLiteral("type"), QStringLiteral("file-accept"));
    payload.insert(QStringLiteral("fileId"), fileId);
    sendEncrypted(t->peerSid, QStringLiteral("file-accept"), payload);
  } catch (const std::exception& e) {
    abortTransfer(t, false, QStringLiteral("file-cancel"), QStringLiteral("failed"),
                  QString::fromUtf8(e.what()));
    if (err) *err = QString::fromUtf8(e.what());
    return;
  }
  t->status = QStringLiteral("accepted");
  syncHistoryFile(fileId, QJsonObject{{QStringLiteral("status"), t->status}});
  emitFile(t);
}

void V3Node::rejectFile(const QString& fileId) {
  Transfer* t = transfers_.value(fileId, nullptr);
  if (!t || t->direction != QStringLiteral("in")) return;
  if (t->status != QStringLiteral("offered") && t->status != QStringLiteral("accepted")) return;
  abortTransfer(t, true, QStringLiteral("file-reject"), QStringLiteral("rejected"), QString());
}

void V3Node::cancelFile(const QString& fileId) {
  Transfer* t = transfers_.value(fileId, nullptr);
  if (!t || !activeFileStatus(t->status)) return;
  abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("cancelled"), QString());
}

void V3Node::handleFilePayload(const Member& peer, const QString& kind,
                               const QJsonObject& obj, const QString& msgId) {
  const QString fileId = obj.value(QStringLiteral("fileId")).toString();
  if (!isHex32(fileId)) return;
  Transfer* t = transfers_.value(fileId, nullptr);
  if (!t) {
    if (kind == QStringLiteral("file-offer")) handleFileOffer(peer, obj, msgId);
    return;
  }
  if (t->peerSid != peer.sid) return;
  if (kind == QStringLiteral("file-accept")) {
    if (t->direction != QStringLiteral("out") || t->status != QStringLiteral("offering")) return;
    if (QDateTime::currentMSecsSinceEpoch() > t->expiresAt) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件邀请已过期"));
      return;
    }
    startSending(t);
  } else if (kind == QStringLiteral("file-reject")) {
    if (t->direction == QStringLiteral("out") &&
        (t->status == QStringLiteral("offering") || t->status == QStringLiteral("sending"))) {
      abortTransfer(t, false, QStringLiteral("file-cancel"), QStringLiteral("rejected"), QStringLiteral("对方拒绝了文件"));
    }
  } else if (kind == QStringLiteral("file-cancel")) {
    if (activeFileStatus(t->status)) {
      abortTransfer(t, false, QStringLiteral("file-cancel"), QStringLiteral("cancelled"), QStringLiteral("对方已取消传输"));
    }
  } else if (kind == QStringLiteral("file-manifest")) {
    handleFileManifest(t, obj);
  } else if (kind == QStringLiteral("file-chunk")) {
    handleFileChunk(t, obj);
  } else if (kind == QStringLiteral("file-ack")) {
    handleFileAck(t, obj);
  }
}

void V3Node::handleFileOffer(const Member& peer, const QJsonObject& obj, const QString& msgId) {
  const QString fileId = obj.value(QStringLiteral("fileId")).toString();
  if (!isHex32(fileId) || transfers_.contains(fileId)) return;
  const qint64 size = static_cast<qint64>(obj.value(QStringLiteral("size")).toDouble(-1));
  if (size < 0 || size > MaxFileSize) return;
  const QString sha = obj.value(QStringLiteral("sha256")).toString().toLower();
  if (sha.size() != 64) return;
  const QString rawName = obj.value(QStringLiteral("name")).toString().left(512);
  if (rawName.trimmed().isEmpty()) return;
  const int chunkCount = size == 0 ? 0 : int((size + 65535) / 65536);
  if (obj.value(QStringLiteral("chunkCount")).toInt(-1) != chunkCount) return;
  if (obj.value(QStringLiteral("chunkSize")).toInt(-1) != 64 * 1024) return;
  int activeIn = 0;
  for (Transfer* other : transfers_) {
    if (other->direction == QStringLiteral("in") && activeFileStatus(other->status)) ++activeIn;
  }
  if (activeIn >= 16) return;
  const qint64 ts = static_cast<qint64>(obj.value(QStringLiteral("ts")).toDouble(0));
  Transfer* t = new Transfer;
  t->fileId = fileId;
  t->direction = QStringLiteral("in");
  t->peerSid = peer.sid;
  t->peerNick = peer.nick;
  t->name = sanitizeFileName(rawName);
  t->size = size;
  t->mime = sanitizeMime(obj.value(QStringLiteral("mime")).toString());
  t->sha256 = sha;
  t->chunkCount = chunkCount;
  t->ts = ts > 0 ? ts : QDateTime::currentMSecsSinceEpoch();
  t->expiresAt = QDateTime::currentMSecsSinceEpoch() + 60LL * 60 * 1000;
  t->status = QStringLiteral("offered");
  transfers_.insert(fileId, t);

  QJsonObject card;
  card.insert(QStringLiteral("id"), msgId);
  card.insert(QStringLiteral("kind"), QStringLiteral("file"));
  card.insert(QStringLiteral("fileId"), fileId);
  card.insert(QStringLiteral("from"), peer.sid);
  card.insert(QStringLiteral("nick"), peer.nick);
  card.insert(QStringLiteral("peerNick"), peer.nick);
  card.insert(QStringLiteral("peerSid"), peer.sid);
  card.insert(QStringLiteral("mine"), false);
  card.insert(QStringLiteral("direction"), QStringLiteral("in"));
  card.insert(QStringLiteral("name"), t->name);
  card.insert(QStringLiteral("size"), jnum(size));
  card.insert(QStringLiteral("mime"), t->mime);
  card.insert(QStringLiteral("sha256"), sha);
  card.insert(QStringLiteral("chunkCount"), chunkCount);
  card.insert(QStringLiteral("ts"), jnum(t->ts));
  card.insert(QStringLiteral("status"), QStringLiteral("offered"));
  appendHistory(card);
  emitFile(t);
}

void V3Node::startSending(Transfer* t) {
  if (!t || t->status != QStringLiteral("offering") || t->direction != QStringLiteral("out")) return;
  t->status = QStringLiteral("sending");
  t->ackedChunks = 0;
  t->nextIndex = 0;
  t->fileKey = randomBytes(32);
  t->handle = new QFile(t->sourcePath);
  if (!t->handle->open(QIODevice::ReadOnly)) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("发送准备失败"));
    return;
  }
  QJsonObject payload;
  payload.insert(QStringLiteral("type"), QStringLiteral("file-manifest"));
  payload.insert(QStringLiteral("fileId"), t->fileId);
  payload.insert(QStringLiteral("fileKey"), QString::fromLatin1(t->fileKey.toBase64()));
  payload.insert(QStringLiteral("chunkSize"), t->chunkSize);
  payload.insert(QStringLiteral("chunkCount"), t->chunkCount);
  payload.insert(QStringLiteral("size"), jnum(t->size));
  payload.insert(QStringLiteral("sha256"), t->sha256);
  try {
    sendEncrypted(t->peerSid, QStringLiteral("file-manifest"), payload);
  } catch (const std::exception& e) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QString::fromUtf8(e.what()));
    return;
  }
  syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status}});
  emitFile(t);
  if (t->chunkCount == 0) {
    finishOutgoing(t);
    return;
  }
  t->timer = new QTimer(this);
  connect(t->timer, &QTimer::timeout, this, [this, t]() { fileTick(t); });
  t->timer->start(40);
  fileTick(t);
}

void V3Node::fileTick(Transfer* t) {
  if (!t || t->status != QStringLiteral("sending")) {
    if (t && t->timer) {
      t->timer->stop();
      t->timer->deleteLater();
      t->timer = nullptr;
    }
    return;
  }
  try {
    if (t->nextIndex < t->chunkCount && t->nextIndex - t->ackedChunks < 16) {
      const int index = t->nextIndex;
      sendFileChunk(t, index);
      ++t->nextIndex;
      if (t->nextIndex >= t->chunkCount && t->timer) {
        t->timer->stop();
        t->timer->deleteLater();
        t->timer = nullptr;
      }
    }
  } catch (const std::exception&) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("发送分块失败"));
  }
}

void V3Node::sendFileChunk(Transfer* t, int index) {
  const qint64 offset = qint64(index) * t->chunkSize;
  const qint64 len = index == t->chunkCount - 1 ? t->size - offset : t->chunkSize;
  if (len < 0 || len > t->chunkSize || !t->handle) throw Error(QStringLiteral("分块长度无效"));
  if (!t->handle->seek(offset)) throw Error(QStringLiteral("读取暂存文件失败"));
  QByteArray plain(len, '\0');
  qint64 got = 0;
  while (got < len) {
    const qint64 n = t->handle->read(plain.data() + got, len - got);
    if (n <= 0) throw Error(QStringLiteral("读取暂存文件失败"));
    got += n;
  }
  const QByteArray nonce = randomBytes(12);
  const QByteArray key = fileChunkKey(t->fileKey, t->fileId, sid_, t->peerSid, index);
  const QByteArray aad = fileChunkAad(t->fileId, sid_, t->peerSid, index, t->chunkCount, t->sha256);
  bool ok = false;
  const QByteArray encrypted = aesGcmEncryptChunk(key, nonce, aad, plain, &ok);
  if (!ok) throw Error(QStringLiteral("分块加密失败"));
  QJsonObject payload;
  payload.insert(QStringLiteral("type"), QStringLiteral("file-chunk"));
  payload.insert(QStringLiteral("fileId"), t->fileId);
  payload.insert(QStringLiteral("index"), index);
  payload.insert(QStringLiteral("nonce"), QString::fromLatin1(nonce.toBase64()));
  payload.insert(QStringLiteral("data"), QString::fromLatin1(encrypted.toBase64()));
  sendEncrypted(t->peerSid, QStringLiteral("file-chunk"), payload);
}

void V3Node::handleFileAck(Transfer* t, const QJsonObject& obj) {
  if (t->direction != QStringLiteral("out") || t->status != QStringLiteral("sending")) return;
  const int next = obj.value(QStringLiteral("next")).toInt(-1);
  if (next < 0 || next > t->chunkCount) return;
  if (next > t->ackedChunks) {
    t->ackedChunks = next;
    syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status}});
    emitFile(t);
  }
  if (t->ackedChunks >= t->chunkCount && t->nextIndex >= t->chunkCount) finishOutgoing(t);
}

void V3Node::handleFileManifest(Transfer* t, const QJsonObject& obj) {
  if (t->direction != QStringLiteral("in") || t->status != QStringLiteral("accepted")) {
    if (!activeFileStatus(t->status) && t->status != QStringLiteral("saved")) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件传输状态无效"));
    }
    return;
  }
  const QString hash = obj.value(QStringLiteral("sha256")).toString().toLower();
  if (hash != t->sha256 || static_cast<qint64>(obj.value(QStringLiteral("size")).toDouble(-1)) != t->size ||
      obj.value(QStringLiteral("chunkCount")).toInt(-1) != t->chunkCount ||
      obj.value(QStringLiteral("chunkSize")).toInt(-1) != t->chunkSize) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件清单校验失败"));
    return;
  }
  const QByteArray key = QByteArray::fromBase64(obj.value(QStringLiteral("fileKey")).toString().toLatin1());
  if (key.size() != 32) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件密钥无效"));
    return;
  }
  forgetFileKey(t);
  t->fileKey = key;
  if (t->chunkCount == 0) {
    const QByteArray empty = QCryptographicHash::hash(QByteArray(), QCryptographicHash::Sha256);
    if (QString::fromLatin1(empty.toHex()) != t->sha256) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("空文件哈希不匹配"));
      return;
    }
    t->partPath = QDir(downloadsDir()).filePath(QStringLiteral(".whalelink-") + t->fileId + QLatin1Char('-') +
                                                 randomHex(4) + QStringLiteral(".part"));
    QFile part(t->partPath);
    if (!part.open(QIODevice::WriteOnly)) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("无法创建接收文件"));
      return;
    }
    part.close();
    qint64 wmSize = 0;
    QString wmSha;
    if (!applyWatermarkFile(t->partPath, t->fileId, &wmSize, &wmSha)) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("水印写入失败"));
      return;
    }
    t->watermarkKind = QStringLiteral("trailer");
    const QString dest = uniqueDestination(t->name);
    if (!QFile::rename(t->partPath, dest)) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("接收文件校验失败"));
      return;
    }
    t->partPath.clear();
    completeIncoming(t, dest, wmSize, wmSha);
    return;
  }
  t->partPath = QDir(downloadsDir()).filePath(QStringLiteral(".whalelink-") + t->fileId + QLatin1Char('-') +
                                               randomHex(4) + QStringLiteral(".part"));
  t->handle = new QFile(t->partPath);
  if (!t->handle->open(QIODevice::WriteOnly)) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("无法创建接收文件"));
    return;
  }
  t->hash = new QCryptographicHash(QCryptographicHash::Sha256);
  t->receivedChunks = 0;
  t->receivedBytes = 0;
  t->status = QStringLiteral("receiving");
  syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status}});
  emitFile(t);
}

void V3Node::handleFileChunk(Transfer* t, const QJsonObject& obj) {
  if (t->direction != QStringLiteral("in") || t->status != QStringLiteral("receiving") ||
      t->fileKey.size() != 32 || !t->handle || !t->hash) {
    return;
  }
  const int index = obj.value(QStringLiteral("index")).toInt(-1);
  if (index < 0 || index >= t->chunkCount) return;
  if (index != t->receivedChunks) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件分块顺序无效"));
    return;
  }
  const qint64 expected = index == t->chunkCount - 1 ? t->size - qint64(index) * t->chunkSize : t->chunkSize;
  if (expected < 0 || expected > t->chunkSize) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件分块大小无效"));
    return;
  }
  const QByteArray nonce = QByteArray::fromBase64(obj.value(QStringLiteral("nonce")).toString().toLatin1());
  const QByteArray data = QByteArray::fromBase64(obj.value(QStringLiteral("data")).toString().toLatin1());
  if (nonce.size() != 12 || data.size() < 17) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件分块解密校验失败"));
    return;
  }
  const QByteArray key = fileChunkKey(t->fileKey, t->fileId, t->peerSid, sid_, index);
  const QByteArray aad = fileChunkAad(t->fileId, t->peerSid, sid_, index, t->chunkCount, t->sha256);
  bool ok = false;
  const QByteArray plain = aesGcmDecryptChunk(key, nonce, aad, data, &ok);
  if (!ok || plain.size() != expected) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("文件分块解密校验失败"));
    return;
  }
  if (t->handle->write(plain) != plain.size()) {
    abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("接收文件校验失败"));
    return;
  }
  t->hash->addData(plain);
  t->receivedBytes += plain.size();
  ++t->receivedChunks;
  if (t->receivedChunks == t->chunkCount) {
    const QByteArray digest = t->hash->result();
    const qint64 bytes = t->receivedBytes;
    closeTransferHandle(t);
    if (bytes != t->size || QString::fromLatin1(digest.toHex()) != t->sha256) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("接收文件校验失败"));
      return;
    }
    qint64 wmSize = 0;
    QString wmSha;
    if (!applyWatermarkFile(t->partPath, t->fileId, &wmSize, &wmSha)) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("水印写入失败"));
      return;
    }
    t->watermarkKind = QStringLiteral("trailer");
    const QString dest = uniqueDestination(t->name);
    if (!QFile::rename(t->partPath, dest)) {
      abortTransfer(t, true, QStringLiteral("file-cancel"), QStringLiteral("failed"), QStringLiteral("接收文件校验失败"));
      return;
    }
    t->partPath.clear();
    completeIncoming(t, dest, wmSize, wmSha);
    return;
  }
  if (t->receivedChunks % 8 == 0) {
    syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status}});
    emitFile(t);
    try {
      QJsonObject ack;
      ack.insert(QStringLiteral("type"), QStringLiteral("file-ack"));
      ack.insert(QStringLiteral("fileId"), t->fileId);
      ack.insert(QStringLiteral("next"), t->receivedChunks);
      sendEncrypted(t->peerSid, QStringLiteral("file-ack"), ack);
    } catch (const std::exception&) {
      /* ignore */
    }
  }
}

void V3Node::closeTransferHandle(Transfer* t) {
  if (!t) return;
  if (t->timer) {
    t->timer->stop();
    t->timer->deleteLater();
    t->timer = nullptr;
  }
  if (t->handle) {
    t->handle->close();
    delete t->handle;
    t->handle = nullptr;
  }
  if (t->hash) {
    delete t->hash;
    t->hash = nullptr;
  }
}

void V3Node::forgetFileKey(Transfer* t) {
  if (!t) return;
  if (!t->fileKey.isEmpty()) {
    t->fileKey.fill('\0');
    t->fileKey.clear();
  }
}

void V3Node::removePartFile(Transfer* t) {
  if (!t || t->partPath.isEmpty()) return;
  if (isInsideDir(downloadsDir(), t->partPath)) QFile::remove(t->partPath);
  t->partPath.clear();
}

void V3Node::cleanupTransferFiles(Transfer* t) {
  if (!t) return;
  closeTransferHandle(t);
  removePartFile(t);
  forgetFileKey(t);
}

void V3Node::abortTransfer(Transfer* t, bool notify, const QString& notifyKind,
                           const QString& status, const QString& error) {
  if (!t) return;
  cleanupTransferFiles(t);
  t->status = status;
  t->error = error;
  syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), status},
                                         {QStringLiteral("error"), error}});
  if (notify) {
    try {
      QJsonObject payload;
      payload.insert(QStringLiteral("type"), notifyKind);
      payload.insert(QStringLiteral("fileId"), t->fileId);
      payload.insert(QStringLiteral("reason"), error.isEmpty() ? status : error);
      sendEncrypted(t->peerSid, notifyKind, payload);
    } catch (const std::exception&) {
      /* ignore */
    }
  }
  emitFile(t);
}

void V3Node::finishOutgoing(Transfer* t) {
  if (!t || t->status == QStringLiteral("sent")) return;
  cleanupTransferFiles(t);
  t->status = QStringLiteral("sent");
  t->error.clear();
  syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status},
                                         {QStringLiteral("error"), QString()}});
  emitFile(t);
}

void V3Node::completeIncoming(Transfer* t, const QString& dest, qint64 diskSize,
                              const QString& diskSha) {
  closeTransferHandle(t);
  forgetFileKey(t);
  t->savedPath = dest;
  t->status = QStringLiteral("saved");
  t->error.clear();
  ManagedFile entry;
  entry.fileId = t->fileId;
  entry.name = QFileInfo(dest).fileName();
  entry.path = dest;
  entry.size = diskSize;
  entry.mime = t->mime;
  entry.sha256 = diskSha;
  managedDownloads_.insert(t->fileId, entry);
  syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status},
                                         {QStringLiteral("error"), QString()}});
  emitFile(t);
  try {
    QJsonObject ack;
    ack.insert(QStringLiteral("type"), QStringLiteral("file-ack"));
    ack.insert(QStringLiteral("fileId"), t->fileId);
    ack.insert(QStringLiteral("next"), t->chunkCount);
    sendEncrypted(t->peerSid, QStringLiteral("file-ack"), ack);
  } catch (const std::exception&) {
    /* 最终 ack 丢失时发送方会保持 sending；不影响接收方已保存的文件。 */
  }
}

bool V3Node::deleteManagedDescriptor(const ManagedFile& entry) {
  if (entry.path.isEmpty()) return false;
  if (!isInsideDir(downloadsDir(), entry.path)) return false;
  QFileInfo fi(entry.path);
  if (!fi.exists() || !fi.isFile()) return false;
  if (fi.size() != entry.size) return false;
  bool ok = false;
  const QString sha = sha256File(entry.path, &ok);
  if (!ok || sha != entry.sha256) return false;
  return QFile::remove(entry.path);
}

bool V3Node::hasManagedDownload(const QString& fileId) const {
  if (!managedDownloads_.contains(fileId)) return false;
  const ManagedFile e = managedDownloads_.value(fileId);
  if (!isInsideDir(downloadsDir(), e.path)) return false;
  QFileInfo fi(e.path);
  return fi.exists() && fi.isFile() && fi.size() == e.size;
}

void V3Node::deleteManagedDownload(const QString& fileId) {
  if (!managedDownloads_.contains(fileId)) return;
  const ManagedFile entry = managedDownloads_.take(fileId);
  deleteManagedDescriptor(entry);
}

void V3Node::deleteOrphanManagedDownloads() {
  QStringList referenced;
  for (const QJsonObject& m : history_) {
    if (m.value(QStringLiteral("kind")).toString() == QStringLiteral("file")) {
      referenced << m.value(QStringLiteral("fileId")).toString();
    }
  }
  const QStringList keys = managedDownloads_.keys();
  for (const QString& fileId : keys) {
    if (!referenced.contains(fileId)) deleteManagedDownload(fileId);
  }
}

void V3Node::dropPeerTransfers(const QString& peerSid) {
  const QList<Transfer*> list = transfers_.values();
  for (Transfer* t : list) {
    if (t->peerSid == peerSid && activeFileStatus(t->status)) {
      abortTransfer(t, false, QStringLiteral("file-cancel"), QStringLiteral("failed"),
                    QStringLiteral("成员已离开房间"));
    }
  }
}

void V3Node::cleanupFileState(bool keepHistory) {
  QStringList referenced;
  if (keepHistory) {
    for (const QJsonObject& m : history_) {
      if (m.value(QStringLiteral("kind")).toString() == QStringLiteral("file")) {
        referenced << m.value(QStringLiteral("fileId")).toString();
      }
    }
  }
  const QList<Transfer*> list = transfers_.values();
  for (Transfer* t : list) {
    cleanupTransferFiles(t);
    if (keepHistory && activeFileStatus(t->status)) {
      t->status = QStringLiteral("interrupted");
      t->error.clear();
      syncHistoryFile(t->fileId, QJsonObject{{QStringLiteral("status"), t->status},
                                             {QStringLiteral("error"), QString()}});
      emitFile(t);
    }
    delete t;
  }
  transfers_.clear();
  if (keepHistory) {
    for (int i = 0; i < history_.size(); ++i) {
      QJsonObject item = history_.at(i);
      if (item.value(QStringLiteral("kind")).toString() == QStringLiteral("file") &&
          activeFileStatus(item.value(QStringLiteral("status")).toString())) {
        item.insert(QStringLiteral("status"), QStringLiteral("interrupted"));
        item.insert(QStringLiteral("error"), QString());
        history_[i] = item;
      }
    }
    const QStringList keys = managedDownloads_.keys();
    for (const QString& fileId : keys) {
      if (!referenced.contains(fileId)) deleteManagedDownload(fileId);
    }
  } else {
    const QStringList keys = managedDownloads_.keys();
    for (const QString& fileId : keys) deleteManagedDownload(fileId);
    history_.clear();
  }
}

void V3Node::retainHistorySnapshot() {
  if (!isAdmin_ || !room_.value(QStringLiteral("adminKeepHistory")).toBool(false)) {
    discardRetained();
    return;
  }
  retainedHistory_ = history_;
  retainedManaged_.clear();
  QStringList referenced;
  for (const QJsonObject& m : history_) {
    if (m.value(QStringLiteral("kind")).toString() == QStringLiteral("file")) {
      referenced << m.value(QStringLiteral("fileId")).toString();
    }
  }
  for (auto it = managedDownloads_.constBegin(); it != managedDownloads_.constEnd(); ++it) {
    if (!referenced.contains(it.key())) continue;
    const ManagedFile& e = it.value();
    if (!isInsideDir(downloadsDir(), e.path)) continue;
    QFileInfo fi(e.path);
    if (!fi.exists() || !fi.isFile() || fi.size() != e.size) continue;
    bool ok = false;
    if (sha256File(e.path, &ok) == e.sha256 && ok) retainedManaged_.insert(it.key(), e);
  }
  retainedRoom_ = roomName_;
  retainedEpoch_ = epoch_;
  hasRetained_ = true;
}

void V3Node::discardRetained() {
  for (const ManagedFile& e : retainedManaged_) deleteManagedDescriptor(e);
  retainedManaged_.clear();
  retainedHistory_.clear();
  hasRetained_ = false;
}

void V3Node::restoreRetainedIfPossible() {
  if (!hasRetained_ || !isAdmin_ || !joined_) return;
  if (roomName_ != retainedRoom_ || epoch_ != retainedEpoch_) return;
  if (!room_.value(QStringLiteral("adminKeepHistory")).toBool(false)) {
    discardRetained();
    return;
  }
  history_ = retainedHistory_;
  managedDownloads_ = retainedManaged_;
  retainedHistory_.clear();
  retainedManaged_.clear();
  hasRetained_ = false;
  // Drop entries that no longer exist or were moved out of the managed directory.
  const QStringList keys = managedDownloads_.keys();
  for (const QString& fileId : keys) {
    if (!hasManagedDownload(fileId)) managedDownloads_.remove(fileId);
  }
  for (int i = 0; i < history_.size(); ++i) {
    QJsonObject item = history_.at(i);
    if (item.value(QStringLiteral("kind")).toString() == QStringLiteral("file") &&
        item.value(QStringLiteral("direction")).toString() == QStringLiteral("in") &&
        item.value(QStringLiteral("status")).toString() == QStringLiteral("saved") &&
        !managedDownloads_.contains(item.value(QStringLiteral("fileId")).toString())) {
      item.insert(QStringLiteral("status"), QStringLiteral("missing"));
      history_[i] = item;
    }
  }
  QVariantList items;
  for (const QJsonObject& item : history_) items.append(item.toVariantMap());
  emit historyRestored(items);
}

void V3Node::handleHistoryWipe(int epoch, const QString& reason) {
  epoch_ = epoch;
  room_.insert(QStringLiteral("epoch"), epoch_);
  if (hasRetained_ && retainedRoom_ == roomName_) discardRetained();
  cleanupFileState(false);
  history_.clear();
  sessions_.clear();
  pendingMessages_.clear();
  seenIds_.clear();
  emit historyWiped(epoch_, reason);
  initiateAll();
  emit roomConfigChanged();
}

// -------------------- admin / lifecycle --------------------

void V3Node::claimAdmin(const QString& key1) {
  if (!joined_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("admin-claim"));
  msg.insert(QStringLiteral("key1"), key1.trimmed());
  sendJson(msg);
}

void V3Node::deleteWithKey2(const QString& key2) {
  if (!joined_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("admin-key2"));
  msg.insert(QStringLiteral("key2"), key2.trimmed());
  sendJson(msg);
}

void V3Node::voteWipe() {
  if (!joined_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("vote-wipe"));
  sendJson(msg);
}

void V3Node::setAdminKeepHistory(bool enabled) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("set-admin-keep"));
  msg.insert(QStringLiteral("enabled"), enabled);
  sendJson(msg);
}

QString V3Node::enableJoinKey(QString* err) {
  if (!joined_ || !isAdmin_) {
    if (err) *err = QStringLiteral("只有管理员可以管理加入密钥");
    return QString();
  }
  const QString key = generateJoinKey();
  const QString salt = randomHex(16);
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("set-join-key"));
  msg.insert(QStringLiteral("enabled"), true);
  msg.insert(QStringLiteral("salt"), salt);
  msg.insert(QStringLiteral("hash"), hashSecret(key, salt));
  sendJson(msg);
  return key;
}

void V3Node::disableJoinKey() {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("set-join-key"));
  msg.insert(QStringLiteral("enabled"), false);
  sendJson(msg);
}

QString V3Node::chatWatermark() const {
  const QString mode = room_.value(QStringLiteral("chatWatermark")).toString();
  if (joined_ && connected_ && !intentionalLeave_ &&
      (mode == QStringLiteral("session") || mode == QStringLiteral("network"))) return mode;
  return QStringLiteral("off");
}

void V3Node::setChatWatermark(const QString& mode) {
  if (!joined_ || !connected_ || !isAdmin_ || intentionalLeave_) {
    emit errorMessage(QStringLiteral("admin-required"), QStringLiteral("仅房间管理员可以设置聊天水印"));
    return;
  }
  if (mode != QStringLiteral("off") && mode != QStringLiteral("session") && mode != QStringLiteral("network")) {
    emit errorMessage(QStringLiteral("invalid-chat-watermark"), QStringLiteral("无效的聊天水印模式"));
    return;
  }
  // Only the Hub echo changes room state. Never send a local label.
  sendJson(QJsonObject{{QStringLiteral("op"), QStringLiteral("set-chat-watermark")},
                       {QStringLiteral("mode"), mode}});
}

void V3Node::setOnionOnly(bool enabled) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("set-onion-only"));
  msg.insert(QStringLiteral("enabled"), enabled);
  sendJson(msg);
}

void V3Node::setIpBanEnabled(bool enabled) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("set-ip-ban-enabled"));
  msg.insert(QStringLiteral("enabled"), enabled);
  sendJson(msg);
}

void V3Node::banIp(const QString& ip) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("ban-ip"));
  msg.insert(QStringLiteral("ip"), ip.trimmed());
  sendJson(msg);
}

void V3Node::unbanIp(const QString& ip) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("unban-ip"));
  msg.insert(QStringLiteral("ip"), ip.trimmed());
  sendJson(msg);
}

void V3Node::banMember(const QString& sid) {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("ban-member"));
  msg.insert(QStringLiteral("sid"), sid);
  sendJson(msg);
}

void V3Node::listIpBans() {
  if (!joined_ || !isAdmin_) return;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("list-ip-bans"));
  sendJson(msg);
}

void V3Node::leave() {
  if (!ws_) return;
  const bool keep = isAdmin_ && room_.value(QStringLiteral("adminKeepHistory")).toBool(false);
  intentionalLeave_ = true;
  QJsonObject msg;
  msg.insert(QStringLiteral("op"), QStringLiteral("leave"));
  sendJson(msg);
  ws_->close(QWebSocketProtocol::CloseCodeNormal, QStringLiteral("left"));
  joined_ = false;
  connecting_ = false;
  if (keep) {
    cleanupFileState(true);
    retainHistorySnapshot();
  } else {
    cleanupFileState(false);
  }
  resetTransportState();
  if (!keep) history_.clear();
  emit left(keep);
  emit joinedChanged();
}

void V3Node::close() {
  intentionalLeave_ = true;
  const bool keep = joined_ && isAdmin_ && room_.value(QStringLiteral("adminKeepHistory")).toBool(false);
  if (ws_) ws_->close(QWebSocketProtocol::CloseCodeNormal, QStringLiteral("closed"));
  joined_ = false;
  connecting_ = false;
  if (keep) {
    cleanupFileState(true);
    retainHistorySnapshot();
  } else {
    cleanupFileState(false);
  }
  resetTransportState();
  if (!keep) history_.clear();
  if (ws_) {
    ws_->disconnect(this);
    ws_->deleteLater();
    ws_ = nullptr;
  }
  emit joinedChanged();
}

}  // namespace v3
}  // namespace whalelink
