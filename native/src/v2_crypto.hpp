#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace whalelink {

struct RoomKeys {
  std::array<unsigned char, 32> master{};
  std::array<unsigned char, 32> topic{};
  std::array<unsigned char, 32> authKey{};
  std::array<unsigned char, 32> chatKey{};
};

struct NoiseKeyPair {
  std::array<unsigned char, 32> publicKey{};
  std::array<unsigned char, 32> seed{};
};

// Same Ed25519 keypair format as HyperDHT keyPair()/noise-curve-ed.
NoiseKeyPair generateNoiseKeyPair();
NoiseKeyPair noiseKeyPairFromSeed(const std::array<unsigned char, 32>& seed);

// Noise_XX_Ed25519_ChaChaPoly_BLAKE2b handshake compatible with
// @hyperswarm/secret-stream + noise-handshake.
class NoiseHandshake {
 public:
  NoiseHandshake();
  ~NoiseHandshake();

  bool init(bool initiator, const std::array<unsigned char, 32>& staticSeed);
  // Optional deterministic ephemeral seed (for interop vectors/tests).
  void setEphemeralSeed(const std::array<unsigned char, 32>& seed);

  bool sendMessage1(std::vector<unsigned char>& out);
  bool receiveMessage1(const unsigned char* data, std::size_t len);
  bool sendMessage2(std::vector<unsigned char>& out);
  bool receiveMessage2(const unsigned char* data, std::size_t len);
  bool sendMessage3(std::vector<unsigned char>& out);
  bool receiveMessage3(const unsigned char* data, std::size_t len);

  bool isInitiator() const;
  bool isComplete() const;
  const std::array<unsigned char, 32>& localStaticPublicKey() const;
  const std::array<unsigned char, 32>& remoteStaticPublicKey() const;
  const std::array<unsigned char, 64>& handshakeHash() const;
  // Valid only after complete: first 32 bytes of split() keys.
  const std::array<unsigned char, 32>& transmitKey() const;
  const std::array<unsigned char, 32>& receiveKey() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// Secretstream transport layered on a completed NoiseHandshake, with the same
// 3-byte little-endian frame prefix used by @hyperswarm/secret-stream.
class NoiseTransport {
 public:
  NoiseTransport();
  ~NoiseTransport();
  NoiseTransport(const NoiseTransport&) = delete;
  NoiseTransport& operator=(const NoiseTransport&) = delete;

  bool init(const NoiseHandshake& handshake);
  // Local setup frame (complete with 3-byte prefix): stream id + secretstream header.
  bool localSetupFrame(std::vector<unsigned char>& out);
  // Incoming setup frame (complete with 3-byte prefix).
  bool acceptRemoteSetupFrame(const unsigned char* data, std::size_t len);
  // Plain application bytes -> one framed secretstream message.
  bool seal(const unsigned char* plain, std::size_t len,
            std::vector<unsigned char>& out);
  // One framed secretstream message -> plain application bytes.
  bool open(const unsigned char* data, std::size_t len,
            std::vector<unsigned char>& out, bool& isFinal);
  bool remoteSetupReceived() const;
  const std::array<unsigned char, 32>& remoteStreamId() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// 3-byte little-endian length prefix helpers.
std::vector<unsigned char> encodeUint24Frame(const unsigned char* payload,
                                             std::size_t len);
bool decodeUint24Frame(const unsigned char* data, std::size_t len,
                       std::vector<unsigned char>& payload);

struct AesGcmCiphertext {
  std::vector<unsigned char> ciphertext;
  std::array<unsigned char, 16> tag{};
};

// `normalizedRoomUtf8` must already match normalizeRoom() in src/room.js.
bool deriveRoomKeys(const std::string& normalizedRoomUtf8,
                    const std::string& passphraseUtf8,
                    RoomKeys& out);

std::string chatAad(const std::string& id,
                    const std::string& fromPeerId,
                    std::int64_t timestampMs);

bool aes256GcmEncrypt(const std::array<unsigned char, 32>& key,
                      const std::array<unsigned char, 12>& nonce,
                      const std::string& aad,
                      const std::string& plaintext,
                      AesGcmCiphertext& out);

bool aes256GcmDecrypt(const std::array<unsigned char, 32>& key,
                      const std::array<unsigned char, 12>& nonce,
                      const std::string& aad,
                      const AesGcmCiphertext& input,
                      std::string& plaintext);

}  // namespace whalelink
