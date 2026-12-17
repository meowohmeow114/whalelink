// Shared ES5 Canvas2D tile for Qt Quick and Web. No network or storage.
// A 320x320 tile contains static stars, contour lines, paper fibres and
// 20x21 orientation dots. Dots encode packed identifiers and a CRC16;
// their irregular density and the decorative layers keep them unobtrusive.
function patternCrc16(bytes) {
    var crc = 65535, i, j;
    for (i = 0; i < bytes.length; ++i) {
        crc ^= bytes[i] << 8;
        for (j = 0; j < 8; ++j) crc = ((crc << 1) ^ ((crc & 32768) ? 0x1021 : 0)) & 65535;
    }
    return crc;
}
function patternIpv4Bytes(text) {
    var parts = text.split('.'), out = [], i;
    if (parts.length !== 4) return null;
    for (i = 0; i < 4; ++i) {
        if (!/^\d{1,3}$/.test(parts[i])) return null;
        var n = Number(parts[i]);
        if (n > 255) return null;
        out.push(n);
    }
    return out;
}
function patternIpv6Bytes(text) {
    if (text.indexOf('.') >= 0 || text.indexOf('%') >= 0 || !/^[0-9a-fA-F:]+$/.test(text)) return null;
    var halves = text.split('::');
    if (halves.length > 2) return null;
    var left = halves[0] ? halves[0].split(':') : [];
    var right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    var missing = 8 - left.length - right.length;
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
    var groups = left.slice();
    if (halves.length === 2) for (var z = 0; z < missing; ++z) groups.push('0');
    groups = groups.concat(right);
    var out = [];
    for (var i = 0; i < groups.length; ++i) {
        if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
        var n = parseInt(groups[i], 16);
        out.push((n >> 8) & 255, n & 255);
    }
    return out.length === 16 ? out : null;
}
function patternNetworkBytes(label) {
    var sep = label.indexOf('|'), ipText = label.slice(0, sep), macText = label.slice(sep + 1);
    var ip = null, kind = 0, hasIp = false;
    if (/\|/.test(macText)) throw Error('Invalid watermark label');
    ip = patternIpv4Bytes(ipText);
    if (ip) { kind = 4; hasIp = true; }
    else {
        ip = patternIpv6Bytes(ipText);
        if (ip) { kind = 6; hasIp = true; }
    }
    if (!hasIp) ip = [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0];
    var mac = [], hasMac = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(macText);
    if (hasMac) {
        var m = macText.split(':');
        for (var i = 0; i < 6; ++i) mac.push(parseInt(m[i], 16));
    } else mac = [0,0,0,0,0,0];
    // magic, mode, kind, 16-byte IP field, 6-byte MAC, flags, CRC16
    var bytes = [0x57, 0x02, kind];
    for (var p = 0; p < 16; ++p) bytes.push(ip[p] || 0);
    bytes = bytes.concat(mac, [(hasIp ? 1 : 0) | (hasMac ? 2 : 0) | (kind === 6 ? 4 : 0)]);
    var crc = patternCrc16(bytes);
    bytes.push(crc >> 8, crc & 255);
    return bytes;
}
function patternBits(mode, label) {
    if (typeof label !== 'string' || !label.length) throw Error('Invalid watermark label');
    var bytes;
    if (mode === 'network') {
        if (label.length > 80) throw Error('Invalid watermark label');
        bytes = patternNetworkBytes(label);
    } else if (mode === 'session') {
        if (label.length > 42 || !/^[0-9a-fA-F]+$/.test(label)) throw Error('Invalid watermark label');
        bytes = [0x57, 0x01, label.length];
        for (var i = 0; i < label.length; ++i) bytes.push(label.charCodeAt(i));
        var crc = patternCrc16(bytes);
        bytes.push(crc >> 8, crc & 255);
    } else throw Error('Invalid watermark mode');
    return bytes;
}
function drawChatPattern(ctx, mode, label, light) {
    if (mode !== 'network' && mode !== 'session') return;
    var bytes = patternBits(mode, label), seed = 17, i, j, x, y;
    for (i = 0; i < bytes.length; ++i) seed = (seed * 131 + bytes[i]) >>> 0;
    function rand() { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 4294967296; }
    ctx.save();
    ctx.fillStyle = ctx.strokeStyle = light ? '#10345b' : '#99d6ff';
    // 1. Star field: sparse luminous flecks.
    for (i = 0; i < 230; ++i) {
        x = Math.floor(rand()*320); y = Math.floor(rand()*320);
        ctx.globalAlpha = 0.045 + rand()*0.11;
        ctx.fillRect(x, y, rand() > 0.88 ? 2 : 1, rand() > 0.92 ? 2 : 1);
    }
    // 2. Deep-sea contour lines.
    var phase = rand()*6.2831853;
    ctx.lineWidth = 1;
    for (j = -1; j <= 10; ++j) {
        ctx.globalAlpha = j % 3 ? 0.04 : 0.064;
        ctx.beginPath();
        for (x = 0; x <= 320; x += 4) {
            var a = x * Math.PI / 160;
            y = j*32 + 14*Math.sin(a+phase+j*Math.PI/5) + 6*Math.sin(2*a-phase);
            if (x) ctx.lineTo(x,y); else ctx.moveTo(x,y);
        }
        ctx.stroke();
    }
    // 3. Frosted-paper fibres: short faint strokes, not moving noise.
    for (i = 0; i < 480; ++i) {
        x = rand()*320; y = rand()*320;
        var len = 1 + Math.floor(rand()*4), slant = rand()*2 - 1;
        ctx.globalAlpha = 0.025 + rand()*0.035;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + len, y + slant); ctx.stroke();
    }
    // 4. Orientation dots. 20 x 21 cells, row-major MSB first;
    // left/right of the cell gives 0/1, uncoded trailing dots use PRNG.
    for (i = 0; i < 420; ++i) {
        var bit = i < bytes.length*8 ? (bytes[i >> 3] >> (7-i%8)) & 1 : rand() > 0.5;
        x = (i%20)*16 + (bit ? 12 : 4) + Math.floor(rand()*2);
        y = Math.floor((Math.floor(i/20)+0.5)*320/21) + Math.floor(rand()*5)-2;
        ctx.globalAlpha = 0.13 + rand()*0.11;
        ctx.fillRect(x, y, 2, 2);
    }
    ctx.restore();
}
