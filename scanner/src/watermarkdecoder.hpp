#pragma once

#include <QByteArray>
#include <QImage>
#include <QJsonObject>
#include <QString>
#include <QVector>

struct ChatWatermarkResult {
    bool found = false;
    QString mode;        // "session" or "network"
    QString sessionId;
    QString ip;
    QString mac;
    QString label;       // session id, or "ip|mac"
    double scale = 1.0;  // original image pixels per canonical pixel
    double tileX = 0.0;  // canonical tile origin, modulo 320
    double tileY = 0.0;
    double avgMargin = 0.0;
    double confidence = 0.0;
    double phaseScore = 0.0;
    int shiftCol = 0;
    int shiftRow = 0;
    int canonicalWidth = 0;
    int canonicalHeight = 0;
    QVector<quint8> bits; // 420 decoded orientation bits, row-major 21 x 20
    QString error;
};

struct FileWatermarkResult {
    bool found = false;
    QString format;      // "PNG tEXt", "JPEG COM", "trailer"
    QJsonObject meta;
    QString ip;
    QString mac;
    QString fileId;
    QString receivedAt;
};

struct ScanResult {
    ChatWatermarkResult chat;
    FileWatermarkResult file;
    QString imageError;
    int imageWidth = 0;
    int imageHeight = 0;
};

class WatermarkDecoder {
public:
    // Decode both the visible chat-background dot watermark and an embedded
    // received-file watermark (PNG tEXt / JPEG COM / WhaleLink trailer).
    static ScanResult scanFile(const QString &path);
    static ScanResult scanImage(const QImage &image, const QByteArray &rawBytes = QByteArray());

    static ChatWatermarkResult decodeChat(const QImage &image);
    static FileWatermarkResult extractFileWatermark(const QByteArray &raw);
};
