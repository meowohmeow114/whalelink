QT += core gui widgets concurrent

TEMPLATE = app
TARGET = WhaleLinkWatermarkScanner
CONFIG += c++17 release
CONFIG -= debug_and_release debug

DESTDIR = $$PWD/dist/bin
OBJECTS_DIR = $$OUT_PWD/obj
MOC_DIR = $$OUT_PWD/moc
RCC_DIR = $$OUT_PWD/rcc

INCLUDEPATH += $$PWD/src
SOURCES += \
    src/main.cpp \
    src/watermarkdecoder.cpp \
    src/imagecanvas.cpp \
    src/mainwindow.cpp
HEADERS += \
    src/watermarkdecoder.hpp \
    src/imagecanvas.hpp \
    src/mainwindow.hpp

win32: RC_ICONS = resources/app.ico
win32: QMAKE_CXXFLAGS += -std=gnu++17
