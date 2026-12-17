#include <cstdint>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

extern "C" {
#include "mlkem768/api.h"
}

static bool writeFile(const std::string& path, const std::vector<uint8_t>& data) {
  std::ofstream f(path, std::ios::binary);
  if (!f) return false;
  f.write(reinterpret_cast<const char*>(data.data()),
          static_cast<std::streamsize>(data.size()));
  return static_cast<bool>(f);
}

static bool readFile(const std::string& path, std::vector<uint8_t>& data) {
  std::ifstream f(path, std::ios::binary);
  if (!f) return false;
  data.assign(std::istreambuf_iterator<char>(f),
              std::istreambuf_iterator<char>());
  return true;
}

int main(int argc, char** argv) {
  if (argc < 2) return 2;
  const std::string cmd = argv[1];
  if (cmd == "keypair" && argc == 4) {
    std::vector<uint8_t> pk(PQCLEAN_MLKEM768_CLEAN_CRYPTO_PUBLICKEYBYTES);
    std::vector<uint8_t> sk(PQCLEAN_MLKEM768_CLEAN_CRYPTO_SECRETKEYBYTES);
    if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_keypair(pk.data(), sk.data()) != 0) return 3;
    return writeFile(argv[2], pk) && writeFile(argv[3], sk) ? 0 : 4;
  }
  if (cmd == "enc" && argc == 5) {
    std::vector<uint8_t> pk, ct(PQCLEAN_MLKEM768_CLEAN_CRYPTO_CIPHERTEXTBYTES), ss(32);
    if (!readFile(argv[2], pk) || pk.size() != 1184) return 3;
    if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_enc(ct.data(), ss.data(), pk.data()) != 0) return 4;
    return writeFile(argv[3], ct) && writeFile(argv[4], ss) ? 0 : 5;
  }
  if (cmd == "dec" && argc == 5) {
    std::vector<uint8_t> sk, ct, ss(32);
    if (!readFile(argv[2], sk) || sk.size() != 2400) return 3;
    if (!readFile(argv[3], ct) || ct.size() != 1088) return 4;
    if (PQCLEAN_MLKEM768_CLEAN_crypto_kem_dec(ss.data(), ct.data(), sk.data()) != 0) return 5;
    return writeFile(argv[4], ss) ? 0 : 6;
  }
  return 2;
}
