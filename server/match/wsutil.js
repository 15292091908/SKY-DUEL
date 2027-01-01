// 苍穹对决 · RFC6455 WebSocket 通用工具（服务端升级封装 + 客户端帧编解码），零 npm 依赖
'use strict';

const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 262144; // 256KB 上限

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.allocUnsafe(2); header[0] = 0x80 | opcode; header[1] = len; }
  else if (len < 65536) { header = Buffer.allocUnsafe(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.allocUnsafe(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

function encodeClientFrame(opcode, payload) {
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) { header = Buffer.allocUnsafe(2); header[0] = 0x80 | opcode; header[1] = 0x80 | len; }
  else if (len < 65536) { header = Buffer.allocUnsafe(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.allocUnsafe(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
  const out = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, out]);
}

// 通用流式帧解析器：requireMasked 服务端=true，客户端=false
function createStreamParser(opts) {
  const requireMasked = !!opts.requireMasked;
  let buf = Buffer.alloc(0), frag = null, fragLen = 0, dead = false;

  function die() {
    if (dead) return;
    dead = true;
    try { opts.onClose && opts.onClose(1006, ''); } catch (e) {}
  }

  return {
    feed(chunk) {
      if (dead) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let guard = 0;
      while (!dead && guard++ < 1000) {
        const b = buf;
        if (b.length < 2) return;
        const b0 = b[0], b1 = b[1];
        if ((b0 & 0x70) !== 0) { opts.fail('rsv'); return; }
        const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
        if (masked !== requireMasked) { opts.fail('mask-mismatch'); return; }
        let len = b1 & 0x7f, off = 2;
        if (len === 126) { if (b.length < off + 2) return; len = b.readUInt16BE(off); off += 2; }
        else if (len === 127) {
          if (b.length < off + 8) return;
          const big = b.readBigUInt64BE(off);
          if (big > BigInt(MAX_PAYLOAD)) { opts.fail('too-big'); return; }
          len = Number(big); off += 8;
        }
        if (len > MAX_PAYLOAD || (op >= 0x8 && (!fin || len > 125))) { opts.fail('bad-frame'); return; }
        const maskBytes = masked ? 4 : 0;
        if (b.length < off + maskBytes + len) return;
        let payload;
        if (masked) {
          const mask = b.subarray(off, off + 4);
          off += 4;
          payload = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) payload[i] = b[off + i] ^ mask[i & 3];
          buf = b.subarray(off + len);
        } else {
          off = off;
          payload = b.subarray(off, off + len);
          buf = b.subarray(off + len);
        }

        if (op === 0x8) {
          let code = 1000, reason = '';
          if (payload.length >= 2) { code = payload.readUInt16BE(0); reason = payload.subarray(2).toString('utf8'); }
          else if (payload.length === 1) { opts.fail('bad-close'); return; }
          if (!dead) {
            dead = true;
            try { opts.onCloseFrame && opts.onCloseFrame(payload); } catch (e) {}
            try { opts.onClose && opts.onClose(code, reason); } catch (e) {}
          }
          return;
        }
        if (op === 0x9) { opts.onPing && opts.onPing(payload); continue; }
        if (op === 0xA) { opts.onPong && opts.onPong(payload); continue; }
        if (op === 0x1) {
          if (frag) { opts.fail('frag-overlap'); return; }
          if (!fin) { frag = [payload]; fragLen = len; continue; }
          try { opts.onMessage(payload.toString('utf8')); } catch (e) { /* 上层异常不影响连接解析 */ }
          continue;
        } else if (op === 0x2) {
          // 二进制帧同样按文本处理（本协议全部 JSON）
          if (frag) { opts.fail('frag-overlap'); return; }
          if (!fin) { frag = [payload]; fragLen = len; continue; }
          try { opts.onMessage(payload.toString('utf8')); } catch (e) {}
          continue;
        } else if (op === 0x0) {
          if (!frag) { opts.fail('frag-orphan'); return; }
          frag.push(payload); fragLen += len;
          if (fragLen > MAX_PAYLOAD) { opts.fail('too-big'); return; }
          if (!fin) continue;
          const full = Buffer.concat(frag, fragLen);
          frag = null; fragLen = 0;
          try { opts.onMessage(full.toString('utf8')); } catch (e) {}
          continue;
        } else { opts.fail('bad-op'); return; }
      }
    },
    destroy() { dead = true; },
  };
}

let seqCounter = 0;
// 服务端接受一次 WS 升级，返回统一连接对象
function acceptWsUpgrade(req, socket, head, opts) {
  const o = opts || {};
  socket.on('error', () => {});
  socket.setNoDelay(true);
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(String(key || '') + GUID).digest('base64');
  const extraHeaders = o.extraHeaders || {};
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + accept,
  ];
  for (const k of Object.keys(extraHeaders)) lines.push(k + ': ' + extraHeaders[k]);
  try { socket.write(lines.join('\r\n') + '\r\n\r\n'); } catch (e) { socket.destroy(); return null; }

  const c = {
    id: 'w' + (++seqCounter) + '_' + crypto.randomBytes(3).toString('hex'),
    sock: socket,
    ip: o.ip || '',
    closed: false,
    lastSeen: Date.now(),
    onMessage: null,
    onClose: null,
    bytesIn: 0,
    bytesOut: 0,
    send(obj) {
      if (c.closed || socket.destroyed) return false;
      let str;
      try { str = typeof obj === 'string' ? obj : JSON.stringify(obj); } catch (e) { return false; }
      if (Buffer.byteLength(str) > MAX_PAYLOAD) return false;
      const f = encodeFrame(0x1, Buffer.from(str, 'utf8'));
      try { socket.write(f); c.bytesOut += f.length; return true; } catch (e) { return false; }
    },
    ping(str) {
      if (c.closed || socket.destroyed) return;
      try { socket.write(encodeFrame(0x9, Buffer.from(String(str || ''), 'utf8'))); } catch (e) {}
    },
    close(code, reason) {
      if (c.closed) return;
      c.closed = true;
      parser.destroy();
      let payload = Buffer.alloc(0);
      if (code) {
        let r = String(reason || '');
        while (Buffer.byteLength(r, 'utf8') > 110) r = r.slice(0, -1);
        payload = Buffer.alloc(2 + Buffer.byteLength(r, 'utf8'));
        payload.writeUInt16BE(code, 0);
        payload.write(r, 2, 'utf8');
      }
      try { socket.write(encodeFrame(0x8, payload)); } catch (e) {}
      try { socket.end(); } catch (e) {}
      setTimeout(() => { try { socket.destroy(); } catch (e) {} }, 800).unref();
      try { c.onClose && c.onClose(code || 1000, reason || ''); } catch (e) {}
    },
  };

  const parser = createStreamParser({
    requireMasked: true,
    onMessage: (txt) => {
      try { c.onMessage && c.onMessage(txt); } catch (e) {}
    },
    onPing: (p) => { if (!c.closed) { try { socket.write(encodeFrame(0xA, p)); } catch (e) {} } },
    onPong: () => { c.lastSeen = Date.now(); },
    onCloseFrame: (raw) => { try { socket.write(encodeFrame(0x8, raw)); } catch (e) {} try { socket.end(); } catch (e) {} },
    onClose: (code, reason) => { if (!c.closed) { c.closed = true; parser.destroy(); try { socket.end(); } catch (e) {} try { c.onClose && c.onClose(code, reason); } catch (e) {} } },
    fail: () => {
      if (!c.closed) { c.closed = true; parser.destroy(); try { socket.destroy(); } catch (e) {} try { c.onClose && c.onClose(1002, ''); } catch (e) {} }
    },
  });

  socket.on('data', (chunk) => {
    if (c.closed) return;
    c.bytesIn += chunk.length;
    c.lastSeen = Date.now();
    parser.feed(chunk);
  });
  socket.on('close', () => { if (!c.closed) { c.closed = true; parser.destroy(); try { c.onClose && c.onClose(1006, ''); } catch (e) {} } });
  socket.on('end', () => { try { socket.destroy(); } catch (e) {} if (!c.closed) { c.closed = true; parser.destroy(); try { c.onClose && c.onClose(1006, ''); } catch (e) {} } });
  if (head && head.length) { c.bytesIn += head.length; parser.feed(head); }
  return c;
}

function httpReject(socket, code, msg) {
  const body = JSON.stringify({ ok: false, msg: msg || 'rejected' });
  try {
    socket.write('HTTP/1.1 ' + code + ' ' + (code === 403 ? 'Forbidden' : 'Bad Request') + '\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
    socket.end();
  } catch (e) {}
  setTimeout(() => { try { socket.destroy(); } catch (e) {} }, 500).unref();
}

module.exports = {
  GUID, MAX_PAYLOAD, encodeFrame, encodeClientFrame, createStreamParser, acceptWsUpgrade, httpReject,
};
