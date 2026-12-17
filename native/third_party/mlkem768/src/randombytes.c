#include <sodium.h>
#include "randombytes.h"

int randombytes(uint8_t *output, size_t n) {
  randombytes_buf(output, n);
  return 0;
}
