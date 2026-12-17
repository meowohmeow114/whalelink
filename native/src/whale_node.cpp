#include "whale_node.hpp"

#include <QDateTime>
#include <QDir>
#include <QTimer>
#include <QFileInfo>
#include <QHostAddress>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonValue>
#include <QMultiMap>
#include <QRegularExpression>
#include <QSslConfiguration>
#include <QSslError>
#include <QSslSocket>
#include <QUuid>
#include <QUrlQuery>
#include <QVector>
#include <QDebug>
#include <sodium.h>
#include <algorithm>
#include <cstring>
#include <vector>

namespace whalelink {

namespace {
constexpr quint8 kFrameJson = 0;
constexpr quint8 kFrameFile = 1;
constexpr int kMaxPayload = 1024 * 1024;
constexpr int kChunkSize = 256 * 1024;
// 单个文件上限，JS 侧 src/room.js 使用同一数值。
constexpr qint64 kMaxFileSize = 512LL * 1024 * 1024;
constexpr int kMaxPendingInbound = 64;
constexpr int kMaxActiveInbound = 2;

bool dnsNameMatches(const QString& patternIn, const QString& hostIn) {
  QString pattern = patternIn.trimmed().toLower();
  QString host = hostIn.trimmed().toLower();
  while (pattern.endsWith('.')) pattern.chop(1);
  while (host.endsWith('.')) host.chop(1);
  if (pattern.isEmpty() || host.isEmpty()) return false;
  if (!pattern.startsWith("*.")) return pattern == host;
  const QString suffix = pattern.mid(1);  // ".example.org"
  if (!host.endsWith(suffix)) return false;
  const int labelLen = host.size() - suffix.size();
  return labelLen > 0 && !host.left(labelLen).contains('.');
}

bool hostMatchesCertificate(const QSslCertificate& cert, const QString& hostIn) {
  const QString host = hostIn.trimmed();
  const QHostAddress addr(host);
  const bool ipLiteral = addr.protocol() != QAbstractSocket::UnknownNetworkLayerProtocol;
  bool hasDnsSan = false;
  bool hasIpSan = false;
  const QMultiMap<QSsl::AlternativeNameEntryType, QString> sans =
      cert.subjectAlternativeNames();
  for (auto it = sans.constBegin(); it != sans.constEnd(); ++it) {
    if (it.key() == QSsl::DnsEntry) {
      hasDnsSan = true;
      if (!ipLiteral && dnsNameMatches(it.value(), host)) return true;
    } else if (it.key() == QSsl::IpAddressEntry) {
      hasIpSan = true;
      if (ipLiteral && QHostAddress(it.value()) == addr) return true;
    }
  }
  // SAN 存在时按 RFC 6125 不再回退 CN；只有没有任何相关 SAN 时才看 CN。
  if (ipLiteral ? hasIpSan : hasDnsSan) return false;
  const QStringList cns = cert.subjectInfo(QSslCertificate::CommonName);
  for (const QString& cn : cns) {
    if (ipLiteral ? QHostAddress(cn) == addr : dnsNameMatches(cn, host)) return true;
  }
  return false;
}

bool isLocalRelayHost(const QString& hostIn) {
  const QString host = hostIn.trimmed().toLower();
  // 只允许本机回环使用明文 ws://；其余地址（含 Android 模拟器的 10.0.2.2）
  // 必须使用 wss://，与 Android usesCleartextTraffic=false 保持一致。
  return host == "localhost" || host == "127.0.0.1" || host == "::1";
}

QByteArray uint24Frame(const unsigned char* data, size_t len) {
  QByteArray out(3 + static_cast<int>(len), 0);
  out[0] = static_cast<char>(len & 0xff);
  out[1] = static_cast<char>((len >> 8) & 0xff);
  out[2] = static_cast<char>((len >> 16) & 0xff);
  if (len) std::memcpy(out.data() + 3, data, len);
  return out;
}

QByteArray randomHex(int bytes) {
  QByteArray buf(bytes, 0);
  randombytes_buf(buf.data(), static_cast<size_t>(bytes));
  return buf.toHex();
}

QJsonObject parseObject(const QByteArray& bytes) {
  QJsonParseError err{};
  QJsonDocument doc = QJsonDocument::fromJson(bytes, &err);
  if (err.error != QJsonParseError::NoError || !doc.isObject()) return QJsonObject();
  return doc.object();
}
}  // namespace

WhaleNode::WhaleNode(const std::array<unsigned char, 32>& seed,
                     const QString& nickname,
                     const QString& downloadsDir,
                     QObject* parent)
    : QObject(parent), seed_(seed), downloadsDir_(downloadsDir) {
  sodium_init();
  NoiseKeyPair kp = noiseKeyPairFromSeed(seed_);
  peerId_ = hexEncode(kp.publicKey.data(), kp.publicKey.size());
  nickname_ = safeNick(nickname);
}

WhaleNode::~WhaleNode() {
  if (joined_) leave();
  for (Stream* st : streams_) closeStream(st);
  qDeleteAll(outbounds_);
  qDeleteAll(inbounds_);
  streams_.clear();
  peers_.clear();
  outbounds_.clear();
  inbounds_.clear();
  for (Relay* r : relays_) {
    if (r->probe) {
      r->probe->disconnect(this);
      r->probe->abort();
      r->probe->deleteLater();
    }
    if (r->ws) {
      r->ws->disconnect(this);
      r->ws->close();
      r->ws->deleteLater();
    }
    delete r;
  }
  relays_.clear();
}

void WhaleNode::setNickname(const QString& nick) {
  nickname_ = safeNick(nick);
}

QString WhaleNode::safeNick(const QString& nick) const {
  QString s;
  for (const QChar c : nick) {
    if (c.unicode() < 0x20 || c.unicode() == 0x7f) continue;
    s.append(c);
  }
  s = s.trimmed();
  if (s.isEmpty()) return QStringLiteral("匿名");
  QVector<uint> ucs = s.toUcs4();
  if (ucs.size() > 24) ucs.resize(24);
  return QString::fromUcs4(ucs.constData(), ucs.size());
}

QString WhaleNode::hexEncode(const unsigned char* data, size_t len) {
  return QString::fromLatin1(QByteArray(reinterpret_cast<const char*>(data),
                                       static_cast<int>(len)).toHex());
}

QByteArray WhaleNode::hexDecode(const QString& hex) {
  return QByteArray::fromHex(hex.toLatin1());
}

bool WhaleNode::isHex64(const QString& s) {
  static const QRegularExpression re(QStringLiteral("^[0-9a-f]{64}$"));
  return re.match(s).hasMatch();
}

bool WhaleNode::isTid(const QString& s) {
  static const QRegularExpression re(QStringLiteral("^[0-9a-f]{8}$"));
  return re.match(s).hasMatch();
}

QString WhaleNode::base64Of(const QByteArray& data) {
  return QString::fromLatin1(data.toBase64());
}

QByteArray WhaleNode::base64Decode(const QString& text) {
  return QByteArray::fromBase64(text.toLatin1());
}

QByteArray WhaleNode::jsonBytes(const QJsonObject& obj) {
  return QJsonDocument(obj).toJson(QJsonDocument::Compact);
}

QByteArray WhaleNode::encodeFrame(quint8 kind, const QByteArray& body) {
  const quint32 payloadLen = static_cast<quint32>(1 + body.size());
  QByteArray frame(4 + static_cast<int>(payloadLen), 0);
  frame[0] = static_cast<char>((payloadLen >> 24) & 0xff);
  frame[1] = static_cast<char>((payloadLen >> 16) & 0xff);
  frame[2] = static_cast<char>((payloadLen >> 8) & 0xff);
  frame[3] = static_cast<char>(payloadLen & 0xff);
  frame[4] = static_cast<char>(kind);
  if (!body.isEmpty()) std::memcpy(frame.data() + 5, body.constData(), body.size());
  return frame;
}

QByteArray WhaleNode::hmacSha256(const std::array<unsigned char, 32>& key,
                                 const QByteArray& message) {
  crypto_auth_hmacsha256_state state;
  crypto_auth_hmacsha256_init(&state, key.data(), key.size());
  crypto_auth_hmacsha256_update(
      &state, reinterpret_cast<const unsigned char*>(message.constData()),
      static_cast<unsigned long long>(message.size()));
  unsigned char out[crypto_auth_hmacsha256_BYTES];
  crypto_auth_hmacsha256_final(&state, out);
  return QByteArray(reinterpret_cast<const char*>(out), sizeof(out));
}

QByteArray WhaleNode::sha256OfFile(const QString& path) {
  QFile f(path);
  if (!f.open(QIODevice::ReadOnly)) return QByteArray();
  QCryptographicHash hash(QCryptographicHash::Sha256);
  while (!f.atEnd()) {
    QByteArray chunk = f.read(kChunkSize);
    if (chunk.isEmpty()) break;
    hash.addData(chunk);
  }
  return hash.result();
}

QString WhaleNode::safeFileName(const QString& name) {
  QString s = name;
  const int slash = std::max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (slash >= 0) s = s.mid(slash + 1);
  QString out;
  for (const QChar c : s) {
    const ushort u = c.unicode();
    if (u < 0x20 || u == 0x7f || QStringLiteral("<>:\"|?*").contains(c)) {
      out.append('_');
    } else {
      out.append(c);
    }
  }
  out = out.trimmed();
  while (out.endsWith('.') || out.endsWith(' ')) out.chop(1);
  if (out.isEmpty() || out == "." || out == "..") out = "file";
  static const QRegularExpression reserved(
      QStringLiteral("^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\\..*)?$"),
      QRegularExpression::CaseInsensitiveOption);
  if (reserved.match(out).hasMatch()) out.prepend('_');
  if (out.size() > 180) {
    const int dot = out.lastIndexOf('.');
    QString ext = dot >= 0 ? out.mid(dot) : QString();
    if (ext.size() > 20) ext.clear();
    out = out.left(180 - ext.size()) + ext;
  }
  return out;
}

QString WhaleNode::uniqueFilePath(const QString& dir, const QString& name) {
  QFileInfo info(name);
  const QString ext = info.suffix().isEmpty() ? QString() : QStringLiteral(".") + info.suffix();
  const QString stem = info.suffix().isEmpty()
                           ? name
                           : name.left(name.size() - ext.size());
  QString candidate = QDir(dir).filePath(name);
  int i = 1;
  while (QFile::exists(candidate)) {
    candidate = QDir(dir).filePath(stem + QStringLiteral(" (") + QString::number(i) +
                                  QStringLiteral(")") + ext);
    ++i;
  }
  return candidate;
}

QString WhaleNode::makeRelayUrl(const QString& url) const {
  return url.trimmed();
}

bool WhaleNode::relayConnected() const {
  for (const Relay* r : relays_) {
    if (r->ws && r->ws->state() == QAbstractSocket::ConnectedState) return true;
  }
  return false;
}

QList<QPair<QString, QString>> WhaleNode::peers() const {
  QList<QPair<QString, QString>> out;
  for (Stream* st : peers_) out.append(qMakePair(st->peerId, st->nick));
  return out;
}

void WhaleNode::emitError(const QString& message) {
  emit error(message);
}

void WhaleNode::join(const QString& room,
                     const QString& passphrase,
                     const QStringList& relayUrls) {
  if (joined_) leave();
  const QString normalized = room.trimmed().toLower();
  if (normalized.isEmpty() || normalized.size() > 48) {
    emitError(QStringLiteral("房间名长度需在 1–48 个字符之间"));
    return;
  }
  static const QRegularExpression roomRe(
      QStringLiteral("^[\\p{L}\\p{N}_.\\- ]+$"),
      QRegularExpression::UseUnicodePropertiesOption);
  if (!roomRe.match(normalized).hasMatch()) {
    emitError(QStringLiteral("房间名只能包含文字、数字、空格和 _ . -"));
    return;
  }
  if (passphrase.size() > 128) {
    emitError(QStringLiteral("房间口令最多 128 个字符"));
    return;
  }
  if (!deriveRoomKeys(normalized.toUtf8().toStdString(),
                      passphrase.toUtf8().toStdString(), keys_)) {
    emitError(QStringLiteral("派生根密钥失败"));
    return;
  }
  QDir().mkpath(downloadsDir_);
  QDir().mkpath(QDir(downloadsDir_).filePath(QStringLiteral(".incoming")));
  room_ = normalized;
  joined_ = true;
  for (const QString& raw : relayUrls) {
    const QString rawUrl = makeRelayUrl(raw);
    if (rawUrl.isEmpty()) continue;
    QUrl u(rawUrl);
    const QString scheme = u.scheme().toLower();
    if (scheme != "ws" && scheme != "wss") {
      emitError(QStringLiteral("中继地址只支持 ws://（仅本地）或 wss://：") + rawUrl);
      continue;
    }
    if (u.host().isEmpty()) {
      emitError(QStringLiteral("中继地址缺少主机名：") + rawUrl);
      continue;
    }
    if (scheme == "ws" && !isLocalRelayHost(u.host())) {
      emitError(QStringLiteral("公网或局域网中继必须使用 wss://（仅 localhost 回环例外）：") +
                rawUrl);
      continue;
    }
    QUrlQuery query(u);
    QString pin = query.queryItemValue(QStringLiteral("pin"), QUrl::FullyDecoded)
                      .trimmed()
                      .toLower();
    if (!pin.isEmpty() && !isHex64(pin)) {
      emitError(QStringLiteral("中继证书指纹 pin 必须是 64 位十六进制 SHA-256"));
      continue;
    }
    query.removeAllQueryItems(QStringLiteral("pin"));
    u.setQuery(query);
    Relay* r = new Relay();
    r->url = u.toString(QUrl::FullyEncoded);
    r->pin = pin;
    relays_.append(r);
    connectRelay(r);
  }
  if (relays_.isEmpty() && !relayUrls.isEmpty()) {
    emitError(QStringLiteral("没有可用的中继地址，请检查地址与 TLS 配置"));
  }
  emit joined(room_, peerId_);
}

void WhaleNode::connectRelay(Relay* relay) {
  if (!joined_ || !relay || relay->ws || relay->probe) return;
  const QUrl u(relay->url);
  const QString scheme = u.scheme().toLower();
  if (scheme == "ws" && !isLocalRelayHost(u.host())) {
    emitError(QStringLiteral("拒绝明文 ws:// 连接非本机中继"));
    return;
  }
  if (scheme == "wss" && !relay->pin.isEmpty() && !relay->pinReady) {
    startPinProbe(relay);
    return;
  }
  QWebSocket* ws = new QWebSocket();
  if (scheme == "wss") {
    QSslConfiguration config = QSslConfiguration::defaultConfiguration();
    config.setPeerVerifyMode(QSslSocket::VerifyPeer);
    if (!relay->pin.isEmpty() && !relay->pinnedCert.isNull()) {
      // 只信任固定证书本身，等价于证书固定；主机名校验由 QSslSocket 完成。
      config.setCaCertificates({relay->pinnedCert});
    }
    ws->setSslConfiguration(config);
    connect(ws, &QWebSocket::sslErrors, this,
            [this](const QList<QSslError>& errors) {
              emitError(QStringLiteral("中继 TLS 证书校验失败：") +
                        (errors.isEmpty() ? QStringLiteral("未知原因")
                                          : errors.first().errorString()));
            });
  }
  relay->ws = ws;
  connect(ws, &QWebSocket::connected, this, &WhaleNode::onRelayConnected);
  connect(ws, &QWebSocket::disconnected, this, &WhaleNode::onRelayDisconnected);
  connect(ws, &QWebSocket::textMessageReceived, this, &WhaleNode::onRelayText);
  connect(ws, &QWebSocket::binaryMessageReceived, this, &WhaleNode::onRelayBinary);
  connect(ws, QOverload<QAbstractSocket::SocketError>::of(&QWebSocket::error), this,
          [this](QAbstractSocket::SocketError) {
            QWebSocket* s = qobject_cast<QWebSocket*>(sender());
            if (s && s->errorString() != QStringLiteral("Unknown error"))
              emitError(QStringLiteral("中继连接错误：") + s->errorString());
          });
  ws->open(u);
}

WhaleNode::Relay* WhaleNode::relayForProbe(QObject* probe) const {
  for (Relay* r : relays_) {
    if (r->probe == probe) return r;
  }
  return nullptr;
}

void WhaleNode::startPinProbe(Relay* relay) {
  if (!joined_ || !relay || relay->probe || relay->ws) return;
  const QUrl u(relay->url);
  QSslSocket* probe = new QSslSocket(this);
  relay->probe = probe;
  probe->setPeerVerifyMode(QSslSocket::VerifyNone);
  connect(probe, &QSslSocket::encrypted, this, [this, probe]() {
    Relay* r = relayForProbe(probe);
    if (!r) return;
    const QSslCertificate cert = probe->peerCertificate();
    const QByteArray digest =
        QCryptographicHash::hash(cert.toDer(), QCryptographicHash::Sha256).toHex();
    const QUrl url(r->url);
    if (cert.isNull()) {
      finishPinProbe(r, false, QStringLiteral("中继未提供 TLS 证书"));
    } else if (QString::fromLatin1(digest).compare(r->pin, Qt::CaseInsensitive) != 0) {
      finishPinProbe(r, false,
                     QStringLiteral("中继证书指纹不匹配，已中止连接（期望 ") + r->pin +
                         QStringLiteral("，实际 ") + QString::fromLatin1(digest) +
                         QStringLiteral("）"));
    } else if (!hostMatchesCertificate(cert, url.host())) {
      finishPinProbe(r, false, QStringLiteral("中继证书主机名不匹配：") + url.host());
    } else {
      r->pinnedCert = cert;
      finishPinProbe(r, true, QString());
    }
  });
  connect(probe, &QAbstractSocket::errorOccurred, this, [this, probe]() {
    Relay* r = relayForProbe(probe);
    if (r) finishPinProbe(r, false, QStringLiteral("中继 TLS 证书探测失败：") +
                                       probe->errorString());
  });
  QTimer::singleShot(8000, this, [this, relay, probe]() {
    if (relay->probe == probe) finishPinProbe(relay, false, QStringLiteral("中继 TLS 证书探测超时"));
  });
  probe->connectToHostEncrypted(u.host(), static_cast<quint16>(u.port(443)));
}

void WhaleNode::finishPinProbe(Relay* relay, bool ok, const QString& error) {
  if (!relay || !relay->probe) return;
  QSslSocket* probe = relay->probe;
  relay->probe = nullptr;
  probe->disconnect(this);
  probe->abort();
  probe->deleteLater();
  if (!joined_ || !relays_.contains(relay)) return;
  if (ok) {
    relay->pinReady = true;
    relay->reconnectDelay = 1000;
    connectRelay(relay);
  } else {
    emitError(error);
    relay->reconnectDelay = 30000;
    scheduleReconnect(relay);
  }
}

void WhaleNode::scheduleReconnect(Relay* relay) {
  if (!joined_ || relay->reconnectScheduled) return;
  relay->reconnectScheduled = true;
  const int delay = qMax(1000, relay->reconnectDelay);
  QTimer::singleShot(delay, this, [this, relay]() {
    relay->reconnectScheduled = false;
    if (joined_ && relays_.contains(relay)) connectRelay(relay);
  });
}

void WhaleNode::clearRelay(Relay* relay, const QString& reason) {
  if (!relay) return;
  QList<Stream*> snapshot;
  for (Stream* st : streams_) {
    if (st->ws == relay->ws) snapshot.append(st);
  }
  for (Stream* st : snapshot) closeStream(st, reason);
  relay->helloSeen = false;
}

void WhaleNode::leave() {
  if (!joined_ && relays_.isEmpty() && streams_.isEmpty() && peers_.isEmpty()) return;
  joined_ = false;
  for (Relay* r : relays_) {
    if (r->probe) {
      r->probe->disconnect(this);
      r->probe->abort();
      r->probe->deleteLater();
      r->probe = nullptr;
    }
    if (r->ws) {
      r->ws->disconnect(this);
      r->ws->close();
      r->ws->deleteLater();
      r->ws = nullptr;
    }
  }
  QList<Stream*> snapshot = streams_.values();
  for (Stream* st : snapshot) closeStream(st, QStringLiteral("节点离开房间"));
  for (Relay* r : relays_) delete r;
  relays_.clear();
  for (InboundFile* in : inbounds_) {
    if (in->file) {
      in->file->close();
      delete in->file;
    }
    if (!in->tempPath.isEmpty()) QFile::remove(in->tempPath);
    delete in->hash;
    delete in;
  }
  inbounds_.clear();
  qDeleteAll(outbounds_);
  outbounds_.clear();
  seenChats_.clear();
  peers_.clear();
  streams_.clear();
  room_.clear();
  emit relayState(false);
  emit left();
}

void WhaleNode::onRelayConnected() {
  QWebSocket* ws = qobject_cast<QWebSocket*>(sender());
  if (!ws || !joined_) return;
  Relay* relay = nullptr;
  for (Relay* r : relays_) {
    if (r->ws == ws) {
      relay = r;
      break;
    }
  }
  if (!relay) return;
  relay->helloSeen = true;
  relay->reconnectDelay = 1000;
  QJsonObject obj;
  obj.insert("type", "hello");
  obj.insert("topic", hexEncode(keys_.topic.data(), keys_.topic.size()));
  obj.insert("peerId", peerId_);
  ws->sendTextMessage(QString::fromUtf8(jsonBytes(obj)));
  emit relayState(true);
}

void WhaleNode::onRelayDisconnected() {
  QWebSocket* ws = qobject_cast<QWebSocket*>(sender());
  if (!ws) return;
  Relay* relay = nullptr;
  for (Relay* r : relays_) {
    if (r->ws == ws) {
      relay = r;
      break;
    }
  }
  if (!relay || relay->ws != ws) return;
  clearRelay(relay, QStringLiteral("中继连接断开"));
  relay->ws = nullptr;
  ws->deleteLater();
  emit relayState(false);
  relay->reconnectDelay =
      qMin(60000, qMax(1000, relay->reconnectDelay) * 2);
  if (joined_) scheduleReconnect(relay);
}

void WhaleNode::onRelayText(const QString& text) {
  QWebSocket* ws = qobject_cast<QWebSocket*>(sender());
  if (!ws || !joined_) return;
  QJsonObject msg = parseObject(text.toUtf8());
  if (msg.isEmpty()) return;
  const QString type = msg.value("type").toString();
  if (type == "peers") {
    const QJsonArray arr = msg.value("peers").toArray();
    for (const QJsonValue& v : arr) maybeDial(ws, v.toString());
  } else if (type == "peer-joined") {
    maybeDial(ws, msg.value("peerId").toString());
  } else if (type == "peer-left") {
    const QString peerId = msg.value("peerId").toString();
    Stream* st = streams_.value(peerId, nullptr);
    if (st && st->ws == ws) closeStream(st, QStringLiteral("对方已离线"));
  } else if (type == "dial-ok") {
    createStream(msg.value("peerId").toString(), ws, true);
  } else if (type == "incoming") {
    createStream(msg.value("peerId").toString(), ws, false);
  } else if (type == "error") {
    emitError(msg.value("message").toString(QStringLiteral("中继错误")));
  }
}

void WhaleNode::onRelayBinary(const QByteArray& data) {
  QWebSocket* ws = qobject_cast<QWebSocket*>(sender());
  if (!ws || !joined_ || data.size() < 64) return;
  const QString fromId = QString::fromLatin1(data.left(64));
  if (!isHex64(fromId)) return;
  Stream* st = streams_.value(fromId, nullptr);
  if (!st || st->ws != ws) return;
  processStreamData(st, data.mid(64));
}

void WhaleNode::maybeDial(QWebSocket* ws, const QString& peerId) {
  if (!isHex64(peerId) || peerId == peerId_) return;
  if (peerId_ >= peerId) return;
  if (streams_.contains(peerId) || peers_.contains(peerId)) return;
  if (!ws || ws->state() != QAbstractSocket::ConnectedState) return;
  QJsonObject obj;
  obj.insert("type", "dial");
  obj.insert("target", peerId);
  ws->sendTextMessage(QString::fromUtf8(jsonBytes(obj)));
}

WhaleNode::Stream* WhaleNode::createStream(const QString& remotePeerId,
                                           QWebSocket* ws,
                                           bool initiator) {
  if (!joined_ || !ws || ws->state() != QAbstractSocket::ConnectedState) return nullptr;
  if (!isHex64(remotePeerId) || remotePeerId == peerId_) return nullptr;
  if (streams_.contains(remotePeerId) || peers_.contains(remotePeerId)) return nullptr;
  if ((peerId_ < remotePeerId) != initiator) return nullptr;
  Stream* st = new Stream();
  st->peerId = remotePeerId;
  st->ws = ws;
  st->initiator = initiator;
  st->handshake.reset(new NoiseHandshake());
  if (!st->handshake->init(initiator, seed_)) {
    delete st;
    return nullptr;
  }
  streams_.insert(remotePeerId, st);
  if (initiator) {
    std::vector<unsigned char> m1;
    if (!st->handshake->sendMessage1(m1)) {
      closeStream(st, QStringLiteral("握手初始化失败"));
      return nullptr;
    }
    st->hsStep = 1;
    sendRaw(st, uint24Frame(m1.data(), m1.size()));
  }
  return st;
}

void WhaleNode::closeStream(Stream* st, const QString& reason) {
  if (!st || st->closed) return;
  if (qEnvironmentVariableIsSet("WHALELINK_DEBUG")) {
    qWarning().noquote() << "[native] closeStream" << st->peerId.left(12) << reason;
  }
  st->closed = true;
  if (streams_.value(st->peerId, nullptr) == st) streams_.remove(st->peerId);
  const bool wasAuthed = st->authed;
  const QString peer = st->peerId;
  const QString nick = st->nick;
  if (peers_.value(st->peerId, nullptr) == st) peers_.remove(st->peerId);
  QList<InboundFile*> toAbort;
  for (InboundFile* in : inbounds_) {
    if (in->peerId == st->peerId) toAbort.append(in);
  }
  for (InboundFile* in : toAbort) {
    abortInbound(in, reason, st);
    inbounds_.remove(in->offerId);
  }
  for (OutboundFile* out : outbounds_) {
    if (out->knownPeers.contains(peer) && !out->donePeers.contains(peer)) {
      out->donePeers.insert(peer, true);
      emit fileDone(out->offerId, peer, nick, out->name, out->size, false, false,
                    reason, QString());
    }
  }
  if (wasAuthed) emit peerLeft(peer, nick);
  st->ws = nullptr;
  QTimer::singleShot(0, this, [st]() { delete st; });
}

void WhaleNode::sendRaw(Stream* st, const QByteArray& data) {
  if (!st || !st->ws || st->ws->state() != QAbstractSocket::ConnectedState) return;
  if (st->peerId.size() != 64 || data.isEmpty()) return;
  QByteArray packet;
  packet.reserve(64 + data.size());
  packet.append(st->peerId.toLatin1());
  packet.append(data);
  st->ws->sendBinaryMessage(packet);
}

bool WhaleNode::sendAppFrame(Stream* st, quint8 kind, const QByteArray& body) {
  if (!st || st->closed || !st->connected || !st->transport) return false;
  const QByteArray frame = encodeFrame(kind, body);
  if (frame.size() > kMaxPayload + 5) return false;
  std::vector<unsigned char> sealed;
  if (!st->transport->seal(reinterpret_cast<const unsigned char*>(frame.constData()),
                           static_cast<size_t>(frame.size()), sealed)) {
    return false;
  }
  sendRaw(st, QByteArray(reinterpret_cast<const char*>(sealed.data()),
                         static_cast<int>(sealed.size())));
  return true;
}

bool WhaleNode::sendJs(Stream* st, const QJsonObject& obj) {
  return sendAppFrame(st, kFrameJson, jsonBytes(obj));
}

void WhaleNode::sendHello(Stream* st) {
  const QByteArray authInput = QByteArray("whalelink/2\0", 12) +
                               peerId_.toUtf8() + QByteArray("\0", 1) +
                               nickname_.toUtf8();
  const QByteArray mac = hmacSha256(keys_.authKey, authInput);
  QJsonObject obj;
  obj.insert("type", "hello");
  obj.insert("proto", "whalelink/2");
  obj.insert("peerId", peerId_);
  obj.insert("nick", nickname_);
  obj.insert("auth", QString::fromLatin1(mac.toHex()));
  // hello 是本端通过握手/传输建立后的第一帧；仅当对端 setup 已到才发送
  if (!sendJs(st, obj)) closeStream(st, QStringLiteral("发送 hello 失败"));
}

void WhaleNode::processStreamData(Stream* st, const QByteArray& data) {
  if (!st || st->closed) return;
  st->inbound.append(data);
  while (st->inbound.size() >= 3) {
    const unsigned char* p = reinterpret_cast<const unsigned char*>(st->inbound.constData());
    const quint32 len = static_cast<quint32>(p[0]) |
                        (static_cast<quint32>(p[1]) << 8) |
                        (static_cast<quint32>(p[2]) << 16);
    if (len == 0 || len > 8 * 1024 * 1024) {
      closeStream(st, QStringLiteral("收到非法帧长度"));
      return;
    }
    if (st->inbound.size() < static_cast<int>(3 + len)) break;
    const QByteArray frame = st->inbound.left(static_cast<int>(3 + len));
    st->inbound.remove(0, static_cast<int>(3 + len));
    processStreamFrame(st, frame, len);
    if (st->closed) return;
  }
}

void WhaleNode::processStreamFrame(Stream* st,
                                   const QByteArray& frame,
                                   quint32 /*payloadLen*/) {
  const QByteArray payload = frame.mid(3);
  if (!st->handshakeComplete) {
    if (st->initiator) {
      if (st->hsStep != 1) {
        closeStream(st, QStringLiteral("握手状态错误"));
        return;
      }
      if (!st->handshake->receiveMessage2(
              reinterpret_cast<const unsigned char*>(payload.constData()),
              static_cast<size_t>(payload.size()))) {
        closeStream(st, QStringLiteral("Noise 握手消息 2 校验失败"));
        return;
      }
      std::vector<unsigned char> m3;
      if (!st->handshake->sendMessage3(m3)) {
        closeStream(st, QStringLiteral("Noise 握手消息 3 生成失败"));
        return;
      }
      st->hsStep = 2;
      st->handshakeComplete = true;
      sendRaw(st, uint24Frame(m3.data(), m3.size()));
      st->transport.reset(new NoiseTransport());
      if (!st->transport->init(*st->handshake)) {
        closeStream(st, QStringLiteral("secretstream 初始化失败"));
        return;
      }
      std::vector<unsigned char> setup;
      if (!st->transport->localSetupFrame(setup)) {
        closeStream(st, QStringLiteral("secretstream setup 生成失败"));
        return;
      }
      sendRaw(st, QByteArray(reinterpret_cast<const char*>(setup.data()),
                             static_cast<int>(setup.size())));
      return;
    }
    if (st->hsStep == 0) {
      if (!st->handshake->receiveMessage1(
              reinterpret_cast<const unsigned char*>(payload.constData()),
              static_cast<size_t>(payload.size()))) {
        closeStream(st, QStringLiteral("Noise 握手消息 1 校验失败"));
        return;
      }
      std::vector<unsigned char> m2;
      if (!st->handshake->sendMessage2(m2)) {
        closeStream(st, QStringLiteral("Noise 握手消息 2 生成失败"));
        return;
      }
      st->hsStep = 1;
      sendRaw(st, uint24Frame(m2.data(), m2.size()));
      return;
    }
    if (st->hsStep == 1) {
      if (!st->handshake->receiveMessage3(
              reinterpret_cast<const unsigned char*>(payload.constData()),
              static_cast<size_t>(payload.size()))) {
        closeStream(st, QStringLiteral("Noise 握手消息 3 校验失败"));
        return;
      }
      st->hsStep = 2;
      st->handshakeComplete = true;
      st->transport.reset(new NoiseTransport());
      if (!st->transport->init(*st->handshake)) {
        closeStream(st, QStringLiteral("secretstream 初始化失败"));
        return;
      }
      std::vector<unsigned char> setup;
      if (!st->transport->localSetupFrame(setup)) {
        closeStream(st, QStringLiteral("secretstream setup 生成失败"));
        return;
      }
      sendRaw(st, QByteArray(reinterpret_cast<const char*>(setup.data()),
                             static_cast<int>(setup.size())));
      return;
    }
    closeStream(st, QStringLiteral("握手状态错误"));
    return;
  }
  if (!st->connected) {
    if (!st->transport ||
        !st->transport->acceptRemoteSetupFrame(
            reinterpret_cast<const unsigned char*>(frame.constData()),
            static_cast<size_t>(frame.size()))) {
      closeStream(st, QStringLiteral("secretstream setup 校验失败"));
      return;
    }
    st->connected = true;
    sendHello(st);
    return;
  }
  onTransportPayload(st, frame);
}

void WhaleNode::onTransportPayload(Stream* st, const QByteArray& frameWithPrefix) {
  std::vector<unsigned char> plain;
  bool isFinal = false;
  if (!st->transport ||
      !st->transport->open(reinterpret_cast<const unsigned char*>(frameWithPrefix.constData()),
                           static_cast<size_t>(frameWithPrefix.size()), plain, isFinal)) {
    closeStream(st, QStringLiteral("secretstream 解密失败"));
    return;
  }
  st->appBuf.append(QByteArray(reinterpret_cast<const char*>(plain.data()),
                               static_cast<int>(plain.size())));
  while (st->appBuf.size() >= 4) {
    const unsigned char* p = reinterpret_cast<const unsigned char*>(st->appBuf.constData());
    const quint32 len = (static_cast<quint32>(p[0]) << 24) |
                        (static_cast<quint32>(p[1]) << 16) |
                        (static_cast<quint32>(p[2]) << 8) |
                        static_cast<quint32>(p[3]);
    if (len < 1 || len > static_cast<quint32>(kMaxPayload)) {
      closeStream(st, QStringLiteral("应用层帧长度非法"));
      return;
    }
    if (st->appBuf.size() < static_cast<int>(4 + len)) break;
    const QByteArray body = st->appBuf.mid(5, static_cast<int>(len - 1));
    const quint8 kind = static_cast<quint8>(st->appBuf.at(4));
    st->appBuf.remove(0, static_cast<int>(4 + len));
    processAppFrame(st, kind, body);
    if (st->closed) return;
  }
}

void WhaleNode::processAppFrame(Stream* st, quint8 kind, const QByteArray& body) {
  if (kind == kFrameJson) {
    const QJsonObject msg = parseObject(body);
    if (msg.isEmpty()) {
      closeStream(st, QStringLiteral("JSON 帧无效"));
      return;
    }
    processControl(st, msg);
  } else if (kind == kFrameFile) {
    if (!st->authed) {
      closeStream(st, QStringLiteral("未认证的文件帧"));
      return;
    }
    if (body.size() < 8) return;
    onFileChunk(st, QString::fromLatin1(body.left(8)), body.mid(8));
  } else {
    closeStream(st, QStringLiteral("未知应用层帧类型"));
  }
}

void WhaleNode::processControl(Stream* st, const QJsonObject& msg) {
  const QString type = msg.value("type").toString();
  if (!st->authed) {
    if (type != "hello") {
      closeStream(st, QStringLiteral("未认证控制消息"));
      return;
    }
    processHello(st, msg);
    return;
  }
  if (type == "chat") {
    processChat(st, msg);
  } else if (type == "file-offer") {
    processFileOffer(st, msg);
  } else if (type == "file-accept") {
    processFileAccept(st, msg);
  } else if (type == "file-reject") {
    processFileReject(st, msg);
  } else if (type == "file-end") {
    processFileEnd(st, msg);
  } else if (type == "file-done") {
    processFileDone(st, msg);
  } else if (type == "file-cancel") {
    processFileCancel(st, msg);
  }
}

void WhaleNode::processHello(Stream* st, const QJsonObject& msg) {
  if (msg.value("proto").toString() != "whalelink/2") {
    closeStream(st, QStringLiteral("协议版本不匹配"));
    return;
  }
  const QString claimed = msg.value("peerId").toString();
  if (!isHex64(claimed) || claimed != st->peerId) {
    closeStream(st, QStringLiteral("hello 身份与 Noise 公钥不一致"));
    return;
  }
  if (!st->handshake ||
      hexEncode(st->handshake->remoteStaticPublicKey().data(), 32) != claimed) {
    closeStream(st, QStringLiteral("Noise 远端公钥校验失败"));
    return;
  }
  if (claimed == peerId_) {
    closeStream(st, QStringLiteral("禁止自连接"));
    return;
  }
  const QString nick = safeNick(msg.value("nick").toString());
  const QByteArray authInput = QByteArray("whalelink/2\0", 12) +
                               claimed.toUtf8() + QByteArray("\0", 1) + nick.toUtf8();
  const QByteArray expected = hmacSha256(keys_.authKey, authInput);
  const QByteArray given = hexDecode(msg.value("auth").toString());
  if (given.size() != expected.size() ||
      sodium_memcmp(given.constData(), expected.constData(), expected.size()) != 0) {
    closeStream(st, QStringLiteral("hello 认证失败"));
    return;
  }
  st->authed = true;
  st->nick = nick;
  Stream* old = peers_.value(claimed, nullptr);
  if (old && old != st) closeStream(old, QStringLiteral("同一身份建立新连接"));
  peers_.insert(claimed, st);
  emit peerJoined(claimed, nick);
}

void WhaleNode::processChat(Stream* st, const QJsonObject& msg) {
  const QString id = msg.value("id").toString();
  const QJsonValue tsValue = msg.value("ts");
  const QString nonceText = msg.value("nonce").toString();
  const QString dataText = msg.value("data").toString();
  if (id.isEmpty() || id.size() > 80 || !tsValue.isDouble() ||
      !msg.value("nonce").isString() || !msg.value("data").isString()) {
    return;
  }
  const qint64 ts = static_cast<qint64>(tsValue.toDouble());
  QString from = msg.value("from").toString();
  if (!isHex64(from)) from = st->peerId;
  if (seenChats_.contains(id)) return;
  const QByteArray nonce = base64Decode(nonceText);
  const QByteArray data = base64Decode(dataText);
  if (nonce.size() != 12 || data.size() < 16) return;
  std::array<unsigned char, 12> nonceArr{};
  std::memcpy(nonceArr.data(), nonce.constData(), 12);
  AesGcmCiphertext input;
  input.ciphertext.assign(reinterpret_cast<const unsigned char*>(data.constData()),
                          reinterpret_cast<const unsigned char*>(data.constData()) + data.size() - 16);
  std::memcpy(input.tag.data(), data.constData() + data.size() - 16, 16);
  const QByteArray aad = QByteArray("whalelink/2\0chat\0", 17) + id.toUtf8() +
                         QByteArray("\0", 1) + from.toUtf8() +
                         QByteArray("\0", 1) + QByteArray::number(ts);
  std::string plain;
  if (!aes256GcmDecrypt(keys_.chatKey, nonceArr, aad.toStdString(), input, plain)) {
    return;
  }
  QString text = QString::fromUtf8(plain.data(), static_cast<int>(plain.size()));
  text.replace(QStringLiteral("\r\n"), QStringLiteral("\n"));
  text = text.trimmed();
  if (text.isEmpty() || text.size() > 4000) return;
  seenChats_.insert(id, ts);
  const QString nick = safeNick(msg.value("nick").toString(st->nick));
  emit chat(id, from, nick, text, ts, false);
  QJsonObject out;
  out.insert("type", "chat");
  out.insert("id", id);
  out.insert("from", from);
  out.insert("nick", nick);
  out.insert("ts", static_cast<double>(ts));
  out.insert("nonce", nonceText);
  out.insert("data", dataText);
  for (Stream* p : peers_) {
    if (p == st || p->closed) continue;
    sendJs(p, out);
  }
}

QString WhaleNode::sendChat(const QString& text, QString* error) {
  if (!joined_) {
    if (error) *error = QStringLiteral("尚未加入房间");
    return QString();
  }
  QString clean = text;
  clean.replace(QStringLiteral("\r\n"), QStringLiteral("\n"));
  clean = clean.trimmed();
  if (clean.isEmpty()) {
    if (error) *error = QStringLiteral("消息不能为空");
    return QString();
  }
  if (clean.size() > 4000) {
    if (error) *error = QStringLiteral("消息最多 4000 个字符");
    return QString();
  }
  const QString id = QUuid::createUuid().toString(QUuid::WithoutBraces);
  const qint64 ts = QDateTime::currentMSecsSinceEpoch();
  std::array<unsigned char, 12> nonce{};
  randombytes_buf(nonce.data(), nonce.size());
  AesGcmCiphertext cipher;
  const QByteArray aad = QByteArray("whalelink/2\0chat\0", 17) + id.toUtf8() +
                         QByteArray("\0", 1) + peerId_.toUtf8() +
                         QByteArray("\0", 1) + QByteArray::number(ts);
  if (!aes256GcmEncrypt(keys_.chatKey, nonce, aad.toStdString(),
                        clean.toUtf8().toStdString(), cipher)) {
    if (error) *error = QStringLiteral("聊天加密失败");
    return QString();
  }
  QByteArray data(reinterpret_cast<const char*>(cipher.ciphertext.data()),
                  static_cast<int>(cipher.ciphertext.size()));
  data.append(reinterpret_cast<const char*>(cipher.tag.data()), 16);
  const QString nonceText = base64Of(QByteArray(reinterpret_cast<const char*>(nonce.data()),
                                                 static_cast<int>(nonce.size())));
  const QString dataText = base64Of(data);
  QJsonObject out;
  out.insert("type", "chat");
  out.insert("id", id);
  out.insert("from", peerId_);
  out.insert("nick", nickname_);
  out.insert("ts", static_cast<double>(ts));
  out.insert("nonce", nonceText);
  out.insert("data", dataText);
  seenChats_.insert(id, ts);
  for (Stream* p : peers_) {
    if (!p->closed) sendJs(p, out);
  }
  emit chat(id, peerId_, nickname_, clean, ts, true);
  return id;
}

QString WhaleNode::offerFile(const QString& path, QString* error) {
  if (!joined_) {
    if (error) *error = QStringLiteral("尚未加入房间");
    return QString();
  }
  if (peers_.isEmpty()) {
    if (error) *error = QStringLiteral("房间内暂无其他在线成员");
    return QString();
  }
  QFileInfo info(path);
  if (!info.exists() || !info.isFile()) {
    if (error) *error = QStringLiteral("文件不存在");
    return QString();
  }
  if (info.size() > kMaxFileSize) {
    if (error) *error = QStringLiteral("文件超过 512 MiB 上限");
    return QString();
  }
  const QByteArray digest = sha256OfFile(path);
  if (digest.size() != 32) {
    if (error) *error = QStringLiteral("读取文件失败");
    return QString();
  }
  QString tid = QString::fromLatin1(randomHex(4));
  while (outbounds_.contains(tid)) tid = QString::fromLatin1(randomHex(4));
  OutboundFile* out = new OutboundFile();
  out->offerId = tid;
  out->path = path;
  out->name = info.fileName().left(255);
  out->mime = QStringLiteral("application/octet-stream");
  out->sha256 = QString::fromLatin1(digest.toHex());
  out->size = info.size();
  outbounds_.insert(tid, out);
  QJsonObject offer;
  offer.insert("type", "file-offer");
  offer.insert("offerId", tid);
  offer.insert("name", out->name);
  offer.insert("size", static_cast<double>(out->size));
  offer.insert("mime", out->mime);
  offer.insert("sha256", out->sha256);
  int sent = 0;
  for (Stream* p : peers_) {
    if (!p->closed && sendJs(p, offer)) ++sent;
  }
  if (sent == 0) {
    outbounds_.remove(tid);
    delete out;
    if (error) *error = QStringLiteral("消息发送失败，同伴可能刚离线");
    return QString();
  }
  return tid;
}

void WhaleNode::processFileOffer(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  const QString name = msg.value("name").toString();
  const QJsonValue sizeValue = msg.value("size");
  const QString sha = msg.value("sha256").toString();
  if (!isTid(offerId) || name.isEmpty() || name.size() > 255 ||
      !sizeValue.isDouble() || !isHex64(sha)) {
    return;
  }
  const qint64 size = static_cast<qint64>(sizeValue.toDouble());
  if (size < 0 || inbounds_.contains(offerId) || outbounds_.contains(offerId)) return;
  auto rejectOffer = [&](const QString& reason) {
    QJsonObject reject;
    reject.insert("type", "file-reject");
    reject.insert("offerId", offerId);
    reject.insert("reason", reason);
    sendJs(st, reject);
  };
  if (size > kMaxFileSize) {
    rejectOffer(QStringLiteral("文件超过 512 MiB 上限"));
    return;
  }
  if (inbounds_.size() >= kMaxPendingInbound) {
    rejectOffer(QStringLiteral("待处理文件请求过多"));
    return;
  }
  InboundFile* in = new InboundFile();
  in->offerId = offerId;
  in->peerId = st->peerId;
  in->nick = st->nick;
  in->name = name;
  in->mime = msg.value("mime").toString(QStringLiteral("application/octet-stream"));
  in->sha256 = sha;
  in->size = size;
  in->status = 0;
  inbounds_.insert(offerId, in);
  emit fileOffer(offerId, st->peerId, st->nick, name, size, in->mime, sha);
}

void WhaleNode::processFileAccept(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  if (!isTid(offerId)) return;
  OutboundFile* out = outbounds_.value(offerId, nullptr);
  if (!out) return;
  if (out->knownPeers.contains(st->peerId) || out->donePeers.contains(st->peerId)) return;
  out->knownPeers.insert(st->peerId, true);
  emit fileAccepted(offerId, st->peerId, st->nick, out->name, out->size, false);
  sendFile(st, out);
}

void WhaleNode::sendFile(Stream* st, OutboundFile* out) {
  QFile f(out->path);
  if (!f.open(QIODevice::ReadOnly)) {
    QJsonObject cancel;
    cancel.insert("type", "file-cancel");
    cancel.insert("offerId", out->offerId);
    cancel.insert("reason", "sender-error");
    sendJs(st, cancel);
    emit fileDone(out->offerId, st->peerId, st->nick, out->name, out->size,
                  false, false, QStringLiteral("打开文件失败"), QString());
    return;
  }
  qint64 transferred = 0;
  while (!f.atEnd()) {
    if (st->closed || !st->connected) return;
    const QByteArray chunk = f.read(kChunkSize);
    if (chunk.isEmpty()) break;
    QByteArray body;
    body.reserve(8 + chunk.size());
    body.append(out->offerId.toLatin1());
    body.append(chunk);
    if (!sendAppFrame(st, kFrameFile, body)) {
      QJsonObject cancel;
      cancel.insert("type", "file-cancel");
      cancel.insert("offerId", out->offerId);
      cancel.insert("reason", "sender-error");
      sendJs(st, cancel);
      emit fileDone(out->offerId, st->peerId, st->nick, out->name, out->size,
                    false, false, QStringLiteral("发送中断"), QString());
      return;
    }
    transferred += chunk.size();
    emit fileProgress(out->offerId, st->peerId, st->nick, out->name,
                      transferred, out->size, false);
  }
  QJsonObject end;
  end.insert("type", "file-end");
  end.insert("offerId", out->offerId);
  sendJs(st, end);
}

void WhaleNode::processFileReject(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  if (!isTid(offerId)) return;
  OutboundFile* out = outbounds_.value(offerId, nullptr);
  if (!out || out->donePeers.contains(st->peerId)) return;
  out->donePeers.insert(st->peerId, true);
  emit fileRejected(offerId, st->peerId, st->nick, out->name, out->size, false,
                    msg.value("reason").toString(QStringLiteral("对方拒绝")));
}

void WhaleNode::processFileDone(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  if (!isTid(offerId)) return;
  OutboundFile* out = outbounds_.value(offerId, nullptr);
  if (!out || out->donePeers.contains(st->peerId)) return;
  out->donePeers.insert(st->peerId, true);
  const bool ok = msg.value("ok").toBool(false);
  emit fileDone(offerId, st->peerId, st->nick, out->name, out->size, false, ok,
                ok ? QString() : msg.value("error").toString(QStringLiteral("接收失败")),
                QString());
}

void WhaleNode::processFileEnd(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  if (!isTid(offerId)) return;
  InboundFile* in = inbounds_.value(offerId, nullptr);
  if (!in || in->status != 1 || in->peerId != st->peerId) return;
  if (in->file) {
    in->file->close();
    delete in->file;
    in->file = nullptr;
  }
  auto fail = [&](const QString& why) {
    if (!in->tempPath.isEmpty()) QFile::remove(in->tempPath);
    QJsonObject done;
    done.insert("type", "file-done");
    done.insert("offerId", offerId);
    done.insert("ok", false);
    done.insert("error", why);
    sendJs(st, done);
    emit fileDone(offerId, st->peerId, st->nick, in->name, in->size, true, false,
                  why, QString());
    inbounds_.remove(offerId);
    delete in->hash;
    delete in;
  };
  if (in->received != in->size) {
    fail(QStringLiteral("文件不完整（收到 %1/%2 字节）")
             .arg(in->received)
             .arg(in->size));
    return;
  }
  const QString digest = QString::fromLatin1(in->hash->result().toHex());
  if (digest != in->sha256) {
    fail(QStringLiteral("SHA-256 校验失败，文件已丢弃"));
    return;
  }
  const QString safe = safeFileName(in->name);
  const QString finalPath = uniqueFilePath(downloadsDir_, safe);
  if (!QFile::rename(in->tempPath, finalPath)) {
    fail(QStringLiteral("保存文件失败"));
    return;
  }
  QJsonObject done;
  done.insert("type", "file-done");
  done.insert("offerId", offerId);
  done.insert("ok", true);
  sendJs(st, done);
  emit fileDone(offerId, st->peerId, st->nick, in->name, in->size, true, true,
                QString(), finalPath);
  inbounds_.remove(offerId);
  delete in->hash;
  delete in;
}

void WhaleNode::processFileCancel(Stream* st, const QJsonObject& msg) {
  const QString offerId = msg.value("offerId").toString();
  if (!isTid(offerId)) return;
  InboundFile* in = inbounds_.value(offerId, nullptr);
  if (!in || in->peerId != st->peerId) return;
  abortInbound(in, QStringLiteral("对方取消了发送"), st);
  inbounds_.remove(offerId);
}

void WhaleNode::onFileChunk(Stream* st,
                            const QString& offerId,
                            const QByteArray& data) {
  InboundFile* in = inbounds_.value(offerId, nullptr);
  if (!in || in->status != 1 || in->peerId != st->peerId) return;
  if (in->received + data.size() > in->size) {
    QJsonObject done;
    done.insert("type", "file-done");
    done.insert("offerId", offerId);
    done.insert("ok", false);
    done.insert("error", QStringLiteral("数据超出声明大小"));
    sendJs(st, done);
    abortInbound(in, QStringLiteral("收到的数据超出声明大小"), st);
    inbounds_.remove(offerId);
    return;
  }
  if (!in->file || !in->file->isOpen() ||
      in->file->write(data) != data.size()) {
    QJsonObject done;
    done.insert("type", "file-done");
    done.insert("offerId", offerId);
    done.insert("ok", false);
    done.insert("error", QStringLiteral("写入临时文件失败"));
    sendJs(st, done);
    abortInbound(in, QStringLiteral("写入临时文件失败"), st);
    inbounds_.remove(offerId);
    return;
  }
  in->hash->addData(data);
  in->received += data.size();
  emit fileProgress(offerId, st->peerId, st->nick, in->name, in->received,
                    in->size, true);
}

void WhaleNode::abortInbound(InboundFile* in, const QString& reason, Stream* st) {
  if (!in) return;
  if (in->file) {
    in->file->close();
    delete in->file;
    in->file = nullptr;
  }
  if (!in->tempPath.isEmpty()) {
    QFile::remove(in->tempPath);
    in->tempPath.clear();
  }
  if (in->status == 0 || in->status == 1) {
    in->status = 2;
    emit fileDone(in->offerId, in->peerId, in->nick, in->name, in->size, true,
                  false, reason, QString());
  }
  (void)st;
}

void WhaleNode::respondFile(const QString& fromPeerId,
                            const QString& offerId,
                            bool accept) {
  InboundFile* in = inbounds_.value(offerId, nullptr);
  if (!in || in->status != 0 || in->peerId != fromPeerId) {
    emitError(QStringLiteral("该文件请求已失效"));
    return;
  }
  Stream* st = peers_.value(fromPeerId, nullptr);
  if (!st) {
    emitError(QStringLiteral("对方已离线"));
    return;
  }
  int activeInbound = 0;
  for (const InboundFile* item : qAsConst(inbounds_)) {
    if (item->status == 1) ++activeInbound;
  }
  if (!accept || activeInbound >= kMaxActiveInbound) {
    const QString reason =
        accept ? QStringLiteral("同时接收文件过多，请稍后重试")
               : QStringLiteral("对方拒绝接收");
    QJsonObject reject;
    reject.insert("type", "file-reject");
    reject.insert("offerId", offerId);
    reject.insert("reason", reason);
    sendJs(st, reject);
    emit fileRejected(offerId, fromPeerId, in->nick, in->name, in->size, true,
                      accept ? reason : QStringLiteral("你拒绝了接收"));
    inbounds_.remove(offerId);
    delete in->hash;
    delete in;
    return;
  }
  QDir().mkpath(QDir(downloadsDir_).filePath(QStringLiteral(".incoming")));
  in->tempPath = QDir(downloadsDir_).filePath(
      QStringLiteral(".incoming/") + offerId + QStringLiteral("-") +
      QString::fromLatin1(randomHex(4)) + QStringLiteral(".part"));
  in->file = new QFile(in->tempPath);
  if (!in->file->open(QIODevice::WriteOnly)) {
    delete in->file;
    in->file = nullptr;
    QJsonObject reject;
    reject.insert("type", "file-reject");
    reject.insert("offerId", offerId);
    reject.insert("reason", QStringLiteral("本地无法创建文件"));
    sendJs(st, reject);
    emit fileDone(offerId, fromPeerId, in->nick, in->name, in->size, true, false,
                  QStringLiteral("本地无法创建文件"), QString());
    inbounds_.remove(offerId);
    delete in->hash;
    delete in;
    return;
  }
  in->hash = new QCryptographicHash(QCryptographicHash::Sha256);
  in->status = 1;
  QJsonObject accepted;
  accepted.insert("type", "file-accept");
  accepted.insert("offerId", offerId);
  sendJs(st, accepted);
  emit fileAccepted(offerId, fromPeerId, in->nick, in->name, in->size, true);
}

}  // namespace whalelink
