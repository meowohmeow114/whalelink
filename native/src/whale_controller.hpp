#pragma once

#include <QObject>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>

#include "v3_node.hpp"

namespace whalelink {

// QML-facing controller for WhaleLink v3. Each joined session is ephemeral:
// no seed, peer id or room history is persisted on the device. Only the
// non-sensitive connection form fields are remembered in settings.ini.
class WhaleController : public QObject {
  Q_OBJECT
  Q_PROPERTY(QString nickname READ nickname WRITE setNickname NOTIFY nicknameChanged)
  Q_PROPERTY(QString room READ room WRITE setRoom NOTIFY roomChanged)
  Q_PROPERTY(QString passphrase READ passphrase WRITE setPassphrase NOTIFY passphraseChanged)
  Q_PROPERTY(QString hubUrl READ hubUrl WRITE setHubUrl NOTIFY hubUrlChanged)
  Q_PROPERTY(QString socksProxy READ socksProxy WRITE setSocksProxy NOTIFY socksProxyChanged)
  Q_PROPERTY(QString joinKey READ joinKey WRITE setJoinKey NOTIFY joinKeyChanged)
  Q_PROPERTY(bool joined READ joined NOTIFY joinedChanged)
  Q_PROPERTY(bool connected READ connected NOTIFY connectedChanged)
  Q_PROPERTY(QString sid READ sid NOTIFY roomStateChanged)
  Q_PROPERTY(int epoch READ epoch NOTIFY roomStateChanged)
  Q_PROPERTY(bool isAdmin READ isAdmin NOTIFY roomStateChanged)
  Q_PROPERTY(bool onion READ onion NOTIFY roomStateChanged)
  Q_PROPERTY(QString chatWatermark READ chatWatermark NOTIFY roomStateChanged)
  Q_PROPERTY(bool onionOnly READ onionOnly NOTIFY roomStateChanged)
  Q_PROPERTY(bool adminKeepHistory READ adminKeepHistory NOTIFY roomStateChanged)
  Q_PROPERTY(bool joinKeyRequired READ joinKeyRequired NOTIFY roomStateChanged)
  Q_PROPERTY(bool ipBanEnabled READ ipBanEnabled NOTIFY roomStateChanged)
  Q_PROPERTY(QVariantList members READ members NOTIFY roomStateChanged)
  Q_PROPERTY(QVariantList historyItems READ historyItems NOTIFY historyChanged)
  Q_PROPERTY(QStringList ipBans READ ipBans NOTIFY ipBansChanged)
  Q_PROPERTY(QString voteText READ voteText NOTIFY voteTextChanged)
  Q_PROPERTY(QString downloadsDir READ downloadsDir CONSTANT)
  Q_PROPERTY(QString status READ status NOTIFY statusChanged)

 public:
  explicit WhaleController(QObject* parent = nullptr);
  ~WhaleController() override;

  QString nickname() const;
  void setNickname(const QString& value);
  QString room() const;
  void setRoom(const QString& value);
  QString passphrase() const;
  void setPassphrase(const QString& value);
  QString hubUrl() const;
  void setHubUrl(const QString& value);
  QString socksProxy() const;
  void setSocksProxy(const QString& value);
  QString joinKey() const;
  void setJoinKey(const QString& value);

  bool joined() const;
  bool connected() const;
  QString sid() const;
  int epoch() const;
  bool isAdmin() const;
  bool onion() const;
  bool onionOnly() const;
  QString chatWatermark() const;
  Q_INVOKABLE void setChatWatermark(const QString& mode);
  Q_INVOKABLE QString localWatermarkLabel() const;
  bool adminKeepHistory() const;
  bool joinKeyRequired() const;
  bool ipBanEnabled() const;
  QVariantList members() const;
  QVariantList historyItems() const;
  QStringList ipBans() const;
  QString voteText() const;
  QString downloadsDir() const;
  QString status() const;

  Q_INVOKABLE void createRoom(bool joinKeyRequired = false);
  Q_INVOKABLE void joinRoom();
  Q_INVOKABLE void join();  // CLI alias, same as joinRoom()
  Q_INVOKABLE void leave();
  Q_INVOKABLE QString sendChat(const QString& text);
  Q_INVOKABLE QString offerFile(const QString& urlOrPath, const QString& toSid);
  Q_INVOKABLE void acceptFile(const QString& fileId);
  Q_INVOKABLE void rejectFile(const QString& fileId);
  Q_INVOKABLE void cancelFile(const QString& fileId);
  Q_INVOKABLE void sendHistoryTo(const QString& peerSid);
  Q_INVOKABLE void claimAdmin(const QString& key1);
  Q_INVOKABLE void deleteWithKey2(const QString& key2);
  Q_INVOKABLE void voteWipe();
  Q_INVOKABLE void setAdminKeepHistory(bool enabled);
  Q_INVOKABLE QString enableJoinKey();
  Q_INVOKABLE void disableJoinKey();
  Q_INVOKABLE void setOnionOnly(bool enabled);
  Q_INVOKABLE void setIpBanEnabled(bool enabled);
  Q_INVOKABLE void banIp(const QString& ip);
  Q_INVOKABLE void unbanIp(const QString& ip);
  Q_INVOKABLE void banMember(const QString& sid);
  Q_INVOKABLE void listIpBans();
  Q_INVOKABLE void clearStatus();

 signals:
  void nicknameChanged();
  void roomChanged();
  void passphraseChanged();
  void hubUrlChanged();
  void socksProxyChanged();
  void joinKeyChanged();
  void joinedChanged();
  void connectedChanged();
  void roomStateChanged();
  void historyChanged();
  void ipBansChanged();
  void voteTextChanged();
  void statusChanged();

  void chatMessage(const QString& id, const QString& from, const QString& nick,
                   const QString& text, qint64 ts, bool self);
  void systemMessage(const QString& message);
  void fileEvent(const QVariantMap& info);
  void keysCreated(const QString& key1, const QString& key2, const QString& joinKey);
  void joinKeyCreated(const QString& key);
  void historyWiped(int epoch, const QString& reason);
  void historyRestored(const QVariantList& items);
  void historyReceived(const QString& peerSid, const QString& peerNick,
                       const QVariantList& items);
  void adminClaimResult(bool ok, const QString& message);
  void joinKeyResult(bool ok, bool required);
  void voteUpdate(int votes, int needed, int total, bool alreadyVoted);
  void errorOccurred(const QString& code, const QString& message);

 private:
  void setStatus(const QString& message);
  void saveSettings();
  bool validateConnection();

  v3::V3Node* node_ = nullptr;
  QString nickname_;
  QString room_;
  QString passphrase_;
  QString hubUrl_;
  QString socksProxy_;
  QString joinKey_;
  QString downloadsDir_;
  QString status_;
  QStringList ipBans_;
  QString voteText_;
};

}  // namespace whalelink
