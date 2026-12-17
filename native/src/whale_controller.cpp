#include "whale_controller.hpp"

#include <QDir>
#include <QNetworkInterface>
#include <QRegularExpression>
#include <QFileInfo>
#include <QStandardPaths>
#include <QSettings>
#include <QUrl>
#include <QDebug>

namespace whalelink {

namespace {

QString settingsPath() {
  // A file-backed INI avoids the Windows registry entirely and keeps the
  // Android settings app-private. Only non-secret form values are stored.
  QString dir = qEnvironmentVariable("WHALELINK_CONFIG_DIR").trimmed();
  if (dir.isEmpty())
    dir = QStandardPaths::writableLocation(QStandardPaths::AppConfigLocation);
  if (dir.isEmpty())
    dir = QStandardPaths::writableLocation(QStandardPaths::AppDataLocation);
  QDir().mkpath(dir);
  return QDir(dir).filePath(QStringLiteral("settings.ini"));
}

bool isValidHubUrl(const QString& value) {
  const QUrl url = QUrl::fromUserInput(value);
  if (!url.isValid() || url.host().isEmpty()) return false;
  const QString scheme = url.scheme().toLower();
  return scheme == QStringLiteral("ws") || scheme == QStringLiteral("wss");
}

}  // namespace

WhaleController::WhaleController(QObject* parent) : QObject(parent) {
  QSettings settings(settingsPath(), QSettings::IniFormat);
  settings.setIniCodec("UTF-8");
#ifdef Q_OS_ANDROID
  downloadsDir_ =
      QDir(QStandardPaths::writableLocation(QStandardPaths::AppDataLocation))
          .filePath(QStringLiteral("WhaleLink"));
  const QString defaultHub = QStringLiteral("ws://127.0.0.1:8788/room");
#else
  downloadsDir_ =
      QDir(QStandardPaths::writableLocation(QStandardPaths::DownloadLocation))
          .filePath(QStringLiteral("WhaleLink"));
  const QString defaultHub = QStringLiteral("ws://127.0.0.1:8788/room");
#endif
  QDir().mkpath(downloadsDir_);

  nickname_ = settings.value(QStringLiteral("nickname"), QStringLiteral("鲸友")).toString().trimmed();
  if (nickname_.isEmpty()) nickname_ = QStringLiteral("鲸友");
  room_ = settings.value(QStringLiteral("room"), QString()).toString();
  hubUrl_ = settings.value(QStringLiteral("hub"), defaultHub).toString().trimmed();
  socksProxy_ = settings.value(QStringLiteral("socksProxy"), QString()).toString().trimmed();
  passphrase_.clear();
  joinKey_.clear();

  node_ = new v3::V3Node(this);
  node_->setDownloadsDir(downloadsDir_);
  node_->setNickname(nickname_);
  node_->setHubUrl(hubUrl_);
  node_->setSocksProxy(socksProxy_);

  connect(node_, &v3::V3Node::joinedChanged, this, [this]() {
    if (node_ && node_->joined()) setStatus(QString());
    emit joinedChanged();
    emit roomStateChanged();
    emit historyChanged();
  });
  connect(node_, &v3::V3Node::connectedChanged, this, [this](bool) {
    emit connectedChanged();
    emit roomStateChanged();
  });
  connect(node_, &v3::V3Node::left, this, [this](bool keepHistory) {
    setStatus(keepHistory ? QStringLiteral("已离开房间（管理员历史已保留）")
                          : QStringLiteral("已离开房间"));
    emit roomStateChanged();
    emit historyChanged();
  });
  connect(node_, &v3::V3Node::errorMessage, this,
          [this](const QString& code, const QString& message) {
            setStatus(message);
            emit errorOccurred(code, message);
          });
  connect(node_, &v3::V3Node::systemMessage, this,
          [this](const QString& message) { emit systemMessage(message); });
  connect(node_, &v3::V3Node::keysCreated, this,
          [this](const QString& key1, const QString& key2,
                 const QString& joinKey) {
            emit keysCreated(key1, key2, joinKey);
            emit roomStateChanged();
          });
  connect(node_, &v3::V3Node::memberJoined, this,
          [this](const QString&, const QString&, bool, bool) {
            emit roomStateChanged();
          });
  connect(node_, &v3::V3Node::memberLeft, this, [this](const QString&, const QString&) {
    emit roomStateChanged();
    emit historyChanged();
  });
  connect(node_, &v3::V3Node::chatMessage, this,
          [this](const QString& id, const QString& from, const QString& nick,
                 const QString& text, qint64 ts, bool mine) {
            emit chatMessage(id, from, nick, text, ts, mine);
            emit historyChanged();
          });
  connect(node_, &v3::V3Node::historyReceived, this,
          [this](const QString& peerSid, const QString& peerNick,
                 const QVariantList& items) {
            emit historyReceived(peerSid, peerNick, items);
            emit historyChanged();
          });
  connect(node_, &v3::V3Node::historyRestored, this,
          [this](const QVariantList& items) {
            emit historyRestored(items);
            emit historyChanged();
          });
  connect(node_, &v3::V3Node::historyWiped, this,
          [this](int epoch, const QString& reason) {
            emit historyWiped(epoch, reason);
            emit historyChanged();
            emit roomStateChanged();
          });
  connect(node_, &v3::V3Node::roomConfigChanged, this, [this]() {
    emit roomStateChanged();
  });
  connect(node_, &v3::V3Node::voteUpdate, this,
          [this](int votes, int needed, int total, bool alreadyVoted) {
            voteText_ = QStringLiteral("已投票 %1/%2（共 %3 人）%4")
                            .arg(votes)
                            .arg(needed)
                            .arg(total)
                            .arg(alreadyVoted ? QStringLiteral(" · 你已投票")
                                              : QString());
            emit voteTextChanged();
            emit voteUpdate(votes, needed, total, alreadyVoted);
          });
  connect(node_, &v3::V3Node::adminClaimResult, this,
          [this](bool ok, const QString& message) {
            if (ok)
              setStatus(QStringLiteral("管理员身份验证成功"));
            else
              setStatus(message.isEmpty() ? QStringLiteral("管理员密钥错误") : message);
            emit adminClaimResult(ok, message);
          });
  connect(node_, &v3::V3Node::ipBans, this,
          [this](bool, const QStringList& bans) {
            ipBans_ = bans;
            emit ipBansChanged();
          });
  connect(node_, &v3::V3Node::joinKeyResult, this,
          [this](bool ok, bool required) {
            if (ok) {
              setStatus(required ? QStringLiteral("加入密钥已启用")
                                 : QStringLiteral("加入密钥已关闭"));
            }
            emit joinKeyResult(ok, required);
            emit roomStateChanged();
          });
  connect(node_, &v3::V3Node::fileEvent, this,
          [this](const QVariantMap& info) { emit fileEvent(info); });
}

WhaleController::~WhaleController() = default;

QString WhaleController::nickname() const { return nickname_; }

void WhaleController::setNickname(const QString& value) {
  const QString v = value.trimmed();
  if (v == nickname_) return;
  nickname_ = v;
  node_->setNickname(nickname_);
  saveSettings();
  emit nicknameChanged();
}

QString WhaleController::room() const { return room_; }

void WhaleController::setRoom(const QString& value) {
  if (value == room_) return;
  room_ = value;
  saveSettings();
  emit roomChanged();
}

QString WhaleController::passphrase() const { return passphrase_; }

void WhaleController::setPassphrase(const QString& value) {
  if (value == passphrase_) return;
  passphrase_ = value;
  emit passphraseChanged();
}

QString WhaleController::hubUrl() const { return hubUrl_; }

void WhaleController::setHubUrl(const QString& value) {
  const QString v = value.trimmed();
  if (v == hubUrl_) return;
  hubUrl_ = v;
  node_->setHubUrl(v);
  saveSettings();
  emit hubUrlChanged();
}

QString WhaleController::socksProxy() const { return socksProxy_; }

void WhaleController::setSocksProxy(const QString& value) {
  const QString v = value.trimmed();
  if (v == socksProxy_) return;
  socksProxy_ = v;
  node_->setSocksProxy(v);
  saveSettings();
  emit socksProxyChanged();
}

QString WhaleController::joinKey() const { return joinKey_; }

void WhaleController::setJoinKey(const QString& value) {
  const QString v = value.trimmed();
  if (v == joinKey_) return;
  joinKey_ = v;
  emit joinKeyChanged();
}

bool WhaleController::joined() const { return node_->joined(); }
bool WhaleController::connected() const { return node_->connected(); }
QString WhaleController::sid() const { return node_->sid(); }
int WhaleController::epoch() const { return node_->epoch(); }
bool WhaleController::isAdmin() const { return node_->isAdmin(); }
bool WhaleController::onion() const { return node_->onion(); }
bool WhaleController::onionOnly() const { return node_->onionOnly(); }
bool WhaleController::adminKeepHistory() const { return node_->adminKeepHistory(); }
bool WhaleController::joinKeyRequired() const { return node_->joinKeyRequired(); }
bool WhaleController::ipBanEnabled() const { return node_->ipBanEnabled(); }
QVariantList WhaleController::members() const { return node_->members(); }
QVariantList WhaleController::historyItems() const { return node_->historyItems(); }
QStringList WhaleController::ipBans() const { return ipBans_; }
QString WhaleController::voteText() const { return voteText_; }
QString WhaleController::downloadsDir() const { return downloadsDir_; }
QString WhaleController::status() const { return status_; }

void WhaleController::setStatus(const QString& message) {
  if (message == status_) return;
  status_ = message;
  emit statusChanged();
}

void WhaleController::clearStatus() { setStatus(QString()); }

void WhaleController::saveSettings() {
  QSettings settings(settingsPath(), QSettings::IniFormat);
  settings.setIniCodec("UTF-8");
  settings.setValue(QStringLiteral("nickname"), nickname_);
  settings.setValue(QStringLiteral("room"), room_);
  settings.setValue(QStringLiteral("hub"), hubUrl_);
  settings.setValue(QStringLiteral("socksProxy"), socksProxy_);
  settings.sync();
  if (settings.status() != QSettings::NoError) {
    qWarning() << "Failed to persist settings:" << settings.fileName()
               << "status:" << settings.status();
  }
}

bool WhaleController::validateConnection() {
  if (nickname_.trimmed().isEmpty()) {
    setStatus(QStringLiteral("请先填写昵称"));
    return false;
  }
  if (room_.trimmed().isEmpty()) {
    setStatus(QStringLiteral("请先填写房间名"));
    return false;
  }
  if (passphrase_.isEmpty()) {
    setStatus(QStringLiteral("请填写房间口令（同一房间必须一致）"));
    return false;
  }
  if (!isValidHubUrl(hubUrl_)) {
    setStatus(QStringLiteral("请填写 Hub 地址，例如 ws://127.0.0.1:8788/room"));
    return false;
  }
  if (!socksProxy_.trimmed().isEmpty()) {
    const QUrl proxy = QUrl::fromUserInput(socksProxy_);
    if (!proxy.scheme().startsWith(QStringLiteral("socks"), Qt::CaseInsensitive) ||
        proxy.host().isEmpty()) {
      setStatus(QStringLiteral("SOCKS5 代理格式应为 socks5://host:port"));
      return false;
    }
  }
  node_->setNickname(nickname_);
  node_->setHubUrl(hubUrl_);
  node_->setSocksProxy(socksProxy_);
  return true;
}

void WhaleController::createRoom(bool joinKeyRequired) {
  if (!validateConnection()) return;
  saveSettings();
  setStatus(QStringLiteral("正在创建安全房间…"));
  node_->createRoom(room_, passphrase_, nickname_, joinKeyRequired);
}

void WhaleController::joinRoom() {
  if (!validateConnection()) return;
  saveSettings();
  setStatus(QStringLiteral("正在加入安全房间…"));
  node_->joinRoom(room_, passphrase_, nickname_, joinKey_);
}

void WhaleController::join() { joinRoom(); }

void WhaleController::leave() {
  node_->leave();
}

QString WhaleController::sendChat(const QString& text) {
  QString err;
  const QString id = node_->sendChat(text, &err);
  if (id.isEmpty() && !err.isEmpty()) setStatus(err);
  else if (!id.isEmpty()) clearStatus();
  return id;
}

QString WhaleController::offerFile(const QString& urlOrPath, const QString& toSid) {
  QString path = urlOrPath;
  if (path.startsWith(QStringLiteral("file:"), Qt::CaseInsensitive)) {
    path = QUrl(path).toLocalFile();
  }
  if (path.startsWith(QStringLiteral("content:"), Qt::CaseInsensitive)) {
    setStatus(QStringLiteral("Android 文件选择器返回 content://，暂不支持该路径"));
    return QString();
  }
  if (path.isEmpty()) {
    setStatus(QStringLiteral("未选择文件"));
    return QString();
  }
  QFileInfo info(path);
  if (!info.exists() || !info.isFile()) {
    setStatus(QStringLiteral("文件不存在：") + path);
    return QString();
  }
  if (toSid.trimmed().isEmpty()) {
    setStatus(QStringLiteral("请先选择文件接收人"));
    return QString();
  }
  QString err;
  const QString fileId = node_->offerFile(info.absoluteFilePath(), toSid, &err);
  if (fileId.isEmpty()) {
    if (!err.isEmpty()) setStatus(err);
    return QString();
  }
  clearStatus();
  return fileId;
}

void WhaleController::acceptFile(const QString& fileId) {
  QString err;
  node_->acceptFile(fileId, &err);
  if (!err.isEmpty()) setStatus(err);
  else clearStatus();
}

void WhaleController::rejectFile(const QString& fileId) { node_->rejectFile(fileId); }

void WhaleController::cancelFile(const QString& fileId) { node_->cancelFile(fileId); }

void WhaleController::sendHistoryTo(const QString& peerSid) {
  node_->sendHistoryTo(peerSid);
}

void WhaleController::claimAdmin(const QString& key1) {
  const QString key = key1.trimmed();
  if (key.isEmpty()) {
    setStatus(QStringLiteral("请输入管理员密钥 1"));
    return;
  }
  setStatus(QStringLiteral("正在验证管理员密钥…"));
  node_->claimAdmin(key);
}

void WhaleController::deleteWithKey2(const QString& key2) {
  const QString key = key2.trimmed();
  if (key.isEmpty()) {
    setStatus(QStringLiteral("请输入管理员密钥 2"));
    return;
  }
  setStatus(QStringLiteral("正在验证管理员密钥 2…"));
  node_->deleteWithKey2(key);
}

void WhaleController::voteWipe() { node_->voteWipe(); }

void WhaleController::setAdminKeepHistory(bool enabled) {
  node_->setAdminKeepHistory(enabled);
}

QString WhaleController::enableJoinKey() {
  QString err;
  const QString key = node_->enableJoinKey(&err);
  if (key.isEmpty()) {
    if (!err.isEmpty()) setStatus(err);
    return QString();
  }
  clearStatus();
  emit joinKeyCreated(key);
  return key;
}

void WhaleController::disableJoinKey() { node_->disableJoinKey(); }

QString WhaleController::chatWatermark() const { return node_->chatWatermark(); }

void WhaleController::setChatWatermark(const QString& mode) { node_->setChatWatermark(mode); }

// Called explicitly by QML after local consent. Do not reuse file-watermark
// overrides, persist identifiers, or mix addresses from different interfaces.
QString WhaleController::localWatermarkLabel() const {
  if (chatWatermark() != QStringLiteral("network")) return QString();
  static const QRegularExpression macPattern(QStringLiteral("^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$"));
  QString best = QStringLiteral("?|?");
  int bestScore = 0;
  for (const auto& iface : QNetworkInterface::allInterfaces()) {
    const auto flags = iface.flags();
    if (!(flags & QNetworkInterface::IsUp) || !(flags & QNetworkInterface::IsRunning) ||
        (flags & QNetworkInterface::IsLoopBack)) continue;
    QString mac = iface.hardwareAddress().toUpper().replace('-', ':');
    if (!macPattern.match(mac).hasMatch() || mac == QStringLiteral("00:00:00:00:00:00") ||
        mac == QStringLiteral("02:00:00:00:00:00") || (mac.left(2).toInt(nullptr, 16) & 1)) mac.clear();
    QString ip;
    bool ipv4 = false;
    for (const auto& entry : iface.addressEntries()) {
      auto addr = entry.ip();
      if (addr.isNull() || addr.isLoopback() || addr.isMulticast() || addr.isLinkLocal() ||
          addr == QHostAddress::AnyIPv4 || addr == QHostAddress::AnyIPv6) continue;
      addr.setScopeId(QString());
      ip = addr.toString();
      ipv4 = addr.protocol() == QAbstractSocket::IPv4Protocol;
      if (ipv4) break;
    }
    const int score = (ip.isEmpty() ? 0 : 4) + (mac.isEmpty() ? 0 : 2) + int(ipv4);
    if (score > bestScore) {
      bestScore = score;
      best = (ip.isEmpty() ? QStringLiteral("?") : ip) + QLatin1Char('|') +
             (mac.isEmpty() ? QStringLiteral("?") : mac);
    }
  }
  return best;
}

void WhaleController::setOnionOnly(bool enabled) {
  if (!node_->isAdmin()) {
    setStatus(QStringLiteral("只有管理员可以开启/关闭洋葱网络限制"));
    return;
  }
  node_->setOnionOnly(enabled);
}

void WhaleController::setIpBanEnabled(bool enabled) { node_->setIpBanEnabled(enabled); }
void WhaleController::banIp(const QString& ip) { node_->banIp(ip.trimmed()); }
void WhaleController::unbanIp(const QString& ip) { node_->unbanIp(ip.trimmed()); }
void WhaleController::banMember(const QString& sid) { node_->banMember(sid); }
void WhaleController::listIpBans() { node_->listIpBans(); }

}  // namespace whalelink
