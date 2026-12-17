#pragma once

// WhaleLink v3 cryptography compatible with src/v3/crypto.js.
// Session keys only; no persistent identity is derived from these functions.

#include <QByteArray>
#include <QJsonObject>
#include <QMap>
#include <QString>
#include <cstdint>
#include <stdexcept>

namespace whalelink {
namespace v3 {

struct Error : std::runtime_error {
  explicit Error(const QString& message)
      : std::runtime_error(message.toUtf8().constData()) {}
};

QString normalizeRoomName(const QString& room);
QString validateRoomName(const QString& room);
QString sanitizeNick(const QString& nick);
QString generateAnonymousNick();
QString randomHex(int bytes = 16);

struct RoomKeys {
  QByteArray master;
  QString roomTag;
  QByteArray authKey;
};
RoomKeys deriveV3RoomKeys(const QString& room, const QString& passphrase);

QString generateAdminKey(const QString& prefix = QStringLiteral("WLA1"));
QString generateJoinKey();
QString hashSecret(const QString& secret, const QString& saltHex);
bool secretMatches(const QString& secret, const QString& saltHex,
                   const QString& expectedHex);

// X25519 / ML-KEM-768
struct X25519KeyPair {
  QByteArray publicKey;   // 32 raw bytes
  QByteArray privateKey;  // 32 raw bytes
};
X25519KeyPair generateX25519KeyPair();
QByteArray x25519Dh(const QByteArray& privateKey, const QByteArray& publicKey);

struct MlKemKeyPair {
  QByteArray publicDer;   // SPKI DER (prefix + raw ML-KEM-768 public key)
  QByteArray privateKey;  // ML-KEM-768 secret key (2400 bytes)
};
MlKemKeyPair generateMlKemKeyPair();

struct ProfileKeys {
  X25519KeyPair x25519;
  MlKemKeyPair mlkem;
};
ProfileKeys createProfileKeys();

// Canonical auth helpers (JSON arrays matching JS JSON.stringify output).
QByteArray profileAuthInput(const QJsonObject& profile);
QString computeProfileAuth(const QByteArray& authKey, const QJsonObject& profile);
bool verifyProfileAuth(const QByteArray& authKey, const QJsonObject& profile);
QJsonObject makePublicProfile(const QString& sid, const QString& nick,
                              const ProfileKeys& keys, const QByteArray& authKey);

QString computeInitAuth(const QByteArray& authKey, const QString& from,
                        const QString& to, int epoch, const QString& epH,
                        const QString& mlkemCiphertext,
                        const QString& ratchetPublicKey);
bool verifyInitAuth(const QByteArray& authKey, const QJsonObject& packet);

QByteArray buildMessageAad(const QString& from, const QString& to, int epoch,
                           const QString& kind, const QString& id,
                           const QString& dhHex, quint64 pn, quint64 n);
QByteArray fileChunkAad(const QString& fileId, const QString& from,
                        const QString& to, int index, int chunkCount,
                        const QString& sha256);
QByteArray fileChunkKey(const QByteArray& fileKey, const QString& fileId,
                        const QString& from, const QString& to, int index);

class DoubleRatchet {
 public:
  static DoubleRatchet initiator(const QByteArray& sharedSecret,
                                 const QByteArray& peerRatchetPublicKey);
  static DoubleRatchet responderWithInit(const QByteArray& sharedSecret,
                                         const X25519KeyPair& localRatchetKeyPair,
                                         const QByteArray& peerRatchetPublicKey);

  QJsonObject encrypt(const QByteArray& plaintext, const QString& from,
                      const QString& to, int epoch, const QString& kind,
                      const QString& id);
  QByteArray decrypt(const QJsonObject& envelope, const QString& from,
                     const QString& to, int epoch, const QString& kind,
                     const QString& id);

  QString dhsPublicHex() const { return DHs.publicKey.toHex(); }

 private:
  void skipMessageKeys(qint64 until);
  void dhratchet(const QByteArray& remotePublicKey);
  QByteArray decryptInPlace(const QJsonObject& envelope, const QString& from,
                            const QString& to, int epoch, const QString& kind,
                            const QString& id);

  X25519KeyPair DHs;
  QByteArray DHr;
  QByteArray RK;
  QByteArray CKs;
  QByteArray CKr;
  bool hasDHs = false;
  bool hasDHr = false;
  bool hasCKs = false;
  bool hasCKr = false;
  quint64 Ns = 0;
  quint64 Nr = 0;
  quint64 PN = 0;
  QMap<QString, QByteArray> skipped;
};

struct InitiatorSession {
  QJsonObject initPacket;
  QByteArray sharedSecret;
  DoubleRatchet ratchet;
};
InitiatorSession createInitiatorSession(const ProfileKeys& localKeys,
                                        const QString& localSid,
                                        const QJsonObject& peerProfile, int epoch,
                                        const QByteArray& authKey);

struct AcceptorSession {
  QByteArray sharedSecret;
  DoubleRatchet ratchet;
};
AcceptorSession acceptInitiatorSession(const ProfileKeys& localKeys,
                                       const QString& localSid,
                                       const QJsonObject& peerProfile, int epoch,
                                       const QByteArray& authKey,
                                       const QJsonObject& initPacket);

}  // namespace v3
}  // namespace whalelink
