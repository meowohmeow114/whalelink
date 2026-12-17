#!/bin/sh
# Build static libsodium 1.0.20 for the Windows x64 Qt client (MinGW-w64).
# Run from Git Bash: sh native/scripts/build-libsodium.sh
set -e

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NATIVE_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
SRC="$NATIVE_DIR/third_party/libsodium"
PATCH="$NATIVE_DIR/patches/libsodium-mingw-xgetbv.patch"
PREFIX="$NATIVE_DIR/build/libsodium-win/install"
MINGW_BIN="${WHALELINK_MINGW_BIN:-/d/Qt/Tools/mingw810_64/bin}"

if [ ! -f "$SRC/configure" ]; then
  echo "missing $SRC (run: git submodule update --init --recursive)" >&2
  exit 1
fi
if [ ! -x "$MINGW_BIN/x86_64-w64-mingw32-gcc.exe" ] && [ ! -x "$MINGW_BIN/x86_64-w64-mingw32-gcc" ]; then
  echo "MinGW-w64 cross compiler not found in $MINGW_BIN (set WHALELINK_MINGW_BIN)" >&2
  exit 1
fi

export PATH="$MINGW_BIN:/d/Git/usr/bin:$PATH"

# MinGW's GCC needs an inline-assembly fallback for XGETBV. Apply the patch
# only when it is not already present in the source tree.
if git -C "$SRC" apply --check "$PATCH" >/dev/null 2>&1; then
  git -C "$SRC" apply "$PATCH"
fi

mkdir -p "$NATIVE_DIR/build/libsodium-win"
cd "$SRC"
PREFIX_WIN=$(cygpath -m "$PREFIX" 2>/dev/null || printf '%s' "$PREFIX")
MAKE=mingw32-make ./configure \
  --prefix="$PREFIX_WIN" \
  --host=x86_64-w64-mingw32 \
  --disable-shared --enable-static --disable-dependency-tracking \
  MAKE=mingw32-make \
  CC=x86_64-w64-mingw32-gcc \
  AR=ar \
  RANLIB=ranlib
MAKE=mingw32-make mingw32-make -j4
MAKE=mingw32-make mingw32-make install
ls -l "$PREFIX/lib/libsodium.a"
