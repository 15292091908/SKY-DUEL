// 苍穹对决 · 匹配服务器（零 npm 依赖，Node >= 18，Ubuntu / Debian）
//
// 职责边界：只做「排队凑人 → 随机指定房主 → 房主确认死斗击杀目标 → 转发 WebRTC SDP → 全部连上后断开」。
// 不承担房主功能、不代理对局流量、不使用也不下发 STUN / TURN（游戏端保持 iceServers: []）。
//
// 对外接口：
//   GET  /healthz          → 可用性探测 JSON（ok/app/proto/ver/note/draining/online/queues/groups）
//   GET  /match            → WebSocket 升级端点（路径 /match，经 Caddy 反代 127.0.0.1:8788）
//   GET  /admin            → 管理后台网页（默认 admin / admin，可改；会话 Cookie 鉴权 + 登录限流）
//   POST /admin/api/login  → 登录（签发 HttpOnly Cookie 会话）
//   POST /admin/api/logout → 退出登录
//   GET  /admin/api/stats  → 实时指标 + 最近 10 分钟流量/连接历史采样 + 当前公开配置
//   POST /admin/api/config → 修改运行/更新配置（原子写盘，热生效）
//   POST /admin/api/account→ 修改管理员用户名/密码（需验证当前密码；改密码后 authEpoch+1 使旧会话全失效）
//   POST /admin/api/action → 手动检查更新 {action:'update'} / 重启服务 {action:'restart'}
//
// 配置与命令行：
//   配置文件默认 /etc/skyduel-match/config.json（环境变量 MM_CONFIG 可覆盖，权限 0600，服务每秒检测 mtime 热加载）。
//   服务器本机命令行工具 /usr/local/bin/skyduel-match（cli.js）直接读写同一配置文件，实现网页与 CLI 完全等价、热生效不重启。
//
// 环境变量：PORT（默认 8788） HOST（默认 127.0.0.1） MM_CONFIG（配置文件路径） MM_LOG=0 关闭常规日志

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
// 优先引用共享模块 common.js；若旧版 updater 只更新了单文件 match-server.js 而尚未有 common.js，
// 用内联同接口兜底实现保证服务照常启动，随后由 selfHealFiles() 按 manifest 哈希自动补齐 common.js/cli.js/admin.html。
let C = null;
try { C = require('./common.js'); } catch (e) { C = null; }
if (!C) C = makeFallbackCommon();

const SERVER_VERSION = '2.0.0';
const GAME_VERSION_HINT = 'v4.0.0';
const PROTO = 1;
const PORT = parseInt(process.env.PORT || '8788', 10);
const HOST = process.env.HOST || '127.0.0.1';
const LOG_ON = process.env.MM_LOG !== '0';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME = 64 * 1024;
const MAX_SDP_LEN = 32 * 1024;
const VALID_SIZES = new Set([2, 6, 10]);

function log(...args) { if (LOG_ON) console.log('[' + new Date().toISOString() + ']', ...args); }

// ---------------- 配置与热加载 ----------------
let CFG = C.ensureConfigOnDisk();
let cfgMtime = 0;
try { cfgMtime = fs.statSync(C.CONFIG_PATH).mtimeMs; } catch (e) {}

setInterval(() => {
  try {
    const st = fs.statSync(C.CONFIG_PATH);
    if (st.mtimeMs !== cfgMtime) {
      const next = C.readConfigFromDisk();
      cfgMtime = st.mtimeMs;
      if (next) { CFG = next; log('检测到配置文件变更，已热加载新配置'); }
    }
  } catch (e) {}
}, 300).unref();

function saveConfig(patch) {
  const next = C.normalizeConfig(Object.assign({}, CFG, patch), CFG);
  C.writeConfigToDisk(next);
  CFG = next;
  try { cfgMtime = fs.statSync(C.CONFIG_PATH).mtimeMs; } catch (e) {}
  return CFG;
}

// 维护窗口（停新接入）：updateTime 往前推 5 分钟，到 updateTime 为止（服务器本地时区）
function isDrainingNow(now) {
  if (!CFG.maintenanceEnabled) return false;
  const d = now || new Date();
  const cur = d.getHours() * 60 + d.getMinutes();
  const endMin = (() => { const [h, m] = (C.validTime(CFG.updateTime) || '00:00').split(':').map(Number); return h * 60 + m; })();
  const startMin = C.maintenanceStartMinutes(CFG.updateTime);
  if (startMin < endMin) return cur >= startMin && cur < endMin;
  return cur >= startMin || cur < endMin;
}

// ---------------- 内存状态与统计 ----------------
const clients = new Map();
const ipCounts = new Map();
const queues = new Map();
const groups = new Map();
let clientSeq = 0;
const rndHex = (n) => crypto.randomBytes(n).toString('hex');

const BOOT_AT = Date.now();
const stats = { bytesIn: 0, bytesOut: 0, matched: 0, completed: 0, requeue: 0, idleKicks: 0 };
const history = [];                 // 每 2s 一个点：{ t, rx, tx, online, queued, groups }，保留最近 300 点（10 分钟）
let lastSampleAt = Date.now(), lastBytesIn = 0, lastBytesOut = 0;

setInterval(() => {
  const now = Date.now();
  const dt = Math.max(0.1, (now - lastSampleAt) / 1000);
  const rx = Math.max(0, (stats.bytesIn - lastBytesIn) / dt);
  const tx = Math.max(0, (stats.bytesOut - lastBytesOut) / dt);
  lastSampleAt = now; lastBytesIn = stats.bytesIn; lastBytesOut = stats.bytesOut;
  let queued = 0; for (const m of queues.values()) queued += m.size;
  history.push({ t: now, rx: Math.round(rx), tx: Math.round(tx), online: clients.size, queued, groups: groups.size });
  if (history.length > 300) history.shift();
}, 2000).unref();

function cleanName(s) {
  return String(s == null ? '' : s)
    .replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 12);
}

// ---------------- RFC 6455 WebSocket 最小服务端实现 ----------------
function wsEncodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.allocUnsafe(2); header[0] = 0x80 | opcode; header[1] = len; }
  else if (len < 65536) { header = Buffer.allocUnsafe(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.allocUnsafe(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

function wsSendRaw(c, opcode, payload) {
  if (!c || c.closed || c.sock.destroyed) return false;
  try {
    const frame = wsEncodeFrame(opcode, payload);
    c.sock.write(frame);
    stats.bytesOut += frame.length;
    return true;
  } catch (e) { return false; }
}

function send(c, obj) {
  if (!c || c.closed) return false;
  let str;
  try { str = JSON.stringify(obj); } catch (e) { return false; }
  if (str.length > MAX_WS_FRAME) return false;
  return wsSendRaw(c, 0x1, Buffer.from(str, 'utf8'));
}

function closeConn(c, code) {
  if (!c || c.closed) return;
  c.closed = true;
  try { c.sock.write(wsEncodeFrame(0x8, code ? Buffer.from(String(code).slice(0, 120)) : Buffer.alloc(0))); } catch (e) {}
  try { c.sock.end(); } catch (e) {}
  setTimeout(() => { try { c.sock.destroy(); } catch (e) {} }, 1000).unref();
  onClientGone(c);
}

function feedBytes(c, chunk) {
  if (c.closed) return;
  stats.bytesIn += chunk.length;
  c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
  c.lastSeen = Date.now();
  let guard = 0;
  while (!c.closed && guard++ < 500) {
    const b = c.buf;
    if (b.length < 2) return;
    const b0 = b[0], b1 = b[1];
    if ((b0 & 0x70) !== 0) { closeConn(c, 'rsv'); return; }
    const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f, off = 2;
    if (!masked) { closeConn(c, 'unmasked'); return; }
    if (len === 126) { if (b.length < off + 2) return; len = b.readUInt16BE(off); off += 2; }
    else if (len === 127) {
      if (b.length < off + 8) return;
      const big = b.readBigUInt64BE(off);
      if (big > BigInt(MAX_WS_FRAME)) { closeConn(c, 'too-big'); return; }
      len = Number(big); off += 8;
    }
    if (op >= 0x8 && (!fin || len > 125)) { closeConn(c, 'bad-control'); return; }
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4);
    off += 4;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = b[off + i] ^ mask[i & 3];
    c.buf = b.subarray(off + len);

    if (op === 0x8) { closeConn(c, ''); return; }
    if (op === 0x9) { wsSendRaw(c, 0xA, payload); continue; }
    if (op === 0xA) { continue; }

    if (op === 0x1) {
      if (c.frag) { closeConn(c, 'frag-overlap'); return; }
      if (!fin) { c.frag = [payload]; c.fragLen = len; continue; }
    } else if (op === 0x0) {
      if (!c.frag) { closeConn(c, 'frag-orphan'); return; }
      c.frag.push(payload); c.fragLen += len;
      if (c.fragLen > MAX_WS_FRAME) { closeConn(c, 'too-big'); return; }
      if (!fin) continue;
      const full = Buffer.concat(c.frag, c.fragLen);
      c.frag = null; c.fragLen = 0;
      handleMessage(c, full.toString('utf8'));
      continue;
    } else { closeConn(c, 'bad-op'); return; }
    handleMessage(c, payload.toString('utf8'));
  }
}

// ---------------- 匹配撮合核心（队列与超时全部读 CFG 热生效） ----------------
function qKey(gm, size, mt) { return gm + '|' + size + '|' + mt; }
function publicMembers(group) { return [...group.players.values()].map((p) => ({ id: p.memberId, name: p.name || '玩家' })); }

function broadcastQueueInfo(key) {
  const q = queues.get(key);
  const count = q ? q.size : 0;
  const need = parseInt(String(key).split('|')[1], 10) || 2;
  if (q) for (const c of q.values()) send(c, { t: 'queueInfo', count, need });
}

function removeFromQueue(c) {
  if (c.state !== 'queue' || !c.key) return;
  const q = queues.get(c.key);
  if (q) {
    q.delete(c.cid);
    if (!q.size) queues.delete(c.key); else broadcastQueueInfo(c.key);
  }
  if (c.state === 'queue') { c.state = 'idle'; c.key = ''; }
}

function doQueue(c, d) {
  if (c.state === 'group') return;
  if (isDrainingNow()) {
    const t = C.validTime(CFG.updateTime) || '00:00';
    send(c, { t: 'maintenance', msg: '服务器每日维护更新中（更新时间 ' + t + ' 前 5 分钟起暂停新匹配接入），恢复后将自动为您排队' });
    return;
  }
  const gm = String(d.gm || '');
  const size = d.size | 0;
  const mt = d.mt === 'dm' ? 'dm' : (d.mt === 'elim' ? 'elim' : '');
  if (!/^[A-Za-z0-9_-]{1,24}$/.test(gm) || !VALID_SIZES.has(size) || !mt) {
    send(c, { t: 'err', code: 'bad-queue', msg: '玩法、人数或对局模式参数无效' });
    return;
  }
  removeFromQueue(c);
  c.name = cleanName(d.name) || ('玩家' + String(c.cid).slice(-3));
  c.key = qKey(gm, size, mt);
  c.prefer = (typeof d.prefer === 'string' && /^[a-f0-9]{8,32}$/.test(d.prefer)) ? d.prefer : '';
  c.state = 'queue';
  c.queuedAt = Date.now();
  if (!queues.has(c.key)) queues.set(c.key, new Map());
  queues.get(c.key).set(c.cid, c);
  send(c, { t: 'queued', key: c.key, prefer: c.prefer });
  broadcastQueueInfo(c.key);
  tryMatch(c.key);
}

function tryMatch(key) {
  const q = queues.get(key);
  if (!q) return;
  const need = parseInt(String(key).split('|')[1], 10) || 2;
  let formed = 0;
  while (q.size >= need) {
    const list = [...q.values()];
    const picked = [];
    const seed = list[0];
    picked.push(seed); q.delete(seed.cid);
    if (seed.prefer) {
      for (let i = 1; i < list.length && picked.length < need; i++) {
        const p = list[i];
        if (p.prefer === seed.prefer) { picked.push(p); q.delete(p.cid); }
      }
    }
    for (let i = 0; i < list.length && picked.length < need; i++) {
      const p = list[i];
      if (!picked.includes(p)) { picked.push(p); q.delete(p.cid); }
    }
    createGroup(picked);
    formed++;
  }
  if (!q.size) queues.delete(key);
  broadcastQueueInfo(key);
  if (formed) log('成组', formed, '个（队列 key=' + key + '）');
}

function createGroup(list) {
  const gm = list[0].key.split('|')[0];
  const size = list[0].key.split('|')[1] | 0;
  const mt = list[0].key.split('|')[2];
  const id = 'g' + rndHex(6);
  const hostIdx = crypto.randomInt(list.length);
  const players = new Map();
  const members = list.map((p, i) => {
    const memberId = 'm' + (i + 1);
    p.state = 'group'; p.memberId = memberId; p.groupId = id;
    players.set(memberId, p);
    return { id: memberId, name: p.name || '玩家' };
  });
  const hostId = 'm' + (hostIdx + 1);
  const group = { id, gm, size, mt, kt: 20, hostId, players, state: mt === 'dm' ? 'rules' : 'connecting', timer: null };
  groups.set(id, group);
  stats.matched++;
  for (const p of players.values()) {
    p.prefer = '';
    send(p, { t: 'matched', groupId: id, you: p.memberId, hostId, ktRequired: mt === 'dm', members, rtSec: CFG.rulesTimeoutSec });
  }
  if (group.state === 'rules') {
    group.timer = setTimeout(() => {
      if (group.state === 'rules') dissolveGroup(group, '房主未在限时内确认击杀目标');
    }, CFG.rulesTimeoutSec * 1000);
  } else {
    startGroup(group);
  }
}

function startGroup(group) {
  if (group.state !== 'rules' && group.state !== 'connecting') return;
  if (group.state === 'connecting' && group.startedAt) return;
  group.state = 'connecting';
  group.startedAt = Date.now();
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  const msg = {
    t: 'start', groupId: group.id, gm: group.gm, size: group.size, mt: group.mt, kt: group.kt,
    hostId: group.hostId, members: publicMembers(group), ctSec: CFG.connectTimeoutSec,
  };
  for (const p of group.players.values()) send(p, msg);
  group.timer = setTimeout(() => {
    if (group.state === 'connecting') dissolveGroup(group, '部分玩家未能在限时内完成 P2P 连接');
  }, CFG.connectTimeoutSec * 1000);
}

function dissolveGroup(group, reason, excludeCid) {
  if (!group || !groups.has(group.id) || group.state === 'done') return;
  groups.delete(group.id);
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  group.state = 'done';
  stats.requeue++;
  const alive = [...group.players.values()].filter((p) => !p.closed && !p.sock.destroyed);
  const prefer = alive.length >= 2 ? rndHex(10) : '';
  for (const p of group.players.values()) { p.state = 'idle'; p.groupId = null; p.memberId = ''; }
  for (const p of alive) {
    if (excludeCid && p.cid === excludeCid) { send(p, { t: 'cancelled' }); continue; }
    send(p, { t: 'requeue', reason: reason || '匹配未完成，重新排队', preferToken: prefer });
  }
}

function onClientGone(c) {
  c.closed = true;
  if (clients.has(c.cid)) {
    clients.delete(c.cid);
    const n = (ipCounts.get(c.ip) || 1) - 1;
    if (n <= 0) ipCounts.delete(c.ip); else ipCounts.set(c.ip, n);
  }
  if (c.state === 'queue') removeFromQueue(c);
  else if (c.state === 'group' && c.groupId) {
    const g = groups.get(c.groupId);
    c.state = 'idle'; c.groupId = null; c.memberId = '';
    if (g) dissolveGroup(g, '有玩家掉线');
  } else { c.state = 'idle'; }
}

function handleMessage(c, text) {
  const now = Date.now();
  c.tokens = Math.min(80, c.tokens + ((now - c.lastTokenAt) / 1000) * CFG.msgRatePerSec);
  c.lastTokenAt = now;
  if (c.tokens < 1) { c.badRate++; if (c.badRate > 20) closeConn(c, 'rate'); return; }
  c.tokens -= 1; c.badRate = 0;
  if (text.length > MAX_WS_FRAME) return;
  let d = null;
  try { d = JSON.parse(text); } catch (e) { return; }
  if (!d || typeof d !== 'object') return;

  if (!c.helloOk) {
    if (d.t === 'hello' && (d.proto | 0) === PROTO) {
      c.helloOk = true;
      send(c, { t: 'welcome', proto: PROTO, ver: SERVER_VERSION, draining: isDrainingNow() });
    } else {
      send(c, { t: 'err', code: 'proto', msg: '协议版本不一致，请升级游戏版本后重试' });
      closeConn(c);
    }
    return;
  }

  switch (d.t) {
    case 'ping': send(c, { t: 'pong', ts: d.ts }); break;
    case 'queue': doQueue(c, d); break;
    case 'cancel':
      if (c.state === 'queue') { removeFromQueue(c); send(c, { t: 'cancelled' }); }
      else if (c.state === 'group' && c.groupId) { const g = groups.get(c.groupId); if (g) dissolveGroup(g, '有玩家取消了匹配', c.cid); }
      break;
    case 'rules': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (!g || g.state !== 'rules' || c.memberId !== g.hostId) break;
      const n = Math.round(Number(d.kt));
      g.kt = Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 20;
      startGroup(g);
      break;
    }
    case 'sdp': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (!g || g.state !== 'connecting') break;
      const target = g.players.get(String(d.to || ''));
      if (!target || target === c) break;
      const data = d.data;
      if (typeof data !== 'string' || !data.length || data.length > MAX_SDP_LEN || !/^[A-Za-z0-9+/=]+$/.test(data)) break;
      send(target, { t: 'sdp', from: c.memberId, data });
      break;
    }
    case 'abort': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (g) dissolveGroup(g, '有玩家连接异常，整组重新匹配');
      break;
    }
    case 'done': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (!g || g.state !== 'connecting' || c.memberId !== g.hostId) break;
      g.state = 'done';
      stats.completed++;
      if (g.timer) { clearTimeout(g.timer); g.timer = null; }
      groups.delete(g.id);
      for (const p of g.players.values()) { p.state = 'idle'; p.groupId = null; p.memberId = ''; send(p, { t: 'done' }); }
      log('匹配完成，已断开全组匹配连接（组 ' + g.id + '，人数 ' + g.players.size + '）');
      break;
    }
    default: break;
  }
}

// ---------------- 后台管理（会话、限流、CSRF 防护、API） ----------------
const sessions = new Map();
const loginGate = new Map();
let lastUpdateLog = '';
let updatingNow = false;

function clientIp(req) {
  return (req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : '') ||
    (req.socket && req.socket.remoteAddress) || 'unknown';
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function getSession(req) {
  const t = parseCookies(req).sd_admin;
  if (!t || !sessions.has(t)) return null;
  const s = sessions.get(t);
  if (s.exp < Date.now() || s.epoch !== CFG.authEpoch) { sessions.delete(t); return null; }
  return s;
}
function checkOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === String(req.headers.host || ''); } catch (e) { return false; }
}
function readBody(req, limit, cb) {
  let b = '', too = false;
  req.on('data', (c) => { b += c; if (b.length > (limit || 16384)) { too = true; try { req.destroy(); } catch (e) {} } });
  req.on('end', () => {
    if (too) return cb(new Error('body-too-large'));
    try { cb(null, JSON.parse(b || '{}')); } catch (e) { cb(new Error('bad-json')); }
  });
}
function publicConfig() {
  return {
    adminUser: CFG.adminUser, serverNote: CFG.serverNote, connectTimeoutSec: CFG.connectTimeoutSec,
    rulesTimeoutSec: CFG.rulesTimeoutSec, heartbeatTimeoutSec: CFG.heartbeatTimeoutSec,
    maxConnsPerIp: CFG.maxConnsPerIp, msgRatePerSec: CFG.msgRatePerSec,
    maintenanceEnabled: CFG.maintenanceEnabled, updateTime: CFG.updateTime, autoUpdate: CFG.autoUpdate,
  };
}
function adminCookie(req, token, maxAgeSec) {
  const secure = (req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted) ? '; Secure' : '';
  return 'sd_admin=' + (token || '') + '; Path=/; HttpOnly; SameSite=Strict' + (maxAgeSec != null ? ('; Max-Age=' + maxAgeSec) : '') + secure;
}

function runUpdaterFromAdmin() {
  if (updatingNow) return false;
  updatingNow = true;
  const script = process.env.MM_UPDATER || '/opt/skyduel-match/updater.sh';
  let buf = '';
  try {
    const p = spawn('bash', [script], { env: Object.assign({}, process.env, { MM_MANUAL: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });   // MM_MANUAL=1 手动立即更新
    p.stdout.on('data', (d) => { buf += d; if (buf.length > 12000) buf = buf.slice(-12000); });
    p.stderr.on('data', (d) => { buf += d; if (buf.length > 12000) buf = buf.slice(-12000); });
    p.on('error', (e) => { buf += '\n启动 updater 失败: ' + e.message; updatingNow = false; lastUpdateLog = buf; });
    p.on('exit', (code) => {
      updatingNow = false;
      lastUpdateLog = '[' + new Date().toLocaleString() + '] 退出码 ' + code + '\n' + buf.trim();
      log('手动触发更新结束，退出码 ' + code);
    });
  } catch (e) { updatingNow = false; lastUpdateLog = '更新启动异常: ' + e.message; }
  return true;
}

// 进程内定时唤醒 updater.sh --scheduled（防重复与日期窗口由 updater.sh 统一原子判断）
let updateInFlightTick = false;
setInterval(() => {
  if (!CFG.autoUpdate || updateInFlightTick || updatingNow) return;
  updateInFlightTick = true;
  const script = process.env.MM_UPDATER || '/opt/skyduel-match/updater.sh';
  try {
    const p = spawn('bash', [script, '--scheduled'], { stdio: 'ignore' });
    p.on('exit', () => { updateInFlightTick = false; });
    p.on('error', () => { updateInFlightTick = false; });
  } catch (e) { updateInFlightTick = false; }
}, 20 * 1000).unref();

function makeFallbackCommon() {
  const cfgPath = process.env.MM_CONFIG || (process.platform === 'win32' ? path.join(require('os').tmpdir(), 'skyduel-match-config.json') : '/etc/skyduel-match/config.json');
  const def = {
    adminUser: 'admin', adminPassHash: '', authEpoch: 1, serverNote: '', connectTimeoutSec: 35, rulesTimeoutSec: 35,
    heartbeatTimeoutSec: 45, maxConnsPerIp: 20, msgRatePerSec: 40, maintenanceEnabled: true, updateTime: '00:00',
    autoUpdate: true, lastAutoDate: '',
  };
  const meta = {
    serverNote: { type: 'text', min: 0, max: 60 }, connectTimeoutSec: { type: 'int', min: 15, max: 120 },
    rulesTimeoutSec: { type: 'int', min: 10, max: 120 }, heartbeatTimeoutSec: { type: 'int', min: 20, max: 180 },
    maxConnsPerIp: { type: 'int', min: 2, max: 200 }, msgRatePerSec: { type: 'int', min: 10, max: 500 },
    maintenanceEnabled: { type: 'bool' }, updateTime: { type: 'time' }, autoUpdate: { type: 'bool' },
  };
  const hashPassword = (pass) => {
    const salt = crypto.randomBytes(16).toString('hex');
    return 'scrypt$' + salt + '$' + crypto.scryptSync(String(pass), salt, 32).toString('hex');
  };
  const verifyPassword = (pass, stored) => {
    try {
      const p = String(stored || '').split('$');
      if (p.length !== 3 || p[0] !== 'scrypt') return false;
      const a = Buffer.from(p[2], 'hex'), b = crypto.scryptSync(String(pass), p[1], 32);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch (e) { return false; }
  };
  const norm = (raw) => {
    const s = raw || {}, o = Object.assign({}, def);
    o.adminUser = String(s.adminUser || 'admin').trim().slice(0, 32) || 'admin';
    o.adminPassHash = typeof s.adminPassHash === 'string' && s.adminPassHash.startsWith('scrypt$') ? s.adminPassHash : '';
    for (const k of ['authEpoch', 'connectTimeoutSec', 'rulesTimeoutSec', 'heartbeatTimeoutSec', 'maxConnsPerIp', 'msgRatePerSec']) {
      const m = meta[k], n = Math.round(Number(s[k]));
      o[k] = Number.isFinite(n) ? Math.max(m.min || 1, Math.min(m.max || 1e9, n)) : def[k];
    }
    o.serverNote = String(s.serverNote || '').replace(/[\r\n<>]/g, '').trim().slice(0, 60);
    for (const k of ['maintenanceEnabled', 'autoUpdate']) o[k] = typeof s[k] === 'boolean' ? s[k] : def[k];
    o.updateTime = validTime(s.updateTime) || '00:00';
    o.lastAutoDate = String(s.lastAutoDate || '');
    return o;
  };
  function validTime(v) {
    const m = String(v || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m || +m[1] > 23 || +m[2] > 59) return null;
    return String(+m[1]).padStart(2, '0') + ':' + String(+m[2]).padStart(2, '0');
  }
  const writeDisk = (cfg) => {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const t = cfgPath + '.tmp.' + process.pid;
    fs.writeFileSync(t, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(t, 0o600); } catch (e) {}
    fs.renameSync(t, cfgPath);
  };
  return {
    CONFIG_PATH: cfgPath, CONFIG_META: meta, normalizeConfig: norm, hashPassword, verifyPassword,
    readConfigFromDisk: () => { try { return norm(JSON.parse(fs.readFileSync(cfgPath, 'utf8'))); } catch (e) { return null; } },
    writeConfigToDisk: writeDisk,
    ensureConfigOnDisk: () => {
      let c = null; try { c = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
      let n = norm(c || {});
      if (!n.adminPassHash) { n.adminPassHash = hashPassword('admin'); try { writeDisk(n); } catch (e) {} }
      return n;
    },
    parseConfigValue: (k, v) => {
      const m = meta[k]; if (!m) throw new Error('不支持修改的配置项：' + k);
      if (m.type === 'int') { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < m.min || n > m.max) throw new Error(k + ' 必须在 ' + m.min + '~' + m.max + ' 之间'); return n; }
      if (m.type === 'bool') { const s = String(v).toLowerCase(); if (['on', 'true', '1'].includes(s)) return true; if (['off', 'false', '0'].includes(s)) return false; throw new Error(k + ' 取值 on/off'); }
      if (m.type === 'time') { const t = validTime(v); if (!t) throw new Error('时间格式 HH:MM'); return t; }
      return String(v || '').trim().slice(0, 60);
    },
    validTime, maintenanceStartMinutes: (t) => { const [h, m] = (validTime(t) || '00:00').split(':').map(Number); return ((h * 60 + m - 5) % 1440 + 1440) % 1440; },
    localDateStr: (d) => { const dt = d || new Date(); return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0'); },
  };
}

// 旧版 updater（只安装 match-server.js / updater.sh / uninstall.sh）升级后自补齐 common.js / cli.js / admin.html
let healingFiles = false;
function selfHealFiles() {
  if (healingFiles) return;
  try {
    if (process.platform !== 'linux' || process.env.MM_NO_SELFHEAL === '1') return;
    const dir = __dirname;
    const need = ['common.js', 'cli.js', 'admin.html'].filter((f) => {
      try { fs.accessSync(path.join(dir, f)); return false; } catch (e) { return true; }
    });
    const cliLink = '/usr/local/bin/skyduel-match';
    let needLink = false;
    try { fs.accessSync(cliLink); } catch (e) { needLink = true; }
    if (!need.length && !needLink) return;
    healingFiles = true;

    let srcBase = 'https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match';
    try {
      const m = fs.readFileSync('/etc/default/skyduel-match', 'utf8').match(/SOURCE_BASE=(.+)/);
      if (m && m[1]) srcBase = m[1].trim();
    } catch (e) {}
    const bases = [srcBase, 'https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match'];
    const getBuf = (url, ms) => new Promise((resolve) => {
      const mod = url.startsWith('https:') ? require('https') : http;
      const req = mod.get(url, { timeout: ms || 15000 }, (r) => {
        if (r.statusCode !== 200) { r.resume(); return resolve(null); }
        const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
    });
    (async () => {
      let manifest = null, goodBase = bases[0];
      for (const b of bases) {
        const buf = await getBuf(b + '/manifest.json?t=' + Date.now());
        if (buf) { try { manifest = JSON.parse(buf.toString('utf8')); goodBase = b; break; } catch (e) {} }
      }
      if (!manifest || !manifest.files) return;
      for (const f of need) {
        const hash = manifest.files[f];
        if (!hash) continue;
        const buf = await getBuf(goodBase + '/' + f + '?t=' + Date.now());
        if (!buf) continue;
        const actual = crypto.createHash('sha256').update(buf).digest('hex');
        if (actual !== hash) continue;   // 哈希不符绝不写入
        const tmp = path.join(dir, f + '.dl.' + process.pid);
        fs.writeFileSync(tmp, buf);
        fs.chmodSync(tmp, f === 'cli.js' ? 0o755 : 0o644);
        fs.renameSync(tmp, path.join(dir, f));
        log('自补齐缺失文件成功：' + f);
      }
      adminHtmlCache = null;
      if (fs.existsSync(path.join(dir, 'cli.js'))) {
        try { fs.chmodSync(path.join(dir, 'cli.js'), 0o755); fs.symlinkSync(path.join(dir, 'cli.js'), cliLink); log('已建立命令行工具软链 ' + cliLink); } catch (e) {}
      }
    })().catch((e) => log('自补齐异常（不影响服务）:', e && e.message)).finally(() => { healingFiles = false; });
  } catch (e) {}
}
setTimeout(selfHealFiles, 2500).unref();

let adminHtmlCache = null;
function getAdminHtml() {
  if (!adminHtmlCache) {
    try { adminHtmlCache = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8'); }
    catch (e) { adminHtmlCache = '<!doctype html><meta charset="utf-8"><title>admin.html 缺失</title><h3>未找到 admin.html，请更新完整文件</h3>'; }
  }
  return adminHtmlCache;
}

function dispatchAdmin(req, res, pathname) {
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { ok: false, msg: '方法不允许' }, 405);
    const body = Buffer.from(getAdminHtml(), 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'content-length': body.length,
      'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    });
    return res.end(body);
  }
  if (req.method !== 'POST' && !(pathname === '/admin/api/stats' && req.method === 'GET')) {
    return json(res, { ok: false, msg: '方法不允许' }, 405);
  }

  if (pathname === '/admin/api/login') {
    const ip = clientIp(req);
    const now = Date.now();
    let g = loginGate.get(ip);
    if (g && g.lockUntil > now) return json(res, { ok: false, msg: '登录失败次数过多，请 ' + Math.ceil((g.lockUntil - now) / 60000) + ' 分钟后再试' }, 429);
    return readBody(req, 8192, (err, d) => {
      if (err) return json(res, { ok: false, msg: '请求格式错误' }, 400);
      if (!g || now - g.winStart > 600000) g = { fails: 0, lockUntil: 0, winStart: now };
      const okUser = d.user === CFG.adminUser;
      const okPass = C.verifyPassword(String(d.pass || ''), CFG.adminPassHash);
      if (!okUser || !okPass) {
        g.fails++;
        if (g.fails >= 6) g.lockUntil = now + 5 * 60 * 1000;
        loginGate.set(ip, g);
        return setTimeout(() => json(res, { ok: false, msg: '用户名或密码错误' }, 401), 350);
      }
      loginGate.delete(ip);
      const token = rndHex(24);
      sessions.set(token, { exp: now + 12 * 3600 * 1000, epoch: CFG.authEpoch });
      res.setHeader('set-cookie', adminCookie(req, token));
      return json(res, { ok: true });
    });
  }

  const s = getSession(req);
  if (!s) return json(res, { ok: false, msg: '未登录或会话已过期' }, 401);
  if (req.method === 'POST' && !checkOrigin(req)) return json(res, { ok: false, msg: '跨站请求被拒绝' }, 403);

  if (pathname === '/admin/api/logout') {
    const t = parseCookies(req).sd_admin;
    if (t) sessions.delete(t);
    res.setHeader('set-cookie', adminCookie(req, '', 0));
    return json(res, { ok: true });
  }

  if (pathname === '/admin/api/stats') {
    const q = {};
    let queued = 0;
    for (const [k, m] of queues) { q[k] = m.size; queued += m.size; }
    return json(res, {
      ok: true, ver: SERVER_VERSION, appVer: GAME_VERSION_HINT, now: Date.now(), bootAt: BOOT_AT,
      uptimeSec: Math.floor((Date.now() - BOOT_AT) / 1000), draining: isDrainingNow(),
      online: clients.size, queued, groups: groups.size, queues: q, history: history,
      totals: {
        bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, matched: stats.matched,
        completed: stats.completed, requeue: stats.requeue, idleKicks: stats.idleKicks,
      },
      config: publicConfig(), updating: updatingNow, lastUpdateLog,
    });
  }

  if (pathname === '/admin/api/config') {
    return readBody(req, 16384, (err, d) => {
      if (err || !d || typeof d !== 'object') return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const patch = {};
        for (const key in C.CONFIG_META) {
          if (Object.prototype.hasOwnProperty.call(d, key)) patch[key] = C.parseConfigValue(key, d[key]);
        }
        saveConfig(patch);
        log('后台修改配置已热生效：' + Object.keys(patch).join(','));
        return json(res, { ok: true, config: publicConfig() });
      } catch (e) { return json(res, { ok: false, msg: e.message || '配置无效' }, 400); }
    });
  }

  if (pathname === '/admin/api/account') {
    return readBody(req, 16384, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (!C.verifyPassword(String(d.oldPass || ''), CFG.adminPassHash)) {
        return setTimeout(() => json(res, { ok: false, msg: '当前密码不正确' }, 403), 350);
      }
      const patch = {};
      const newUser = String(d.newUser || '').trim().slice(0, 32);
      if (newUser) patch.adminUser = newUser;
      const newPass = String(d.newPass || '');
      let msg = '用户名已更新';
      if (newPass) {
        if (newPass.length < 6) return json(res, { ok: false, msg: '新密码至少 6 位' }, 400);
        patch.adminPassHash = C.hashPassword(newPass);
        patch.authEpoch = CFG.authEpoch + 1;
        msg = '密码已修改并生效，其它已登录的后台会话已全部失效';
      }
      saveConfig(patch);
      const token = rndHex(24);
      sessions.set(token, { exp: Date.now() + 12 * 3600 * 1000, epoch: CFG.authEpoch });
      res.setHeader('set-cookie', adminCookie(req, token));
      log('管理员账号信息已更新（userChanged=' + !!newUser + ', passChanged=' + !!newPass + '）');
      return json(res, { ok: true, msg, config: publicConfig() });
    });
  }

  if (pathname === '/admin/api/action') {
    return readBody(req, 8192, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (d.action === 'update') {
        runUpdaterFromAdmin();
        return json(res, { ok: true, msg: '已开始拉取最新代码检查更新；若有新版本服务会自动重启，请约 20 秒后刷新页面' });
      }
      if (d.action === 'restart') {
        json(res, { ok: true, msg: '正在重启' });
        setTimeout(() => process.exit(0), 600);
        return;
      }
      return json(res, { ok: false, msg: '未知操作' }, 400);
    });
  }
  return json(res, { ok: false, msg: '接口不存在' }, 404);
}

// ---------------- HTTP + WS 升级服务 ----------------
function json(res, obj, code) {
  res.writeHead(code || 200, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-private-network': 'true',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  req.on('error', () => {});
  res.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}

  // 后台与带 Cookie 会话接口不返回 CORS *（防跨站读取敏感信息）
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' });
      return res.end();
    }
    try { return dispatchAdmin(req, res, pathname); } catch (e) { console.error('[admin] 异常:', e && e.message); return json(res, { ok: false, msg: '服务器内部错误' }, 500); }
  }

  if (req.method === 'OPTIONS') { json(res, { ok: true }); return; }
  if (pathname === '/healthz' || pathname === '/healthz/') {
    const q = {};
    let queued = 0;
    for (const [key, map] of queues) { q[key] = map.size; queued += map.size; }
    return json(res, {
      ok: true, app: 'skyduel-match', proto: PROTO, ver: SERVER_VERSION, note: CFG.serverNote,
      updateTime: CFG.updateTime, autoUpdate: CFG.autoUpdate,
      draining: isDrainingNow(), online: clients.size, queued, queues: q, groups: groups.size,
    });
  }
  if (pathname === '/match' || pathname === '/match/') {
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      return json(res, { ok: true, app: 'skyduel-match', msg: '这是 WebSocket 匹配端点，请在游戏「匹配模式」中填入本服务地址' });
    }
    return;
  }
  json(res, { ok: false, err: 'not-found' }, 404);
});

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  const ip = clientIp(req);
  const key = req.headers['sec-websocket-key'];
  const maxPerIp = CFG.maxConnsPerIp || 20;
  if (pathname !== '/match' && pathname !== '/match/') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }
  if ((ipCounts.get(ip) || 0) >= maxPerIp) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }
  const accept = crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
  const c = {
    cid: 'c' + (++clientSeq) + '_' + rndHex(3), sock: socket, ip, buf: Buffer.alloc(0),
    frag: null, fragLen: 0, lastSeen: Date.now(), lastTokenAt: Date.now(), tokens: 80, badRate: 0,
    state: 'idle', key: '', prefer: '', memberId: '', groupId: null, name: '', helloOk: false, closed: false,
  };
  clients.set(c.cid, c);
  socket.on('data', (chunk) => { try { feedBytes(c, chunk); } catch (e) { closeConn(c); } });
  socket.on('close', () => onClientGone(c));
  socket.on('end', () => { try { socket.destroy(); } catch (e) {} onClientGone(c); });
  socket.on('error', () => { onClientGone(c); });
  if (head && head.length) feedBytes(c, head);
});

const hbTimer = setInterval(() => {
  const now = Date.now();
  const idleLimit = (CFG.heartbeatTimeoutSec || 45) * 1000;
  for (const c of [...clients.values()]) {
    if (c.closed || c.sock.destroyed) { onClientGone(c); continue; }
    if (now - c.lastSeen > idleLimit) { stats.idleKicks++; closeConn(c); continue; }
    wsSendRaw(c, 0x9, Buffer.from('hb'));
  }
}, 15000);
hbTimer.unref();

server.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) {} });
process.on('uncaughtException', (e) => console.error('[warn] 未捕获异常（服务继续）:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[warn] 未处理 Promise（服务继续）:', e && e.stack || e));

server.listen(PORT, HOST, () => {
  log('苍穹对决匹配服务器已启动 v' + SERVER_VERSION + ' → ws://' + HOST + ':' + PORT + '/match  (后台 /admin  探测 /healthz)');
});
