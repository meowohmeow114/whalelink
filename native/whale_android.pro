QT += core gui qml quick websockets network androidextras

CONFIG += c++17 release
TEMPLATE = app
TARGET = WhaleLink

SOURCES += \
    src/main.cpp \
    src/v2_crypto.cpp \
    src/v3_crypto.cpp \
    src/v3_node.cpp \
    src/whale_controller.cpp \
    third_party/mlkem768/cbd.c \
    third_party/mlkem768/indcpa.c \
    third_party/mlkem768/kem.c \
    third_party/mlkem768/ntt.c \
    third_party/mlkem768/poly.c \
    third_party/mlkem768/polyvec.c \
    third_party/mlkem768/reduce.c \
    third_party/mlkem768/symmetric-shake.c \
    third_party/mlkem768/verify.c \
    third_party/mlkem768/fips202.c \
    third_party/mlkem768/randombytes.c

HEADERS += \
    src/v2_crypto.hpp \
    src/v3_crypto.hpp \
    src/v3_node.hpp \
    src/whale_controller.hpp

RESOURCES += qml.qrc

INCLUDEPATH += src \
    third_party/mlkem768 \
    $$PWD/build/libsodium-android/install/include

LIBS += -L$$PWD/build/libsodium-android/install/lib -lsodium
DEFINES += SODIUM_STATIC

ANDROID_PACKAGE_SOURCE_DIR = $$PWD/android
ANDROID_MIN_SDK_VERSION = 23
ANDROID_EXTRA_LIBS =
