#include "v2_crypto.hpp"

#include <sodium.h>

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <utility>

namespace whalelink {
namespace {

constexpr char kKdfSaltPrefix[] = "whalelink/kdf-salt/v2";
constexpr std::size_t kKdfSaltPrefixLen = sizeof(kKdfSaltPrefix) - 1;  // excludes trailing NUL

using Hash64 = std::array<unsigned char, 64>;

void blake2b512(const unsigned char* data, std::size_t len, unsigned char out[64]) {
  crypto_generichash(out, 64, data, len, nullptr, 0);
}

void blake2b256(const unsigned char* data, std::size_t len, unsigned char out[32]) {
  crypto_generichash(out, 32, data, len, nullptr, 0);
}

// HMAC-BLAKE2b as implemented by noise-handshake/hmac.js: block size 128,
// keyed BLAKE2b is not used; the 128-byte ipad/opad buffers are hashed.
void hmacBlake2b(const unsigned char* key, std::size_t keyLen,
                 const std::vector<std::pair<const unsigned char*, std::size_t>>& parts,
                 unsigned char out[64]) {
  unsigned char k0[128];
  std::memset(k0, 0, sizeof k0);
  if (keyLen > sizeof k0) {
    blake2b512(key, keyLen, k0);
  } else if (keyLen > 0) {
    std::memcpy(k0, key, keyLen);
  }

  unsigned char ipad[128];
  unsigned char opad[128];
  for (std::size_t i = 0; i < sizeof k0; ++i) {
    ipad[i] = static_cast<unsigned char>(0x36 ^ k0[i]);
    opad[i] = static_cast<unsigned char>(0x5c ^ k0[i]);
  }

  crypto_generichash_state st;
  unsigned char inner[64];
  crypto_generichash_init(&st, nullptr, 0, 64);
  crypto_generichash_update(&st, ipad, sizeof ipad);
  for (const auto& part : parts) {
    if (part.second > 0) crypto_generichash_update(&st, part.first, part.second);
  }
  crypto_generichash_final(&st, inner, sizeof inner);

  crypto_generichash_init(&st, nullptr, 0, 64);
  crypto_generichash_update(&st, opad, sizeof opad);
  crypto_generichash_update(&st, inner, sizeof inner);
  crypto_generichash_final(&st, out, 64);
}

void hkdfBlake2b(const unsigned char chainingKey[64],
                 const unsigned char* ikm, std::size_t ikmLen,
                 const unsigned char* info, std::size_t infoLen,
                 unsigned char* out, std::size_t outLen) {
  unsigned char prk[64];
  {
    const std::vector<std::pair<const unsigned char*, std::size_t>> extractParts = {
        {ikm, ikmLen}};
    hmacBlake2b(chainingKey, 64, extractParts, prk);
  }

  // Replicates noise-handshake/hkdf.js exactly: before the first expand
  // iteration `prev` is the info buffer. For the empty info used by Noise this
  // is identical to the RFC 5869 construction.
  unsigned char prev[64];
  std::size_t prevLen = infoLen;
  if (infoLen > 0) std::memcpy(prev, info, infoLen);

  std::size_t written = 0;
  unsigned char counter = 1;
  while (written < outLen) {
    const std::vector<std::pair<const unsigned char*, std::size_t>> parts = {
        {prev, prevLen}, {info, infoLen}, {&counter, 1}};
    unsigned char block[64];
    hmacBlake2b(prk, 64, parts, block);
    const std::size_t take = std::min<std::size_t>(64, outLen - written);
    std::memcpy(out + written, block, take);
    std::memcpy(prev, block, 64);
    prevLen = 64;
    written += take;
    ++counter;
  }
}

bool deriveEdPublicKey(const std::array<unsigned char, 32>& seed,
                       std::array<unsigned char, 32>& out) {
  unsigned char sk[crypto_sign_SECRETKEYBYTES];
  return crypto_sign_seed_keypair(out.data(), sk, seed.data()) == 0;
}

bool edDh(const std::array<unsigned char, 32>& seed,
          const unsigned char remotePublicKey[32],
          unsigned char out[32]) {
  unsigned char hash[64];
  crypto_hash_sha512(hash, seed.data(), seed.size());
  hash[0] &= 248;
  hash[31] &= 127;
  hash[31] |= 64;
  return crypto_scalarmult_ed25519_noclamp(out, hash, remotePublicKey) == 0;
}

// Noise state used by NoiseHandshake. This is a close port of
// noise-handshake (BLAKE2b/Ed25519/ChaChaPoly) without the PSK/other patterns.
struct NoiseLogic {
  bool initiator = false;
  bool complete = false;
  NoiseKeyPair staticKp;
  NoiseKeyPair ephemeralKp;
  bool hasEphemeral = false;
  std::array<unsigned char, 32> remoteEphemeral{};
  std::array<unsigned char, 32> remoteStatic{};
  bool hasRemoteEphemeral = false;
  bool hasRemoteStatic = false;
  bool hasEphemeralSeed = false;
  std::array<unsigned char, 32> ephemeralSeed{};

  unsigned char digest[64]{};
  unsigned char chainingKey[64]{};
  std::array<unsigned char, 64> finalHash{};
  bool hasKey = false;
  unsigned char key[32]{};
  std::uint64_t nonce = 0;

  std::array<unsigned char, 32> txKey{};
  std::array<unsigned char, 32> rxKey{};

  void reset() {
    initiator = false;
    complete = false;
    staticKp = NoiseKeyPair{};
    ephemeralKp = NoiseKeyPair{};
    hasEphemeral = false;
    remoteEphemeral.fill(0);
    remoteStatic.fill(0);
    hasRemoteEphemeral = false;
    hasRemoteStatic = false;
    hasEphemeralSeed = false;
    ephemeralSeed.fill(0);
    std::memset(digest, 0, sizeof digest);
    std::memset(chainingKey, 0, sizeof chainingKey);
    finalHash.fill(0);
    hasKey = false;
    std::memset(key, 0, sizeof key);
    nonce = 0;
    txKey.fill(0);
    rxKey.fill(0);
  }

  void mixHash(const unsigned char* data, std::size_t len) {
    unsigned char buf[64 + 256];
    // Callers pass at most 48 bytes here; keep a guard for larger inputs.
    if (len <= 256) {
      std::memcpy(buf, digest, 64);
      if (len > 0) std::memcpy(buf + 64, data, len);
      blake2b512(buf, 64 + len, digest);
      return;
    }
    crypto_generichash_state st;
    crypto_generichash_init(&st, nullptr, 0, 64);
    crypto_generichash_update(&st, digest, 64);
    crypto_generichash_update(&st, data, len);
    crypto_generichash_final(&st, digest, 64);
  }

  void mixKey(const unsigned char dh[32]) {
    unsigned char out[128];
    hkdfBlake2b(chainingKey, dh, 32, nullptr, 0, out, sizeof out);
    std::memcpy(chainingKey, out, 64);
    std::memcpy(key, out + 64, 32);
    hasKey = true;
    nonce = 0;
  }

  void mixKeyDh(const std::array<unsigned char, 32>& localSeed,
                const unsigned char remotePublicKey[32]) {
    unsigned char dh[32];
    edDh(localSeed, remotePublicKey, dh);
    mixKey(dh);
  }

  void mixHash(const std::array<unsigned char, 32>& data) {
    mixHash(data.data(), data.size());
  }

  bool encryptAndHash(const unsigned char* plain, std::size_t len,
                      std::vector<unsigned char>& out) {
    if (!hasKey) {
      if (len > 0) out.assign(plain, plain + len);
      else out.clear();
      mixHash(out.empty() ? nullptr : out.data(), out.size());
      return true;
    }
    out.resize(len + crypto_aead_chacha20poly1305_ietf_ABYTES);
    unsigned char npub[crypto_aead_chacha20poly1305_ietf_NPUBBYTES]{};
    const std::uint32_t counter = static_cast<std::uint32_t>(nonce);
    npub[4] = static_cast<unsigned char>(counter & 0xff);
    npub[5] = static_cast<unsigned char>((counter >> 8) & 0xff);
    npub[6] = static_cast<unsigned char>((counter >> 16) & 0xff);
    npub[7] = static_cast<unsigned char>((counter >> 24) & 0xff);
    unsigned long long cipherLen = 0;
    if (crypto_aead_chacha20poly1305_ietf_encrypt(
            out.data(), &cipherLen, plain, len, digest, sizeof digest,
            nullptr, npub, key) != 0) {
      return false;
    }
    out.resize(static_cast<std::size_t>(cipherLen));
    ++nonce;
    mixHash(out.data(), out.size());
    return true;
  }

  bool decryptAndHash(const unsigned char* cipher, std::size_t len,
                      std::vector<unsigned char>& out) {
    if (!hasKey) {
      if (len > 0) out.assign(cipher, cipher + len);
      else out.clear();
      mixHash(out.empty() ? nullptr : out.data(), out.size());
      return true;
    }
    if (len < crypto_aead_chacha20poly1305_ietf_ABYTES) return false;
    out.resize(len - crypto_aead_chacha20poly1305_ietf_ABYTES);
    unsigned char npub[crypto_aead_chacha20poly1305_ietf_NPUBBYTES]{};
    const std::uint32_t counter = static_cast<std::uint32_t>(nonce);
    npub[4] = static_cast<unsigned char>(counter & 0xff);
    npub[5] = static_cast<unsigned char>((counter >> 8) & 0xff);
    npub[6] = static_cast<unsigned char>((counter >> 16) & 0xff);
    npub[7] = static_cast<unsigned char>((counter >> 24) & 0xff);
    unsigned long long plainLen = 0;
    if (crypto_aead_chacha20poly1305_ietf_decrypt(
            out.empty() ? nullptr : out.data(), &plainLen, nullptr,
            cipher, len, digest, sizeof digest, npub, key) != 0) {
      out.clear();
      return false;
    }
    out.resize(static_cast<std::size_t>(plainLen));
    ++nonce;
    // JS accumulates the received ciphertext, not the plaintext.
    mixHash(cipher, len);
    return true;
  }

  bool makeEphemeral() {
    if (hasEphemeralSeed) {
      ephemeralKp.seed = ephemeralSeed;
    } else {
      randombytes_buf(ephemeralKp.seed.data(), ephemeralKp.seed.size());
    }
    if (!deriveEdPublicKey(ephemeralKp.seed, ephemeralKp.publicKey)) return false;
    hasEphemeral = true;
    return true;
  }

  void finalize() {
    std::memcpy(finalHash.data(), digest, 64);
    unsigned char out[128];
    hkdfBlake2b(chainingKey, nullptr, 0, nullptr, 0, out, sizeof out);
    unsigned char k1[32];
    unsigned char k2[32];
    std::memcpy(k1, out, 32);
    std::memcpy(k2, out + 64, 32);
    if (initiator) {
      std::memcpy(txKey.data(), k1, 32);
      std::memcpy(rxKey.data(), k2, 32);
    } else {
      std::memcpy(txKey.data(), k2, 32);
      std::memcpy(rxKey.data(), k1, 32);
    }
    complete = true;
  }
};

}  // namespace

bool hmacSha256(const unsigned char key[32], const std::string& message,
                unsigned char out[32]) {
  return crypto_auth_hmacsha256(out,
                                reinterpret_cast<const unsigned char*>(message.data()),
                                message.size(), key) == 0;
}

bool deriveRoomKeys(const std::string& normalizedRoomUtf8,
                    const std::string& passphraseUtf8,
                    RoomKeys& out) {
  if (sodium_init() < 0) return false;

  // salt = SHA256("whalelink/kdf-salt/v2\0" + normalizedRoom)
  std::string saltInput(kKdfSaltPrefix, kKdfSaltPrefixLen);
  saltInput.push_back('\0');
  saltInput += normalizedRoomUtf8;

  unsigned char salt[crypto_hash_sha256_BYTES];
  crypto_hash_sha256(salt,
                     reinterpret_cast<const unsigned char*>(saltInput.data()),
                     saltInput.size());

  // password = normalizedRoom + "\0" + passphrase
  std::string password = normalizedRoomUtf8;
  password.push_back('\0');
  password += passphraseUtf8;

  unsigned char master[32];
  if (crypto_pwhash_scryptsalsa208sha256_ll(
          reinterpret_cast<const unsigned char*>(password.data()), password.size(),
          salt, sizeof salt, 32768, 8, 1, master, sizeof master) != 0) {
    sodium_memzero(master, sizeof master);
    return false;
  }

  std::memcpy(out.master.data(), master, sizeof master);
  const bool ok =
      hmacSha256(master, "whalelink/topic/v2", out.topic.data()) &&
      hmacSha256(master, "whalelink/auth/v2", out.authKey.data()) &&
      hmacSha256(master, "whalelink/chat/v2", out.chatKey.data());
  sodium_memzero(master, sizeof master);
  return ok;
}

std::string chatAad(const std::string& id,
                    const std::string& fromPeerId,
                    std::int64_t timestampMs) {
  std::string aad = "whalelink/2";
  aad.push_back('\0');
  aad += "chat";
  aad.push_back('\0');
  aad += id;
  aad.push_back('\0');
  aad += fromPeerId;
  aad.push_back('\0');
  aad += std::to_string(timestampMs);
  return aad;
}

namespace {

// Portable AES-256-GCM used on platforms where libsodium's AES-GCM (AES-NI)
// is not available, notably Android arm64. Verified by the fixed test vectors.
unsigned char xtime(unsigned char x) {
  return static_cast<unsigned char>((x << 1) ^ ((x & 0x80) ? 0x1b : 0));
}
unsigned char gmul(unsigned char a, unsigned char b) {
  unsigned char p = 0;
  while (b) {
    if (b & 1) p ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return p;
}
unsigned char gpow(unsigned char a, unsigned int e) {
  unsigned char r = 1;
  while (e) {
    if (e & 1) r = gmul(r, a);
    a = gmul(a, a);
    e >>= 1;
  }
  return r;
}
unsigned char rotl8(unsigned char x, unsigned n) {
  return static_cast<unsigned char>((x << n) | (x >> (8 - n)));
}
const std::array<unsigned char, 256>& aesSbox() {
  static const std::array<unsigned char, 256> sbox = [] {
    std::array<unsigned char, 256> s{};
    for (int i = 0; i < 256; ++i) {
      const unsigned char inv = i == 0 ? 0 : gpow(static_cast<unsigned char>(i), 254);
      s[i] = static_cast<unsigned char>(inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^
                                         rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63);
    }
    return s;
  }();
  return sbox;
}

void aes256ExpandKey(const std::array<unsigned char, 32>& key,
                     std::array<std::uint32_t, 60>& w) {
  static const unsigned char rcon[8] = {0x00, 0x01, 0x02, 0x04,
                                        0x08, 0x10, 0x20, 0x40};
  const auto& sb = aesSbox();
  auto subWord = [&](std::uint32_t v) {
    return (static_cast<std::uint32_t>(sb[(v >> 24) & 0xff]) << 24) |
           (static_cast<std::uint32_t>(sb[(v >> 16) & 0xff]) << 16) |
           (static_cast<std::uint32_t>(sb[(v >> 8) & 0xff]) << 8) |
           static_cast<std::uint32_t>(sb[v & 0xff]);
  };
  for (int i = 0; i < 8; ++i) {
    w[i] = (static_cast<std::uint32_t>(key[i * 4]) << 24) |
           (static_cast<std::uint32_t>(key[i * 4 + 1]) << 16) |
           (static_cast<std::uint32_t>(key[i * 4 + 2]) << 8) |
           static_cast<std::uint32_t>(key[i * 4 + 3]);
  }
  for (int i = 8; i < 60; ++i) {
    std::uint32_t t = w[i - 1];
    if (i % 8 == 0) {
      t = subWord((t << 8) | (t >> 24)) ^ (static_cast<std::uint32_t>(rcon[i / 8]) << 24);
    } else if (i % 8 == 4) {
      t = subWord(t);
    }
    w[i] = w[i - 8] ^ t;
  }
}

void aes256EncryptBlock(const std::array<std::uint32_t, 60>& w,
                        const unsigned char in[16], unsigned char out[16]) {
  const auto& sb = aesSbox();
  unsigned char s[16];
  for (int i = 0; i < 16; ++i) s[i] = in[i];
  auto addRoundKey = [&](int round) {
    for (int c = 0; c < 4; ++c) {
      const std::uint32_t k = w[round * 4 + c];
      s[c * 4] ^= static_cast<unsigned char>(k >> 24);
      s[c * 4 + 1] ^= static_cast<unsigned char>(k >> 16);
      s[c * 4 + 2] ^= static_cast<unsigned char>(k >> 8);
      s[c * 4 + 3] ^= static_cast<unsigned char>(k);
    }
  };
  addRoundKey(0);
  for (int round = 1; round <= 14; ++round) {
    for (int i = 0; i < 16; ++i) s[i] = sb[s[i]];
    // ShiftRows
    unsigned char t[16];
    for (int r = 0; r < 4; ++r)
      for (int c = 0; c < 4; ++c) t[c * 4 + r] = s[((c + r) % 4) * 4 + r];
    std::memcpy(s, t, 16);
    if (round < 14) {
      // MixColumns
      for (int c = 0; c < 4; ++c) {
        const unsigned char a0 = s[c * 4], a1 = s[c * 4 + 1];
        const unsigned char a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        const unsigned char total = a0 ^ a1 ^ a2 ^ a3;
        s[c * 4] ^= total ^ xtime(a0 ^ a1);
        s[c * 4 + 1] ^= total ^ xtime(a1 ^ a2);
        s[c * 4 + 2] ^= total ^ xtime(a2 ^ a3);
        s[c * 4 + 3] ^= total ^ xtime(a3 ^ a0);
      }
    }
    addRoundKey(round);
  }
  std::memcpy(out, s, 16);
}

void ghashMul(unsigned char x[16], const unsigned char h[16]) {
  std::uint64_t xhi = 0, xlo = 0, hhi = 0, hlo = 0;
  for (int i = 0; i < 8; ++i) {
    xhi = (xhi << 8) | x[i];
    xlo = (xlo << 8) | x[i + 8];
    hhi = (hhi << 8) | h[i];
    hlo = (hlo << 8) | h[i + 8];
  }
  std::uint64_t zhi = 0, zlo = 0, vhi = hhi, vlo = hlo;
  for (int i = 0; i < 128; ++i) {
    const unsigned bit = i < 64 ? static_cast<unsigned>((xhi >> (63 - i)) & 1)
                                : static_cast<unsigned>((xlo >> (127 - i)) & 1);
    if (bit) {
      zhi ^= vhi;
      zlo ^= vlo;
    }
    const bool lsb = (vlo & 1) != 0;
    vlo = (vlo >> 1) | (vhi << 63);
    vhi >>= 1;
    if (lsb) vhi ^= 0xE100000000000000ULL;
  }
  for (int i = 0; i < 8; ++i) {
    x[i] = static_cast<unsigned char>(zhi >> (56 - i * 8));
    x[i + 8] = static_cast<unsigned char>(zlo >> (56 - i * 8));
  }
}

struct Ghash {
  unsigned char y[16]{};
  unsigned char h[16];
  unsigned char buf[16]{};
  std::size_t n = 0;
  explicit Ghash(const unsigned char hIn[16]) { std::memcpy(h, hIn, 16); }
  void block(const unsigned char* data) {
    for (int i = 0; i < 16; ++i) y[i] ^= data[i];
    ghashMul(y, h);
  }
  void update(const unsigned char* data, std::size_t len) {
    while (len > 0) {
      const std::size_t take = std::min<std::size_t>(16 - n, len);
      std::memcpy(buf + n, data, take);
      n += take;
      data += take;
      len -= take;
      if (n == 16) {
        block(buf);
        n = 0;
      }
    }
  }
  void pad() {
    if (n == 0) return;
    std::memset(buf + n, 0, 16 - n);
    block(buf);
    n = 0;
  }
  void finish(std::uint64_t aadLen, std::uint64_t textLen) {
    pad();
    unsigned char lens[16];
    const std::uint64_t abits = aadLen * 8;  // safe for in-memory messages
    const std::uint64_t tbits = textLen * 8;
    for (int i = 0; i < 8; ++i) {
      lens[i] = static_cast<unsigned char>(abits >> (56 - i * 8));
      lens[8 + i] = static_cast<unsigned char>(tbits >> (56 - i * 8));
    }
    block(lens);
  }
};

void inc32(unsigned char ctr[16]) {
  for (int i = 15; i >= 12; --i) {
    if (++ctr[i] != 0) break;
  }
}

bool portableAes256Gcm(bool encrypt,
                       const std::array<unsigned char, 32>& key,
                       const std::array<unsigned char, 12>& nonce,
                       const std::string& aad,
                       const unsigned char* in,
                       std::size_t inLen,
                       unsigned char* out,
                       unsigned char* tagOut,
                       const unsigned char* tagIn) {
  std::array<std::uint32_t, 60> w{};
  aes256ExpandKey(key, w);
  unsigned char zero[16]{};
  unsigned char h[16];
  aes256EncryptBlock(w, zero, h);
  unsigned char j0[16]{};
  std::memcpy(j0, nonce.data(), 12);
  j0[15] = 1;
  unsigned char ctr[16];
  std::memcpy(ctr, j0, 16);
  inc32(ctr);
  Ghash g(h);
  g.update(reinterpret_cast<const unsigned char*>(aad.data()), aad.size());
  g.pad();
  if (encrypt) {
    for (std::size_t off = 0; off < inLen; off += 16) {
      const std::size_t take = std::min<std::size_t>(16, inLen - off);
      unsigned char ks[16];
      aes256EncryptBlock(w, ctr, ks);
      for (std::size_t i = 0; i < take; ++i) out[off + i] = in[off + i] ^ ks[i];
      inc32(ctr);
    }
    g.update(out, inLen);
    g.finish(aad.size(), inLen);
    unsigned char mask[16];
    aes256EncryptBlock(w, j0, mask);
    for (int i = 0; i < 16; ++i) tagOut[i] = g.y[i] ^ mask[i];
    return true;
  }
  g.update(in, inLen);
  g.finish(aad.size(), inLen);
  unsigned char mask[16];
  aes256EncryptBlock(w, j0, mask);
  unsigned char expected[16];
  unsigned char diff = 0;
  for (int i = 0; i < 16; ++i) {
    expected[i] = g.y[i] ^ mask[i];
    diff |= static_cast<unsigned char>(expected[i] ^ tagIn[i]);
  }
  if (diff != 0) return false;
  for (std::size_t off = 0; off < inLen; off += 16) {
    const std::size_t take = std::min<std::size_t>(16, inLen - off);
    unsigned char ks[16];
    aes256EncryptBlock(w, ctr, ks);
    for (std::size_t i = 0; i < take; ++i) out[off + i] = in[off + i] ^ ks[i];
    inc32(ctr);
  }
  return true;
}

}  // namespace

bool aes256GcmEncrypt(const std::array<unsigned char, 32>& key,
                      const std::array<unsigned char, 12>& nonce,
                      const std::string& aad,
                      const std::string& plaintext,
                      AesGcmCiphertext& out) {
  if (sodium_init() < 0) return false;
  if (crypto_aead_aes256gcm_is_available() != 1 ||
      std::getenv("WHALELINK_FORCE_SOFTWARE_AES") != nullptr) {
    out.ciphertext.resize(plaintext.size());
    return portableAes256Gcm(
        true, key, nonce, aad,
        reinterpret_cast<const unsigned char*>(plaintext.data()), plaintext.size(),
        out.ciphertext.empty() ? nullptr : out.ciphertext.data(), out.tag.data(), nullptr);
  }
  out.ciphertext.resize(plaintext.size());
  unsigned long long macLen = 0;
  unsigned long long written = 0;
  if (crypto_aead_aes256gcm_encrypt_detached(
          out.ciphertext.empty() ? nullptr : out.ciphertext.data(),
          out.tag.data(), &macLen,
          reinterpret_cast<const unsigned char*>(plaintext.data()), plaintext.size(),
          reinterpret_cast<const unsigned char*>(aad.data()), aad.size(),
          nullptr, nonce.data(), key.data()) != 0 ||
      macLen != out.tag.size()) {
    out.ciphertext.clear();
    return false;
  }
  (void)written;
  return true;
}

bool aes256GcmDecrypt(const std::array<unsigned char, 32>& key,
                      const std::array<unsigned char, 12>& nonce,
                      const std::string& aad,
                      const AesGcmCiphertext& input,
                      std::string& plaintext) {
  if (sodium_init() < 0) return false;
  if (crypto_aead_aes256gcm_is_available() != 1 ||
      std::getenv("WHALELINK_FORCE_SOFTWARE_AES") != nullptr) {
    std::string tmp(input.ciphertext.size(), '\0');
    if (!portableAes256Gcm(
            false, key, nonce, aad,
            input.ciphertext.empty() ? nullptr : input.ciphertext.data(),
            input.ciphertext.size(),
            tmp.empty() ? nullptr : reinterpret_cast<unsigned char*>(&tmp[0]),
            nullptr, input.tag.data())) {
      plaintext.clear();
      return false;
    }
    plaintext.swap(tmp);
    return true;
  }
  plaintext.resize(input.ciphertext.size());
  unsigned long long written = 0;
  if (crypto_aead_aes256gcm_decrypt_detached(
          input.ciphertext.empty()
              ? nullptr
              : reinterpret_cast<unsigned char*>(&plaintext[0]),
          nullptr,
          input.ciphertext.empty() ? nullptr : input.ciphertext.data(), input.ciphertext.size(),
          input.tag.data(),
          reinterpret_cast<const unsigned char*>(aad.data()), aad.size(),
          nonce.data(), key.data()) != 0) {
    plaintext.clear();
    return false;
  }
  (void)written;
  return true;
}

// ---------------------------------------------------------------------------
// Noise_XX_Ed25519_ChaChaPoly_BLAKE2b
// ---------------------------------------------------------------------------

struct NoiseHandshake::Impl {
  NoiseLogic logic;
  int stage = 0;  // 0 = initial, 1 = after msg1, 2 = after msg2, 3 = complete
};

NoiseHandshake::NoiseHandshake() : impl_(new Impl()) {}
NoiseHandshake::~NoiseHandshake() = default;

NoiseKeyPair generateNoiseKeyPair() {
  NoiseKeyPair kp;
  if (sodium_init() < 0) return kp;
  randombytes_buf(kp.seed.data(), kp.seed.size());
  deriveEdPublicKey(kp.seed, kp.publicKey);
  return kp;
}

NoiseKeyPair noiseKeyPairFromSeed(const std::array<unsigned char, 32>& seed) {
  NoiseKeyPair kp;
  if (sodium_init() < 0) return kp;
  kp.seed = seed;
  deriveEdPublicKey(kp.seed, kp.publicKey);
  return kp;
}

bool NoiseHandshake::init(bool initiator,
                          const std::array<unsigned char, 32>& staticSeed) {
  if (sodium_init() < 0) return false;
  impl_->logic.reset();
  impl_->stage = 0;
  impl_->logic.initiator = initiator;
  impl_->logic.staticKp.seed = staticSeed;
  if (!deriveEdPublicKey(impl_->logic.staticKp.seed,
                         impl_->logic.staticKp.publicKey)) {
    return false;
  }

  // NoiseState.initialise(prologue = empty): digest starts as the protocol
  // string zero-padded to HASHLEN, chainingKey copies that padded digest,
  // then mixHash(empty) hashes it once.
  static constexpr char kProtocol[] =
      "Noise_XX_Ed25519_ChaChaPoly_BLAKE2b";
  unsigned char digestStart[64];
  std::memset(digestStart, 0, sizeof digestStart);
  const std::size_t protocolLen = sizeof(kProtocol) - 1;
  std::memcpy(digestStart, kProtocol, protocolLen);
  std::memcpy(impl_->logic.chainingKey, digestStart, sizeof digestStart);
  blake2b512(digestStart, sizeof digestStart, impl_->logic.digest);
  return true;
}

void NoiseHandshake::setEphemeralSeed(const std::array<unsigned char, 32>& seed) {
  impl_->logic.hasEphemeralSeed = true;
  impl_->logic.ephemeralSeed = seed;
}

bool NoiseHandshake::sendMessage1(std::vector<unsigned char>& out) {
  if (!impl_->logic.initiator || impl_->stage != 0) return false;
  out.clear();
  if (!impl_->logic.makeEphemeral()) return false;
  out.insert(out.end(), impl_->logic.ephemeralKp.publicKey.begin(),
             impl_->logic.ephemeralKp.publicKey.end());
  impl_->logic.mixHash(impl_->logic.ephemeralKp.publicKey);
  std::vector<unsigned char> part;
  if (!impl_->logic.encryptAndHash(nullptr, 0, part)) return false;
  out.insert(out.end(), part.begin(), part.end());
  impl_->stage = 1;
  return true;
}

bool NoiseHandshake::receiveMessage1(const unsigned char* data, std::size_t len) {
  if (impl_->logic.initiator || impl_->stage != 0 || len != 32) return false;
  std::memcpy(impl_->logic.remoteEphemeral.data(), data, 32);
  impl_->logic.hasRemoteEphemeral = true;
  impl_->logic.mixHash(impl_->logic.remoteEphemeral);
  std::vector<unsigned char> payload;
  if (!impl_->logic.decryptAndHash(nullptr, 0, payload)) return false;
  impl_->stage = 1;
  return true;
}

bool NoiseHandshake::sendMessage2(std::vector<unsigned char>& out) {
  if (impl_->logic.initiator || impl_->stage != 1 ||
      !impl_->logic.hasRemoteEphemeral) {
    return false;
  }
  out.clear();
  if (!impl_->logic.makeEphemeral()) return false;
  out.insert(out.end(), impl_->logic.ephemeralKp.publicKey.begin(),
             impl_->logic.ephemeralKp.publicKey.end());
  impl_->logic.mixHash(impl_->logic.ephemeralKp.publicKey);
  impl_->logic.mixKeyDh(impl_->logic.ephemeralKp.seed,
                        impl_->logic.remoteEphemeral.data());
  std::vector<unsigned char> part;
  if (!impl_->logic.encryptAndHash(impl_->logic.staticKp.publicKey.data(), 32,
                                   part)) {
    return false;
  }
  out.insert(out.end(), part.begin(), part.end());
  // ES responder: local static, remote ephemeral.
  impl_->logic.mixKeyDh(impl_->logic.staticKp.seed,
                        impl_->logic.remoteEphemeral.data());
  if (!impl_->logic.encryptAndHash(nullptr, 0, part)) return false;
  out.insert(out.end(), part.begin(), part.end());
  impl_->stage = 2;
  return true;
}

bool NoiseHandshake::receiveMessage2(const unsigned char* data, std::size_t len) {
  if (!impl_->logic.initiator || impl_->stage != 1) return false;
  if (len < 32) return false;
  std::size_t off = 0;
  std::memcpy(impl_->logic.remoteEphemeral.data(), data + off, 32);
  impl_->logic.hasRemoteEphemeral = true;
  impl_->logic.mixHash(impl_->logic.remoteEphemeral);
  off += 32;
  if (!impl_->logic.hasEphemeral) return false;
  impl_->logic.mixKeyDh(impl_->logic.ephemeralKp.seed,
                        impl_->logic.remoteEphemeral.data());

  if (len - off < 48) return false;
  std::vector<unsigned char> plain;
  if (!impl_->logic.decryptAndHash(data + off, 48, plain) || plain.size() != 32) {
    return false;
  }
  std::memcpy(impl_->logic.remoteStatic.data(), plain.data(), 32);
  impl_->logic.hasRemoteStatic = true;
  off += 48;

  // ES initiator: local ephemeral, remote static.
  impl_->logic.mixKeyDh(impl_->logic.ephemeralKp.seed,
                        impl_->logic.remoteStatic.data());
  if (len - off < crypto_aead_chacha20poly1305_ietf_ABYTES) return false;
  if (!impl_->logic.decryptAndHash(data + off, len - off, plain)) return false;
  impl_->stage = 2;
  return true;
}

bool NoiseHandshake::sendMessage3(std::vector<unsigned char>& out) {
  if (!impl_->logic.initiator || impl_->stage != 2 ||
      !impl_->logic.hasRemoteEphemeral) {
    return false;
  }
  out.clear();
  std::vector<unsigned char> part;
  if (!impl_->logic.encryptAndHash(impl_->logic.staticKp.publicKey.data(), 32,
                                   part)) {
    return false;
  }
  out.insert(out.end(), part.begin(), part.end());
  // SE initiator: local static, remote ephemeral.
  impl_->logic.mixKeyDh(impl_->logic.staticKp.seed,
                        impl_->logic.remoteEphemeral.data());
  if (!impl_->logic.encryptAndHash(nullptr, 0, part)) return false;
  out.insert(out.end(), part.begin(), part.end());
  impl_->logic.finalize();
  impl_->stage = 3;
  return true;
}

bool NoiseHandshake::receiveMessage3(const unsigned char* data, std::size_t len) {
  if (impl_->logic.initiator || impl_->stage != 2) return false;
  if (len < 48) return false;
  std::size_t off = 0;
  std::vector<unsigned char> plain;
  if (!impl_->logic.decryptAndHash(data + off, 48, plain) || plain.size() != 32) {
    return false;
  }
  std::memcpy(impl_->logic.remoteStatic.data(), plain.data(), 32);
  impl_->logic.hasRemoteStatic = true;
  off += 48;
  // SE responder: local ephemeral, remote static.
  impl_->logic.mixKeyDh(impl_->logic.ephemeralKp.seed,
                        impl_->logic.remoteStatic.data());
  if (len - off < crypto_aead_chacha20poly1305_ietf_ABYTES) return false;
  if (!impl_->logic.decryptAndHash(data + off, len - off, plain)) return false;
  impl_->logic.finalize();
  impl_->stage = 3;
  return true;
}

bool NoiseHandshake::isInitiator() const { return impl_->logic.initiator; }
bool NoiseHandshake::isComplete() const { return impl_->logic.complete; }
const std::array<unsigned char, 32>& NoiseHandshake::localStaticPublicKey() const {
  return impl_->logic.staticKp.publicKey;
}
const std::array<unsigned char, 32>& NoiseHandshake::remoteStaticPublicKey() const {
  return impl_->logic.remoteStatic;
}
const std::array<unsigned char, 64>& NoiseHandshake::handshakeHash() const {
  return impl_->logic.finalHash;
}
const std::array<unsigned char, 32>& NoiseHandshake::transmitKey() const {
  return impl_->logic.txKey;
}
const std::array<unsigned char, 32>& NoiseHandshake::receiveKey() const {
  return impl_->logic.rxKey;
}

// ---------------------------------------------------------------------------
// Secretstream transport
// ---------------------------------------------------------------------------

namespace {

using StreamState = crypto_secretstream_xchacha20poly1305_state;

std::array<unsigned char, 32> secretStreamNamespace(unsigned char idx) {
  static constexpr char kName[] = "hyperswarm/secret-stream";
  unsigned char base[32];
  blake2b256(reinterpret_cast<const unsigned char*>(kName), sizeof kName - 1, base);
  unsigned char input[33];
  std::memcpy(input, base, 32);
  input[32] = idx;
  std::array<unsigned char, 32> out{};
  blake2b256(input, sizeof input, out.data());
  return out;
}

std::array<unsigned char, 32> streamIdFor(
    const std::array<unsigned char, 64>& handshakeHash, bool isInitiator) {
  const auto ns = secretStreamNamespace(isInitiator ? 0 : 1);
  std::array<unsigned char, 32> out{};
  // Node secret-stream: crypto_generichash(out, NS_INITIATOR/RESPONDER, handshakeHash)
  // libsodium signature: (out, outlen, input, inputlen, key, keylen)
  crypto_generichash(out.data(), out.size(), ns.data(), ns.size(),
                     handshakeHash.data(), handshakeHash.size());
  return out;
}

}  // namespace

struct NoiseTransport::Impl {
  bool initialized = false;
  bool isInitiator = false;
  bool remoteSetup = false;
  bool pushReady = false;
  bool pullReady = false;
  std::array<unsigned char, 32> txKey{};
  std::array<unsigned char, 32> rxKey{};
  std::array<unsigned char, 32> localId{};
  std::array<unsigned char, 32> expectedRemoteId{};
  std::array<unsigned char, 32> remoteId{};
  std::vector<unsigned char> setupFrame;
  StreamState pushState{};
  StreamState pullState{};
};

NoiseTransport::NoiseTransport() : impl_(new Impl()) {}
NoiseTransport::~NoiseTransport() = default;

bool NoiseTransport::init(const NoiseHandshake& handshake) {
  if (sodium_init() < 0 || !handshake.isComplete()) return false;
  Impl& s = *impl_;
  s.initialized = true;
  s.isInitiator = handshake.isInitiator();
  s.txKey = handshake.transmitKey();
  s.rxKey = handshake.receiveKey();
  s.localId = streamIdFor(handshake.handshakeHash(), handshake.isInitiator());
  s.expectedRemoteId = streamIdFor(handshake.handshakeHash(), !handshake.isInitiator());
  s.remoteSetup = false;
  s.pushReady = false;
  s.pullReady = false;

  unsigned char header[crypto_secretstream_xchacha20poly1305_HEADERBYTES];
  crypto_secretstream_xchacha20poly1305_init_push(&s.pushState, header, s.txKey.data());
  s.pushReady = true;

  s.setupFrame.resize(3 + 32 + sizeof header);
  const std::size_t idHeaderBytes = 32 + sizeof header;
  s.setupFrame[0] = static_cast<unsigned char>(idHeaderBytes & 0xff);
  s.setupFrame[1] = static_cast<unsigned char>((idHeaderBytes >> 8) & 0xff);
  s.setupFrame[2] = static_cast<unsigned char>((idHeaderBytes >> 16) & 0xff);
  std::memcpy(s.setupFrame.data() + 3, s.localId.data(), 32);
  std::memcpy(s.setupFrame.data() + 3 + 32, header, sizeof header);
  return true;
}

bool NoiseTransport::localSetupFrame(std::vector<unsigned char>& out) {
  if (!impl_->initialized || !impl_->pushReady || impl_->setupFrame.empty()) return false;
  out = impl_->setupFrame;
  return true;
}

bool NoiseTransport::acceptRemoteSetupFrame(const unsigned char* data, std::size_t len) {
  Impl& s = *impl_;
  if (!s.initialized || s.remoteSetup) return false;
  constexpr std::size_t kIdHeaderBytes = 32 + crypto_secretstream_xchacha20poly1305_HEADERBYTES;
  if (len != 3 + kIdHeaderBytes) return false;
  const std::size_t frameLen = static_cast<std::size_t>(data[0]) |
                               (static_cast<std::size_t>(data[1]) << 8) |
                               (static_cast<std::size_t>(data[2]) << 16);
  if (frameLen != kIdHeaderBytes) return false;
  if (sodium_memcmp(data + 3, s.expectedRemoteId.data(), 32) != 0) return false;
  std::memcpy(s.remoteId.data(), data + 3, 32);
  const unsigned char* header = data + 3 + 32;
  crypto_secretstream_xchacha20poly1305_init_pull(&s.pullState, header, s.rxKey.data());
  s.pullReady = true;
  s.remoteSetup = true;
  return true;
}

bool NoiseTransport::seal(const unsigned char* plain, std::size_t len,
                          std::vector<unsigned char>& out) {
  Impl& s = *impl_;
  if (!s.initialized || !s.pushReady) return false;
  const std::size_t cipherMax = len + crypto_secretstream_xchacha20poly1305_ABYTES;
  if (cipherMax > 0xffffff) return false;
  out.resize(3 + cipherMax);
  out[0] = static_cast<unsigned char>(cipherMax & 0xff);
  out[1] = static_cast<unsigned char>((cipherMax >> 8) & 0xff);
  out[2] = static_cast<unsigned char>((cipherMax >> 16) & 0xff);
  unsigned long long cipherLen = 0;
  if (crypto_secretstream_xchacha20poly1305_push(
          &s.pushState, out.data() + 3, &cipherLen, plain, len, nullptr, 0,
          crypto_secretstream_xchacha20poly1305_TAG_MESSAGE) != 0 ||
      cipherLen != cipherMax) {
    out.clear();
    return false;
  }
  return true;
}

bool NoiseTransport::open(const unsigned char* data, std::size_t len,
                          std::vector<unsigned char>& out, bool& isFinal) {
  Impl& s = *impl_;
  isFinal = false;
  if (!s.initialized || !s.pullReady) return false;
  if (len < 3 + crypto_secretstream_xchacha20poly1305_ABYTES) return false;
  const std::size_t frameLen = static_cast<std::size_t>(data[0]) |
                               (static_cast<std::size_t>(data[1]) << 8) |
                               (static_cast<std::size_t>(data[2]) << 16);
  if (frameLen != len - 3) return false;
  if (frameLen < crypto_secretstream_xchacha20poly1305_ABYTES) return false;
  const std::size_t plainLen = frameLen - crypto_secretstream_xchacha20poly1305_ABYTES;
  out.resize(plainLen);
  unsigned char dummy = 0;
  unsigned char* msg = out.empty() ? &dummy : out.data();
  unsigned long long msgLen = 0;
  unsigned char tag = 0;
  if (crypto_secretstream_xchacha20poly1305_pull(
          &s.pullState, msg, &msgLen, &tag, data + 3, frameLen, nullptr, 0) != 0) {
    out.clear();
    return false;
  }
  out.resize(static_cast<std::size_t>(msgLen));
  isFinal = tag == crypto_secretstream_xchacha20poly1305_TAG_FINAL;
  return true;
}

bool NoiseTransport::remoteSetupReceived() const { return impl_->remoteSetup; }
const std::array<unsigned char, 32>& NoiseTransport::remoteStreamId() const {
  return impl_->remoteId;
}

std::vector<unsigned char> encodeUint24Frame(const unsigned char* payload,
                                             std::size_t len) {
  std::vector<unsigned char> out(3 + len);
  out[0] = static_cast<unsigned char>(len & 0xff);
  out[1] = static_cast<unsigned char>((len >> 8) & 0xff);
  out[2] = static_cast<unsigned char>((len >> 16) & 0xff);
  if (len > 0) std::memcpy(out.data() + 3, payload, len);
  return out;
}

bool decodeUint24Frame(const unsigned char* data, std::size_t len,
                       std::vector<unsigned char>& payload) {
  if (len < 3) return false;
  const std::size_t frameLen = static_cast<std::size_t>(data[0]) |
                               (static_cast<std::size_t>(data[1]) << 8) |
                               (static_cast<std::size_t>(data[2]) << 16);
  if (len - 3 != frameLen) return false;
  payload.assign(data + 3, data + len);
  return true;
}

}  // namespace whalelink
