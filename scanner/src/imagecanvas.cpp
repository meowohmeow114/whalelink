#include "imagecanvas.hpp"

#include <QDragEnterEvent>
#include <QDropEvent>
#include <QFileInfo>
#include <QFontMetrics>
#include <QLinearGradient>
#include <QMimeData>
#include <QPainter>
#include <QPainterPath>
#include <QUrl>

#include <cmath>

ImageCanvas::ImageCanvas(QWidget *parent)
    : QWidget(parent)
{
    setAcceptDrops(true);
    setMinimumSize(420, 420);
    setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Expanding);
    setCursor(Qt::ArrowCursor);
}

void ImageCanvas::setImage(const QImage &image)
{
    image_ = image;
    update();
}

void ImageCanvas::setChatResult(const ChatWatermarkResult &result)
{
    chat_ = result;
    update();
}

void ImageCanvas::setShowGrid(bool show)
{
    showGrid_ = show;
    update();
}

QRectF ImageCanvas::targetRect() const
{
    if (image_.isNull())
        return QRectF();
    const QRectF avail = QRectF(rect()).adjusted(16, 16, 16, 16);
    if (avail.width() <= 0 || avail.height() <= 0)
        return QRectF();
    const double iw = image_.width();
    const double ih = image_.height();
    const double ar = iw / ih;
    double w = avail.width();
    double h = w / ar;
    if (h > avail.height()) {
        h = avail.height();
        w = h * ar;
    }
    return QRectF(avail.center().x() - w / 2.0, avail.center().y() - h / 2.0, w, h);
}

void ImageCanvas::paintPlaceholder(QPainter &p)
{
    const QRectF r = QRectF(rect());
    const QRectF box = r.adjusted(26, 26, 26, 26);

    QPen border(QColor(54, 84, 128), 1.3, Qt::DashLine);
    border.setDashPattern({6.0, 5.0});
    p.setPen(border);
    p.setBrush(QColor(12, 25, 45, 130));
    p.drawRoundedRect(box, 18, 18);

    const double cx = r.center().x();
    const double cy = r.center().y() - 48.0;

    // A small decorative orientation-dot matrix.
    static const char *mask[5] = {
        "10110", "01101", "11001", "00111", "10101"
    };
    for (int row = 0; row < 5; ++row) {
        for (int col = 0; col < 5; ++col) {
            const bool one = mask[row][col] == '1';
            const QPointF c(cx + (col - 2) * 17.0, cy + (row - 2) * 17.0);
            p.setPen(Qt::NoPen);
            QColor color = one ? QColor(251, 191, 36, 210) : QColor(103, 232, 249, 190);
            if ((row == 0 && col == 0) || (row == 4 && col == 4))
                color = QColor(59, 130, 246, 200);
            p.setBrush(color);
            p.drawRoundedRect(QRectF(c.x() - 4.0, c.y() - 4.0, 8.0, 8.0), 2.0, 2.0);
        }
    }

    QFont titleFont = font();
    titleFont.setPixelSize(19);
    titleFont.setBold(true);
    p.setFont(titleFont);
    p.setPen(QColor(220, 233, 252));
    p.drawText(QRectF(box.left(), cy + 68.0, box.width(), 32.0), Qt::AlignHCenter | Qt::AlignVCenter,
               QStringLiteral("拖放或粘贴一张截图开始还原"));

    QFont subFont = font();
    subFont.setPixelSize(13);
    p.setFont(subFont);
    p.setPen(QColor(132, 157, 193));
    p.drawText(QRectF(box.left(), cy + 102.0, box.width(), 26.0), Qt::AlignHCenter | Qt::AlignVCenter,
               QStringLiteral("也可以点击左上角「选择图片」，或按 Ctrl+O / Ctrl+V"));

    QFont hintFont = font();
    hintFont.setPixelSize(11);
    p.setFont(hintFont);
    p.setPen(QColor(87, 112, 148));
    p.drawText(QRectF(box.left(), cy + 132.0, box.width(), 24.0), Qt::AlignHCenter | Qt::AlignVCenter,
               QStringLiteral("PNG  ·  JPEG  ·  BMP  ·  GIF  ·  WebP"));
}

void ImageCanvas::paintOverlay(QPainter &p, const QRectF &target)
{
    if (!chat_.found || chat_.bits.size() != 420 || image_.isNull())
        return;

    const double s = chat_.scale > 0.0 ? chat_.scale : 1.0;
    const double cw = chat_.canonicalWidth;
    const double ch = chat_.canonicalHeight;
    if (cw <= 0.0 || ch <= 0.0)
        return;

    auto toScreen = [&](double x, double y) -> QPointF {
        const double ox = x * s;
        const double oy = y * s;
        return QPointF(target.left() + ox / double(image_.width()) * target.width(),
                       target.top() + oy / double(image_.height()) * target.height());
    };

    p.save();
    QPainterPath clip;
    clip.addRoundedRect(target, 8, 8);
    p.setClipPath(clip);

    QPen tilePen(QColor(103, 232, 249, 55), 1.0, Qt::DashLine);
    tilePen.setDashPattern({4.0, 4.0});
    p.setPen(tilePen);
    p.setBrush(Qt::NoBrush);
    for (double tx = chat_.tileX; tx < cw; tx += 320.0) {
        for (double ty = chat_.tileY; ty < ch; ty += 320.0) {
            const QPointF a = toScreen(tx, ty);
            const QPointF b = toScreen(tx + 320.0, ty + 320.0);
            p.drawRect(QRectF(a, b));
        }
    }

    // Pick the tile nearest the image centre for the explicit bit dots.
    int kx = 0;
    if (cw >= 320.0 + chat_.tileX)
        kx = std::max(0, std::min(int(std::floor((cw * 0.5 - chat_.tileX) / 320.0)),
                                  int(std::floor((cw - 320.0 - chat_.tileX) / 320.0))));
    int ky = 0;
    if (ch >= 320.0 + chat_.tileY)
        ky = std::max(0, std::min(int(std::floor((ch * 0.5 - chat_.tileY) / 320.0)),
                                  int(std::floor((ch - 320.0 - chat_.tileY) / 320.0))));
    const double tx = chat_.tileX + kx * 320.0;
    const double ty = chat_.tileY + ky * 320.0;

    QPen ring(QColor(255, 255, 255, 25), 1.0);
    p.setPen(ring);
    p.setBrush(Qt::NoBrush);
    const QPointF oa = toScreen(tx, ty);
    const QPointF ob = toScreen(tx + 320.0, ty + 320.0);
    p.drawRoundedRect(QRectF(oa, ob), 5, 5);

    const double cellH = 320.0 / 21.0;
    for (int row = 0; row < 21; ++row) {
        for (int col = 0; col < 20; ++col) {
            const int bit = chat_.bits[row * 20 + col] ? 1 : 0;
            const double dx = tx + col * 16.0 + (bit ? 12.0 : 4.0) + 1.0;
            const double dy = ty + (row + 0.5) * cellH + 0.5;
            const QPointF sp = toScreen(dx, dy);
            QColor c = bit ? QColor(251, 191, 36, 235) : QColor(103, 232, 249, 235);
            p.setPen(Qt::NoPen);
            p.setBrush(c);
            const double radius = std::max(1.8, std::min(3.4, target.width() / 360.0));
            p.drawEllipse(sp, radius, radius);
        }
    }

    // Legend pill in the upper-right corner of the image.
    QFont legendFont = font();
    legendFont.setPixelSize(10);
    legendFont.setBold(true);
    p.setFont(legendFont);
    const QString legend = QStringLiteral("点阵 20×21 · 青=0  黄=1");
    const QFontMetrics fm(legendFont);
    const double lw = fm.horizontalAdvance(legend) + 18.0;
    const QRectF pill(target.right() - lw - 10.0, target.top() + 10.0, lw, 24.0);
    p.setPen(QColor(90, 130, 180, 110));
    p.setBrush(QColor(8, 17, 31, 215));
    p.drawRoundedRect(pill, 12, 12);
    p.setPen(QColor(190, 225, 250));
    p.drawText(pill, Qt::AlignCenter, legend);

    p.restore();
}

void ImageCanvas::paintEvent(QPaintEvent *event)
{
    Q_UNUSED(event);
    QPainter p(this);
    p.setRenderHint(QPainter::Antialiasing, true);
    p.setRenderHint(QPainter::SmoothPixmapTransform, true);

    QLinearGradient grad(0, 0, width(), height());
    grad.setColorAt(0.0, QColor(11, 24, 43));
    grad.setColorAt(1.0, QColor(7, 15, 28));
    p.fillRect(rect(), grad);

    if (image_.isNull()) {
        paintPlaceholder(p);
        return;
    }

    const QRectF target = targetRect();
    if (target.isEmpty())
        return;

    // Soft frame and subtle shadow behind the picture.
    p.setPen(Qt::NoPen);
    p.setBrush(QColor(0, 0, 0, 70));
    p.drawRoundedRect(target.adjusted(-4, -3, 4, 6), 11, 11);

    QPainterPath clip;
    clip.addRoundedRect(target, 8, 8);
    p.save();
    p.setClipPath(clip);
    p.drawImage(target, image_);
    if (showGrid_)
        paintOverlay(p, target);
    p.restore();

    p.setPen(QPen(QColor(54, 84, 128), 1.0));
    p.setBrush(Qt::NoBrush);
    p.drawRoundedRect(target, 8, 8);

    // Dimensions pill in the lower-right corner.
    QFont infoFont = font();
    infoFont.setPixelSize(10);
    p.setFont(infoFont);
    const QString info = QStringLiteral("%1 × %2 px").arg(image_.width()).arg(image_.height());
    const QFontMetrics fm(infoFont);
    const double iw = fm.horizontalAdvance(info) + 16.0;
    QRectF pill(target.right() - iw - 10.0, target.bottom() - 32.0, iw, 22.0);
    p.setPen(QColor(90, 130, 180, 95));
    p.setBrush(QColor(8, 17, 31, 205));
    p.drawRoundedRect(pill, 11, 11);
    p.setPen(QColor(176, 202, 233));
    p.drawText(pill, Qt::AlignCenter, info);
}

void ImageCanvas::dragEnterEvent(QDragEnterEvent *event)
{
    if (event->mimeData()->hasUrls() || event->mimeData()->hasImage()) {
        event->acceptProposedAction();
        return;
    }
    QWidget::dragEnterEvent(event);
}

void ImageCanvas::dropEvent(QDropEvent *event)
{
    if (event->mimeData()->hasUrls()) {
        for (const QUrl &url : event->mimeData()->urls()) {
            if (url.isLocalFile()) {
                emit fileDropped(url.toLocalFile());
                event->acceptProposedAction();
                return;
            }
        }
    }
    if (event->mimeData()->hasImage()) {
        const QImage img = qvariant_cast<QImage>(event->mimeData()->imageData());
        if (!img.isNull()) {
            emit imageDropped(img);
            event->acceptProposedAction();
            return;
        }
    }
    QWidget::dropEvent(event);
}
