#pragma once

#include <QFutureWatcher>
#include <QImage>
#include <QWidget>

#include "watermarkdecoder.hpp"

class QCheckBox;
class QDragEnterEvent;
class QDropEvent;
class QLabel;
class QLineEdit;
class QPushButton;
class QVBoxLayout;
class ImageCanvas;

class MainWindow : public QWidget {
    Q_OBJECT
public:
    explicit MainWindow(QWidget *parent = nullptr);

    void openFile(const QString &path);
    void openImage(const QImage &image, const QByteArray &rawBytes, const QString &name);
    void requestGridOverlay(bool on);

signals:
    void scanFinished();

protected:
    void dragEnterEvent(QDragEnterEvent *event) override;
    void dropEvent(QDropEvent *event) override;

private slots:
    void chooseImage();
    void pasteImage();
    void toggleGrid(bool on);

private:
    void buildUi();
    void applyStyle();
    void showScanning(const QString &name);
    void presentResult(const ScanResult &result, const QString &name);
    void clearFields();
    QWidget *addField(const QString &label, const QString &value);
    void addSection(const QString &title);
    void setBadge(const QString &text, const QString &state);
    void copyValue(QPushButton *button, const QString &value);
    void startWatcher(const QFuture<ScanResult> &future, const QString &name, bool gridWanted);

    ImageCanvas *canvas_ = nullptr;
    QLabel *badge_ = nullptr;
    QLabel *resultTitle_ = nullptr;
    QLabel *resultSub_ = nullptr;
    QLabel *detailsText_ = nullptr;
    QCheckBox *showGridCheck_ = nullptr;
    QVBoxLayout *fieldsLayout_ = nullptr;
    QPushButton *chooseButton_ = nullptr;
    QPushButton *pasteButton_ = nullptr;

    QFutureWatcher<ScanResult> *watcher_ = nullptr;
    int scanSerial_ = 0;
    bool gridRequested_ = false;
    QImage previewImage_;
    QString lastDir_;
};
