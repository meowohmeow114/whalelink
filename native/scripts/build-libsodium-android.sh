#!/bin/sh
# Build static libsodium for Android arm64 (API 21) with the NDK r21 clang.
# Run from Git Bash / MSYS2: sh native/scripts/build-libsodium-android.sh
set -e

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NATIVE_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
SRC="$NATIVE_DIR/libsodium-android-src"
BUILD="$NATIVE_DIR/build/libsodium-android"
UPSTREAM="$NATIVE_DIR/third_party/libsodium"
PATCH="$NATIVE_DIR/patches/libsodium-mingw-xgetbv.patch"
NDK="${WHALELINK_NDK:-/d/Android/Sdk/ndk/21.4.7075529}/toolchains/llvm/prebuilt/windows-x86_64"
BIN="$NDK/bin"
PREFIX="$BUILD/install"
SYSROOT="$NDK/sysroot"
MINGW_BIN="${WHALELINK_MINGW_BIN:-/d/Qt/Tools/mingw810_64/bin}"

if [ ! -f "$UPSTREAM/configure" ]; then
  echo "missing $UPSTREAM (run: git submodule update --init --recursive)" >&2
  exit 1
fi
if [ ! -x "$BIN/aarch64-linux-android21-clang" ] && [ ! -x "$BIN/aarch64-linux-android21-clang.cmd" ]; then
  echo "Android NDK compiler not found in $BIN (set WHALELINK_NDK)" >&2
  exit 1
fi
if [ ! -d "$SRC" ]; then
  cp -a "$UPSTREAM" "$SRC"
fi

# Source tarball timestamps are newer than configure.ac; touch generated files
# so make never tries to rerun autoconf/automake (not installed here).
touch "$SRC/configure" "$SRC/aclocal.m4"
find "$SRC" -name Makefile.in -exec touch {} +

# MSYS paths in srcdir confuse mingw32-make's dependency generation during
# configure, and configure invokes plain `make`. Provide a wrapper on PATH.
mkdir -p "$NATIVE_DIR/build/make-bin" "$BUILD"
MAKE_WRAPPER="$NATIVE_DIR/build/make-bin/make"
printf '#!/bin/sh\nexec "%s/mingw32-make.exe" "$@"\n' "$MINGW_BIN" > "$MAKE_WRAPPER"
chmod +x "$MAKE_WRAPPER"
export PATH="$NATIVE_DIR/build/make-bin:/d/Git/usr/bin:$PATH"

cd "$BUILD"
if [ ! -f config.status ] || [ ! -f Makefile ]; then
  CC="$BIN/aarch64-linux-android21-clang" \
  CXX="$BIN/aarch64-linux-android21-clang++" \
  AR="$BIN/aarch64-linux-android-ar" \
  RANLIB="$BIN/aarch64-linux-android-ranlib" \
  "$SRC/configure" \
    --host=aarch64-linux-android \
    --prefix="$PREFIX" \
    --with-sysroot="$SYSROOT" \
    --disable-soname-versions --disable-pie \
    --disable-shared --enable-static --disable-asm
fi

# configure's dependency-tracking bootstrap fails on this make; generate libtool
# explicitly before building.
[ -f libtool ] || sh ./config.status libtool

mingw32-make -j4
mingw32-make install
ls -l "$PREFIX/lib/libsodium.a"
