#include "mainwindow.hpp"
#include "watermarkdecoder.hpp"

#include <QApplication>
#include <QCommandLineOption>
#include <QCommandLineParser>
#include <QDir>
#include <QFile>
#include <QFont>
#include <QIcon>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPainter>
#include <QPalette>
#include <QPixmap>
#include <QStyle>
#include <QTimer>

namespace {

QJsonObject scanToJson(const ScanResult &res, const QString &path)
{
    const ChatWatermarkResult &c = res.chat;
    const FileWatermarkResult &f = res.file;

    QJsonObject chat;
    chat.insert(QStringLiteral("found"), c.found);
    if (c.found) {
        chat.insert(QStringLiteral("mode"), c.mode);
        chat.insert(QStringLiteral("sessionId"), c.sessionId);
        chat.insert(QStringLiteral("ip"), c.ip);
        chat.insert(QStringLiteral("mac"), c.mac);
        chat.insert(QStringLiteral("label"), c.label);
        chat.insert(QStringLiteral("scale"), c.scale);
        chat.insert(QStringLiteral("avgMargin"), c.avgMargin);
        chat.insert(QStringLiteral("confidence"), c.confidence);
        chat.insert(QStringLiteral("shiftCol"), c.shiftCol);
        chat.insert(QStringLiteral("shiftRow"), c.shiftRow);
        chat.insert(QStringLiteral("tileX"), c.tileX);
        chat.insert(QStringLiteral("tileY"), c.tileY);
        chat.insert(QStringLiteral("canonicalWidth"), c.canonicalWidth);
        chat.insert(QStringLiteral("canonicalHeight"), c.canonicalHeight);
    } else if (!c.error.isEmpty()) {
        chat.insert(QStringLiteral("error"), c.error);
    }

    QJsonObject file;
    file.insert(QStringLiteral("found"), f.found);
    if (f.found) {
        file.insert(QStringLiteral("format"), f.format);
        file.insert(QStringLiteral("ip"), f.ip);
        file.insert(QStringLiteral("mac"), f.mac);
        file.insert(QStringLiteral("fileId"), f.fileId);
        file.insert(QStringLiteral("receivedAt"), f.receivedAt);
        file.insert(QStringLiteral("meta"), f.meta);
    }

    QJsonObject image;
    image.insert(QStringLiteral("width"), res.imageWidth);
    image.insert(QStringLiteral("height"), res.imageHeight);
    image.insert(QStringLiteral("error"), res.imageError);

    QJsonObject root;
    root.insert(QStringLiteral("ok"), c.found || f.found);
    root.insert(QStringLiteral("path"), path);
    root.insert(QStringLiteral("image"), image);
    root.insert(QStringLiteral("chat"), chat);
    root.insert(QStringLiteral("file"), file);
    return root;
}

QIcon makeAppIcon()
{
    QPixmap pm(64, 64);
    pm.fill(Qt::transparent);
    QPainter p(&pm);
    p.setRenderHint(QPainter::Antialiasing, true);
    p.setPen(QPen(QColor(57, 110, 205), 2.0));
    p.setBrush(QColor(13, 28, 50));
    p.drawRoundedRect(QRectF(3, 3, 58, 58), 13, 13);

    static const char *mask[5] = {
        "10110", "01101", "11001", "00111", "10101"
    };
    p.setPen(Qt::NoPen);
    for (int row = 0; row < 5; ++row) {
        for (int col = 0; col < 5; ++col) {
            if (row == 0 && col == 0)
                continue;
            p.setBrush(mask[row][col] == '1' ? QColor(251, 191, 36) : QColor(103, 232, 249));
            p.drawRoundedRect(QRectF(15 + col * 7.4, 15 + row * 7.4, 4.5, 4.5), 1.0, 1.0);
        }
    }
    p.setBrush(QColor(59, 130, 246));
    p.drawEllipse(QPointF(16.0, 16.0), 3.6, 3.6);
    p.end();
    return QIcon(pm);
}

} // namespace

int main(int argc, char *argv[])
{
    QCoreApplication::setAttribute(Qt::AA_EnableHighDpiScaling);
    QCoreApplication::setAttribute(Qt::AA_UseHighDpiPixmaps);
    QApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("WhaleLink"));
    QCoreApplication::setApplicationName(QStringLiteral("WhaleLinkWatermarkScanner"));
    QCoreApplication::setApplicationVersion(QStringLiteral("1.0.0"));

    QApplication::setStyle(QStringLiteral("Fusion"));
    QPalette pal;
    pal.setColor(QPalette::Window, QColor(8, 17, 31));
    pal.setColor(QPalette::WindowText, QColor(232, 241, 255));
    pal.setColor(QPalette::Base, QColor(10, 21, 37));
    pal.setColor(QPalette::AlternateBase, QColor(15, 27, 46));
    pal.setColor(QPalette::Text, QColor(232, 241, 255));
    pal.setColor(QPalette::Button, QColor(22, 38, 63));
    pal.setColor(QPalette::ButtonText, QColor(220, 233, 251));
    pal.setColor(QPalette::Highlight, QColor(47, 111, 237));
    pal.setColor(QPalette::HighlightedText, Qt::white);
    pal.setColor(QPalette::ToolTipBase, QColor(15, 27, 46));
    pal.setColor(QPalette::ToolTipText, QColor(232, 241, 255));
    pal.setColor(QPalette::Disabled, QPalette::Text, QColor(93, 113, 143));
    pal.setColor(QPalette::Disabled, QPalette::WindowText, QColor(93, 113, 143));
    pal.setColor(QPalette::Disabled, QPalette::ButtonText, QColor(93, 113, 143));
    app.setPalette(pal);

    QFont appFont(QStringLiteral("Microsoft YaHei UI"));
    appFont.setPointSize(9);
    app.setFont(appFont);
    app.setWindowIcon(makeAppIcon());

    QCommandLineParser parser;
    parser.setApplicationDescription(QStringLiteral("WhaleLink 水印扫描器：扫描图片中的聊天背景点阵水印与接收文件水印。"));
    parser.addHelpOption();
    parser.addVersionOption();

    QCommandLineOption scanOpt(QStringList() << QStringLiteral("scan"),
                               QStringLiteral("启动时扫描指定图片。"), QStringLiteral("path"));
    QCommandLineOption showGridOpt(QStringLiteral("show-grid"),
                                   QStringLiteral("识别到聊天点阵水印后，在预览图上显示识别点阵。"));
    QCommandLineOption reportOpt(QStringList() << QStringLiteral("report"),
                                 QStringLiteral("不打开窗口，扫描后把 JSON 结果写入指定文件。"), QStringLiteral("json"));
    QCommandLineOption screenshotOpt(QStringList() << QStringLiteral("screenshot"),
                                     QStringLiteral("扫描完成后把窗口截图保存到指定 PNG 文件。"), QStringLiteral("png"));
    QCommandLineOption quitMsOpt(QStringList() << QStringLiteral("quit-ms"),
                                 QStringLiteral("打开窗口后指定毫秒退出（用于自动化测试）。"), QStringLiteral("ms"));
    parser.addOption(scanOpt);
    parser.addOption(showGridOpt);
    parser.addOption(reportOpt);
    parser.addOption(screenshotOpt);
    parser.addOption(quitMsOpt);
    parser.process(app);

    const QString scanPath = parser.value(scanOpt);
    const QString reportPath = parser.value(reportOpt);

    if (!reportPath.isEmpty()) {
        if (scanPath.isEmpty()) {
            QFile err(QStringLiteral("whalelink-watermark-scanner-error.txt"));
            if (err.open(QIODevice::WriteOnly | QIODevice::Truncate))
                err.write("--report requires --scan <path>\n");
            return 2;
        }
        const ScanResult res = WatermarkDecoder::scanFile(scanPath);
        QFile out(reportPath);
        if (!out.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            return 3;
        }
        out.write(QJsonDocument(scanToJson(res, scanPath)).toJson(QJsonDocument::Indented));
        out.close();
        return 0;
    }

    MainWindow window;
    window.show();

    const bool showGrid = parser.isSet(showGridOpt);
    const QString screenshotPath = parser.value(screenshotOpt);
    const int quitMs = parser.value(quitMsOpt).toInt();

    if (!scanPath.isEmpty()) {
        if (showGrid)
            window.requestGridOverlay(true);
        const QString path = scanPath;
        QTimer::singleShot(0, &window, [&window, path]() {
            window.openFile(path);
        });
    }

    if (!screenshotPath.isEmpty()) {
        bool taken = false;
        auto takeScreenshot = [&]() {
            if (taken)
                return;
            taken = true;
            window.grab().save(screenshotPath);
            if (quitMs <= 0)
                QCoreApplication::quit();
        };
        if (!scanPath.isEmpty()) {
            QObject::connect(&window, &MainWindow::scanFinished, &window, [takeScreenshot]() {
                QTimer::singleShot(350, takeScreenshot);
            });
            QTimer::singleShot(15000, &window, takeScreenshot);
        } else {
            QTimer::singleShot(900, &window, takeScreenshot);
        }
    }

    if (quitMs > 0)
        QTimer::singleShot(quitMs, &app, &QCoreApplication::quit);

    return app.exec();
}
