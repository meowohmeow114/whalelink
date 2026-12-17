QT += core network websockets
QT -= gui
CONFIG += console c++17
CONFIG -= app_bundle
TEMPLATE = app
TARGET = whale-interop

INCLUDEPATH += $$PWD/src $$PWD/build/libsodium-win/install/include
SOURCES += $$PWD/src/v2_crypto.cpp \
           $$PWD/src/whale_node.cpp \
           $$PWD/tests/interop_cli.cpp
HEADERS += $$PWD/src/v2_crypto.hpp \
           $$PWD/src/whale_node.hpp
LIBS += -L$$PWD/build/libsodium-win/install/lib -lsodium
