/* ================================================================
   ConvCodecs — pure, DOM-free format helpers for the Converter.
   - encodeFlac: a from-scratch FLAC encoder (fixed predictors +
     Rice-coded residuals, 16-bit). Lossless, supports Vorbis
     comments (title/artist) and a PICTURE block (album cover).
   - buildId3v2: an ID3v2.3 tag (TIT2/TPE1/APIC) to prepend to MP3.
   - oggInjectComment: rewrites an Ogg Vorbis stream's comment
     packet (title/artist/cover as METADATA_BLOCK_PICTURE) by
     re-paginating the stream; audio packets are passed through
     byte-for-byte, so the sound is untouched.
   - parseOggTags: reads title/artist/cover out of an Ogg stream
     (Vorbis comments or OpusTags).
   Everything runs locally; nothing here touches the network.
   ================================================================ */
var ConvCodecs = (function () {
  "use strict";

  /* ---------- small byte helpers ---------- */
  function u32beAt(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function u32leAt(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
  function w32be(out, v) { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); }
  function w32le(out, v) { out.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); }
  function latin1Bytes(s) { var a = []; for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 255); return a; }
  function utf8Encode(s) {
    if (typeof TextEncoder !== "undefined") return new Uint8Array(new TextEncoder().encode(s));
    var esc = unescape(encodeURIComponent(s)), a = new Uint8Array(esc.length);
    for (var i = 0; i < esc.length; i++) a[i] = esc.charCodeAt(i);
    return a;
  }
  function utf8Decode(bytes) {
    try { return new TextDecoder("utf-8").decode(bytes); } catch (e) { return ""; }
  }
  function concatParts(parts) {
    var total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }
  function sniffImageMime(data, fallback) {
    if (data && data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
    if (data && data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
    if (data && data.length >= 4 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return "image/gif";
    return fallback || "image/jpeg";
  }

  /* ---------- base64 (chunked; safe for large cover art) ---------- */
  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64REV = {};
  for (var bi = 0; bi < B64.length; bi++) B64REV[B64[bi]] = bi;
  function b64Encode(bytes) {
    var out = "", i;
    for (i = 0; i + 3 <= bytes.length; i += 3) {
      var v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += B64[(v >> 18) & 63] + B64[(v >> 12) & 63] + B64[(v >> 6) & 63] + B64[v & 63];
    }
    var rem = bytes.length - i;
    if (rem === 1) {
      var v1 = bytes[i] << 16;
      out += B64[(v1 >> 18) & 63] + B64[(v1 >> 12) & 63] + "==";
    } else if (rem === 2) {
      var v2 = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += B64[(v2 >> 18) & 63] + B64[(v2 >> 12) & 63] + B64[(v2 >> 6) & 63] + "=";
    }
    return out;
  }
  function b64Decode(str) {
    var clean = String(str).replace(/[^A-Za-z0-9+/=]/g, "");
    var out = [], acc = 0, nbits = 0;
    for (var i = 0; i < clean.length; i++) {
      var c = clean[i];
      if (c === "=") break;
      var v = B64REV[c];
      if (v === undefined) continue;
      acc = (acc << 6) | v; nbits += 6;
      if (nbits >= 8) { nbits -= 8; out.push((acc >> nbits) & 255); }
    }
    return new Uint8Array(out);
  }

  /* ---------- CRCs ---------- */
  var CRC8T = (function () {
    var t = [];
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 255 : (c << 1) & 255; t.push(c); }
    return t;
  })();
  function crc8(bytes) { var c = 0; for (var i = 0; i < bytes.length; i++) c = CRC8T[(c ^ bytes[i]) & 255]; return c; }
  var CRC16T = (function () {
    var t = [];
    for (var n = 0; n < 256; n++) { var c = n << 8; for (var k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff; t.push(c); }
    return t;
  })();
  function crc16(bytes) { var c = 0; for (var i = 0; i < bytes.length; i++) c = ((c << 8) ^ CRC16T[((c >> 8) ^ bytes[i]) & 255]) & 0xffff; return c; }
  var OGGCRCT = (function () {
    var t = [];
    for (var n = 0; n < 256; n++) { var c = (n << 24) >>> 0; for (var k = 0; k < 8; k++) c = (c & 0x80000000) ? (((c << 1) ^ 0x04c11db7) >>> 0) : ((c << 1) >>> 0); t.push(c >>> 0); }
    return t;
  })();
  function oggCrc(bytes) {
    var c = 0;
    for (var i = 0; i < bytes.length; i++) c = (((c << 8) >>> 0) ^ OGGCRCT[(((c >>> 24) ^ bytes[i]) & 255)]) >>> 0;
    return c >>> 0;
  }

  /* ---------- bit writer (MSB first) ---------- */
  function BitWriter() { this.buf = []; this.acc = 0; this.accBits = 0; }
  BitWriter.prototype.write = function (val, bits) {
    for (var i = bits - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((val >>> i) & 1);
      this.accBits++;
      if (this.accBits === 8) { this.buf.push(this.acc & 255); this.acc = 0; this.accBits = 0; }
    }
  };
  BitWriter.prototype.writeUnary = function (q) {
    while (q >= 16) { this.write(0, 16); q -= 16; }
    if (q > 0) this.write(0, q);
    this.write(1, 1);
  };
  BitWriter.prototype.padToByte = function () {
    if (this.accBits > 0) { this.buf.push((this.acc << (8 - this.accBits)) & 255); this.acc = 0; this.accBits = 0; }
  };
  BitWriter.prototype.bytes = function () { return new Uint8Array(this.buf); };

  /* ---------- shared metadata structures ---------- */
  // FLAC PICTURE block body (also the decoded form inside Vorbis
  // METADATA_BLOCK_PICTURE): type 3 = front cover.
  function pictureData(mime, img) {
    var out = [], m = latin1Bytes(mime || "image/jpeg");
    w32be(out, 3);
    w32be(out, m.length); for (var i = 0; i < m.length; i++) out.push(m[i]);
    w32be(out, 0);                 // description length
    w32be(out, 0); w32be(out, 0);  // width, height
    w32be(out, 0); w32be(out, 0);  // depth, colors
    w32be(out, img.length);
    var head = new Uint8Array(out);
    return concatParts([head, img]);
  }
  function parsePictureData(p) {
    try {
      var o = 0;
      if (o + 4 > p.length) return null;
      o += 4; // picture type
      var mlen = u32beAt(p, o); o += 4;
      var mime = "";
      for (var i = 0; i < mlen && o + i < p.length; i++) mime += String.fromCharCode(p[o + i]);
      o += mlen;
      var dlen = u32beAt(p, o); o += 4 + dlen + 16;
      var ilen = u32beAt(p, o); o += 4;
      if (ilen <= 0 || o + ilen > p.length) return null;
      return { mime: mime || "image/jpeg", data: p.subarray(o, o + ilen) };
    } catch (e) { return null; }
  }
  // Vorbis comment body (no magic, no framing byte).
  function vorbisCommentData(vendor, entries) {
    var out = [], vb = utf8Encode(vendor || "");
    w32le(out, vb.length);
    var head1 = new Uint8Array(out);
    out = [];
    w32le(out, entries.length);
    var head2 = new Uint8Array(out);
    var parts = [head1, vb, head2];
    entries.forEach(function (e) {
      var eb = utf8Encode(e), len = [];
      w32le(len, eb.length);
      parts.push(new Uint8Array(len), eb);
    });
    return concatParts(parts);
  }
  function parseCommentEntries(bytes, start) {
    // Returns {vendor, entries:[strings]} or null.
    try {
      var o = start;
      if (o + 4 > bytes.length) return null;
      var vlen = u32leAt(bytes, o); o += 4;
      var vendor = utf8Decode(bytes.subarray(o, Math.min(o + vlen, bytes.length)));
      o += vlen;
      if (o + 4 > bytes.length) return null;
      var count = u32leAt(bytes, o); o += 4;
      if (count > 100000) return null;
      var entries = [];
      for (var i = 0; i < count; i++) {
        if (o + 4 > bytes.length) return null;
        var elen = u32leAt(bytes, o); o += 4;
        if (o + elen > bytes.length) return null;
        entries.push(utf8Decode(bytes.subarray(o, o + elen)));
        o += elen;
      }
      return { vendor: vendor, entries: entries };
    } catch (e) { return null; }
  }
  function tagsFromEntries(entries) {
    var tags = {};
    entries.forEach(function (e) {
      var eq = e.indexOf("=");
      if (eq <= 0) return;
      var key = e.substring(0, eq).toUpperCase();
      var val = e.substring(eq + 1);
      if (key === "TITLE" && !tags.title) tags.title = val.trim();
      else if (key === "ARTIST" && !tags.artist) tags.artist = val.trim();
      else if (key === "METADATA_BLOCK_PICTURE" && !tags.cover) {
        var pic = parsePictureData(b64Decode(val));
        if (pic) tags.cover = pic;
      }
    });
    return tags;
  }
  function hasTags(tags) {
    return !!(tags && (tags.title || tags.artist || tags.cover));
  }

  /* ================================================================
     FLAC encoder — 16-bit, fixed predictors + Rice residuals.
     ================================================================ */
  var FLAC_BLOCK = 4096;
  var FLAC_SR_CODES = { 88200: 1, 176400: 2, 192000: 3, 8000: 4, 16000: 5, 22050: 6, 24000: 7, 32000: 8, 44100: 9, 48000: 10, 96000: 11 };

  function flacUtf8CodedNumber(n) {
    if (n < 0x80) return [n];
    var caps = [11, 16, 21, 26, 31, 36], k = 2;
    while (k < 7 && n >= Math.pow(2, caps[k - 2])) k++;
    var bytes = new Array(k), v = n, i;
    for (i = k - 1; i >= 1; i--) { bytes[i] = 0x80 | (v % 64); v = Math.floor(v / 64); }
    var first = 0;
    for (var j = 0; j < k; j++) first |= (0x80 >> j);
    bytes[0] = first | v;
    return bytes;
  }

  function flacResiduals(x, order, out) {
    var i, p;
    for (i = order; i < x.length; i++) {
      switch (order) {
        case 0: p = 0; break;
        case 1: p = x[i - 1]; break;
        case 2: p = 2 * x[i - 1] - x[i - 2]; break;
        case 3: p = 3 * x[i - 1] - 3 * x[i - 2] + x[i - 3]; break;
        default: p = 4 * x[i - 1] - 6 * x[i - 2] + 4 * x[i - 3] - x[i - 4];
      }
      out[i - order] = x[i] - p;
    }
  }

  function flacWriteSubframe(bw, x) {
    var n = x.length, i;
    var allSame = n > 0;
    for (i = 1; i < n; i++) if (x[i] !== x[0]) { allSame = false; break; }
    if (allSame) { // constant subframe
      bw.write(0, 1); bw.write(0, 6); bw.write(0, 1);
      bw.write(x[0] & 0xffff, 16);
      return;
    }
    var res = new Int32Array(n);
    var bestOrder = -1, bestBits = Infinity, bestParam = 0;
    for (var order = 0; order <= 4 && order < n; order++) {
      var m = n - order;
      flacResiduals(x, order, res);
      var sumU = 0;
      for (i = 0; i < m; i++) { var r = res[i]; sumU += r >= 0 ? 2 * r : -2 * r - 1; }
      var bp = 0, bb = Infinity;
      for (var p = 0; p <= 14; p++) {
        var est = m * (1 + p) + Math.floor(sumU / Math.pow(2, p));
        if (est < bb) { bb = est; bp = p; }
      }
      var total = 8 + order * 16 + 6 + 4 + bb;
      if (total < bestBits) { bestBits = total; bestOrder = order; bestParam = bp; }
    }
    if (bestOrder < 0 || 8 + n * 16 <= bestBits) { // verbatim subframe
      bw.write(0, 1); bw.write(1, 6); bw.write(0, 1);
      for (i = 0; i < n; i++) bw.write(x[i] & 0xffff, 16);
      return;
    }
    bw.write(0, 1); bw.write(8 + bestOrder, 6); bw.write(0, 1); // fixed predictor
    for (i = 0; i < bestOrder; i++) bw.write(x[i] & 0xffff, 16);
    bw.write(0, 2);  // residual coding method: Rice with 4-bit parameter
    bw.write(0, 4);  // partition order 0 (single partition)
    bw.write(bestParam, 4);
    flacResiduals(x, bestOrder, res);
    var m2 = n - bestOrder, mask = bestParam > 0 ? (1 << bestParam) - 1 : 0;
    for (i = 0; i < m2; i++) {
      var rv = res[i];
      var u = rv >= 0 ? 2 * rv : -2 * rv - 1;
      bw.writeUnary(u >>> bestParam);
      if (bestParam > 0) bw.write(u & mask, bestParam);
    }
  }

  function flacFrame(chans, frameNum, sampleRate) {
    var bw = new BitWriter();
    var blockSize = chans[0].length;
    bw.write(0x3ffe, 14); bw.write(0, 1); bw.write(0, 1); // sync, reserved, fixed-blocksize stream
    var extra = [];
    var bsCode;
    if (blockSize === FLAC_BLOCK) bsCode = 12;
    else if (blockSize - 1 <= 0xff) { bsCode = 6; extra.push(blockSize - 1); }
    else { bsCode = 7; extra.push((blockSize - 1) >> 8, (blockSize - 1) & 255); }
    bw.write(bsCode, 4);
    bw.write(FLAC_SR_CODES[sampleRate] || 0, 4);
    bw.write(chans.length === 2 ? 1 : 0, 4); // channel assignment (independent)
    bw.write(4, 3);                          // 16 bits per sample
    bw.write(0, 1);                          // reserved
    var fnb = flacUtf8CodedNumber(frameNum), i;
    for (i = 0; i < fnb.length; i++) bw.write(fnb[i], 8);
    for (i = 0; i < extra.length; i++) bw.write(extra[i], 8);
    bw.padToByte();
    bw.write(crc8(bw.bytes()), 8);
    for (var c = 0; c < chans.length; c++) flacWriteSubframe(bw, chans[c]);
    bw.padToByte();
    var body = bw.bytes();
    var crc = crc16(body);
    var out = new Uint8Array(body.length + 2);
    out.set(body, 0);
    out[body.length] = (crc >> 8) & 255;
    out[body.length + 1] = crc & 255;
    return out;
  }

  function flacMetadata(opts) {
    var total = opts.channels[0].length;
    var ch = opts.channels.length, sr = opts.sampleRate;
    var minB = total <= FLAC_BLOCK ? total : FLAC_BLOCK;
    var maxB = Math.min(FLAC_BLOCK, total);
    var si = [];
    si.push((minB >> 8) & 255, minB & 255, (maxB >> 8) & 255, maxB & 255);
    si.push(0, 0, 0, 0, 0, 0); // min/max frame size: unknown
    var bw = new BitWriter();
    bw.write(sr, 20);
    bw.write(ch - 1, 3);
    bw.write(15, 5); // 16 bps - 1
    bw.write(Math.floor(total / 4294967296), 4);
    var lo = total % 4294967296;
    bw.write(Math.floor(lo / 65536), 16);
    bw.write(lo % 65536, 16);
    bw.padToByte();
    var packed = bw.bytes();
    for (var i = 0; i < packed.length; i++) si.push(packed[i]);
    for (i = 0; i < 16; i++) si.push(0); // MD5: all zero = not set
    var blocks = [{ type: 0, data: new Uint8Array(si) }];
    var tags = opts.tags || {};
    var entries = [];
    if (tags.title) entries.push("TITLE=" + tags.title);
    if (tags.artist) entries.push("ARTIST=" + tags.artist);
    if (entries.length) blocks.push({ type: 4, data: vorbisCommentData("Muse Music Player", entries) });
    if (tags.cover && tags.cover.data && tags.cover.data.length) {
      blocks.push({ type: 6, data: pictureData(tags.cover.mime || "image/jpeg", tags.cover.data) });
    }
    var parts = [new Uint8Array([0x66, 0x4c, 0x61, 0x43])]; // "fLaC"
    blocks.forEach(function (b, ix) {
      var hdr = [(ix === blocks.length - 1 ? 0x80 : 0) | b.type, (b.data.length >> 16) & 255, (b.data.length >> 8) & 255, b.data.length & 255];
      parts.push(new Uint8Array(hdr), b.data);
    });
    return parts;
  }

  // opts: {channels: [Int16Array, ...], sampleRate, tags, onProgress}
  // Returns a Promise of a Uint8Array (the whole .flac file).
  function encodeFlac(opts) {
    return new Promise(function (resolve) {
      var total = opts.channels[0].length;
      var parts = flacMetadata(opts);
      var pos = 0, frameNum = 0;
      var chans = opts.channels;
      (function step() {
        var n = 0;
        while (pos < total && n < 16) {
          var size = Math.min(FLAC_BLOCK, total - pos);
          var frameChans = [];
          for (var c = 0; c < chans.length; c++) frameChans.push(chans[c].subarray(pos, pos + size));
          parts.push(flacFrame(frameChans, frameNum, opts.sampleRate));
          pos += size; frameNum++; n++;
        }
        if (opts.onProgress) opts.onProgress(total ? pos / total : 1);
        if (pos < total) setTimeout(step, 0);
        else resolve(concatParts(parts));
      })();
    });
  }

  /* ================================================================
     ID3v2.3 tag for MP3 output (title, artist, front cover).
     ================================================================ */
  function id3TextFrame(id, text) {
    var body = utf8Encode(text);
    var payload = new Uint8Array(1 + body.length);
    payload[0] = 3; // UTF-8
    payload.set(body, 1);
    var hdr = latin1Bytes(id);
    w32be(hdr, payload.length); hdr.push(0, 0);
    return concatParts([new Uint8Array(hdr), payload]);
  }
  function buildId3v2(tags) {
    if (!hasTags(tags)) return null;
    var frames = [];
    if (tags.title) frames.push(id3TextFrame("TIT2", tags.title));
    if (tags.artist) frames.push(id3TextFrame("TPE1", tags.artist));
    if (tags.cover && tags.cover.data && tags.cover.data.length) {
      var mime = latin1Bytes(tags.cover.mime || "image/jpeg");
      var head = [3]; // text encoding for the (empty) description: UTF-8
      for (var i = 0; i < mime.length; i++) head.push(mime[i]);
      head.push(0, 3, 0); // mime terminator, picture type 3 (front), desc terminator
      var payload = concatParts([new Uint8Array(head), tags.cover.data]);
      var hdr = latin1Bytes("APIC");
      w32be(hdr, payload.length); hdr.push(0, 0);
      frames.push(concatParts([new Uint8Array(hdr), payload]));
    }
    var body = concatParts(frames);
    var out = [0x49, 0x44, 0x33, 3, 0, 0,
      (body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f];
    return concatParts([new Uint8Array(out), body]);
  }

  /* ================================================================
     Ogg tools: parse a stream into packets, rebuild it.
     ================================================================ */
  function oggParse(bytes) {
    var packets = [], serial = null, multiSerial = false, complete = false;
    var cur = [], pos = 0;
    while (pos + 27 <= bytes.length) {
      if (bytes[pos] !== 0x4f || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) break;
      if (bytes[pos + 4] !== 0) break;
      var granuleLo = u32leAt(bytes, pos + 6), granuleHi = u32leAt(bytes, pos + 10);
      var pageSerial = u32leAt(bytes, pos + 14);
      if (serial === null) serial = pageSerial;
      else if (pageSerial !== serial) { multiSerial = true; break; }
      var nseg = bytes[pos + 26];
      if (pos + 27 + nseg > bytes.length) break;
      var dataLen = 0, s;
      for (s = 0; s < nseg; s++) dataLen += bytes[pos + 27 + s];
      if (pos + 27 + nseg + dataLen > bytes.length) break;
      var dpos = pos + 27 + nseg;
      for (s = 0; s < nseg; s++) {
        var segLen = bytes[pos + 27 + s];
        if (segLen > 0) cur.push(bytes.subarray(dpos, dpos + segLen));
        dpos += segLen;
        if (segLen < 255) {
          packets.push({ data: concatParts(cur), granuleLo: granuleLo, granuleHi: granuleHi });
          cur = [];
        }
      }
      pos = dpos;
      if (pos >= bytes.length) complete = true;
    }
    return { packets: packets, serial: serial, multiSerial: multiSerial, complete: complete };
  }

  function oggSegmentsFor(len) {
    var segs = [], left = len;
    while (left >= 255) { segs.push(255); left -= 255; }
    segs.push(left);
    return segs;
  }

  function oggWritePage(serial, seq, flags, granuleLo, granuleHi, segLens, chunks) {
    var nseg = segLens.length;
    var dataLen = 0, i;
    for (i = 0; i < chunks.length; i++) dataLen += chunks[i].length;
    var page = new Uint8Array(27 + nseg + dataLen);
    page[0] = 0x4f; page[1] = 0x67; page[2] = 0x67; page[3] = 0x53; // "OggS"
    page[4] = 0; page[5] = flags;
    var dv = new DataView(page.buffer);
    dv.setUint32(6, granuleLo, true);
    dv.setUint32(10, granuleHi, true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq, true);
    page[26] = nseg;
    for (i = 0; i < nseg; i++) page[27 + i] = segLens[i];
    var off = 27 + nseg;
    for (i = 0; i < chunks.length; i++) { page.set(chunks[i], off); off += chunks[i].length; }
    dv.setUint32(22, oggCrc(page), true); // CRC field is still zero here
    return page;
  }

  // Rebuild a whole stream from packets: [{data, granuleLo, granuleHi}].
  function oggWrite(serial, packets) {
    var pages = [], seq = 0, i;
    // Flatten into a segment stream: {len, chunk, endOfPacket, granuleLo, granuleHi}
    var segStream = [];
    packets.forEach(function (pk, pi) {
      var lens = oggSegmentsFor(pk.data.length);
      var off = 0;
      lens.forEach(function (l, li) {
        segStream.push({
          len: l,
          chunk: pk.data.subarray(off, off + l),
          end: li === lens.length - 1,
          granuleLo: pk.granuleLo, granuleHi: pk.granuleHi,
          packetIndex: pi
        });
        off += l;
      });
    });
    var idx = 0;
    while (idx < segStream.length) {
      var firstOnPage = idx === 0;
      var segs = [], granuleLo = 0xffffffff, granuleHi = 0xffffffff, bytesOnPage = 0;
      var startsMidPacket = !firstOnPage && !segStream[idx - 1].end;
      // The first page must hold the complete first packet on its own.
      var maxSegs = firstOnPage ? (segStream[0] ? countPacketSegs(segStream, 0) : 0) : 255;
      var prevEnd = false, prevPacket = -1;
      while (idx < segStream.length && segs.length < maxSegs) {
        var sg = segStream[idx];
        if (!firstOnPage && segs.length > 0) {
          if (bytesOnPage >= 16384) break;                    // keep pages moderate
          if (prevEnd && bytesOnPage >= 4096) break;          // flush at packet boundaries
          if (prevEnd && prevPacket === 2) break;             // headers end: audio starts a fresh page
        }
        segs.push(sg);
        prevEnd = sg.end; prevPacket = sg.packetIndex;
        bytesOnPage += sg.len;
        if (sg.end) { granuleLo = sg.granuleLo; granuleHi = sg.granuleHi; }
        idx++;
      }
      var isLast = idx >= segStream.length;
      var flags = (startsMidPacket ? 1 : 0) | (firstOnPage ? 2 : 0) | (isLast ? 4 : 0);
      var lens = [], chunks = [];
      segs.forEach(function (s2) { lens.push(s2.len); chunks.push(s2.chunk); });
      pages.push(oggWritePage(serial, seq, flags, granuleLo, granuleHi, lens, chunks));
      seq++;
    }
    return concatParts(pages);
    function countPacketSegs(stream, from) {
      var n = 0;
      while (from + n < stream.length) { var e = stream[from + n].end; n++; if (e) break; }
      return n;
    }
  }

  function startsWithBytes(b, s) {
    if (b.length < s.length) return false;
    for (var i = 0; i < s.length; i++) if (b[i] !== s.charCodeAt(i)) return false;
    return true;
  }

  // Replace/extend the Vorbis comment packet of an encoded stream.
  // Audio packets are passed through unchanged. On any irregularity
  // the original bytes are returned untouched.
  function oggInjectComment(bytes, tags) {
    try {
      if (!hasTags(tags)) return bytes;
      var parsed = oggParse(bytes);
      if (parsed.multiSerial || !parsed.complete || parsed.packets.length < 3) return bytes;
      var comment = parsed.packets[1];
      if (!comment || !startsWithBytes(comment.data, "\x03vorbis")) return bytes;
      var pc = parseCommentEntries(comment.data, 7);
      var kept = [];
      if (pc) {
        pc.entries.forEach(function (e) {
          var key = e.substring(0, e.indexOf("=")).toUpperCase();
          if (key !== "TITLE" && key !== "ARTIST" && key !== "METADATA_BLOCK_PICTURE") kept.push(e);
        });
      }
      var entries = kept.slice();
      if (tags.title) entries.push("TITLE=" + tags.title);
      if (tags.artist) entries.push("ARTIST=" + tags.artist);
      if (tags.cover && tags.cover.data && tags.cover.data.length) {
        entries.push("METADATA_BLOCK_PICTURE=" + b64Encode(pictureData(tags.cover.mime || "image/jpeg", tags.cover.data)));
      }
      var body = vorbisCommentData(pc ? pc.vendor : "Muse Music Player", entries);
      var packet = new Uint8Array(7 + body.length + 1);
      packet.set([3, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], 0); // "\x03vorbis"
      packet.set(body, 7);
      packet[packet.length - 1] = 1; // framing bit
      parsed.packets[1] = { data: packet, granuleLo: comment.granuleLo, granuleHi: comment.granuleHi };
      return oggWrite(parsed.serial, parsed.packets);
    } catch (e) { return bytes; }
  }

  // Read title/artist/cover from an Ogg stream (Vorbis or Opus tags).
  function parseOggTags(bytes) {
    try {
      var parsed = oggParse(bytes);
      for (var i = 0; i < parsed.packets.length && i < 4; i++) {
        var d = parsed.packets[i].data;
        if (startsWithBytes(d, "\x03vorbis")) {
          var pc = parseCommentEntries(d, 7);
          if (pc) return tagsFromEntries(pc.entries);
        } else if (startsWithBytes(d, "OpusTags")) {
          var pc2 = parseCommentEntries(d, 8);
          if (pc2) return tagsFromEntries(pc2.entries);
        }
      }
    } catch (e) { /* fall through */ }
    return {};
  }

  return {
    encodeFlac: encodeFlac,
    buildId3v2: buildId3v2,
    oggInjectComment: oggInjectComment,
    parseOggTags: parseOggTags,
    sniffImageMime: sniffImageMime,
    hasTags: hasTags,
    _internals: { oggParse: oggParse, oggWrite: oggWrite, b64Encode: b64Encode, b64Decode: b64Decode, pictureData: pictureData }
  };
})();

