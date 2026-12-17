#pragma once

#include <QByteArray>
#include <QCryptographicHash>
#include <QFile>
#include <QHash>
#include <QJsonObject>
#include <QList>
#include <QObject>
#include <QPair>
#include <QString>
#include <QStringList>
#include <QSslCertificate>
#include <QWebSocket>
class QTimer;
class QSslSocket;
#include <array>
#include <cstdint>
#include <memory>

#include "v2_crypto.hpp"

namespace whalelink {

class WhaleNode : public QObject {
  Q_OBJECT
 public:
  explicit WhaleNode(const std::array<unsigned char, 32>& seed,
                     const QString& nickname,
                     const QString& downloadsDir,
                     QObject* parent = nullptr);
  ~WhaleNode() override;

  const QString& peerId() const { return peerId_; }
  bool isJoined() const { return joined_; }
  const QString& roomName() const { return room_; }
  const QString& nickname() const { return nickname_; }
  void setNickname(const QString& nick);

  void join(const QString& room,
            const QString& passphrase,
            const QStringList& relayUrls);
  void leave();

  bool relayConnected() const;
  QList<QPair<QString, QString>> peers() const;

  // Returns empty string on error and sets error.
  QString sendChat(const QString& text, QString* error = nullptr);
  // Returns empty string on error and sets error.
  QString offerFile(const QString& path, QString* error = nullptr);
  void respondFile(const QString& fromPeerId,
                   const QString& offerId,
                   bool accept);

 signals:
  void joined(const QString& room, const QString& peerId);
  void left();
  void relayState(bool connected);
  void peerJoined(const QString& peerId, const QString& nick);
  void peerLeft(const QString& peerId, const QString& nick);
  void chat(const QString& id,
            const QString& from,
            const QString& nick,
            const QString& text,
            qint64 ts,
            bool self);
  void fileOffer(const QString& offerId,
                 const QString& from,
                 const QString& nick,
                 const QString& name,
                 qint64 size,
                 const QString& mime,
                 const QString& sha256);
  void fileAccepted(const QString& offerId,
                    const QString& peerId,
                    const QString& nick,
                    const QString& name,
                    qint64 size,
                    bool incoming);
  void fileProgress(const QString& offerId,
                    const QString& peerId,
                    const QString& nick,
                    const QString& name,
                    qint64 transferred,
                    qint64 size,
                    bool incoming);
  void fileDone(const QString& offerId,
                const QString& peerId,
                const QString& nick,
                const QString& name,
                qint64 size,
                bool incoming,
                bool ok,
                const QString& error,
                const QString& savedPath);
  void fileRejected(const QString& offerId,
                    const QString& peerId,
                    const QString& nick,
                    const QString& name,
                    qint64 size,
                    bool incoming,
                    const QString& reason);
  void error(const QString& message);

 private slots:
  void onRelayConnected();
  void onRelayDisconnected();
  void onRelayText(const QString& text);
  void onRelayBinary(const QByteArray& data);

 private:
  struct Stream {
    QString peerId;
    QWebSocket* ws = nullptr;
    bool initiator = false;
    int hsStep = 0;
    bool handshakeComplete = false;
    bool transportReady = false;
    bool connected = false;
    bool authed = false;
    bool closed = false;
    QString nick;
    std::unique_ptr<NoiseHandshake> handshake;
    std::unique_ptr<NoiseTransport> transport;
    QByteArray inbound;
    QByteArray appBuf;
  };

  struct OutboundFile {
    QString offerId;
    QString path;
    QString name;
    QString mime;
    QString sha256;
    qint64 size = 0;
    QHash<QString, bool> knownPeers;  // peer -> accepted/done
    QHash<QString, bool> donePeers;   // peer -> final result emitted
  };

  struct InboundFile {
    QString offerId;
    QString peerId;
    QString nick;
    QString name;
    QString mime;
    QString sha256;
    qint64 size = 0;
    qint64 received = 0;
    int status = 0;  // 0 pending, 1 receiving, 2 done/error
    QString tempPath;
    QFile* file = nullptr;
    QCryptographicHash* hash = nullptr;
  };

  struct Relay {
    QWebSocket* ws = nullptr;
    QString url;
    QString pin;  // 可选的证书 SHA-256 固定值（URL ?pin=64hex）
    QSslCertificate pinnedCert;
    QSslSocket* probe = nullptr;
    bool pinReady = false;
    bool helloSeen = false;
    bool reconnectScheduled = false;
    int reconnectDelay = 1000;
  };

  QString makeRelayUrl(const QString& url) const;
  void connectRelay(Relay* relay);
  void startPinProbe(Relay* relay);
  void finishPinProbe(Relay* relay, bool ok, const QString& error);
  Relay* relayForProbe(QObject* probe) const;
  void scheduleReconnect(Relay* relay);
  void clearRelay(Relay* relay, const QString& reason);
  QWebSocket* relayForStream(const Stream* st) const;

  Stream* createStream(const QString& remotePeerId, QWebSocket* ws, bool initiator);
  void closeStream(Stream* st, const QString& reason = QString());
  void sendRaw(Stream* st, const QByteArray& data);
  void processStreamData(Stream* st, const QByteArray& data);
  void processStreamFrame(Stream* st, const QByteArray& frame, quint32 payloadLen);
  void onHandshakePayload(Stream* st, const QByteArray& raw);
  void onTransportPayload(Stream* st, const QByteArray& frameWithPrefix);
  void sendHello(Stream* st);
  void processAppFrame(Stream* st, quint8 kind, const QByteArray& body);
  void processControl(Stream* st, const QJsonObject& msg);
  void processHello(Stream* st, const QJsonObject& msg);
  void processChat(Stream* st, const QJsonObject& msg);
  void processFileOffer(Stream* st, const QJsonObject& msg);
  void processFileAccept(Stream* st, const QJsonObject& msg);
  void processFileReject(Stream* st, const QJsonObject& msg);
  void processFileEnd(Stream* st, const QJsonObject& msg);
  void processFileDone(Stream* st, const QJsonObject& msg);
  void processFileCancel(Stream* st, const QJsonObject& msg);
  void onFileChunk(Stream* st,
                   const QString& offerId,
                   const QByteArray& data);
  bool sendAppFrame(Stream* st, quint8 kind, const QByteArray& body);
  bool sendJs(Stream* st, const QJsonObject& obj);

  void maybeDial(QWebSocket* ws, const QString& peerId);
  void sendFile(Stream* st, OutboundFile* out);
  void abortInbound(InboundFile* in, const QString& reason, Stream* st);
  void emitError(const QString& message);
  QString safeNick(const QString& nick) const;
  static QString safeFileName(const QString& name);
  static QString uniqueFilePath(const QString& dir, const QString& name);
  static QByteArray encodeFrame(quint8 kind, const QByteArray& body);
  static QByteArray jsonBytes(const QJsonObject& obj);
  static QString hexEncode(const unsigned char* data, size_t len);
  static QByteArray hexDecode(const QString& hex);
  static bool isHex64(const QString& s);
  static bool isTid(const QString& s);
  static QByteArray hmacSha256(const std::array<unsigned char, 32>& key,
                               const QByteArray& message);
  static QByteArray sha256OfFile(const QString& path);
  static QString base64Of(const QByteArray& data);
  static QByteArray base64Decode(const QString& text);

  std::array<unsigned char, 32> seed_{};
  QString peerId_;
  QString nickname_;
  QString downloadsDir_;
  QString room_;
  RoomKeys keys_{};
  bool joined_ = false;

  QList<Relay*> relays_;
  QHash<QString, Stream*> streams_;  // all active logical streams by peer id
  QHash<QString, Stream*> peers_;    // authed streams by peer id
  QHash<QString, qint64> seenChats_;
  QHash<QString, OutboundFile*> outbounds_;
  QHash<QString, InboundFile*> inbounds_;
  QTimer* reconnectTimer_ = nullptr;
};

}  // namespace whalelink
