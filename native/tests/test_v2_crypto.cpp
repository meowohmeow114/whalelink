#include "../src/v2_crypto.hpp"

#include <array>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <string>
#include <vector>

namespace {

std::vector<unsigned char> fromHex(const std::string& hex) {
  if (hex.size() % 2 != 0) return {};
  std::vector<unsigned char> out(hex.size() / 2);
  auto nibble = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
  };
  for (std::size_t i = 0; i < out.size(); ++i) {
    int hi = nibble(hex[i * 2]);
    int lo = nibble(hex[i * 2 + 1]);
    if (hi < 0 || lo < 0) return {};
    out[i] = static_cast<unsigned char>((hi << 4) | lo);
  }
  return out;
}

std::string toHex(const unsigned char* data, std::size_t size) {
  static const char* digits = "0123456789abcdef";
  std::string out;
  out.reserve(size * 2);
  for (std::size_t i = 0; i < size; ++i) {
    out.push_back(digits[data[i] >> 4]);
    out.push_back(digits[data[i] & 0x0f]);
  }
  return out;
}

bool equalsHex(const unsigned char* data, std::size_t size, const std::string& expected) {
  return toHex(data, size) == expected;
}

bool fail(const std::string& message) {
  std::cerr << "FAIL: " << message << "\n";
  return false;
}

bool runCryptoVectorTest() {
  whalelink::RoomKeys keys;
  if (!whalelink::deriveRoomKeys("cpp-interop-test", "test-only-not-a-secret", keys)) {
    return fail("deriveRoomKeys returned false");
  }

  const std::string topicHex =
      "0516e3192e1aae809985b260158991d6addad2436ee1a0a7567ff725a381b5ed";
  const std::string authKeyHex =
      "394119ba3a692ecaaf0029b1764abef277eba7d3bd2f92dfb9ed597f2d4dcc3c";
  const std::string chatKeyHex =
      "4c6f4088dcd5eaf0be8bd390a288103f66b13c777b4f692b96c912770744b78b";

  if (!equalsHex(keys.topic.data(), keys.topic.size(), topicHex)) return fail("topic mismatch");
  if (!equalsHex(keys.authKey.data(), keys.authKey.size(), authKeyHex)) return fail("authKey mismatch");
  if (!equalsHex(keys.chatKey.data(), keys.chatKey.size(), chatKeyHex)) return fail("chatKey mismatch");

  const std::string from(64, '1');
  const std::string aad = whalelink::chatAad("01020304", from, 1735689600000LL);
  const std::string expectedAadHex =
      "7768616c656c696e6b2f32006368617400303130323033303400313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131310031373335363839363030303030";
  if (toHex(reinterpret_cast<const unsigned char*>(aad.data()), aad.size()) != expectedAadHex) {
    return fail("AAD mismatch");
  }

  const auto nonceVec = fromHex("000102030405060708090a0b");
  const auto expectedCt = fromHex(
      "55a7276e212b68d23665075d28c545b8565d5c0efa4edd65df430ea28bce8a1e2bb69c4c026123a1");
  const std::string plaintext = "WhaleLink v2 C++ interoperability vector";
  const std::array<unsigned char, 12> nonce = *reinterpret_cast<const std::array<unsigned char, 12>*>(nonceVec.data());
  whalelink::AesGcmCiphertext sealed;
  if (!whalelink::aes256GcmEncrypt(keys.chatKey, nonce, aad, plaintext, sealed)) {
    return fail("aes256GcmEncrypt returned false");
  }
  if (sealed.ciphertext != std::vector<unsigned char>(expectedCt.begin(), expectedCt.end())) {
    return fail("ciphertext mismatch");
  }
  if (!equalsHex(sealed.tag.data(), sealed.tag.size(), "c1ef472a7c0a0382a160892cd14eb925")) {
    return fail("tag mismatch");
  }

  std::string opened;
  if (!whalelink::aes256GcmDecrypt(keys.chatKey, nonce, aad, sealed, opened) || opened != plaintext) {
    return fail("aes256GcmDecrypt roundtrip failed");
  }

  auto tampered = sealed;
  tampered.tag[0] ^= 0x01;
  if (whalelink::aes256GcmDecrypt(keys.chatKey, nonce, aad, tampered, opened)) {
    return fail("tampered tag was accepted");
  }

  return true;
}

std::array<unsigned char, 32> seed32(unsigned char value) {
  std::array<unsigned char, 32> out{};
  out.fill(value);
  return out;
}

bool expectHex(const std::vector<unsigned char>& value, const std::string& expected,
               const std::string& label) {
  if (toHex(value.data(), value.size()) != expected) {
    std::cerr << "FAIL: " << label << "\n  got: " << toHex(value.data(), value.size())
              << "\n  exp: " << expected << "\n";
    return false;
  }
  return true;
}

bool runNoiseVectorTest() {
  const std::string expM1 =
      "17cb79fb2b4120f2b1ec65e4198d6e08b28e813feb01e4a400839b85e18080ce";
  const std::string expM2 =
      "d759793bbc13a2819a827c76adb6fba8a49aee007f49f2d0992d99b825ad2c48"
      "57fad62264e58c462cf599a3a94f59ffe686a8603c1b6f8c0bc07f4de6db04a"
      "566c1bcd64d53fd78a7cc6a6a4efb20f0f6725cbf580bc37f7bc1503773389b42";
  const std::string expM3 =
      "adec8846a8bb239fabc493e519ea5dc1e69ef015935a5cdcbf5f8bff6794c6e6"
      "57548e0c16588a228ab22e2061e6292b06e83bf6efacbf95c1899f9c8f630f8c";
  const std::string expHash =
      "904bbe89cd78fb98b811db439e8c9b546f524311b5ca9cc38393af54937661f2"
      "5ebc1dbfd3f12d1bb77a8dfbc52027ce3c4111c60e4dfac926822ef8d79e9bcc";
  const std::string expITx =
      "78b14100bcd57f02f9e58fabd03b064db09f4811cfb0c69c74c8c68c4003090b";
  const std::string expIRx =
      "5c949cf136128f8f2bc59d63473515e57da48520f8e7742e3f40745a47b75db9";
  const std::string expIPub =
      "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737";
  const std::string expRPub =
      "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0";

  whalelink::NoiseHandshake init, resp;
  if (!init.init(true, seed32(0x11))) return fail("init.init failed");
  if (!resp.init(false, seed32(0x22))) return fail("resp.init failed");
  init.setEphemeralSeed(seed32(0x33));
  resp.setEphemeralSeed(seed32(0x44));

  if (!equalsHex(init.localStaticPublicKey().data(), 32, expIPub)) return fail("initiator static pub");
  if (!equalsHex(resp.localStaticPublicKey().data(), 32, expRPub)) return fail("responder static pub");

  std::vector<unsigned char> m1, m2, m3;
  if (!init.sendMessage1(m1)) return fail("sendMessage1 failed");
  if (!expectHex(m1, expM1, "message1")) return false;
  if (!resp.receiveMessage1(m1.data(), m1.size())) return fail("receiveMessage1 failed");
  if (!resp.sendMessage2(m2)) return fail("sendMessage2 failed");
  if (!expectHex(m2, expM2, "message2")) return false;
  if (!init.receiveMessage2(m2.data(), m2.size())) return fail("receiveMessage2 failed");
  if (!init.sendMessage3(m3)) return fail("sendMessage3 failed");
  if (!expectHex(m3, expM3, "message3")) return false;
  if (!resp.receiveMessage3(m3.data(), m3.size())) return fail("receiveMessage3 failed");
  if (!init.isComplete() || !resp.isComplete()) return fail("handshake not complete");
  if (!equalsHex(init.handshakeHash().data(), 64, expHash)) return fail("initiator hash");
  if (!equalsHex(resp.handshakeHash().data(), 64, expHash)) return fail("responder hash");
  if (!equalsHex(init.transmitKey().data(), 32, expITx)) return fail("initiator tx");
  if (!equalsHex(init.receiveKey().data(), 32, expIRx)) return fail("initiator rx");
  if (!equalsHex(resp.transmitKey().data(), 32, expIRx)) return fail("responder tx");
  if (!equalsHex(resp.receiveKey().data(), 32, expITx)) return fail("responder rx");
  if (!equalsHex(resp.remoteStaticPublicKey().data(), 32, expIPub)) return fail("responder remote pub");
  if (!equalsHex(init.remoteStaticPublicKey().data(), 32, expRPub)) return fail("initiator remote pub");

  whalelink::NoiseTransport ti, tr;
  if (!ti.init(init)) return fail("ti.init failed");
  if (!tr.init(resp)) return fail("tr.init failed");
  std::vector<unsigned char> tiSetup, trSetup;
  if (!ti.localSetupFrame(tiSetup)) return fail("ti setup failed");
  if (!tr.localSetupFrame(trSetup)) return fail("tr setup failed");
  if (!ti.acceptRemoteSetupFrame(trSetup.data(), trSetup.size())) {
    return fail("ti accept remote setup failed");
  }
  if (!tr.acceptRemoteSetupFrame(tiSetup.data(), tiSetup.size())) {
    return fail("tr accept remote setup failed");
  }

  const std::string msg1 = "hello from c++ initiator";
  std::vector<unsigned char> sealed, opened;
  bool isFinal = false;
  if (!ti.seal(reinterpret_cast<const unsigned char*>(msg1.data()), msg1.size(), sealed)) {
    return fail("ti.seal failed");
  }
  if (!tr.open(sealed.data(), sealed.size(), opened, isFinal)) return fail("tr.open failed");
  if (std::string(opened.begin(), opened.end()) != msg1) return fail("transport message mismatch");

  const std::string msg2 = "reply from c++ responder";
  if (!tr.seal(reinterpret_cast<const unsigned char*>(msg2.data()), msg2.size(), sealed)) {
    return fail("tr.seal failed");
  }
  if (!ti.open(sealed.data(), sealed.size(), opened, isFinal)) return fail("ti.open failed");
  if (std::string(opened.begin(), opened.end()) != msg2) return fail("transport reply mismatch");

  if (sealed.size() > 4) sealed[sealed.size() / 2] ^= 0x01;
  if (ti.open(sealed.data(), sealed.size(), opened, isFinal)) {
    return fail("tampered transport frame accepted");
  }

  const auto framed = whalelink::encodeUint24Frame(
      reinterpret_cast<const unsigned char*>("abc"), 3);
  std::vector<unsigned char> payload;
  if (!whalelink::decodeUint24Frame(framed.data(), framed.size(), payload) ||
      std::string(payload.begin(), payload.end()) != "abc") {
    return fail("uint24 frame roundtrip failed");
  }
  return true;
}

}  // namespace

int main() {
  if (!runCryptoVectorTest()) return 1;
  if (!runNoiseVectorTest()) return 1;
  std::cout << "PASS: C++ v2 crypto + Noise/secretstream vectors match Node\n";
  return 0;
}
