#include "watermarkdecoder.hpp"

#include <QFile>
#include <QFileInfo>
#include <QImageReader>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QStringList>
#include <QtMath>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <vector>

namespace {

constexpr int kCols = 20;
constexpr int kRows = 21;
constexpr int kBits = kCols * kRows;
constexpr float kCellW = 16.0f;
constexpr float kCellH = 320.0f / 21.0f;
constexpr float kTile = 320.0f;
constexpr float kYBase = kCellH / 2.0f - 0.5f;

struct CanonicalProbe {
    bool ok = false;
    ChatWatermarkResult result;
    double avgPhaseScore = -1.0;
};

quint16 crc16Ccitt(const unsigned char *data, int len)
{
    quint16 crc = 0xffff;
    for (int i = 0; i < len; ++i) {
        crc ^= quint16(data[i]) << 8;
        for (int j = 0; j < 8; ++j) {
            crc = (crc & 0x8000) ? quint16((crc << 1) ^ 0x1021) : quint16(crc << 1);
        }
    }
    return crc;
}

QString formatIpv6(const unsigned char *b)
{
    int groups[8];
    for (int i = 0; i < 8; ++i)
        groups[i] = (int(b[i * 2]) << 8) | int(b[i * 2 + 1]);

    int bestStart = -1;
    int bestLen = 0;
    for (int i = 0; i < 8;) {
        if (groups[i] != 0) {
            ++i;
            continue;
        }
        int j = i;
        while (j < 8 && groups[j] == 0)
            ++j;
        if (j - i > bestLen) {
            bestLen = j - i;
            bestStart = i;
        }
        i = j;
    }
    if (bestLen < 2) {
        bestStart = -1;
        bestLen = 0;
    }

    QStringList parts;
    for (int i = 0; i < 8;) {
        if (i == bestStart) {
            parts << QStringLiteral("::");
            i += bestLen;
            continue;
        }
        parts << QString::number(groups[i], 16);
        ++i;
    }
    QString s = parts.join(QLatin1Char(':'));
    if (s.startsWith(QStringLiteral(":::")))
        s.remove(1, 1);
    if (s.endsWith(QStringLiteral(":::")))
        s.remove(s.size() - 2, 1);
    return s;
}

bool parseNetwork(const unsigned char *bytes, QString *ipOut, QString *macOut)
{
    const int kind = bytes[2];
    const unsigned char *ipb = bytes + 3;
    const unsigned char *macb = bytes + 19;
    const int flags = bytes[25];

    QString ip = QStringLiteral("?");
    if (flags & 1) {
        if (kind == 4) {
            ip = QStringLiteral("%1.%2.%3.%4")
                     .arg(int(ipb[0])).arg(int(ipb[1])).arg(int(ipb[2])).arg(int(ipb[3]));
        } else if (kind == 6) {
            ip = formatIpv6(ipb);
        }
    }
    QString mac = QStringLiteral("?");
    if (flags & 2) {
        QStringList parts;
        for (int i = 0; i < 6; ++i)
            parts << QStringLiteral("%1").arg(int(macb[i]), 2, 16, QLatin1Char('0')).toUpper();
        mac = parts.join(QLatin1Char(':'));
    }
    *ipOut = ip;
    *macOut = mac;
    return true;
}

bool tryDecodeMatrix(const float raw[kRows][kCols], ChatWatermarkResult *out)
{
    const unsigned char *rawBytes = reinterpret_cast<const unsigned char *>(raw);
    Q_UNUSED(rawBytes);

    for (int sc = 0; sc < kCols; ++sc) {
        for (int sr = 0; sr < kRows; ++sr) {
            unsigned char bytes[53];
            std::memset(bytes, 0, sizeof(bytes));
            for (int i = 0; i < kBits; ++i) {
                const int r = i / kCols;
                const int c = i % kCols;
                const int rr = (r + sr) % kRows;
                const int cc = (c + sc) % kCols;
                const bool bit = raw[rr][cc] < 0.0f;
                if (bit)
                    bytes[i >> 3] |= static_cast<unsigned char>(1u << (7 - (i & 7)));
            }
            if (bytes[0] != 0x57)
                continue;
            const int mode = bytes[1];
            if (mode == 1) {
                const int n = bytes[2];
                if (n < 1 || n > 42 || 8 * (3 + n + 2) > kBits)
                    continue;
                const quint16 want = quint16((quint16(bytes[3 + n]) << 8) | bytes[4 + n]);
                if (crc16Ccitt(bytes, 3 + n) != want)
                    continue;
                bool hex = true;
                QString sid;
                for (int i = 0; i < n; ++i) {
                    const unsigned char ch = bytes[3 + i];
                    const bool isHex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
                    if (!isHex) {
                        hex = false;
                        break;
                    }
                    sid.append(QChar(ch));
                }
                if (!hex)
                    continue;
                out->found = true;
                out->mode = QStringLiteral("session");
                out->sessionId = sid;
                out->label = sid;
                out->shiftCol = sc;
                out->shiftRow = sr;
                out->bits.resize(kBits);
                for (int i = 0; i < kBits; ++i) {
                    const int r = i / kCols;
                    const int c = i % kCols;
                    const int rr = (r + sr) % kRows;
                    const int cc = (c + sc) % kCols;
                    out->bits[i] = (raw[rr][cc] < 0.0f) ? 1 : 0;
                }
                return true;
            }
            if (mode == 2) {
                if (8 * 28 > kBits)
                    continue;
                const quint16 want = quint16((quint16(bytes[26]) << 8) | bytes[27]);
                if (crc16Ccitt(bytes, 26) != want)
                    continue;
                QString ip, mac;
                parseNetwork(bytes, &ip, &mac);
                out->found = true;
                out->mode = QStringLiteral("network");
                out->ip = ip;
                out->mac = mac;
                out->label = ip + QStringLiteral("|") + mac;
                out->shiftCol = sc;
                out->shiftRow = sr;
                out->bits.resize(kBits);
                for (int i = 0; i < kBits; ++i) {
                    const int r = i / kCols;
                    const int c = i % kCols;
                    const int rr = (r + sr) % kRows;
                    const int cc = (c + sc) % kCols;
                    out->bits[i] = (raw[rr][cc] < 0.0f) ? 1 : 0;
                }
                return true;
            }
        }
    }
    return false;
}

void gaussianBlur(const std::vector<float> &src, int w, int h, float sigma, std::vector<float> &out)
{
    const int r = std::max(1, int(sigma * 3.0f + 0.5f));
    std::vector<float> kernel(size_t(2 * r + 1));
    float sum = 0.0f;
    for (int i = -r; i <= r; ++i) {
        const float v = std::exp(-(float(i) * float(i)) / (2.0f * sigma * sigma));
        kernel[size_t(i + r)] = v;
        sum += v;
    }
    for (float &v : kernel)
        v /= sum;

    std::vector<float> tmp(size_t(w) * size_t(h));
    for (int y = 0; y < h; ++y) {
        const float *row = src.data() + size_t(y) * size_t(w);
        float *dst = tmp.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            float acc = 0.0f;
            for (int k = -r; k <= r; ++k) {
                int xx = x + k;
                if (xx < 0) xx = 0;
                if (xx >= w) xx = w - 1;
                acc += row[xx] * kernel[size_t(k + r)];
            }
            dst[x] = acc;
        }
    }

    out.assign(size_t(w) * size_t(h), 0.0f);
    for (int y = 0; y < h; ++y) {
        float *dst = out.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            float acc = 0.0f;
            for (int k = -r; k <= r; ++k) {
                int yy = y + k;
                if (yy < 0) yy = 0;
                if (yy >= h) yy = h - 1;
                acc += tmp[size_t(yy) * size_t(w) + size_t(x)] * kernel[size_t(k + r)];
            }
            dst[x] = acc;
        }
    }
}

float phaseScore(const std::vector<float> &maxMap, int w, int h, float px, float py, int *countOut)
{
    int count = 0;
    double score = 0.0;
    for (float x = px + 5.0f; x < float(w); x += kCellW) {
        const float xr = x + 8.0f;
        int xiL = int(std::lround(x));
        int xiR = int(std::lround(xr));
        xiL = std::max(0, std::min(w - 1, xiL));
        xiR = std::max(0, std::min(w - 1, xiR));
        for (float y = py + kYBase; y < float(h); y += kCellH) {
            int yi = int(std::lround(y));
            yi = std::max(0, std::min(h - 1, yi));
            const float l = maxMap[size_t(yi) * size_t(w) + size_t(xiL)];
            const float r = maxMap[size_t(yi) * size_t(w) + size_t(xiR)];
            const float m = std::max(l, r);
            score += std::min(m, 38.0f);
            ++count;
        }
    }
    if (countOut)
        *countOut = count;
    return float(score);
}

CanonicalProbe decodeCanonical(const QImage &canonical, double scale)
{
    CanonicalProbe probe;
    probe.result.scale = scale;
    probe.result.canonicalWidth = canonical.width();
    probe.result.canonicalHeight = canonical.height();
    if (canonical.isNull() || canonical.width() < 32 || canonical.height() < 32)
        return probe;

    const QImage rgb = canonical.convertToFormat(QImage::Format_RGB32);
    const int w = rgb.width();
    const int h = rgb.height();
    const size_t n = size_t(w) * size_t(h);
    std::vector<float> gray(n);
    for (int y = 0; y < h; ++y) {
        const QRgb *line = reinterpret_cast<const QRgb *>(rgb.constScanLine(y));
        float *dst = gray.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            const QRgb p = line[x];
            dst[x] = 0.299f * float(qRed(p)) + 0.587f * float(qGreen(p)) + 0.114f * float(qBlue(p));
        }
    }

    std::vector<float> blurred(n);
    gaussianBlur(gray, w, h, 3.2f, blurred);
    std::vector<float> high(n);
    for (size_t i = 0; i < n; ++i)
        high[i] = gray[i] - blurred[i];

    // 2x2 box average (matching the prototype's sliding box_mean(resp, 2)).
    std::vector<float> dm(n);
    for (int y = 0; y < h; ++y) {
        const int y2 = std::min(h - 1, y + 1);
        const float *r0 = high.data() + size_t(y) * size_t(w);
        const float *r1 = high.data() + size_t(y2) * size_t(w);
        float *dst = dm.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            const int x2 = std::min(w - 1, x + 1);
            dst[x] = (r0[x] + r0[x2] + r1[x] + r1[x2]) * 0.25f;
        }
    }

    std::vector<float> masked(n, 0.0f);
    for (size_t i = 0; i < n; ++i) {
        const float v = dm[i];
        if (v >= 4.5f && v <= 58.0f)
            masked[i] = v;
    }

    // Separable 3x7 maximum filter with zero padding, matching prototype.
    std::vector<float> hmax(n, 0.0f);
    for (int y = 0; y < h; ++y) {
        const float *src = masked.data() + size_t(y) * size_t(w);
        float *dst = hmax.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            float m = 0.0f;
            for (int k = -1; k <= 1; ++k) {
                const int xx = x + k;
                if (xx >= 0 && xx < w)
                    m = std::max(m, src[xx]);
            }
            dst[x] = m;
        }
    }
    std::vector<float> maxMap(n, 0.0f);
    for (int y = 0; y < h; ++y) {
        float *dst = maxMap.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            float m = 0.0f;
            for (int k = -3; k <= 3; ++k) {
                const int yy = y + k;
                if (yy >= 0 && yy < h)
                    m = std::max(m, hmax[size_t(yy) * size_t(w) + size_t(x)]);
            }
            dst[x] = m;
        }
    }

    float bestScore = -1.0f;
    int bestCount = 0;
    float bestPx = 0.0f;
    float bestPy = 0.0f;
    constexpr float step = 0.5f;
    for (float py = 0.0f; py < kCellH - 1e-4f; py += step) {
        for (float px = 0.0f; px < kCellW - 1e-4f; px += step) {
            int cnt = 0;
            const float s = phaseScore(maxMap, w, h, px, py, &cnt);
            if (s > bestScore) {
                bestScore = s;
                bestPx = px;
                bestPy = py;
                bestCount = cnt;
            }
        }
    }
    if (bestScore < 0.0f || bestCount <= 0)
        return probe;
    probe.avgPhaseScore = double(bestScore) / double(bestCount);

    float raw[kRows][kCols];
    int counts[kRows][kCols];
    std::memset(raw, 0, sizeof(raw));
    std::memset(counts, 0, sizeof(counts));

    int ci = 0;
    for (float x = bestPx + 5.0f; x < float(w); x += kCellW, ++ci) {
        const float xr = x + 8.0f;
        int xiL = int(std::lround(x));
        int xiR = int(std::lround(xr));
        xiL = std::max(0, std::min(w - 1, xiL));
        xiR = std::max(0, std::min(w - 1, xiR));
        int ri = 0;
        for (float y = bestPy + kYBase; y < float(h); y += kCellH, ++ri) {
            int yi = int(std::lround(y));
            yi = std::max(0, std::min(h - 1, yi));
            const float l = maxMap[size_t(yi) * size_t(w) + size_t(xiL)];
            const float r = maxMap[size_t(yi) * size_t(w) + size_t(xiR)];
            raw[ri % kRows][ci % kCols] += l - r;
            counts[ri % kRows][ci % kCols] += 1;
        }
    }

    ChatWatermarkResult decoded;
    if (!tryDecodeMatrix(raw, &decoded))
        return probe;

    double absSum = 0.0;
    long long samples = 0;
    for (int r = 0; r < kRows; ++r) {
        for (int c = 0; c < kCols; ++c) {
            absSum += std::fabs(double(raw[r][c]));
            samples += counts[r][c];
        }
    }
    decoded.avgMargin = samples > 0 ? absSum / double(samples) : 0.0;
    decoded.confidence = std::max(0.0, std::min(100.0, decoded.avgMargin * 4.0));
    decoded.phaseScore = probe.avgPhaseScore;
    decoded.scale = scale;
    decoded.canonicalWidth = w;
    decoded.canonicalHeight = h;
    decoded.tileX = std::fmod(double(bestPx) + double(decoded.shiftCol) * 16.0, double(kTile));
    decoded.tileY = std::fmod(double(bestPy) + double(decoded.shiftRow) * double(kCellH), double(kTile));
    if (decoded.tileX < 0.0)
        decoded.tileX += double(kTile);
    if (decoded.tileY < 0.0)
        decoded.tileY += double(kTile);

    probe.ok = true;
    probe.result = decoded;
    return probe;
}

struct LagPeak {
    int lag = 0;
    double correlation = 0.0;
};

QVector<LagPeak> correlationPeaks(const std::vector<float> &mask, int rows, int cols, bool vertical)
{
    QVector<LagPeak> peaks;
    if (rows < 8 || cols < 8)
        return peaks;
    const int minLag = 136;
    const int maxLag = std::min(1120, (vertical ? rows : cols) - 40);
    if (maxLag < minLag)
        return peaks;

    double sumMask = 0.0;
    for (float v : mask)
        sumMask += v;
    const double mean = sumMask / double(mask.size());
    const double variance = mean * (1.0 - mean);
    if (variance < 1e-6)
        return peaks;

    QVector<double> corr(maxLag + 1, 0.0);
    for (int d = minLag; d <= maxLag; d += 2) {
        double sum = 0.0;
        if (vertical) {
            for (int y = 0; y + d < rows; ++y) {
                const float *a = mask.data() + size_t(y) * size_t(cols);
                const float *b = mask.data() + size_t(y + d) * size_t(cols);
                for (int x = 0; x < cols; ++x)
                    sum += a[x] * b[x];
            }
            const double c = sum / double((rows - d) * cols);
            corr[d] = (c - mean * mean) / variance;
        } else {
            for (int y = 0; y < rows; ++y) {
                const float *row = mask.data() + size_t(y) * size_t(cols);
                for (int x = 0; x + d < cols; ++x)
                    sum += row[x] * row[x + d];
            }
            const double c = sum / double(rows * (cols - d));
            corr[d] = (c - mean * mean) / variance;
        }
    }

    QVector<int> order;
    order.reserve(maxLag);
    for (int d = minLag; d <= maxLag; d += 2)
        order.append(d);
    std::sort(order.begin(), order.end(), [&](int a, int b) { return corr[a] > corr[b]; });
    for (int d : order) {
        if (corr[d] < 0.04)
            break;
        bool near = false;
        for (const LagPeak &p : peaks) {
            if (std::abs(p.lag - d) < 22) {
                near = true;
                break;
            }
        }
        if (!near)
            peaks.append({d, corr[d]});
        if (peaks.size() >= 6)
            break;
    }
    return peaks;
}

// The chat background is a 320x320 tile repeated in both directions.  A scaled
// screenshot keeps that periodicity (only the period becomes 320 * scale), so
// autocorrelation gives a reliable initial scale even after arbitrary resizing.
QVector<double> estimateAutocorrelationScales(const QImage &rgb)
{
    QVector<double> scales;
    const int w = rgb.width();
    const int h = rgb.height();
    if (w < 220 || h < 220)
        return scales;

    const size_t n = size_t(w) * size_t(h);
    std::vector<float> gray(n);
    for (int y = 0; y < h; ++y) {
        const QRgb *line = reinterpret_cast<const QRgb *>(rgb.constScanLine(y));
        float *dst = gray.data() + size_t(y) * size_t(w);
        for (int x = 0; x < w; ++x) {
            const QRgb p = line[x];
            dst[x] = 0.299f * float(qRed(p)) + 0.587f * float(qGreen(p)) + 0.114f * float(qBlue(p));
        }
    }
    std::vector<float> blurred(n);
    gaussianBlur(gray, w, h, 3.2f, blurred);
    std::vector<float> high(n);
    for (size_t i = 0; i < n; ++i)
        high[i] = gray[i] - blurred[i];

    // 2x2 box average and the same brightness band used by the decoder.
    const int step = 3;
    const int subRows = (h + step - 1) / step;
    const int subCols = (w + step - 1) / step;
    std::vector<float> horizontal(size_t(subRows) * size_t(w), 0.0f);
    std::vector<float> vertical(size_t(h) * size_t(subCols), 0.0f);
    for (int y = 0; y + 1 < h; ++y) {
        const float *r0 = high.data() + size_t(y) * size_t(w);
        const float *r1 = high.data() + size_t(y + 1) * size_t(w);
        for (int x = 0; x + 1 < w; ++x) {
            const float v = (r0[x] + r0[x + 1] + r1[x] + r1[x + 1]) * 0.25f;
            if (v < 4.5f || v > 58.0f)
                continue;
            if (y % step == 0)
                horizontal[size_t(y / step) * size_t(w) + size_t(x)] = 1.0f;
            if (x % step == 0)
                vertical[size_t(y) * size_t(subCols) + size_t(x / step)] = 1.0f;
        }
    }

    const QVector<LagPeak> xPeaks = correlationPeaks(horizontal, subRows, w, false);
    const QVector<LagPeak> yPeaks = correlationPeaks(vertical, h, subCols, true);
    if (xPeaks.isEmpty() && yPeaks.isEmpty())
        return scales;

    struct Candidate {
        double scale = 0.0;
        double weight = 0.0;
    };
    QVector<Candidate> candidates;

    auto confirmedByOther = [](const QVector<LagPeak> &other, double period) {
        for (const LagPeak &q : other) {
            if (std::fabs(double(q.lag) - period) <= 3.5
                || std::fabs(double(q.lag) - period * 2.0) <= 6.0
                || std::fabs(double(q.lag) - period * 0.5) <= 3.0)
                return true;
        }
        return false;
    };
    auto addAxis = [&](const QVector<LagPeak> &peaks, const QVector<LagPeak> &other) {
        for (const LagPeak &p : peaks) {
            for (int div = 1; div <= 3; ++div) {
                const double period = double(p.lag) / double(div);
                if (period < 136.0 || period > 1140.0)
                    continue;
                double weight = p.correlation * (div == 1 ? 1.0 : (div == 2 ? 0.95 : 0.88));
                if (confirmedByOther(other, period))
                    weight *= 1.35;
                candidates.append({period / 320.0, weight});
            }
        }
    };
    addAxis(xPeaks, yPeaks);
    addAxis(yPeaks, xPeaks);
    std::sort(candidates.begin(), candidates.end(), [](const Candidate &a, const Candidate &b) {
        return a.weight > b.weight;
    });

    for (const Candidate &c : candidates) {
        bool duplicate = false;
        for (double s : scales) {
            if (std::fabs(s - c.scale) < std::max(s, c.scale) * 0.008) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate)
            scales.append(c.scale);
        if (scales.size() >= 10)
            break;
    }
    return scales;
}

QImage scaleToCanonical(const QImage &rgb, double scale)
{
    if (std::fabs(scale - 1.0) < 0.0005)
        return rgb;
    const int tw = std::max(1, int(std::lround(double(rgb.width()) / scale)));
    const int th = std::max(1, int(std::lround(double(rgb.height()) / scale)));
    return rgb.scaled(tw, th, Qt::IgnoreAspectRatio, Qt::SmoothTransformation);
}

bool parseFileMeta(const QByteArray &payloadIn, QJsonObject *out)
{
    const QByteArray payload = payloadIn.trimmed();
    if (payload.isEmpty())
        return false;
    QJsonParseError err;
    const QJsonDocument doc = QJsonDocument::fromJson(payload, &err);
    if (err.error != QJsonParseError::NoError || !doc.isObject())
        return false;
    const QJsonObject obj = doc.object();
    if (obj.value(QStringLiteral("v")).toInt(-1) != 1)
        return false;
    if (!obj.value(QStringLiteral("ip")).isString() || !obj.value(QStringLiteral("mac")).isString())
        return false;
    *out = obj;
    return true;
}

quint32 readBe32(const QByteArray &data, int pos)
{
    return (quint32(quint8(data[pos])) << 24) | (quint32(quint8(data[pos + 1])) << 16)
           | (quint32(quint8(data[pos + 2])) << 8) | quint32(quint8(data[pos + 3]));
}

quint16 readBe16(const QByteArray &data, int pos)
{
    return quint16((quint16(quint8(data[pos])) << 8) | quint8(data[pos + 1]));
}

bool extractPngText(const QByteArray &raw, QJsonObject *meta)
{
    if (!raw.startsWith(QByteArray("\x89PNG\r\n\x1a\n", 8)))
        return false;
    int pos = 8;
    bool found = false;
    while (pos + 12 <= raw.size()) {
        const quint32 len = readBe32(raw, pos);
        if (len > quint32(raw.size() - pos - 12))
            break;
        const QByteArray type = raw.mid(pos + 4, 4);
        const QByteArray data = raw.mid(pos + 8, int(len));
        if (type == "tEXt") {
            const int zero = data.indexOf('\0');
            if (zero > 0 && data.left(zero) == "WhaleLink") {
                QJsonObject obj;
                if (parseFileMeta(data.mid(zero + 1), &obj)) {
                    *meta = obj;
                    found = true;
                }
            }
        }
        pos += 12 + int(len);
        if (type == "IEND")
            break;
    }
    return found;
}

bool extractJpegCom(const QByteArray &raw, QJsonObject *meta)
{
    if (raw.size() < 4 || quint8(raw[0]) != 0xff || quint8(raw[1]) != 0xd8)
        return false;
    const QByteArray prefix("WhaleLink-Watermark: ");
    int pos = 2;
    bool found = false;
    while (pos + 4 <= raw.size()) {
        if (quint8(raw[pos]) != 0xff) {
            ++pos;
            continue;
        }
        while (pos < raw.size() && quint8(raw[pos]) == 0xff)
            ++pos;
        if (pos >= raw.size())
            break;
        const int marker = quint8(raw[pos++]);
        if (marker == 0xd9 || marker == 0xda)
            break; // end of image / start of scan: stop before entropy data
        if (marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker == 0x00)
            continue;
        if (pos + 2 > raw.size())
            break;
        const int len = int(readBe16(raw, pos));
        if (len < 2 || pos + len > raw.size())
            break;
        if (marker == 0xfe) {
            const QByteArray data = raw.mid(pos + 2, len - 2);
            if (data.startsWith(prefix)) {
                QJsonObject obj;
                if (parseFileMeta(data.mid(prefix.size()), &obj)) {
                    *meta = obj;
                    found = true;
                }
            }
        }
        pos += len;
    }
    return found;
}

bool extractZipComment(const QByteArray &raw, QJsonObject *meta)
{
    if (raw.size() < 22 || !raw.startsWith("PK"))
        return false;
    const QByteArray marker("WhaleLink-Watermark: ");
    const int minPos = std::max(0, raw.size() - 65557);
    for (int pos = raw.size() - 22; pos >= minPos; --pos) {
        if (quint8(raw[pos]) != 0x50 || quint8(raw[pos + 1]) != 0x4b
            || quint8(raw[pos + 2]) != 0x05 || quint8(raw[pos + 3]) != 0x06)
            continue;
        const int len = int(quint8(raw[pos + 20])) | (int(quint8(raw[pos + 21])) << 8);
        if (pos + 22 + len > raw.size())
            continue;
        const QByteArray comment = raw.mid(pos + 22, len);
        const QList<QByteArray> lines = comment.split('\n');
        for (int i = lines.size() - 1; i >= 0; --i) {
            const QByteArray line = lines.at(i).endsWith('\r') ? lines.at(i).chopped(1) : lines.at(i);
            if (!line.startsWith(marker))
                continue;
            QJsonObject obj;
            if (parseFileMeta(line.mid(marker.size()), &obj)) {
                *meta = obj;
                return true;
            }
        }
        break;
    }
    return false;
}

bool extractPdfComment(const QByteArray &raw, QJsonObject *meta)
{
    if (!raw.startsWith("%PDF-"))
        return false;
    const QByteArray marker("% WhaleLink-Watermark: ");
    const int start = raw.lastIndexOf(marker);
    if (start < 0)
        return false;
    int end = raw.indexOf('\n', start + marker.size());
    if (end < 0)
        end = raw.size();
    QByteArray payload = raw.mid(start + marker.size(), end - start - marker.size());
    if (payload.endsWith('\r'))
        payload.chop(1);
    QJsonObject obj;
    if (!parseFileMeta(payload, &obj))
        return false;
    *meta = obj;
    return true;
}

bool extractTrailer(const QByteArray &raw, QJsonObject *meta)
{
    const QByteArray begin("-----WHALELINK-WATERMARK-----");
    const QByteArray end("-----END-WHALELINK-WATERMARK-----");
    const int bi = raw.lastIndexOf(begin);
    if (bi < 0)
        return false;
    const int payloadStart = bi + begin.size();
    const int ei = raw.indexOf(end, payloadStart);
    if (ei < payloadStart)
        return false;
    QJsonObject obj;
    if (!parseFileMeta(raw.mid(payloadStart, ei - payloadStart), &obj))
        return false;
    *meta = obj;
    return true;
}

} // namespace

ChatWatermarkResult WatermarkDecoder::decodeChat(const QImage &image)
{
    ChatWatermarkResult best;
    if (image.isNull() || image.width() < 32 || image.height() < 32) {
        best.error = QStringLiteral("图片为空或尺寸过小");
        return best;
    }

    const QImage rgb = image.convertToFormat(QImage::Format_RGB32);
    const QVector<double> commonScales = {
        1.0, 1.25, 1.5, 2.0, 1.75, 1.1, 0.9, 1.2, 1.33, 1.4,
        1.6, 1.8, 0.8, 0.75, 1.35, 1.45, 1.55, 1.65, 1.7, 1.85,
        1.9, 1.95, 0.7, 0.67, 0.6
    };

    struct ScoredScale { double scale; double score; };
    QVector<ScoredScale> scored;
    QVector<double> tried;
    const QByteArray debugPath = qgetenv("WHALELINK_SCANNER_DEBUG");

    auto tryScale = [&](double scale) -> bool {
        if (scale < 0.25 || scale > 4.0)
            return false;
        const int cw = int(std::lround(double(rgb.width()) / scale));
        const int ch = int(std::lround(double(rgb.height()) / scale));
        if (cw < 120 || ch < 80)
            return false;
        for (double t : tried) {
            if (std::fabs(t - scale) < std::max(t, scale) * 0.0008)
                return false;
        }
        tried.append(scale);
        const QImage canon = scaleToCanonical(rgb, scale);
        const CanonicalProbe probe = decodeCanonical(canon, scale);
        if (!debugPath.isEmpty()) {
            QFile df(QString::fromLocal8Bit(debugPath));
            if (df.open(QIODevice::WriteOnly | QIODevice::Append)) {
                df.write(QByteArray::number(scale, 'f', 4) + " "
                         + QByteArray::number(probe.avgPhaseScore, 'f', 3) + " "
                         + (probe.ok ? "OK" : "-") + "\n");
            }
        }
        if (probe.avgPhaseScore >= 0.0)
            scored.append({scale, probe.avgPhaseScore});
        if (probe.ok) {
            best = probe.result;
            return true;
        }
        return false;
    };

    // First use the tile period measured from the image itself.  This handles
    // arbitrary screenshot resizes and messaging-app recompression scales.
    const QVector<double> autoScales = estimateAutocorrelationScales(rgb);
    for (double s : autoScales) {
        if (tryScale(s))
            return best;
    }
    // Integer pixel periods give a small scale error; nudge the best guesses
    // in 0.2% steps when the direct periods did not pass CRC.
    int refinedAuto = 0;
    for (double s : autoScales) {
        if (refinedAuto >= 3)
            break;
        ++refinedAuto;
        const double deltas[] = {-0.006, -0.004, -0.002, 0.002, 0.004, 0.006};
        for (double d : deltas) {
            if (tryScale(s * (1.0 + d)))
                return best;
        }
    }

    for (double s : commonScales) {
        if (tryScale(s))
            return best;
    }

    // Fallback for tiny images without a full repeated tile: refine around the
    // two strongest coarse scales in 1% steps.
    std::sort(scored.begin(), scored.end(), [](const ScoredScale &a, const ScoredScale &b) {
        return a.score > b.score;
    });
    QVector<double> refineBases;
    for (const ScoredScale &s : scored) {
        if (s.score < 5.5 || refineBases.size() >= 2)
            break;
        refineBases.append(s.scale);
    }
    for (double base : refineBases) {
        for (int k = -5; k <= 5; ++k) {
            if (k == 0)
                continue;
            if (tryScale(base + double(k) * 0.01))
                return best;
        }
    }
    return best;
}

FileWatermarkResult WatermarkDecoder::extractFileWatermark(const QByteArray &raw)
{
    FileWatermarkResult result;
    if (raw.isEmpty())
        return result;
    QJsonObject meta;
    if (extractPngText(raw, &meta))
        result.format = QStringLiteral("PNG tEXt");
    else if (extractJpegCom(raw, &meta))
        result.format = QStringLiteral("JPEG COM");
    else if (extractZipComment(raw, &meta))
        result.format = QStringLiteral("ZIP 注释");
    else if (extractPdfComment(raw, &meta))
        result.format = QStringLiteral("PDF 注释");
    else if (extractTrailer(raw, &meta))
        result.format = QStringLiteral("trailer");
    else
        return result;

    result.found = true;
    result.meta = meta;
    result.ip = meta.value(QStringLiteral("ip")).toString();
    result.mac = meta.value(QStringLiteral("mac")).toString();
    result.fileId = meta.value(QStringLiteral("fileId")).toString();
    result.receivedAt = meta.value(QStringLiteral("receivedAt")).toString();
    return result;
}

ScanResult WatermarkDecoder::scanImage(const QImage &image, const QByteArray &rawBytes)
{
    ScanResult out;
    out.imageWidth = image.width();
    out.imageHeight = image.height();
    if (image.isNull()) {
        out.imageError = QStringLiteral("无法读取图片");
    } else {
        out.chat = decodeChat(image);
    }
    if (!rawBytes.isEmpty())
        out.file = extractFileWatermark(rawBytes);
    return out;
}

ScanResult WatermarkDecoder::scanFile(const QString &path)
{
    ScanResult out;
    QFile f(path);
    QByteArray raw;
    if (f.open(QIODevice::ReadOnly)) {
        const qint64 maxBytes = 128LL * 1024 * 1024;
        if (f.size() <= maxBytes)
            raw = f.readAll();
        f.close();
    }

    QImageReader reader(path);
    reader.setAutoTransform(true);
    const QImage image = reader.read();
    if (image.isNull()) {
        out.imageError = reader.errorString().isEmpty() ? QStringLiteral("无法读取图片") : reader.errorString();
    } else {
        out = scanImage(image, raw);
    }
    if (!raw.isEmpty())
        out.file = extractFileWatermark(raw);
    return out;
}
