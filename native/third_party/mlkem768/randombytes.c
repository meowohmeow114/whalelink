#include <sodium.h>
#include "randombytes.h"

int randombytes(uint8_t *output, size_t n) {
  if (sodium_init() < 0) return -1;
  randombytes_buf(output, n);
  return 0;
}
