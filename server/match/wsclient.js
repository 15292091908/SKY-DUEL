// 苍穹对决 · 零依赖 WebSocket 客户端（支持 ws:// 与 wss://，供集群互联/跨服管道/测试使用）
'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { GUID, encodeClientFrame, encodeFrame, createStreamParser } = require('./wsutil.js');

function connectWs(rawUrl, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(rawUrl); } catch (e) { reject(new Error('无效的 WS 地址：' + rawUrl)); return; }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') { reject(new Error('只支持 ws/wss 协议：' + rawUrl)); return; }
    const isTls = u.protocol === 'wss:';
    const mod = isTls ? https : http;
    const key = crypto.randomBytes(16).toString('base64');
    const headers = Object.assign({
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    }, o.headers || {});

    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (isTls ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers,
      timeout: o.timeoutMs || 8000,
      rejectUnauthorized: o.rejectUnauthorized !== false,
    });

    let settled = false;
    const fail = (err) => { if (settled) return; settled = true; reject(err instanceof Error ? err : new Error(String(err))); };
    const timer = setTimeout(() => { try { req.destroy(); } catch (e) {} fail(new Error('连接超时：' + rawUrl)); }, o.timeoutMs || 8000);
    timer.unref && timer.unref();

    req.on('error', (e) => { clearTimeout(timer); fail(e); });
    req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (e) {} });
    req.on('response', (res) => {
      clearTimeout(timer);
      res.resume();
      fail(new Error('对端拒绝 WS 升级 HTTP ' + res.statusCode));
    });

    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const expect = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== expect) {
        socket.destroy();
        fail(new Error('Sec-WebSocket-Accept 校验失败'));
        return;
      }
      socket.setNoDelay(true);
      if (settled) { socket.destroy(); return; }
      settled = true;

      const c = {
        sock: socket,
        closed: false,
        bytesIn: 0,
        bytesOut: 0,
        _msg: [],
        _close: [],
        onMessage(fn) { this._msg.push(fn); },
        onClose(fn) { this._close.push(fn); },
        send(obj) {
          if (c.closed || socket.destroyed) return false;
          let str;
          try { str = typeof obj === 'string' ? obj : JSON.stringify(obj); } catch (e) { return false; }
          const f = encodeClientFrame(0x1, Buffer.from(str, 'utf8'));
          try { socket.write(f); c.bytesOut += f.length; return true; } catch (e) { return false; }
        },
        ping(str) {
          if (c.closed || socket.destroyed) return;
          try { socket.write(encodeClientFrame(0x9, Buffer.from(String(str || ''), 'utf8'))); } catch (e) {}
        },
        close(code, reason) {
          if (c.closed) return;
          c.closed = true;
          let payload = Buffer.alloc(0);
          if (code) {
            const r = String(reason || '').slice(0, 100);
            payload = Buffer.alloc(2 + Buffer.byteLength(r));
            payload.writeUInt16BE(code, 0);
            payload.write(r, 2);
          }
          try { socket.write(encodeClientFrame(0x8, payload)); } catch (e) {}
          try { socket.end(); } catch (e) {}
          setTimeout(() => { try { socket.destroy(); } catch (e) {} }, 500).unref();
          for (const fn of c._close) { try { fn(code || 1000, reason || ''); } catch (e) {} }
        },
      };

      const parser = createStreamParser({
        requireMasked: false,
        onMessage: (txt) => { for (const fn of c._msg) { try { fn(txt); } catch (e) {} } },
        onPing: (p) => { if (!c.closed) { try { socket.write(encodeClientFrame(0xA, p)); } catch (e) {} } },
        onCloseFrame: (raw) => { try { socket.write(encodeClientFrame(0x8, raw)); socket.end(); } catch (e) {} },
        onClose: (code, reason) => { if (!c.closed) { c.closed = true; parser.destroy(); try { socket.end(); } catch (e) {} for (const fn of c._close) { try { fn(code, reason); } catch (e) {} } } },
        fail: () => { if (!c.closed) { c.closed = true; parser.destroy(); try { socket.destroy(); } catch (e) {} for (const fn of c._close) { try { fn(1002, ''); } catch (e) {} } } },
      });

      socket.on('data', (chunk) => { if (!c.closed) { c.bytesIn += chunk.length; parser.feed(chunk); } });
      socket.on('close', () => { if (!c.closed) { c.closed = true; parser.destroy(); for (const fn of c._close) { try { fn(1006, ''); } catch (e) {} } } });
      socket.on('end', () => { try { socket.destroy(); } catch (e) {} if (!c.closed) { c.closed = true; parser.destroy(); for (const fn of c._close) { try { fn(1006, ''); } catch (e) {} } } });
      socket.on('error', () => {});
      if (head && head.length) { c.bytesIn += head.length; parser.feed(head); }
      resolve(c);
    });

    try { req.end(); } catch (e) { clearTimeout(timer); fail(e); }
  });
}

module.exports = { connectWs };
