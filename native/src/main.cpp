#include <QCommandLineOption>
#include <QCommandLineParser>
#include <QDir>
#include <QFile>
#include <QGuiApplication>
#include <QImage>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTimer>

#include "whale_controller.hpp"

namespace {
void guiMessageHandler(QtMsgType type, const QMessageLogContext&,
                       const QString& message) {
  Q_UNUSED(type);
  const QString logPath =
      qEnvironmentVariable("WHALELINK_GUI_LOG",
                           QDir(QDir::tempPath()).filePath("whalelink-gui.log"));
  QFile file(logPath);
  if (file.open(QIODevice::WriteOnly | QIODevice::Append | QIODevice::Text)) {
    file.write(message.toUtf8());
    file.write("\n");
  }
}
}  // namespace

int main(int argc, char* argv[]) {
  qInstallMessageHandler(guiMessageHandler);
  QCoreApplication::setAttribute(Qt::AA_EnableHighDpiScaling);
  QGuiApplication app(argc, argv);
  app.setOrganizationName(QStringLiteral("WhaleLink"));
  app.setApplicationName(QStringLiteral("WhaleLink"));
  app.setApplicationDisplayName(QStringLiteral("WhaleLink"));

  QCommandLineParser parser;
  parser.setApplicationDescription(
      QStringLiteral("WhaleLink v3 匿名安全房间客户端"));
  parser.addHelpOption();
  parser.addVersionOption();
  const QCommandLineOption nickOpt(QStringLiteral("nick"),
                                   QStringLiteral("昵称"), QStringLiteral("nick"));
  const QCommandLineOption roomOpt(QStringLiteral("room"),
                                   QStringLiteral("房间名"), QStringLiteral("room"));
  const QCommandLineOption passOpt(QStringLiteral("pass"),
                                   QStringLiteral("房间口令"), QStringLiteral("pass"));
  const QCommandLineOption hubOpt(
      QStringList{QStringLiteral("hub"), QStringLiteral("relay")},
      QStringLiteral("v3 Hub 地址，例如 ws://127.0.0.1:8788/room"), QStringLiteral("url"));
  const QCommandLineOption proxyOpt(
      QStringLiteral("proxy"),
      QStringLiteral("SOCKS5 代理，例如 socks5://127.0.0.1:9050"), QStringLiteral("url"));
  const QCommandLineOption joinKeyOpt(
      QStringLiteral("join-key"),
      QStringLiteral("加入密钥（WLJ_…）"), QStringLiteral("key"));
  const QCommandLineOption createOpt(
      QStringLiteral("create"),
      QStringLiteral("启动后自动创建房间"));
  const QCommandLineOption joinOpt(QStringLiteral("join"),
                                   QStringLiteral("启动后自动加入房间"));
  const QCommandLineOption requireJoinKeyOpt(
      QStringLiteral("require-joinkey"),
      QStringLiteral("创建房间时要求加入密钥"));
  const QCommandLineOption shotOpt(QStringLiteral("screenshot"),
                                   QStringLiteral("截图保存路径"),
                                   QStringLiteral("path"));
  const QCommandLineOption quitOpt(
      QStringLiteral("quit-ms"),
      QStringLiteral("若干毫秒后退出（用于冒烟测试）"),
      QStringLiteral("ms"), QStringLiteral("0"));
  parser.addOption(nickOpt);
  parser.addOption(roomOpt);
  parser.addOption(passOpt);
  parser.addOption(hubOpt);
  parser.addOption(proxyOpt);
  parser.addOption(joinKeyOpt);
  parser.addOption(createOpt);
  parser.addOption(joinOpt);
  parser.addOption(requireJoinKeyOpt);
  parser.addOption(shotOpt);
  parser.addOption(quitOpt);
  parser.process(app);

  whalelink::WhaleController controller;
  if (parser.isSet(nickOpt)) controller.setNickname(parser.value(nickOpt));
  if (parser.isSet(roomOpt)) controller.setRoom(parser.value(roomOpt));
  if (parser.isSet(passOpt)) controller.setPassphrase(parser.value(passOpt));
  if (parser.isSet(hubOpt)) controller.setHubUrl(parser.value(hubOpt));
  if (parser.isSet(proxyOpt)) controller.setSocksProxy(parser.value(proxyOpt));
  if (parser.isSet(joinKeyOpt)) controller.setJoinKey(parser.value(joinKeyOpt));

  QQmlApplicationEngine engine;
  engine.rootContext()->setContextProperty(QStringLiteral("controller"),
                                           &controller);
  engine.load(QUrl(QStringLiteral("qrc:/qml/Main.qml")));
  if (engine.rootObjects().isEmpty()) return 2;

  QObject* rootObject = engine.rootObjects().first();
  QQuickWindow* window = qobject_cast<QQuickWindow*>(rootObject);

  if (parser.isSet(createOpt)) {
    const bool requireJoinKey = parser.isSet(requireJoinKeyOpt);
    QTimer::singleShot(0, &controller,
                       [&controller, requireJoinKey]() {
                         controller.createRoom(requireJoinKey);
                       });
  } else if (parser.isSet(joinOpt)) {
    QTimer::singleShot(0, &controller,
                       [&controller]() { controller.join(); });
  }

  const int quitMs =
      parser.value(quitOpt).toInt() > 0 ? parser.value(quitOpt).toInt() : 0;
  if (quitMs > 0) {
    QTimer::singleShot(quitMs, &app, &QCoreApplication::quit);
  }

  if (parser.isSet(shotOpt)) {
    const QString shotPath = parser.value(shotOpt);
    const QString imageFormat = QStringLiteral("png");
    QTimer::singleShot(1200, &app, [window, shotPath, imageFormat]() {
      if (!window) return;
      const QImage image = window->grabWindow();
      if (!image.isNull()) image.save(shotPath, imageFormat.toLatin1());
    });
    if (quitMs == 0) QTimer::singleShot(2000, &app, &QCoreApplication::quit);
  }

  return app.exec();
}
