QT = core network websockets
CONFIG += console c++11
CONFIG -= app_bundle
TEMPLATE = app
TARGET = v3_node_cli

INCLUDEPATH += src $$PWD/build/libsodium-win/install/include third_party/mlkem768
DEFINES += SODIUM_STATIC
LIBS += -L$$PWD/build/libsodium-win/install/lib -lsodium

HEADERS += src/v3_node.hpp

SOURCES += tests/v3_node_cli.cpp \
    src/v3_crypto.cpp \
    src/v3_node.cpp \
    src/v2_crypto.cpp \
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
