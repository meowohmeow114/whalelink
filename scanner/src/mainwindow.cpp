#include "mainwindow.hpp"

#include "imagecanvas.hpp"

#include <QApplication>
#include <QCheckBox>
#include <QClipboard>
#include <QDragEnterEvent>
#include <QDropEvent>
#include <QFileDialog>
#include <QFileInfo>
#include <QFrame>
#include <QFutureWatcher>
#include <QHBoxLayout>
#include <QImageReader>
#include <QLabel>
#include <QLineEdit>
#include <QMimeData>
#include <QPushButton>
#include <QScrollArea>
#include <QStyle>
#include <QTimer>
#include <QUrl>
#include <QVBoxLayout>
#include <QtConcurrent>

namespace {

const char *kStyle = R"QSS(
QWidget#mainRoot {
    background-color: #08111f;
}
QLabel {
    color: #dce8fa;
}
QLabel#logo {
    background-color: #2f6fed;
    color: #ffffff;
    border-radius: 12px;
    font-size: 21px;
    font-weight: bold;
}
QLabel#appTitle {
    color: #f4f9ff;
    font-size: 22px;
    font-weight: bold;
}
QLabel#appSubtitle {
    color: #8aa3c6;
    font-size: 12px;
}
QFrame#card {
    background-color: #0f1b2e;
    border: 1px solid #1e304d;
    border-radius: 14px;
}
QLabel#cardTitle {
    color: #e8f2ff;
    font-size: 14px;
    font-weight: bold;
}
QLabel#badge {
    padding: 4px 11px;
    border-radius: 10px;
    font-size: 11px;
    font-weight: bold;
    background-color: #17283f;
    color: #9fb7d9;
    border: 1px solid #2a4162;
}
QLabel#badge[state="scanning"] {
    background-color: #172b4a;
    color: #8fc1ff;
    border-color: #2c5288;
}
QLabel#badge[state="ok"] {
    background-color: #113a35;
    color: #6ee7c5;
    border-color: #1d6a5c;
}
QLabel#badge[state="error"] {
    background-color: #3b1b26;
    color: #ffb4c0;
    border-color: #6b2d3e;
}
QLabel#resultTitle {
    color: #f1f7ff;
    font-size: 19px;
    font-weight: bold;
}
QLabel#resultSub {
    color: #8ca4c6;
    font-size: 12px;
}
QFrame#divider {
    background-color: #1d304c;
    border: none;
    max-height: 1px;
    min-height: 1px;
}
QLabel#sectionTitle {
    color: #6ea8ff;
    font-size: 11px;
    font-weight: bold;
    padding-top: 2px;
}
QLabel#fieldLabel {
    color: #839bbd;
    font-size: 11px;
}
QLineEdit#fieldValue {
    background-color: #0a1525;
    border: 1px solid #203552;
    border-radius: 7px;
    padding: 6px 10px;
    color: #eef5ff;
    font-family: "Consolas", "Cascadia Mono", monospace;
    font-size: 13px;
    selection-background-color: #2f6fed;
    selection-color: #ffffff;
}
QLineEdit#fieldValue:focus {
    border-color: #3b6fc4;
}
QLabel#detailsText {
    color: #b4c7e2;
    font-size: 12px;
}
QLabel#tipsText {
    color: #8fa7c8;
    font-size: 12px;
}
QCheckBox {
    color: #c3d5ef;
    font-size: 12px;
    spacing: 8px;
}
QPushButton {
    background-color: #16263f;
    color: #dce9fb;
    border: 1px solid #2a4162;
    border-radius: 8px;
    padding: 8px 16px;
    font-size: 13px;
    font-weight: bold;
}
QPushButton:hover {
    background-color: #1d3353;
    border-color: #3b5f90;
}
QPushButton:pressed {
    background-color: #122036;
}
QPushButton:disabled {
    color: #5d718f;
    background-color: #101c2e;
    border-color: #1b2c45;
}
QPushButton#primaryButton {
    background-color: #2f6fed;
    border-color: #4b85f5;
    color: #ffffff;
}
QPushButton#primaryButton:hover {
    background-color: #3b7bfa;
}
QPushButton#primaryButton:pressed {
    background-color: #245bcc;
}
QPushButton#copyButton {
    padding: 4px 12px;
    font-size: 12px;
    min-width: 52px;
    border-radius: 6px;
}
QScrollArea#rightScroll {
    background: transparent;
    border: none;
}
QWidget#rightWrap {
    background: transparent;
}
QScrollBar:vertical {
    background: transparent;
    width: 7px;
    margin: 2px 0 2px 0;
}
QScrollBar::handle:vertical {
    background: #2a4162;
    min-height: 30px;
    border-radius: 3px;
}
QScrollBar::handle:vertical:hover {
    background: #3b5d8d;
}
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {
    height: 0px;
}
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {
    background: transparent;
}
QToolTip {
    background-color: #0f1b2e;
    color: #e8f1ff;
    border: 1px solid #2a4162;
    padding: 5px;
}
)QSS";

} // namespace

MainWindow::MainWindow(QWidget *parent)
    : QWidget(parent)
{
    setObjectName(QStringLiteral("mainRoot"));
    setWindowTitle(QStringLiteral("WhaleLink 水印扫描器"));
    setMinimumSize(960, 670);
    resize(1140, 780);
    setAcceptDrops(true);
    buildUi();
    applyStyle();
}

void MainWindow::applyStyle()
{
    setStyleSheet(QString::fromLatin1(kStyle));
}

void MainWindow::buildUi()
{
    auto *root = new QVBoxLayout(this);
    root->setContentsMargins(22, 18, 22, 18);
    root->setSpacing(14);

    // Header
    auto *header = new QHBoxLayout();
    header->setSpacing(12);
    auto *logo = new QLabel(QStringLiteral("W"));
    logo->setObjectName(QStringLiteral("logo"));
    logo->setAlignment(Qt::AlignCenter);
    logo->setFixedSize(42, 42);
    header->addWidget(logo);

    auto *titleCol = new QVBoxLayout();
    titleCol->setSpacing(2);
    auto *title = new QLabel(QStringLiteral("WhaleLink 水印扫描器"));
    title->setObjectName(QStringLiteral("appTitle"));
    auto *subtitle = new QLabel(QStringLiteral("从图片中还原聊天背景点阵水印与接收文件水印 · 全部在本机完成"));
    subtitle->setObjectName(QStringLiteral("appSubtitle"));
    titleCol->addWidget(title);
    titleCol->addWidget(subtitle);
    header->addLayout(titleCol);
    header->addStretch(1);

    chooseButton_ = new QPushButton(QStringLiteral("选择图片"));
    chooseButton_->setObjectName(QStringLiteral("primaryButton"));
    chooseButton_->setShortcut(QKeySequence(QStringLiteral("Ctrl+O")));
    chooseButton_->setCursor(Qt::PointingHandCursor);
    chooseButton_->setMinimumHeight(38);
    chooseButton_->setToolTip(QStringLiteral("选择一张截图或图片（Ctrl+O），也可以直接拖放"));
    connect(chooseButton_, &QPushButton::clicked, this, &MainWindow::chooseImage);
    header->addWidget(chooseButton_);

    pasteButton_ = new QPushButton(QStringLiteral("粘贴截图"));
    pasteButton_->setCursor(Qt::PointingHandCursor);
    pasteButton_->setMinimumHeight(38);
    pasteButton_->setToolTip(QStringLiteral("扫描剪贴板中的图片（Ctrl+V）"));
    connect(pasteButton_, &QPushButton::clicked, this, &MainWindow::pasteImage);
    header->addWidget(pasteButton_);

    root->addLayout(header);

    // Main content: preview on the left, result cards on the right.
    auto *content = new QHBoxLayout();
    content->setSpacing(14);

    auto *previewCard = new QFrame();
    previewCard->setObjectName(QStringLiteral("card"));
    auto *previewLayout = new QVBoxLayout(previewCard);
    previewLayout->setContentsMargins(10, 10, 10, 10);
    previewLayout->setSpacing(0);
    canvas_ = new ImageCanvas();
    previewLayout->addWidget(canvas_);
    connect(canvas_, &ImageCanvas::fileDropped, this, &MainWindow::openFile);
    connect(canvas_, &ImageCanvas::imageDropped, this, [this](const QImage &img) {
        openImage(img, QByteArray(), QStringLiteral("拖放的图片"));
    });
    content->addWidget(previewCard, 1);

    auto *scroll = new QScrollArea();
    scroll->setObjectName(QStringLiteral("rightScroll"));
    scroll->setWidgetResizable(true);
    scroll->setFrameShape(QFrame::NoFrame);
    scroll->setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    scroll->setFixedWidth(392);
    scroll->viewport()->setAutoFillBackground(false);

    auto *rightWrap = new QWidget();
    rightWrap->setObjectName(QStringLiteral("rightWrap"));
    auto *rightLayout = new QVBoxLayout(rightWrap);
    rightLayout->setContentsMargins(0, 0, 4, 0);
    rightLayout->setSpacing(12);

    // Result card
    auto *resultCard = new QFrame();
    resultCard->setObjectName(QStringLiteral("card"));
    auto *resultLayout = new QVBoxLayout(resultCard);
    resultLayout->setContentsMargins(20, 18, 20, 18);
    resultLayout->setSpacing(10);

    badge_ = new QLabel(QStringLiteral("等待扫描"));
    badge_->setObjectName(QStringLiteral("badge"));
    badge_->setProperty("state", QStringLiteral("idle"));
    badge_->setSizePolicy(QSizePolicy::Maximum, QSizePolicy::Fixed);
    resultLayout->addWidget(badge_, 0, Qt::AlignLeft);

    resultTitle_ = new QLabel(QStringLiteral("等待扫描"));
    resultTitle_->setObjectName(QStringLiteral("resultTitle"));
    resultTitle_->setWordWrap(true);
    resultLayout->addWidget(resultTitle_);

    resultSub_ = new QLabel(QStringLiteral("选择、拖入或粘贴一张 WhaleLink 截图开始还原。"));
    resultSub_->setObjectName(QStringLiteral("resultSub"));
    resultSub_->setWordWrap(true);
    resultLayout->addWidget(resultSub_);

    auto *divider = new QFrame();
    divider->setObjectName(QStringLiteral("divider"));
    divider->setFrameShape(QFrame::NoFrame);
    resultLayout->addWidget(divider);

    fieldsLayout_ = new QVBoxLayout();
    fieldsLayout_->setContentsMargins(0, 0, 0, 0);
    fieldsLayout_->setSpacing(9);
    resultLayout->addLayout(fieldsLayout_);
    rightLayout->addWidget(resultCard);

    // Details card
    auto *detailsCard = new QFrame();
    detailsCard->setObjectName(QStringLiteral("card"));
    auto *detailsLayout = new QVBoxLayout(detailsCard);
    detailsLayout->setContentsMargins(20, 16, 20, 16);
    detailsLayout->setSpacing(9);
    auto *detailsTitle = new QLabel(QStringLiteral("识别详情"));
    detailsTitle->setObjectName(QStringLiteral("cardTitle"));
    detailsLayout->addWidget(detailsTitle);
    detailsText_ = new QLabel(QStringLiteral("尚未扫描。\n支持聊天背景点阵水印，以及 PNG tEXt / JPEG COM / 文件尾部嵌入水印。"));
    detailsText_->setObjectName(QStringLiteral("detailsText"));
    detailsText_->setWordWrap(true);
    detailsText_->setTextInteractionFlags(Qt::TextSelectableByMouse);
    detailsLayout->addWidget(detailsText_);

    showGridCheck_ = new QCheckBox(QStringLiteral("在预览图上显示识别点阵"));
    showGridCheck_->setCursor(Qt::PointingHandCursor);
    showGridCheck_->setEnabled(false);
    connect(showGridCheck_, &QCheckBox::toggled, this, &MainWindow::toggleGrid);
    detailsLayout->addWidget(showGridCheck_);
    rightLayout->addWidget(detailsCard);

    // Tips card
    auto *tipsCard = new QFrame();
    tipsCard->setObjectName(QStringLiteral("card"));
    auto *tipsLayout = new QVBoxLayout(tipsCard);
    tipsLayout->setContentsMargins(20, 16, 20, 16);
    tipsLayout->setSpacing(9);
    auto *tipsTitle = new QLabel(QStringLiteral("可以还原什么"));
    tipsTitle->setObjectName(QStringLiteral("cardTitle"));
    tipsLayout->addWidget(tipsTitle);

    auto *tipsText = new QLabel(QStringLiteral(
        "<p style='margin:0 0 8px 0'><span style='color:#dce9fb; font-weight:600'>聊天背景点阵水印</span><br/>"
        "<span style='color:#8fa7c8'>· 匿名会话 ID（十六进制）<br/>"
        "· 本机 IP | MAC（管理员开启「本机 IP | MAC 背景水印」后，成员同意时显示在聊天区）</span></p>"
        "<p style='margin:0 0 8px 0'><span style='color:#dce9fb; font-weight:600'>接收文件水印</span><br/>"
        "<span style='color:#8fa7c8'>· IP 地址、MAC 地址、文件 ID、接收时间</span></p>"
        "<p style='margin:0;color:#6e88aa'>图片只在本机分析，不上传、不写日志。对截图裁剪与常见缩放（约 60%–200%）做了适配。</span>"));
    tipsText->setObjectName(QStringLiteral("tipsText"));
    tipsText->setWordWrap(true);
    tipsText->setTextFormat(Qt::RichText);
    tipsLayout->addWidget(tipsText);
    rightLayout->addWidget(tipsCard);
    rightLayout->addStretch(1);

    scroll->setWidget(rightWrap);
    content->addWidget(scroll, 0);

    root->addLayout(content, 1);
}

void MainWindow::setBadge(const QString &text, const QString &state)
{
    if (!badge_)
        return;
    badge_->setText(text);
    badge_->setProperty("state", state);
    badge_->style()->unpolish(badge_);
    badge_->style()->polish(badge_);
    badge_->update();
}

void MainWindow::clearFields()
{
    if (!fieldsLayout_)
        return;
    while (QLayoutItem *item = fieldsLayout_->takeAt(0)) {
        if (QWidget *w = item->widget()) {
            w->hide();
            w->deleteLater();
        }
        delete item;
    }
}

void MainWindow::addSection(const QString &title)
{
    auto *label = new QLabel(title);
    label->setObjectName(QStringLiteral("sectionTitle"));
    fieldsLayout_->addWidget(label);
}

QWidget *MainWindow::addField(const QString &label, const QString &value)
{
    auto *row = new QWidget();
    row->setObjectName(QStringLiteral("fieldRow"));
    auto *rowLayout = new QHBoxLayout(row);
    rowLayout->setContentsMargins(0, 0, 0, 0);
    rowLayout->setSpacing(8);

    auto *col = new QVBoxLayout();
    col->setContentsMargins(0, 0, 0, 0);
    col->setSpacing(4);
    auto *caption = new QLabel(label);
    caption->setObjectName(QStringLiteral("fieldLabel"));
    col->addWidget(caption);

    auto *edit = new QLineEdit(value);
    edit->setObjectName(QStringLiteral("fieldValue"));
    edit->setReadOnly(true);
    edit->setCursorPosition(0);
    edit->setMinimumWidth(0);
    edit->setFixedHeight(34);
    edit->setToolTip(value);
    col->addWidget(edit);
    rowLayout->addLayout(col, 1);

    auto *copyButton = new QPushButton(QStringLiteral("复制"));
    copyButton->setObjectName(QStringLiteral("copyButton"));
    copyButton->setCursor(Qt::PointingHandCursor);
    copyButton->setFixedHeight(34);
    connect(copyButton, &QPushButton::clicked, this, [this, copyButton, value]() {
        copyValue(copyButton, value);
    });
    rowLayout->addWidget(copyButton, 0, Qt::AlignBottom);

    fieldsLayout_->addWidget(row);
    return row;
}

void MainWindow::copyValue(QPushButton *button, const QString &value)
{
    QApplication::clipboard()->setText(value);
    button->setText(QStringLiteral("已复制"));
    QTimer::singleShot(1300, button, [button]() {
        button->setText(QStringLiteral("复制"));
    });
}

void MainWindow::chooseImage()
{
    const QString start = lastDir_.isEmpty() ? QString() : lastDir_;
    const QString path = QFileDialog::getOpenFileName(
        this,
        QStringLiteral("选择要扫描水印的图片"),
        start,
        QStringLiteral("图片 (*.png *.jpg *.jpeg *.bmp *.gif *.webp);;所有文件 (*.*)"));
    if (path.isEmpty())
        return;
    lastDir_ = QFileInfo(path).absolutePath();
    openFile(path);
}

void MainWindow::pasteImage()
{
    QClipboard *clipboard = QApplication::clipboard();
    const QImage img = clipboard->image();
    if (img.isNull()) {
        clearFields();
        setBadge(QStringLiteral("剪贴板无图片"), QStringLiteral("error"));
        resultTitle_->setText(QStringLiteral("剪贴板里没有图片"));
        resultSub_->setText(QStringLiteral("请先复制一张图片或使用 Win+Shift+S 截图，再点「粘贴截图」。"));
        detailsText_->setText(QStringLiteral("支持剪贴板中的 PNG / JPEG / 位图图片。\n如果剪贴板里是文件而不是图像，请直接拖放文件到窗口。"));
        showGridCheck_->setEnabled(false);
        showGridCheck_->setChecked(false);
        canvas_->setChatResult(ChatWatermarkResult());
        canvas_->setShowGrid(false);
        return;
    }

    QByteArray raw;
    if (const QMimeData *mime = clipboard->mimeData()) {
        if (mime->hasFormat(QStringLiteral("image/png")))
            raw = mime->data(QStringLiteral("image/png"));
    }
    openImage(img, raw, QStringLiteral("剪贴板图片"));
}

void MainWindow::toggleGrid(bool on)
{
    if (canvas_)
        canvas_->setShowGrid(on && canvas_->hasImage());
}

void MainWindow::requestGridOverlay(bool on)
{
    if (showGridCheck_ && showGridCheck_->isEnabled()) {
        showGridCheck_->setChecked(on);
        canvas_->setShowGrid(on);
        gridRequested_ = false;
    } else {
        gridRequested_ = on;
    }
}

void MainWindow::openFile(const QString &path)
{
    const QFileInfo fi(path);
    lastDir_ = fi.absolutePath();

    ++scanSerial_;
    QImage preview;
    QImageReader reader(path);
    reader.setAutoTransform(true);
    preview = reader.read();
    previewImage_ = preview;
    canvas_->setImage(preview);
    canvas_->setChatResult(ChatWatermarkResult());
    showScanning(fi.fileName().isEmpty() ? path : fi.fileName());

    const bool wantedGrid = gridRequested_;
    const QString name = fi.fileName();
    const QFuture<ScanResult> future = QtConcurrent::run([path]() {
        return WatermarkDecoder::scanFile(path);
    });
    startWatcher(future, name, wantedGrid);
}

void MainWindow::openImage(const QImage &image, const QByteArray &rawBytes, const QString &name)
{
    ++scanSerial_;
    previewImage_ = image;
    canvas_->setImage(image);
    canvas_->setChatResult(ChatWatermarkResult());
    showScanning(name);

    const bool wantedGrid = gridRequested_;
    const QFuture<ScanResult> future = QtConcurrent::run([image, rawBytes]() {
        return WatermarkDecoder::scanImage(image, rawBytes);
    });
    startWatcher(future, name, wantedGrid);
}

void MainWindow::showScanning(const QString &name)
{
    clearFields();
    setBadge(QStringLiteral("正在扫描"), QStringLiteral("scanning"));
    resultTitle_->setText(QStringLiteral("正在识别水印…"));
    resultSub_->setText(QStringLiteral("已载入：%1 · 本地分析中").arg(name));
    detailsText_->setText(QStringLiteral("正在搜索 20 × 21 点阵网格并校验 CRC16，同时检查文件水印…"));
    if (showGridCheck_) {
        showGridCheck_->setEnabled(false);
        showGridCheck_->setChecked(false);
    }
    canvas_->setShowGrid(false);
}

void MainWindow::startWatcher(const QFuture<ScanResult> &future, const QString &name, bool gridWanted)
{
    if (watcher_) {
        watcher_->disconnect(this);
        watcher_->deleteLater();
        watcher_ = nullptr;
    }
    const int serial = scanSerial_;
    auto *watcher = new QFutureWatcher<ScanResult>(this);
    watcher_ = watcher;
    connect(watcher, &QFutureWatcher<ScanResult>::finished, this, [this, watcher, serial, name, gridWanted]() {
        if (watcher != watcher_) {
            watcher->deleteLater();
            return;
        }
        watcher_ = nullptr;
        const ScanResult result = watcher->result();
        watcher->deleteLater();
        if (serial != scanSerial_)
            return;
        gridRequested_ = gridWanted;
        presentResult(result, name);
        emit scanFinished();
    });
    watcher->setFuture(future);
}

void MainWindow::presentResult(const ScanResult &result, const QString &name)
{
    const ChatWatermarkResult &chat = result.chat;
    const FileWatermarkResult &file = result.file;

    if (!chat.found && !file.found) {
        clearFields();
        canvas_->setChatResult(chat);
        showGridCheck_->setEnabled(false);
        showGridCheck_->setChecked(false);
        canvas_->setShowGrid(false);
        gridRequested_ = false;

        if (!result.imageError.isEmpty()) {
            setBadge(QStringLiteral("读取失败"), QStringLiteral("error"));
            resultTitle_->setText(QStringLiteral("无法读取这张图片"));
            resultSub_->setText(QStringLiteral("%1 · %2").arg(name, result.imageError));
            detailsText_->setText(QStringLiteral("请确认文件存在，并且是受支持的图片格式（PNG / JPEG / BMP / GIF / WebP）。\n\n%1").arg(result.imageError));
            return;
        }
        setBadge(QStringLiteral("未检测到"), QStringLiteral("idle"));
        resultTitle_->setText(QStringLiteral("未检测到可还原的水印"));
        resultSub_->setText(QStringLiteral("%1 · 图片已在本机扫描完成").arg(name));
        detailsText_->setText(QStringLiteral("图片：%1 × %2 px\n点阵水印：未找到有效网格，或 CRC16 校验未通过\n文件水印：未发现 PNG tEXt / JPEG COM / ZIP 注释 / PDF 注释 / 尾部标记\n\n请确认图片保留了 WhaleLink 聊天区背景，且没有被大面积遮挡、严重变形或过度压缩。").arg(result.imageWidth).arg(result.imageHeight));
        return;
    }

    clearFields();
    setBadge(QStringLiteral("识别成功"), QStringLiteral("ok"));

    QStringList titles;
    if (chat.found) {
        if (chat.mode == QStringLiteral("session"))
            titles << QStringLiteral("聊天水印 · 会话 ID");
        else
            titles << QStringLiteral("聊天水印 · 本机 IP | MAC");
    }
    if (file.found)
        titles << QStringLiteral("文件水印");
    resultTitle_->setText(titles.join(QStringLiteral("  +  ")));
    resultSub_->setText(QStringLiteral("%1 · 已在本机还原").arg(name));

    if (chat.found) {
        addSection(QStringLiteral("聊天背景水印"));
        if (chat.mode == QStringLiteral("session")) {
            addField(QStringLiteral("会话 ID"), chat.sessionId);
        } else {
            addField(QStringLiteral("IP 地址"), chat.ip);
            addField(QStringLiteral("MAC 地址"), chat.mac);
        }
    }
    if (file.found) {
        addSection(QStringLiteral("文件嵌入式水印"));
        addField(QStringLiteral("IP 地址"), file.ip);
        addField(QStringLiteral("MAC 地址"), file.mac);
        if (!file.fileId.isEmpty())
            addField(QStringLiteral("文件 ID"), file.fileId);
        if (!file.receivedAt.isEmpty())
            addField(QStringLiteral("接收时间"), file.receivedAt);
        addField(QStringLiteral("嵌入格式"), file.format);
    }

    QStringList details;
    if (!result.imageError.isEmpty())
        details << QStringLiteral("图片读取：%1").arg(result.imageError);
    else
        details << QStringLiteral("图片：%1 × %2 px").arg(result.imageWidth).arg(result.imageHeight);
    if (chat.found) {
        details << QStringLiteral("模式：%1").arg(chat.mode == QStringLiteral("session")
                                                  ? QStringLiteral("匿名会话 ID")
                                                  : QStringLiteral("本机 IP | MAC"));
        details << QStringLiteral("点阵：20 × 21 格 · CRC16-CCITT 校验通过");
        details << QStringLiteral("识别尺度：%1×").arg(chat.scale, 0, 'f', 2);
        details << QStringLiteral("点阵对比度：%1").arg(chat.avgMargin, 0, 'f', 1);
        details << QStringLiteral("置信度：%1%").arg(chat.confidence, 0, 'f', 0);
        details << QStringLiteral("网格旋转偏移：列 %1 / 行 %2").arg(chat.shiftCol).arg(chat.shiftRow);
    } else if (result.imageError.isEmpty()) {
        details << QStringLiteral("聊天背景水印：未检测到有效点阵");
    }
    if (file.found)
        details << QStringLiteral("文件水印：%1 · JSON 元数据解析成功").arg(file.format);
    details << QStringLiteral("处理位置：仅本机，图片未上传、未写日志");
    detailsText_->setText(details.join(QLatin1Char('\n')));

    canvas_->setChatResult(chat);
    const bool wantedGrid = gridRequested_ && chat.found;
    showGridCheck_->setEnabled(chat.found);
    showGridCheck_->setChecked(wantedGrid);
    canvas_->setShowGrid(wantedGrid);
    gridRequested_ = false;
}

void MainWindow::dragEnterEvent(QDragEnterEvent *event)
{
    if (event->mimeData()->hasUrls() || event->mimeData()->hasImage()) {
        event->acceptProposedAction();
        return;
    }
    QWidget::dragEnterEvent(event);
}

void MainWindow::dropEvent(QDropEvent *event)
{
    if (event->mimeData()->hasUrls()) {
        for (const QUrl &url : event->mimeData()->urls()) {
            if (url.isLocalFile()) {
                event->acceptProposedAction();
                openFile(url.toLocalFile());
                return;
            }
        }
    }
    if (event->mimeData()->hasImage()) {
        const QImage img = qvariant_cast<QImage>(event->mimeData()->imageData());
        if (!img.isNull()) {
            event->acceptProposedAction();
            QByteArray raw;
            if (event->mimeData()->hasFormat(QStringLiteral("image/png")))
                raw = event->mimeData()->data(QStringLiteral("image/png"));
            openImage(img, raw, QStringLiteral("拖放的图片"));
            return;
        }
    }
    QWidget::dropEvent(event);
}
