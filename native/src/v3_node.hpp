#pragma once

// WhaleLink v3 room node for the native clients.
// One instance represents one ephemeral v3 session: no persistent user id,
// credentials, history or relay discovery are derived from a device seed.

#include <QHash>
#include <QJsonObject>
#include <QList>
#include <QObject>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>

#include "v3_crypto.hpp"

class QFile;
class QCryptographicHash;
class QTimer;
class QWebSocket;

namespace whalelink {
namespace v3 {

struct V3Member {
  QString sid;
  QString nick;
  QJsonObject profile;
  bool isAdmin = false;
  bool onion = false;
};

struct V3Session {
  V3Member peer;
  DoubleRatchet ratchet;
};

struct V3Transfer {
  QString fileId;
  QString direction;  // in | out
  QString peerSid;
  QString peerNick;
  QString name;
  QString mime;
  QString sha256;
  QString status;
  QString error;
  QString sourcePath;
  QString partPath;
  QString savedPath;
  QString watermarkKind;
  qint64 size = 0;
  qint64 ts = 0;
  qint64 expiresAt = 0;
  qint64 receivedBytes = 0;
  int chunkSize = 64 * 1024;
  int chunkCount = 0;
  int ackedChunks = 0;
  int nextIndex = 0;
  int receivedChunks = 0;
  QByteArray fileKey;
  QFile* handle = nullptr;
  QCryptographicHash* hash = nullptr;
  QTimer* timer = nullptr;
};

struct V3ManagedFile {
  QString fileId;
  QString name;
  QString path;
  qint64 size = 0;
  QString mime;
  QString sha256;
};

class V3Node : public QObject {
  Q_OBJECT
 public:
  static constexpr qint64 MaxFileSize = 512LL * 1024 * 1024;

  explicit V3Node(QObject* parent = nullptr);
  ~V3Node() override;

  // Settings before createRoom/joinRoom.
  void setNickname(const QString& nick);
  void setHubUrl(const QString& url);
  void setSocksProxy(const QString& proxy);
  void setDownloadsDir(const QString& dir) { downloadsDir_ = dir.trimmed(); }

  Q_INVOKABLE void createRoom(const QString& room, const QString& passphrase,
                              const QString& nick, bool joinKeyRequired);
  Q_INVOKABLE void joinRoom(const QString& room, const QString& passphrase,
                            const QString& nick, const QString& joinKey);
  Q_INVOKABLE void leave();
  Q_INVOKABLE void close();

  Q_INVOKABLE QString sendChat(const QString& text, QString* err = nullptr);
  Q_INVOKABLE void sendHistoryTo(const QString& peerSid);

  // Native client reads the original path directly; no staging copy is made.
  Q_INVOKABLE QString offerFile(const QString& path, const QString& toSid,
                                QString* err = nullptr);
  Q_INVOKABLE void acceptFile(const QString& fileId, QString* err = nullptr);
  Q_INVOKABLE void rejectFile(const QString& fileId);
  Q_INVOKABLE void cancelFile(const QString& fileId);

  Q_INVOKABLE void claimAdmin(const QString& key1);
  Q_INVOKABLE void deleteWithKey2(const QString& key2);
  Q_INVOKABLE void voteWipe();
  Q_INVOKABLE void setAdminKeepHistory(bool enabled);
  Q_INVOKABLE QString enableJoinKey(QString* err = nullptr);
  Q_INVOKABLE void disableJoinKey();
  Q_INVOKABLE void setOnionOnly(bool enabled);
  Q_INVOKABLE void setChatWatermark(const QString& mode);
  QString chatWatermark() const;
  Q_INVOKABLE void setIpBanEnabled(bool enabled);
  Q_INVOKABLE void banIp(const QString& ip);
  Q_INVOKABLE void unbanIp(const QString& ip);
  Q_INVOKABLE void banMember(const QString& sid);
  Q_INVOKABLE void listIpBans();

  QString sid() const { return sid_; }
  QString nickname() const { return nick_; }
  QString roomName() const { return roomName_; }
  QString hubUrl() const { return hubUrl_; }
  QString socksProxy() const { return socksProxy_; }
  QString downloadsDir() const { return downloadsDir_; }
  bool connected() const { return connected_; }
  bool joined() const { return joined_; }
  bool isAdmin() const { return isAdmin_; }
  bool onion() const { return onion_; }
  int epoch() const { return epoch_; }
  bool onionOnly() const { return room_.value(QStringLiteral("onionOnly")).toBool(false); }
  bool adminKeepHistory() const {
    return room_.value(QStringLiteral("adminKeepHistory")).toBool(false);
  }
  bool joinKeyRequired() const {
    return room_.value(QStringLiteral("joinKeyRequired")).toBool(false);
  }
  bool ipBanEnabled() const {
    return room_.value(QStringLiteral("ipBanEnabled")).toBool(false);
  }

  QVariantList members() const {
    QVariantList out;
    QVariantMap self;
    self.insert(QStringLiteral("sid"), sid_);
    self.insert(QStringLiteral("nick"), nick_);
    self.insert(QStringLiteral("isAdmin"), isAdmin_);
    self.insert(QStringLiteral("isSelf"), true);
    self.insert(QStringLiteral("onion"), onion_);
    out.append(self);
    for (auto it = members_.constBegin(); it != members_.constEnd(); ++it) {
      const V3Member& m = it.value();
      QVariantMap row;
      row.insert(QStringLiteral("sid"), m.sid);
      row.insert(QStringLiteral("nick"), m.nick);
      row.insert(QStringLiteral("isAdmin"), m.isAdmin);
      row.insert(QStringLiteral("isSelf"), false);
      row.insert(QStringLiteral("onion"), m.onion);
      out.append(row);
    }
    return out;
  }

  QVariantList historyItems() const {
    QVariantList out;
    for (const QJsonObject& item : history_) out.append(item.toVariantMap());
    return out;
  }

 signals:
  void joinedChanged();
  void connectedChanged(bool connected);
  void left(bool keepHistory);
  void errorMessage(const QString& code, const QString& message);
  void systemMessage(const QString& message);
  void keysCreated(const QString& key1, const QString& key2, const QString& joinKey);
  void memberJoined(const QString& sid, const QString& nick, bool isAdmin, bool onion);
  void memberLeft(const QString& sid, const QString& nick);
  void chatMessage(const QString& id, const QString& from, const QString& nick,
                   const QString& text, qint64 ts, bool mine);
  void historyReceived(const QString& peerSid, const QString& peerNick,
                       const QVariantList& items);
  void historyRestored(const QVariantList& items);
  void historyWiped(int epoch, const QString& reason);
  void roomConfigChanged();
  void voteUpdate(int votes, int needed, int total, bool alreadyVoted);
  void adminClaimResult(bool ok, const QString& message);
  void ipBans(bool enabled, const QStringList& bans);
  void joinKeyResult(bool ok, bool joinKeyRequired);
  void fileEvent(const QVariantMap& info);

 private:
  QStringList memberSids() const;
  void resetTransportState();
  bool canSend(QString* err) const;
  void prepareSession(const QString& room, const QString& passphrase,
                      const QString& nick);
  void openSocket();
  void sendJson(const QJsonObject& obj);
  void sendEncrypted(const QString& peerSid, const QString& kind,
                     const QJsonObject& payload, const QString& idIn = QString());
  void handleText(const QString& text);
  void handleHubMessage(const QJsonObject& msg);
  void handleJoined(const QJsonObject& msg);
  void addMember(const QJsonObject& profile, bool isAdmin);
  void initiateAll();
  void maybeInitiate(const V3Member& peer);
  void handleE2E(const QJsonObject& msg);
  void handleMessagePayload(const V3Member& peer, const QJsonObject& payload);
  void handleHistoryWipe(int epoch, const QString& reason);
  void rememberSeen(const QString& key);
  void appendHistory(const QJsonObject& item);
  void syncHistoryFile(const QString& fileId, const QJsonObject& patch);
  static QString sanitizeFileName(const QString& raw);
  static QString sanitizeMime(const QString& raw);
  QString uniqueDestination(const QString& rawName) const;
  QVariantMap publicFileInfo(V3Transfer* t) const;
  void emitFile(V3Transfer* t);
  void handleFilePayload(const V3Member& peer, const QString& kind,
                         const QJsonObject& obj, const QString& msgId);
  void handleFileOffer(const V3Member& peer, const QJsonObject& obj,
                       const QString& msgId);
  void startSending(V3Transfer* t);
  void fileTick(V3Transfer* t);
  void sendFileChunk(V3Transfer* t, int index);
  void handleFileAck(V3Transfer* t, const QJsonObject& obj);
  void handleFileManifest(V3Transfer* t, const QJsonObject& obj);
  void handleFileChunk(V3Transfer* t, const QJsonObject& obj);
  void closeTransferHandle(V3Transfer* t);
  void forgetFileKey(V3Transfer* t);
  void removePartFile(V3Transfer* t);
  void cleanupTransferFiles(V3Transfer* t);
  void abortTransfer(V3Transfer* t, bool notify, const QString& notifyKind,
                     const QString& status, const QString& error);
  void finishOutgoing(V3Transfer* t);
  void completeIncoming(V3Transfer* t, const QString& dest, qint64 diskSize,
                        const QString& diskSha);
  bool deleteManagedDescriptor(const V3ManagedFile& entry);
  bool hasManagedDownload(const QString& fileId) const;
  void deleteManagedDownload(const QString& fileId);
  void deleteOrphanManagedDownloads();
  void dropPeerTransfers(const QString& peerSid);
  void cleanupFileState(bool keepHistory);
  void retainHistorySnapshot();
  void discardRetained();
  void restoreRetainedIfPossible();

  QWebSocket* ws_ = nullptr;
  QString hubUrl_;
  QString socksProxy_;
  QString downloadsDir_;
  QString sid_;
  QString nick_;
  QString roomName_;
  QString joinKeyInput_;
  QString pendingKey1_;
  QString pendingKey2_;
  QString pendingJoinKey_;
  RoomKeys keys_;
  ProfileKeys profileKeys_;
  QJsonObject profile_;
  QJsonObject room_;
  int epoch_ = 0;
  bool connected_ = false;
  bool joined_ = false;
  bool connecting_ = false;
  bool creating_ = false;
  bool intentionalLeave_ = false;
  bool onion_ = false;
  bool isAdmin_ = false;

  QHash<QString, V3Member> members_;
  QHash<QString, V3Session> sessions_;
  QHash<QString, QList<QJsonObject>> pendingMessages_;
  QSet<QString> seenIds_;
  QList<QJsonObject> history_;
  QHash<QString, V3Transfer*> transfers_;
  QHash<QString, V3ManagedFile> managedDownloads_;

  QList<QJsonObject> retainedHistory_;
  QHash<QString, V3ManagedFile> retainedManaged_;
  QString retainedRoom_;
  int retainedEpoch_ = 0;
  bool hasRetained_ = false;
};

}  // namespace v3
}  // namespace whalelink
