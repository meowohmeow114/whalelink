#pragma once

#include <QImage>
#include <QWidget>

#include "watermarkdecoder.hpp"

class QPainter;

class ImageCanvas : public QWidget {
    Q_OBJECT
public:
    explicit ImageCanvas(QWidget *parent = nullptr);

    void setImage(const QImage &image);
    void setChatResult(const ChatWatermarkResult &result);
    void setShowGrid(bool show);
    bool hasImage() const { return !image_.isNull(); }
    QSize sizeHint() const override { return QSize(720, 660); }

signals:
    void fileDropped(const QString &path);
    void imageDropped(const QImage &image);

protected:
    void paintEvent(QPaintEvent *event) override;
    void dragEnterEvent(QDragEnterEvent *event) override;
    void dropEvent(QDropEvent *event) override;

private:
    QRectF targetRect() const;
    void paintPlaceholder(QPainter &p);
    void paintOverlay(QPainter &p, const QRectF &target);

    QImage image_;
    ChatWatermarkResult chat_;
    bool showGrid_ = false;
};
