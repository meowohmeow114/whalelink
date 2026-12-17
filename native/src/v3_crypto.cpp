#include "v3_crypto.hpp"

#include <QCryptographicHash>
#include <QDateTime>
#include <QJsonDocument>
#include <QJsonValue>
#include <QMessageAuthenticationCode>
#include <QRegularExpression>
#include <QStringList>
#include <array>
#include <cstring>
#include <sodium.h>

extern "C" {
#include "../third_party/mlkem768/api.h"
}

#include "v2_crypto.hpp"

namespace whalelink {
namespace v3 {

namespace {

const QByteArray kMlKemSpkiPrefix = QByteArray::fromHex(
    "308204b2300b0609608648016503040402038204a100");

QByteArray hmacSha256(const QByteArray& key, const QByteArray& data) {
  return QMessageAuthenticationCode::hash(data, key, QCryptographicHash::Sha256);
}

QByteArray hkdfSha256(const QByteArray& ikm, const QByteArray& salt,
                      const QByteArray& info, int length) {
  QByteArray realSalt = salt;
  if (realSalt.isEmpty()) realSalt = QByteArray(32, '\0');
  const QByteArray prk = hmacSha256(realSalt, ikm);
  QByteArray okm;
  QByteArray t;
  quint8 counter = 1;
  while (okm.size() < length) {
    QByteArray input = t;
    input.append(info);
    input.append(char(counter));
    t = hmacSha256(prk, input);
    okm.append(t);
    ++counter;
  }
  return okm.left(length);
}

QString jsonQuote(const QString& s) {
  QString out;
  out.reserve(s.size() + 2);
  out.append(QLatin1Char('"'));
  for (int i = 0; i < s.size(); ++i) {
    const ushort c = s.at(i).unicode();
    switch (c) {
      case '"': out.append(QStringLiteral("\\\"")); break;
      case '\\': out.append(QStringLiteral("\\\\")); break;
      case '\b': out.append(QStringLiteral("\\b")); break;
      case '\f': out.append(QStringLiteral("\\f")); break;
      case '\n': out.append(QStringLiteral("\\n")); break;
      case '\r': out.append(QStringLiteral("\\r")); break;
      case '\t': out.append(QStringLiteral("\\t")); break;
      default:
        if (c < 0x20) {
          out.append(QStringLiteral("\\u%1").arg(c, 4, 16, QLatin1Char('0')));
        } else {
          out.append(s.at(i));
        }
    }
  }
  out.append(QLatin1Char('"'));
  return out;
}

QString jsonStringArray(const QStringList& items) {
  QStringList quoted;
  for (const QString& item : items) quoted.append(jsonQuote(item));
  return QLatin1Char('[') + quoted.join(QLatin1Char(',')) + QLatin1Char(']');
}

bool isHex(const QString& s, int len) {
  if (s.size() != len) return false;
  static const QRegularExpression re(QStringLiteral("^[0-9a-f]+$"));
  return re.match(s).hasMatch();
}

QByteArray decodeBase64Strict(const QString& s) {
  const QByteArray in = s.toLatin1();
  return QByteArray::fromBase64(in, QByteArray::Base64Encoding |
                                        QByteArray::AbortOnBase64DecodingErrors);
}

QByteArray base64urlNoPad(const QByteArray& bytes) {
  return bytes.toBase64(QByteArray::Base64UrlEncoding |
                        QByteArray::OmitTrailingEquals);
}

QByteArray mlkemRawPublic(const QByteArray& der) {
  const int rawSize = PQCLEAN_MLKEM768_CLEAN_CRYPTO_PUBLICKEYBYTES;
  if (der.size() < rawSize) throw Error(QStringLiteral("无效的 ML-KEM 公钥"));
  return der.right(rawSize);
}

QByteArray mlkemPublicFromProfile(const QJsonObject& profile) {
  const QByteArray der = decodeBase64Strict(profile.value(QStringLiteral("mlkem")).toString());
  if (der.size() < 100 || der.size() > 8192) throw Error(QStringLiteral("无效的 ML-KEM 公钥"));
  return mlkemRawPublic(der);
}

QByteArray encodeFileChunkCipher(const QByteArray& keyBytes,
                                 const QByteArray& nonce,
                                 const QByteArray& aad,
                                 const QByteArray& plaintext,
                                 QByteArray* outNonce) {
  std::array<unsigned char, 32> key{};
  std::array<unsigned char, 12> n{};
  if (keyBytes.size() != 32 || nonce.size() != 12) throw Error(QStringLiteral("AEAD 参数错误"));
  std::memcpy(key.data(), keyBytes.constData(), 32);
  std::memcpy(n.data(), nonce.constData(), 12);
  AesGcmCiphertext ct;
  if (!aes256GcmEncrypt(key, n, std::string(aad.constData(), aad.size()),
                        std::string(plaintext.constData(), plaintext.size()), ct)) {
    throw Error(QStringLiteral("AES-GCM 加密失败"));
  }
  QByteArray out;
  out.reserve(int(ct.ciphertext.size()) + 16);
  out.append(reinterpret_cast<const char*>(ct.ciphertext.data()), int(ct.ciphertext.size()));
  out.append(reinterpret_cast<const char*>(ct.tag.data()), 16);
  if (outNonce) *outNonce = nonce;
  return out;
}

QByteArray decodeFileChunkCipher(const QByteArray& keyBytes, const QByteArray& nonce,
                                 const QByteArray& aad, const QByteArray& data) {
  std::array<unsigned char, 32> key{};
  std::array<unsigned char, 12> n{};
  if (keyBytes.size() != 32 || nonce.size() != 12) throw Error(QStringLiteral("AEAD 参数错误"));
  if (data.size() < 16) throw Error(QStringLiteral("密文过短"));
  std::memcpy(key.data(), keyBytes.constData(), 32);
  std::memcpy(n.data(), nonce.constData(), 12);
  AesGcmCiphertext ct;
  ct.ciphertext.assign(reinterpret_cast<const unsigned char*>(data.constData()),
                       reinterpret_cast<const unsigned char*>(data.constData()) + data.size() - 16);
  std::memcpy(ct.tag.data(), data.constData() + data.size() - 16, 16);
  std::string plain;
  if (!aes256GcmDecrypt(key, n, std::string(aad.constData(), aad.size()), ct, plain)) {
    throw Error(QStringLiteral("AES-GCM 解密失败"));
  }
  return QByteArray(plain.data(), int(plain.size()));
}

void ensureSodium() {
  static const bool ok = (sodium_init() >= 0);
  if (!ok) throw Error(QStringLiteral("libsodium 初始化失败"));
}

quint64 readCounter(const QJsonValue& v, const QString& what) {
  if (!v.isDouble()) throw Error(QStringLiteral("无效的消息计数"));
  const double d = v.toDouble();
  if (d < 0 || d > 9007199254740992.0 || d != double(quint64(d))) {
    throw Error(QStringLiteral("无效的消息计数"));
  }
  return quint64(d);
}

}  // namespace

QString normalizeRoomName(const QString& room) {
  return room.trimmed().toLower();
}

QString validateRoomName(const QString& room) {
  const QString s = normalizeRoomName(room);
  if (s.isEmpty()) return QStringLiteral("请输入房间名");
  if (s.toUcs4().size() > 48) return QStringLiteral("房间名最多 48 个字符");
  static const QRegularExpression re(QStringLiteral("^[\\p{L}\\p{N} _.-]+$"),
                                     QRegularExpression::UseUnicodePropertiesOption);
  if (!re.match(s).hasMatch()) {
    return QStringLiteral("房间名只能包含字母、数字、空格、下划线、点和连字符");
  }
  return QString();
}

QString sanitizeNick(const QString& nick) {
  static const QRegularExpression ctrl(
      QStringLiteral("[\\x{0000}-\\x{001F}\\x{007F}-\\x{009F}]"),
      QRegularExpression::UseUnicodePropertiesOption);
  QString s = nick;
  s.remove(ctrl);
  s = s.trimmed();
  const QVector<uint> cp = s.toUcs4();
  if (cp.size() > 24) s = QString::fromUcs4(cp.constData(), 24);
  return s.isEmpty() ? QStringLiteral("匿名") : s;
}

QString generateAnonymousNick() {
  ensureSodium();
  static const char alphabet[] = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  QByteArray bytes(4, '\0');
  randombytes_buf(bytes.data(), 4);
  QString suffix;
  for (int i = 0; i < 4; ++i) {
    suffix.append(QLatin1Char(alphabet[static_cast<unsigned char>(bytes.at(i)) % 32]));
  }
  return QStringLiteral("鲸-") + suffix;
}

QString randomHex(int bytes) {
  ensureSodium();
  QByteArray b(bytes, '\0');
  randombytes_buf(b.data(), bytes);
  return QString::fromLatin1(b.toHex());
}

RoomKeys deriveV3RoomKeys(const QString& room, const QString& passphrase) {
  ensureSodium();
  const QString normalized = normalizeRoomName(room);
  const QByteArray salt = QCryptographicHash::hash(
      QByteArrayLiteral("whalelink/kdf-salt/v3\0") + normalized.toUtf8(),
      QCryptographicHash::Sha256);
  const QByteArray password = normalized.toUtf8() + QByteArray(1, '\0') + passphrase.toUtf8();
  RoomKeys out;
  out.master = QByteArray(32, '\0');
  if (crypto_pwhash_scryptsalsa208sha256_ll(
          reinterpret_cast<const unsigned char*>(password.constData()),
          static_cast<size_t>(password.size()),
          reinterpret_cast<const unsigned char*>(salt.constData()),
          static_cast<size_t>(salt.size()), 32768, 8, 1,
          reinterpret_cast<unsigned char*>(out.master.data()), 32) != 0) {
    throw Error(QStringLiteral("scrypt 密钥派生失败"));
  }
  out.roomTag = QString::fromLatin1(
      hmacSha256(out.master, QByteArray("whalelink/v3/tag")).toHex());
  out.authKey = hmacSha256(out.master, QByteArray("whalelink/v3/auth"));
  return out;
}

QString generateAdminKey(const QString& prefix) {
  ensureSodium();
  QByteArray key(32, '\0');
  randombytes_buf(key.data(), key.size());
  return prefix + QLatin1Char('_') + QString::fromLatin1(base64urlNoPad(key));
}

QString generateJoinKey() {
  ensureSodium();
  QByteArray key(24, '\0');
  randombytes_buf(key.data(), key.size());
  return QStringLiteral("WLJ_") + QString::fromLatin1(base64urlNoPad(key));
}

QString hashSecret(const QString& secret, const QString& saltHex) {
  const QByteArray salt = QByteArray::fromHex(saltHex.toLatin1());
  QByteArray input = salt;
  input.append(QByteArrayLiteral("\0whalelink/v3/secret\0"));
  input.append(secret.toUtf8());
  return QString::fromLatin1(QCryptographicHash::hash(input, QCryptographicHash::Sha256).toHex());
}

bool secretMatches(const QString& secret, const QString& saltHex,
                   const QString& expectedHex) {
  const QByteArray expected = QByteArray::fromHex(expectedHex.toLatin1());
  if (expected.size() != 32 || expectedHex.size() != 64) return false;
  const QByteArray actual = QByteArray::fromHex(hashSecret(secret, saltHex).toLatin1());
  return actual.size() == expected.size() &&
         sodium_memcmp(actual.constData(), expected.constData(), 32) == 0;
}

X25519KeyPair generateX25519KeyPair() {
  ensureSodium();
  X25519KeyPair kp;
  kp.privateKey = QByteArray(32, '\0');
  kp.publicKey = QByteArray(32, '\0');
  randombytes_buf(kp.privateKey.data(), 32);
  if (crypto_scalarmult_curve25519_base(
          reinterpret_cast<unsigned char*>(kp.publicKey.data()),
          reinterpret_cast<const unsigned char*>(kp.privateKey.constData())) != 0) {
    throw Error(QStringLiteral("X25519 密钥生成失败"));
  }
  return kp;
}

QByteArray x25519Dh(const QByteArray& privateKey, const QByteArray& publicKey) {
  ensureSodium();
  if (privateKey.size() != 32 || publicKey.size() != 32) {
    throw Error(QStringLiteral("无效的 X25519 密钥"));
  }
  QByteArray out(32, '\0');
  if (crypto_scalarmult_curve25519(
          reinterpret_cast<unsigned char*>(out.data()),
          reinterpret_cast<const unsigned char*>(privateKey.constData()),
          reinterpret_cast<const unsigned char*>(publicKey.constData())) != 0) {
    throw Error(QStringLiteral("X25519 共享密钥计算失败"));
  }
  return out;
}

MlKemKeyPair generateMlKemKeyPair() {
  ensureSodium();
  MlKemKeyPair kp;
  QByteArray pk(PQCLEAN_MLKEM768_CLEAN_CRYPTO_PUBLICKEYBYTES, '\0');
  kp.privateKey = QByteArray(PQCLEAN_MLKEM768_CLEAN_CRYPTO_SECRETKEYBYTES, '\0');
  if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_keypair(
          reinterpret_cast<unsigned char*>(pk.data()),
          reinterpret_cast<unsigned char*>(kp.privateKey.data())) != 0) {
    throw Error(QStringLiteral("ML-KEM 密钥生成失败"));
  }
  kp.publicDer = kMlKemSpkiPrefix + pk;
  return kp;
}

ProfileKeys createProfileKeys() {
  ProfileKeys keys;
  keys.x25519 = generateX25519KeyPair();
  keys.mlkem = generateMlKemKeyPair();
  return keys;
}

QByteArray profileAuthInput(const QJsonObject& profile) {
  const QString s = jsonStringArray({
      QStringLiteral("whalelink/3"),
      QStringLiteral("profile"),
      profile.value(QStringLiteral("sid")).toString(),
      profile.value(QStringLiteral("nick")).toString(),
      profile.value(QStringLiteral("x25519")).toString(),
      profile.value(QStringLiteral("mlkem")).toString(),
  });
  return s.toUtf8();
}

QString computeProfileAuth(const QByteArray& authKey, const QJsonObject& profile) {
  return QString::fromLatin1(hmacSha256(authKey, profileAuthInput(profile)).toHex());
}

bool verifyProfileAuth(const QByteArray& authKey, const QJsonObject& profile) {
  if (!isHex(profile.value(QStringLiteral("sid")).toString(), 32)) return false;
  const QString nick = profile.value(QStringLiteral("nick")).toString();
  if (nick.isEmpty() || nick.size() > 96) return false;
  if (!isHex(profile.value(QStringLiteral("x25519")).toString(), 64)) return false;
  const QString mlkem = profile.value(QStringLiteral("mlkem")).toString();
  if (mlkem.isEmpty() || mlkem.size() > 8192) return false;
  if (!isHex(profile.value(QStringLiteral("auth")).toString(), 64)) return false;
  const QByteArray expected =
      QByteArray::fromHex(computeProfileAuth(authKey, profile).toLatin1());
  const QByteArray actual = QByteArray::fromHex(profile.value(QStringLiteral("auth")).toString().toLatin1());
  return expected.size() == actual.size() && expected.size() == 32 &&
         sodium_memcmp(expected.constData(), actual.constData(), 32) == 0;
}

QJsonObject makePublicProfile(const QString& sid, const QString& nick,
                              const ProfileKeys& keys, const QByteArray& authKey) {
  QJsonObject body;
  body.insert(QStringLiteral("sid"), sid);
  body.insert(QStringLiteral("nick"), nick);
  body.insert(QStringLiteral("x25519"), QString::fromLatin1(keys.x25519.publicKey.toHex()));
  body.insert(QStringLiteral("mlkem"), QString::fromLatin1(keys.mlkem.publicDer.toBase64()));
  body.insert(QStringLiteral("auth"), computeProfileAuth(authKey, body));
  return body;
}

QString computeInitAuth(const QByteArray& authKey, const QString& from,
                        const QString& to, int epoch, const QString& epH,
                        const QString& mlkemCiphertext,
                        const QString& ratchetPublicKey) {
  const QString s = jsonStringArray({
      QStringLiteral("whalelink/3"),
      QStringLiteral("init"),
      from,
      to,
      QString::number(epoch),
      epH,
      mlkemCiphertext,
      ratchetPublicKey,
  });
  return QString::fromLatin1(hmacSha256(authKey, s.toUtf8()).toHex());
}

bool verifyInitAuth(const QByteArray& authKey, const QJsonObject& packet) {
  const QString epH = packet.value(QStringLiteral("epH")).toString();
  const QString ct = packet.value(QStringLiteral("mlkemCiphertext")).toString();
  const QString rpk = packet.value(QStringLiteral("ratchetPublicKey")).toString();
  const QString mac = packet.value(QStringLiteral("mac")).toString();
  if (!isHex(epH, 64) || ct.isEmpty() || !isHex(rpk, 64) || !isHex(mac, 64)) return false;
  const QJsonValue ev = packet.value(QStringLiteral("epoch"));
  int epoch = ev.isDouble() ? int(ev.toDouble()) : ev.toString().toInt();
  const QByteArray expected = QByteArray::fromHex(computeInitAuth(
      authKey, packet.value(QStringLiteral("from")).toString(),
      packet.value(QStringLiteral("to")).toString(), epoch, epH, ct, rpk).toLatin1());
  const QByteArray actual = QByteArray::fromHex(mac.toLatin1());
  return expected.size() == actual.size() && expected.size() == 32 &&
         sodium_memcmp(expected.constData(), actual.constData(), 32) == 0;
}

QByteArray buildMessageAad(const QString& from, const QString& to, int epoch,
                           const QString& kind, const QString& id,
                           const QString& dhHex, quint64 pn, quint64 n) {
  const QString s =
      QStringLiteral("[") + jsonQuote(QStringLiteral("whalelink/3")) + QLatin1Char(',') +
      jsonQuote(QStringLiteral("msg")) + QLatin1Char(',') + jsonQuote(from) + QLatin1Char(',') +
      jsonQuote(to) + QLatin1Char(',') + jsonQuote(QString::number(epoch)) + QLatin1Char(',') +
      jsonQuote(kind) + QLatin1Char(',') + jsonQuote(id) + QLatin1Char(',') +
      jsonQuote(dhHex) + QLatin1Char(',') + QString::number(pn) + QLatin1Char(',') +
      QString::number(n) + QLatin1Char(']');
  return s.toUtf8();
}

QByteArray fileChunkAad(const QString& fileId, const QString& from,
                        const QString& to, int index, int chunkCount,
                        const QString& sha256) {
  const QString s =
      QStringLiteral("[") + jsonQuote(QStringLiteral("whalelink/3")) + QLatin1Char(',') +
      jsonQuote(QStringLiteral("file-chunk")) + QLatin1Char(',') + jsonQuote(fileId) +
      QLatin1Char(',') + jsonQuote(from) + QLatin1Char(',') + jsonQuote(to) +
      QLatin1Char(',') + QString::number(index) + QLatin1Char(',') +
      QString::number(chunkCount) + QLatin1Char(',') + jsonQuote(sha256) + QLatin1Char(']');
  return s.toUtf8();
}

QByteArray fileChunkKey(const QByteArray& fileKey, const QString& fileId,
                        const QString& from, const QString& to, int index) {
  const QByteArray salt = QByteArray::fromHex(fileId.toLatin1());
  const QByteArray info = QByteArrayLiteral("whalelink/3/file-chunk\0") + from.toUtf8() +
                          QByteArray(1, '\0') + to.toUtf8() + QByteArray(1, '\0') +
                          QByteArray::number(index);
  return hkdfSha256(fileKey, salt, info, 32);
}

QByteArray DoubleRatchet::decryptInPlace(const QJsonObject& envelope,
                                         const QString& from, const QString& to,
                                         int epoch, const QString& kind,
                                         const QString& id) {
  if (!envelope.value(QStringLiteral("header")).isObject()) {
    throw Error(QStringLiteral("无效的消息头"));
  }
  const QJsonObject header = envelope.value(QStringLiteral("header")).toObject();
  const QString dh = header.value(QStringLiteral("dh")).toString();
  if (!isHex(dh, 64)) throw Error(QStringLiteral("无效的 ratchet 公钥"));
  const quint64 pn = readCounter(header.value(QStringLiteral("pn")), QStringLiteral("pn"));
  const quint64 n = readCounter(header.value(QStringLiteral("n")), QStringLiteral("n"));
  const QByteArray nonce = decodeBase64Strict(envelope.value(QStringLiteral("nonce")).toString());
  const QByteArray data = decodeBase64Strict(envelope.value(QStringLiteral("data")).toString());
  if (nonce.size() != 12 || data.size() < 16) throw Error(QStringLiteral("无效的密文"));
  const QByteArray aad = buildMessageAad(from, to, epoch, kind, id, dh, pn, n);

  const QString skippedKey = dh + QLatin1Char(':') + QString::number(n);
  auto skipIt = skipped.find(skippedKey);
  if (skipIt != skipped.end()) {
    const QByteArray plain = decodeFileChunkCipher(skipIt.value(), nonce, aad, data);
    skipped.erase(skipIt);
    return plain;
  }

  if (!hasDHr || DHr.toHex() != dh.toLatin1()) {
    skipMessageKeys(static_cast<qint64>(pn));
    dhratchet(QByteArray::fromHex(dh.toLatin1()));
  }
  if (n < Nr) throw Error(QStringLiteral("重复或过期的消息"));
  skipMessageKeys(static_cast<qint64>(n));
  if (!hasCKr) throw Error(QStringLiteral("接收链尚未建立"));
  const QByteArray messageKey = hmacSha256(CKr, QByteArray(1, char(0x01)));
  CKr = hmacSha256(CKr, QByteArray(1, char(0x02)));
  ++Nr;
  return decodeFileChunkCipher(messageKey, nonce, aad, data);
}

QByteArray DoubleRatchet::decrypt(const QJsonObject& envelope,
                                  const QString& from, const QString& to,
                                  int epoch, const QString& kind,
                                  const QString& id) {
  DoubleRatchet working(*this);
  const QByteArray plain = working.decryptInPlace(envelope, from, to, epoch, kind, id);
  *this = working;
  return plain;
}

void DoubleRatchet::skipMessageKeys(qint64 until) {
  if (!hasCKr) {
    if (until > 0) throw Error(QStringLiteral("缺少接收链，无法跳过消息密钥"));
    return;
  }
  if (until - qint64(Nr) > 1000) throw Error(QStringLiteral("跳过的消息密钥过多"));
  while (qint64(Nr) < until) {
    const QByteArray messageKey = hmacSha256(CKr, QByteArray(1, char(0x01)));
    const QByteArray nextChainKey = hmacSha256(CKr, QByteArray(1, char(0x02)));
    if (skipped.size() >= 1000) throw Error(QStringLiteral("跳过消息密钥缓存已满"));
    const QString key = DHr.toHex() + QLatin1Char(':') + QString::number(Nr);
    skipped.insert(key, messageKey);
    CKr = nextChainKey;
    ++Nr;
  }
}

void DoubleRatchet::dhratchet(const QByteArray& remotePublicKey) {
  DHr = remotePublicKey;
  hasDHr = true;
  PN = Ns;
  Ns = 0;
  Nr = 0;
  const QByteArray dh1 = x25519Dh(DHs.privateKey, remotePublicKey);
  QByteArray out = hkdfSha256(RK, dh1, QByteArray("whalelink/3/ratchet"), 64);
  RK = out.left(32);
  CKr = out.mid(32, 32);
  hasCKr = true;
  DHs = generateX25519KeyPair();
  hasDHs = true;
  const QByteArray dh2 = x25519Dh(DHs.privateKey, remotePublicKey);
  out = hkdfSha256(RK, dh2, QByteArray("whalelink/3/ratchet"), 64);
  RK = out.left(32);
  CKs = out.mid(32, 32);
  hasCKs = true;
}

DoubleRatchet DoubleRatchet::initiator(const QByteArray& sharedSecret,
                                       const QByteArray& peerRatchetPublicKey) {
  if (sharedSecret.size() != 32 || peerRatchetPublicKey.size() != 32) {
    throw Error(QStringLiteral("无效的初始握手参数"));
  }
  DoubleRatchet r;
  r.DHs = generateX25519KeyPair();
  r.hasDHs = true;
  r.DHr = peerRatchetPublicKey;
  r.hasDHr = true;
  const QByteArray dh = x25519Dh(r.DHs.privateKey, peerRatchetPublicKey);
  const QByteArray out = hkdfSha256(sharedSecret, dh, QByteArray("whalelink/3/ratchet"), 64);
  r.RK = out.left(32);
  r.CKs = out.mid(32, 32);
  r.hasCKs = true;
  return r;
}

DoubleRatchet DoubleRatchet::responderWithInit(
    const QByteArray& sharedSecret, const X25519KeyPair& localRatchetKeyPair,
    const QByteArray& peerRatchetPublicKey) {
  if (sharedSecret.size() != 32 || peerRatchetPublicKey.size() != 32 ||
      localRatchetKeyPair.privateKey.size() != 32) {
    throw Error(QStringLiteral("无效的初始握手参数"));
  }
  DoubleRatchet r;
  r.DHs = localRatchetKeyPair;
  r.hasDHs = true;
  r.RK = sharedSecret;
  r.dhratchet(peerRatchetPublicKey);
  return r;
}

QJsonObject DoubleRatchet::encrypt(const QByteArray& plaintext,
                                   const QString& from, const QString& to,
                                   int epoch, const QString& kind,
                                   const QString& id) {
  if (!hasCKs || !hasDHs) throw Error(QStringLiteral("发送链尚未建立"));
  const QByteArray messageKey = hmacSha256(CKs, QByteArray(1, char(0x01)));
  CKs = hmacSha256(CKs, QByteArray(1, char(0x02)));
  QJsonObject header;
  header.insert(QStringLiteral("dh"), QString::fromLatin1(DHs.publicKey.toHex()));
  header.insert(QStringLiteral("pn"), double(PN));
  header.insert(QStringLiteral("n"), double(Ns));
  const QString dh = header.value(QStringLiteral("dh")).toString();
  const QByteArray aad = buildMessageAad(from, to, epoch, kind, id, dh, PN, Ns);
  ++Ns;
  ensureSodium();
  QByteArray nonce(12, '\0');
  randombytes_buf(nonce.data(), 12);
  const QByteArray data = encodeFileChunkCipher(messageKey, nonce, aad, plaintext, nullptr);
  QJsonObject out;
  out.insert(QStringLiteral("header"), header);
  out.insert(QStringLiteral("nonce"), QString::fromLatin1(nonce.toBase64()));
  out.insert(QStringLiteral("data"), QString::fromLatin1(data.toBase64()));
  return out;
}

InitiatorSession createInitiatorSession(const ProfileKeys& localKeys,
                                        const QString& localSid,
                                        const QJsonObject& peerProfile, int epoch,
                                        const QByteArray& authKey) {
  if (!isHex(peerProfile.value(QStringLiteral("x25519")).toString(), 64)) {
    throw Error(QStringLiteral("无效的对端 X25519 公钥"));
  }
  const QByteArray peerX = QByteArray::fromHex(peerProfile.value(QStringLiteral("x25519")).toString().toLatin1());
  const QByteArray peerMlkem = mlkemPublicFromProfile(peerProfile);
  const X25519KeyPair ephemeral = generateX25519KeyPair();
  const QByteArray ssStatic = x25519Dh(localKeys.x25519.privateKey, peerX);
  const QByteArray ssEphemeral = x25519Dh(ephemeral.privateKey, peerX);

  ensureSodium();
  QByteArray ct(PQCLEAN_MLKEM768_CLEAN_CRYPTO_CIPHERTEXTBYTES, '\0');
  QByteArray ssPq(PQCLEAN_MLKEM768_CLEAN_CRYPTO_BYTES, '\0');
  if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_enc(
          reinterpret_cast<unsigned char*>(ct.data()),
          reinterpret_cast<unsigned char*>(ssPq.data()),
          reinterpret_cast<const unsigned char*>(peerMlkem.constData())) != 0) {
    throw Error(QStringLiteral("ML-KEM 封装失败"));
  }
  const QString peerSid = peerProfile.value(QStringLiteral("sid")).toString();
  if (!isHex(peerSid, 32) || !isHex(localSid, 32)) {
    throw Error(QStringLiteral("无效的会话 ID"));
  }
  const QByteArray ikm = ssStatic + ssEphemeral + ssPq;
  const QByteArray info =
      QByteArrayLiteral("whalelink/3\0hybrid\0") + localSid.toUtf8() + QByteArray(1, '\0') +
      peerSid.toUtf8() + QByteArray(1, '\0') + QByteArray::number(epoch);
  const QByteArray sharedSecret =
      hkdfSha256(ikm, QByteArray("whalelink/3/hybrid-salt"), info, 32);

  InitiatorSession result;
  result.sharedSecret = sharedSecret;
  result.ratchet = DoubleRatchet::initiator(sharedSecret, peerX);
  QJsonObject packet;
  packet.insert(QStringLiteral("type"), QStringLiteral("init"));
  packet.insert(QStringLiteral("from"), localSid);
  packet.insert(QStringLiteral("to"), peerSid);
  packet.insert(QStringLiteral("epoch"), epoch);
  packet.insert(QStringLiteral("epH"), QString::fromLatin1(ephemeral.publicKey.toHex()));
  packet.insert(QStringLiteral("mlkemCiphertext"), QString::fromLatin1(ct.toBase64()));
  packet.insert(QStringLiteral("ratchetPublicKey"), result.ratchet.dhsPublicHex());
  packet.insert(QStringLiteral("mac"),
                computeInitAuth(authKey, localSid, peerSid, epoch,
                                packet.value(QStringLiteral("epH")).toString(),
                                packet.value(QStringLiteral("mlkemCiphertext")).toString(),
                                packet.value(QStringLiteral("ratchetPublicKey")).toString()));
  result.initPacket = packet;
  return result;
}

AcceptorSession acceptInitiatorSession(const ProfileKeys& localKeys,
                                       const QString& localSid,
                                       const QJsonObject& peerProfile, int epoch,
                                       const QByteArray& authKey,
                                       const QJsonObject& initPacket) {
  if (initPacket.value(QStringLiteral("type")).toString() != QStringLiteral("init")) {
    throw Error(QStringLiteral("无效的握手包"));
  }
  if (initPacket.value(QStringLiteral("to")).toString() != localSid) {
    throw Error(QStringLiteral("握手包接收方不匹配"));
  }
  const QString peerSid = peerProfile.value(QStringLiteral("sid")).toString();
  if (initPacket.value(QStringLiteral("from")).toString() != peerSid) {
    throw Error(QStringLiteral("握手包发送方不匹配"));
  }
  const int packetEpoch = initPacket.value(QStringLiteral("epoch")).isDouble()
                              ? int(initPacket.value(QStringLiteral("epoch")).toDouble())
                              : initPacket.value(QStringLiteral("epoch")).toString().toInt();
  if (packetEpoch != epoch) throw Error(QStringLiteral("握手包 epoch 不匹配"));
  if (!verifyInitAuth(authKey, initPacket)) throw Error(QStringLiteral("握手包认证失败"));
  if (!isHex(peerProfile.value(QStringLiteral("x25519")).toString(), 64)) {
    throw Error(QStringLiteral("无效的对端 X25519 公钥"));
  }
  const QByteArray peerX = QByteArray::fromHex(peerProfile.value(QStringLiteral("x25519")).toString().toLatin1());
  const QString epHex = initPacket.value(QStringLiteral("epH")).toString();
  if (!isHex(epHex, 64)) throw Error(QStringLiteral("无效的临时公钥"));
  const QByteArray ep = QByteArray::fromHex(epHex.toLatin1());
  const QByteArray ssStatic = x25519Dh(localKeys.x25519.privateKey, peerX);
  const QByteArray ssEphemeral = x25519Dh(localKeys.x25519.privateKey, ep);
  const QByteArray ct = decodeBase64Strict(initPacket.value(QStringLiteral("mlkemCiphertext")).toString());
  if (ct.size() != PQCLEAN_MLKEM768_CLEAN_CRYPTO_CIPHERTEXTBYTES) {
    throw Error(QStringLiteral("无效的 ML-KEM 密文"));
  }
  ensureSodium();
  QByteArray ssPq(PQCLEAN_MLKEM768_CLEAN_CRYPTO_BYTES, '\0');
  if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_dec(
          reinterpret_cast<unsigned char*>(ssPq.data()),
          reinterpret_cast<const unsigned char*>(ct.constData()),
          reinterpret_cast<const unsigned char*>(localKeys.mlkem.privateKey.constData())) != 0) {
    throw Error(QStringLiteral("ML-KEM 解封装失败"));
  }
  const QByteArray ikm = ssStatic + ssEphemeral + ssPq;
  const QByteArray info =
      QByteArrayLiteral("whalelink/3\0hybrid\0") + peerSid.toUtf8() + QByteArray(1, '\0') +
      localSid.toUtf8() + QByteArray(1, '\0') + QByteArray::number(epoch);
  const QByteArray sharedSecret =
      hkdfSha256(ikm, QByteArray("whalelink/3/hybrid-salt"), info, 32);
  AcceptorSession result;
  result.sharedSecret = sharedSecret;
  result.ratchet = DoubleRatchet::responderWithInit(
      sharedSecret, localKeys.x25519,
      QByteArray::fromHex(initPacket.value(QStringLiteral("ratchetPublicKey")).toString().toLatin1()));
  return result;
}

}  // namespace v3
}  // namespace whalelink
