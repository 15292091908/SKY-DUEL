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
const { acceptWsUpgrade, httpReject } = require('./wsutil.js');
const { connectWs } = require('./wsclient.js');
const { AclManager } = require('./acl.js');
const { DdnsManager } = require('./ddns.js');
const { ClusterManager, normalizeWsBase } = require('./cluster.js');
const { HostRunner } = require('./host-runner.js');
// 优先引用共享模块 common.js；若旧版 updater 只更新了单文件 match-server.js 而尚未有 common.js，
// 用内联同接口兜底实现保证服务照常启动，随后由 selfHealFiles() 按 manifest 哈希自动补齐 common.js/cli.js/admin.html。
let C = null;
try { C = require('./common.js'); } catch (e) { C = null; }
if (!C) C = makeFallbackCommon();

const SERVER_VERSION = '2.2.0';
const GAME_VERSION_HINT = 'v4.3.0';
const PROTO = 1;
const INIT_PORT = parseInt(process.env.PORT || '8788', 10);
const INIT_ADMIN_PORT = parseInt(process.env.ADMIN_PORT || '8789', 10);
const HOST = process.env.HOST || '0.0.0.0';
const LOG_ON = process.env.MM_LOG !== '0';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME = 64 * 1024;
const MAX_SDP_LEN = 32 * 1024;
const VALID_SIZES = new Set([2, 6, 10]);

function log(...args) { if (LOG_ON) console.log('[' + new Date().toISOString() + ']', ...args); }

// ---------------- 配置与热加载 ----------------
function clampPort(v, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : def;
}
// 保证即使加载到旧版 common.js 也不会丢失端口与域名字段
function normCfg(raw, base) {
  const b = Object.assign({}, base || {});
  const s = raw || {};
  const out = C.normalizeConfig(s, b);
  out.port = clampPort(s.port != null ? s.port : b.port, INIT_PORT || 8788);
  out.adminPort = clampPort(s.adminPort != null ? s.adminPort : b.adminPort, INIT_ADMIN_PORT || 8789);
  if (out.port === out.adminPort) { out.port = clampPort(b.port, 8788); out.adminPort = out.port === 8789 ? 8790 : 8789; }
  const dom = String(s.domain != null ? s.domain : (b.domain || '')).trim().toLowerCase();
  out.domain = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(dom) && !/^[0-9.]+$/.test(dom) ? dom : '';
  const hp = Math.round(Number(s.httpsPort != null ? s.httpsPort : (b.httpsPort != null ? b.httpsPort : 443)));
  out.httpsPort = Number.isFinite(hp) && hp >= 1 && hp <= 65535 ? hp : 443;
  return out;
}

let rawBeforeEnsure = null;
try { if (fs.existsSync(C.CONFIG_PATH)) rawBeforeEnsure = JSON.parse(fs.readFileSync(C.CONFIG_PATH, 'utf8')); } catch (e) {}
let CFG = normCfg(C.ensureConfigOnDisk(), C.DEFAULT_CONFIG || {});
try {
  // 首次启动，或从旧版升级（原 config.json 里没有 port/adminPort 字段）时，才用环境变量 PORT/ADMIN_PORT 补齐端口；
  // 一旦写入 config.json 后续一律以配置文件为准（不再被 /etc/default/skyduel-match 里的旧 PORT 覆盖）。
  const needSeedPort = !rawBeforeEnsure || typeof rawBeforeEnsure.port !== 'number';
  const needSeedAdm = !rawBeforeEnsure || typeof rawBeforeEnsure.adminPort !== 'number';
  if (needSeedPort || needSeedAdm) {
    if (needSeedPort) CFG.port = clampPort(process.env.PORT, 8788);
    if (needSeedAdm) CFG.adminPort = clampPort(process.env.ADMIN_PORT, CFG.port === 8789 ? 8790 : 8789);
    if (CFG.port === CFG.adminPort) CFG.adminPort = CFG.port === 8789 ? 8790 : 8789;
    C.writeConfigToDisk(CFG);
  }
} catch (e) {}
let cfgMtime = 0;
try { cfgMtime = fs.statSync(C.CONFIG_PATH).mtimeMs; } catch (e) {}

let boundSvcPort = 0, boundAdmPort = 0, runtimeNotice = '';

setInterval(() => {
  try {
    const st = fs.statSync(C.CONFIG_PATH);
    if (st.mtimeMs !== cfgMtime) {
      const next = normCfg(C.readConfigFromDisk(), CFG);
      cfgMtime = st.mtimeMs;
      if (next) {
        const portChanged = next.port !== CFG.port || next.adminPort !== CFG.adminPort;
        CFG = next; log('检测到配置文件变更，已热加载新配置');
        if (portChanged) rebindPorts().catch((e) => log('端口切换异常:', e && e.message));
      }
    }
  } catch (e) {}
}, 300).unref();

// 持久化集群节点 ID 与共享密钥（首次启动生成一次）
(function ensureIdentity() {
  const patch = {};
  if (!CFG.nodeId || !/^[a-f0-9]{8,24}$/.test(CFG.nodeId)) patch.nodeId = crypto.randomBytes(8).toString('hex');
  if (!CFG.clusterKey || String(CFG.clusterKey).length < 8) patch.clusterKey = crypto.randomBytes(16).toString('hex');
  if (Object.keys(patch).length) {
    CFG = normCfg(Object.assign({}, CFG, patch), CFG);
    try { C.writeConfigToDisk(CFG); } catch (e) {}
  }
})();

function saveConfig(patch) {
  const next = normCfg(Object.assign({}, CFG, patch), CFG);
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

function closeConn(c, code, reason) {
  if (!c || c.closed) return;
  c.closed = true;
  try {
    let payload = Buffer.alloc(0);
    if (typeof code === 'number' && code >= 1000) {
      const r = String(reason || '').slice(0, 110);
      payload = Buffer.alloc(2 + Buffer.byteLength(r, 'utf8'));
      payload.writeUInt16BE(code, 0);
      payload.write(r, 2, 'utf8');
    } else if (code) {
      payload = Buffer.from(String(code).slice(0, 120));
    }
    c.sock.write(wsEncodeFrame(0x8, payload));
  } catch (e) {}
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

// ---------------- 匹配/托管撮合核心 + 限流满载排队 + 跨服集群协同 ----------------
function qKey(gm, size, mt) { return gm + '|' + size + '|' + mt; }
function selfNodeId() { return String(CFG.nodeId || 'local'); }
function allGroupIds(g) { return g.memberList ? g.memberList.map((m) => m.id) : [...g.players.keys()]; }
function publicMembers(group) {
  if (group.memberList) return group.memberList.map((m) => ({ id: m.id, name: m.name || '玩家' }));
  return [...group.players.values()].map((p) => ({ id: p.memberId, name: p.name || '玩家' }));
}

// 子系统管理器实例（配置全部读取 CFG 实时热生效）
const acl = new AclManager({ getConfig: () => CFG, saveConfig });
const ddns = new DdnsManager({ getConfig: () => CFG, saveConfig });
const cluster = new ClusterManager({ getConfig: () => CFG, saveConfig, log, getSvcPort: () => { try { return boundSvcPort || CFG.port; } catch (e) { return CFG.port; } } });
const hostRunner = new HostRunner({
  getConfig: () => CFG, log,
  onRoomClosed: (roomId, reason) => onHostRoomClosed(roomId, reason),
});

// 限流队列（FIFO）与跨服辅助索引
const limitQueue = [];              // 本机因 maxLoad 满载或托管房间数满而排队等待的玩家 c（c.state === 'limit'）
const groupRefs = new Map();        // 非协调者节点上的跨服组镜像：groupId -> { id, ownerNode, local: Map<memberId, c>, memberHome: Map }
const gidIndex = new Map();         // 本地排队全局票号 gid -> c
const remoteQs = new Map();         // fromNodeId -> Map<ck, { items: [{gid,name,ts,kt,prefer}], ts }>
const pendingReserves = new Map();  // groupId -> { expectedNodes, acks: Map<nodeId, bool>, resolve, timer }
const crossCooldown = new Map();    // ck -> nextAllowTs
const crossInFlight = new Set();    // ck 正在预约/建组
const roomRoutes = new Map();       // 跨服中继：本节点 A 上接入、房主在远端 H 的房间 roomId -> { ownerNode, ownerUrl, keys: Set, createdAt }

function loadUsed() {
  let n = 0;
  for (const c of clients.values()) {
    if (!c.closed && (c.state === 'queue' || c.state === 'reserved' || c.state === 'group')) n++;
  }
  // 托管模式对局中的本地 /play 玩家连接也计入服务器载荷
  for (const r of hostRunner.rooms.values()) {
    for (const [, entry] of r.players) if (entry.conn && !entry.conn.closed) n++;
  }
  return n;
}

function canAdmitNow(c) {
  if (!c || c.closed) return false;
  if (loadUsed() >= (CFG.maxLoad || 60)) return false;
  if ((c.smode || CFG.serverMode) === 'host' && hostRunner.rooms.size >= (CFG.maxHostRooms || 4)) return false;
  return true;
}

function sendLimitPositions() {
  limitQueue.forEach((c, i) => {
    if (c.closed) return;
    const pos = i + 1, total = limitQueue.length, reason = c.limitReason || 'load';
    const sig = pos + '/' + total + '/' + reason;
    if (c._limitSig === sig) return;
    c._limitSig = sig;
    send(c, { t: 'limitQueued', pos, total, maxLoad: CFG.maxLoad, reason });
  });
}

function drainLimitQueue() {
  // 严格按先来后到依次放行：队首仍放不下时暂停后续，避免插队
  let moved = 0;
  while (limitQueue.length) {
    const c = limitQueue[0];
    if (!c || c.closed) { limitQueue.shift(); continue; }
    if (!canAdmitNow(c)) break;
    limitQueue.shift();
    c.limitReason = ''; c._limitSig = '';
    admitClientToQueue(c);
    moved++;
  }
  if (moved || limitQueue.length) sendLimitPositions();
}

function broadcastQueueInfo(key) {
  const q = queues.get(key);
  const count = q ? q.size : 0;
  const need = parseInt(String(key).split('|')[1], 10) || 2;
  if (q) for (const c of q.values()) if (c.state === 'queue') send(c, { t: 'queueInfo', count, need });
}

function removeFromQueue(c) {
  if (!c) return;
  if (c.state === 'limit') {
    const i = limitQueue.indexOf(c);
    if (i >= 0) limitQueue.splice(i, 1);
    c.limitReason = ''; c._limitSig = '';
    setImmediate(() => { try { drainLimitQueue(); } catch (e) {} });
  }
  if ((c.state === 'queue' || c.state === 'limit') && c.key) {
    const q = queues.get(c.key);
    if (q) { q.delete(c.cid); if (!q.size) queues.delete(c.key); else broadcastQueueInfo(c.key); }
  }
  if (c.state !== 'group' && c.state !== 'reserved') { c.state = 'idle'; c.key = ''; }
}

function admitClientToQueue(c) {
  c.state = 'queue';
  if (!c.gid) c.gid = selfNodeId() + '_' + rndHex(6);
  gidIndex.set(c.gid, c);
  if (!queues.has(c.key)) queues.set(c.key, new Map());
  queues.get(c.key).set(c.cid, c);
  send(c, { t: 'queued', key: c.key, prefer: c.prefer || '', serverMode: c.smode });
  broadcastQueueInfo(c.key);
  tryMatch(c.key);
  scheduleQueueGossip(true);
  scheduleCrossMatch();
}

function doQueue(c, d) {
  if (c.state === 'group' || c.state === 'reserved') return;
  if (isDrainingNow()) {
    const t = C.validTime(CFG.updateTime) || '00:00';
    send(c, { t: 'maintenance', msg: '服务器每日维护更新中（' + t + ' 前 5 分钟起暂停新接入），恢复后自动排队' });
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
  c.smode = CFG.serverMode === 'host' ? 'host' : 'match';
  c.kt = Math.max(1, Math.min(100, Math.round(Number(d.kt) || 20)));
  c.prefer = (typeof d.prefer === 'string' && /^[a-f0-9]{8,32}$/.test(d.prefer)) ? d.prefer : '';
  c.queuedAt = Date.now();
  c.gid = selfNodeId() + '_' + rndHex(6);

  // 限流：超过最大载荷 / 托管房间满载 → 进入限流等待队列排队
  if (!canAdmitNow(c)) {
    c.state = 'limit';
    c.limitReason = (c.smode === 'host' && hostRunner.rooms.size >= (CFG.maxHostRooms || 4)) ? 'rooms' : 'load';
    limitQueue.push(c);
    sendLimitPositions();
    return;
  }
  admitClientToQueue(c);
}

// 选择一批玩家（含 prefer 优先重聚），与原版单服算法一致
function pickBatchFromList(list, need) {
  const arr = list.slice().sort((a, b) => (a.ts - b.ts) || String(a.gid).localeCompare(String(b.gid)));
  if (arr.length < need) return null;
  const picked = [];
  const seed = arr[0];
  picked.push(seed);
  if (seed.prefer) {
    for (let i = 1; i < arr.length && picked.length < need; i++) if (arr[i].prefer === seed.prefer) picked.push(arr[i]);
  }
  for (let i = 0; i < arr.length && picked.length < need; i++) if (!picked.includes(arr[i])) picked.push(arr[i]);
  return picked;
}

function tryMatch(key) {
  const q = queues.get(key);
  if (!q) return;
  const parts = String(key).split('|');
  const gm = parts[0], size = +parts[1] || 2, mt = parts[2];
  const need = size || 2;
  let formed = 0;
  for (;;) {
    const list = [...q.values()].filter((c) => c.state === 'queue' && !c.groupId);
    if (list.length < need) break;
    const batchItems = pickBatchFromList(list.map((c) => ({ gid: c.gid || c.cid, ts: c.queuedAt || 0, prefer: c.prefer, ref: c })), need);
    if (!batchItems) break;
    const picked = batchItems.map((x) => x.ref);
    for (const c of picked) { q.delete(c.cid); }
    if (CFG.serverMode === 'host' || picked[0].smode === 'host') {
      // 托管模式满房时不建组（理论上 doQueue 已拦截，双保险放回限流队列）
      if (hostRunner.rooms.size >= (CFG.maxHostRooms || 4)) {
        for (const c of picked) { c.state = 'limit'; c.limitReason = 'rooms'; limitQueue.push(c); }
        sendLimitPositions();
        break;
      }
      const kt = picked[0].kt || 20;
      const entries = picked.map((c) => ({ gid: c.gid, name: c.name, homeNode: selfNodeId(), localC: c, kt: c.kt }));
      createUnifiedGroup({ gm, size, mt, smode: 'host', kt, entries });
    } else {
      createLocalMatchGroup(picked);
    }
    formed++;
  }
  if (!q.size) queues.delete(key);
  broadcastQueueInfo(key);
  if (formed) log('本地成组', formed, '个（key=' + key + '）');
}

// 纯本地「纯匹配」组（与 v2.1 行为完全一致）
function createLocalMatchGroup(list) {
  const gm = list[0].key.split('|')[0], size = list[0].key.split('|')[1] | 0, mt = list[0].key.split('|')[2];
  const id = 'g' + rndHex(6);
  const hostIdx = crypto.randomInt(list.length);
  const players = new Map();
  const memberList = [];
  list.forEach((p, i) => {
    const memberId = 'm' + (i + 1);
    p.state = 'group'; p.memberId = memberId; p.groupId = id; p.prefer = '';
    players.set(memberId, p);
    memberList.push({ id: memberId, name: p.name || '玩家' });
  });
  const hostId = 'm' + (hostIdx + 1);
  const group = {
    id, gm, size, mt, smode: 'match', kt: 20, hostId, players, memberList,
    remoteMembers: new Map(), ownerNode: selfNodeId(), isCross: false,
    state: mt === 'dm' ? 'rules' : 'connecting', timer: null,
  };
  groups.set(id, group);
  stats.matched++;
  for (const p of players.values()) {
    send(p, { t: 'matched', groupId: id, you: p.memberId, hostId, ktRequired: mt === 'dm', members: publicMembers(group), rtSec: CFG.rulesTimeoutSec });
  }
  if (group.state === 'rules') {
    group.timer = setTimeout(() => { if (group.state === 'rules') dissolveGroup(group, '房主未在限时内确认击杀目标'); }, CFG.rulesTimeoutSec * 1000);
  } else startGroup(group);
}

// 统一组创建（支持跨服多 homeNode 与托管模式 smode='host'）
function createUnifiedGroup(opts) {
  const { gm, size, mt, smode, entries } = opts;
  const id = 'g' + rndHex(6);
  const kt = Math.max(1, Math.min(100, Math.round(Number(opts.kt) || 20)));
  const hostIdx = crypto.randomInt(entries.length);
  const players = new Map(), remoteMembers = new Map(), homes = new Map();
  const memberList = [];

  entries.forEach((e, i) => {
    const memberId = 'm' + (i + 1);
    e.memberId = memberId;
    homes.set(memberId, e.homeNode);
    memberList.push({ id: memberId, name: e.name || '玩家', homeNode: e.homeNode });
    if (e.homeNode === selfNodeId() && e.localC) {
      const c = e.localC;
      c.state = 'group'; c.groupId = id; c.memberId = memberId; c.prefer = ''; c.claimGroupId = '';
      players.set(memberId, c);
    } else {
      remoteMembers.set(memberId, e.homeNode);
    }
  });

  const group = {
    id, gm, size, mt, smode, kt: smode === 'host' ? kt : 20, hostId: 'm' + (hostIdx + 1),
    players, remoteMembers, homes, memberList, ownerNode: selfNodeId(),
    isCross: remoteMembers.size > 0 || [...players.values()].some((p) => p.smode !== smode) || remoteMembers.size > 0,
    state: smode === 'host' ? 'hostStarting' : (mt === 'dm' ? 'rules' : 'connecting'), timer: null,
  };
  group.isCross = remoteMembers.size > 0 || (group.isCross === true);
  groups.set(id, group);
  stats.matched++;

  // 通知各远端归属节点建立镜像（把本组在该节点的玩家与全组路由映射下发）
  const homesSet = [...new Set(remoteMembers.values())];
  for (const hn of homesSet) {
    const items = [];
    for (const [mid, hnode] of homes) {
      const g = memberList.find((m) => m.id === mid);
      // 找到该成员对应的本地票号 gid（仅本地成员需要 gid 映射，远端成员 homeNode 非本机）
      items.push({ memberId: mid, homeNode: hnode, local: hnode === hn });
    }
    // 本地成员对应的 gid 映射传给拥有它们的归属节点（非本机 remoteMembers 存的是 homeNode，需要 gid 字段在 entries 中）
  }
  // 更精确：entries 中已带原始 gid，对每个远端归属节点下发它能识别的本机玩家 gid 列表与全组 home 路由
  const allGidByMember = new Map(entries.map((e) => [e.memberId, e.gid]));
  for (const hn of homesSet) {
    const attachItems = [];
    entries.forEach((e) => { attachItems.push({ memberId: e.memberId, homeNode: e.homeNode, gid: e.homeNode === hn ? e.gid : '' }); });
    cluster.sendToNode(hn, {
      t: 'cgAttach', groupId: id, ownerNode: selfNodeId(), gm, size, mt, kt: group.kt, smode,
      items: attachItems,
    });
  }

  if (smode === 'host') {
    launchHostedRoom(group).catch((e) => {
      log('[host] 托管房间创建异常：', e && e.message);
      failHostedGroup(group, '服务器托管环境未就绪：' + ((e && e.message) || e));
    });
    return group;
  }

  // 纯匹配模式跨服组：与本地组走完全一致的 matched / rules / start 流程（消息经 deliverGroupMember 路由）
  for (const mid of allGroupIds(group)) {
    deliverGroupMember(group, mid, {
      t: 'matched', groupId: id, you: mid, hostId: group.hostId, ktRequired: mt === 'dm',
      members: publicMembers(group), rtSec: CFG.rulesTimeoutSec,
    });
  }
  if (group.state === 'rules') {
    group.timer = setTimeout(() => { if (group.state === 'rules') dissolveGroup(group, '房主未在限时内确认击杀目标'); }, CFG.rulesTimeoutSec * 1000);
  } else startGroup(group);
  return group;
}

// ---------------- 组消息路由与状态同步 ----------------
function applyOutgoingToLocal(c, payload) {
  if (!c || !payload) return;
  const t = payload.t;
  const oldGid = c.groupId;
  if (t === 'done' || t === 'requeue' || t === 'cancelled' || t === 'hostFailed') {
    c.state = 'idle'; c.groupId = null; c.memberId = '';
    if (oldGid && groupRefs.has(oldGid)) {
      const ref = groupRefs.get(oldGid);
      for (const [mid, cc] of ref.local) if (cc === c) ref.local.delete(mid);
      if (ref.local.size === 0) groupRefs.delete(oldGid);
    }
  } else if (t === 'hostStart') {
    c.state = 'hosted'; c.groupId = null; c.memberId = '';
    if (oldGid && groupRefs.has(oldGid)) {
      const ref = groupRefs.get(oldGid);
      for (const [mid, cc] of ref.local) if (cc === c) ref.local.delete(mid);
      if (ref.local.size === 0) groupRefs.delete(oldGid);
    }
  }
}

function deliverGroupMember(g, memberId, payload) {
  if (!g) return;
  const localC = g.players && g.players.get(memberId);
  if (localC) {
    applyOutgoingToLocal(localC, payload);
    send(localC, payload);
    return;
  }
  const homeNode = (g.homes && g.homes.get(memberId)) || (g.remoteMembers && g.remoteMembers.get(memberId));
  if (homeNode && homeNode !== selfNodeId()) {
    cluster.sendToNode(homeNode, { t: 'cgDeliver', groupId: g.id, memberId, payload });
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
  for (const mid of allGroupIds(group)) deliverGroupMember(group, mid, msg);
  group.timer = setTimeout(() => {
    if (group.state === 'connecting') dissolveGroup(group, '部分玩家未能在限时内完成 P2P 连接');
  }, CFG.connectTimeoutSec * 1000);
}

function doneGroup(group) {
  if (!group || group.state !== 'connecting') return;
  group.state = 'done';
  stats.completed++;
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  groups.delete(group.id);
  const remoteHomes = new Set(group.remoteMembers ? group.remoteMembers.values() : []);
  for (const mid of allGroupIds(group)) deliverGroupMember(group, mid, { t: 'done' });
  for (const hn of remoteHomes) cluster.sendToNode(hn, { t: 'cgGroupClosed', groupId: group.id });
  log('匹配完成，已通知全组断开匹配服（组 ' + group.id + '，人数 ' + allGroupIds(group).length + (group.isCross ? '，跨服组' : '') + '）');
  drainLimitQueue();
  scheduleCrossMatch();
}

function dissolveGroup(group, reason, excludeCid, excludeMemberId) {
  if (!group || !groups.has(group.id) || group.state === 'done') return;
  groups.delete(group.id);
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  group.state = 'done';
  stats.requeue++;
  const remoteHomes = new Set(group.remoteMembers ? group.remoteMembers.values() : []);
  let aliveCount = 0;
  for (const mid of allGroupIds(group)) {
    const lc = group.players.get(mid);
    if (lc && !lc.closed && !lc.sock.destroyed) aliveCount++;
    else if (!lc) aliveCount++;
  }
  const prefer = aliveCount >= 2 ? rndHex(10) : '';
  for (const lc of (group.players ? group.players.values() : [])) {
    if (lc.state === 'group') { lc.state = 'idle'; lc.groupId = null; lc.memberId = ''; }
  }
  for (const mid of allGroupIds(group)) {
    const lc = group.players.get(mid);
    if (excludeMemberId && mid === excludeMemberId) { if (lc) send(lc, { t: 'cancelled' }); continue; }
    if (excludeCid && lc && lc.cid === excludeCid) { send(lc, { t: 'cancelled' }); continue; }
    deliverGroupMember(group, mid, { t: 'requeue', reason: reason || '匹配未完成，重新排队', preferToken: prefer });
  }
  for (const hn of remoteHomes) cluster.sendToNode(hn, { t: 'cgGroupClosed', groupId: group.id });
  drainLimitQueue();
  scheduleCrossMatch();
}

function onClientGone(c) {
  c.closed = true;
  if (clients.has(c.cid)) {
    clients.delete(c.cid);
    const n = (ipCounts.get(c.ip) || 1) - 1;
    if (n <= 0) ipCounts.delete(c.ip); else ipCounts.set(c.ip, n);
  }
  if (c.gid && gidIndex.get(c.gid) === c) {
    if (c.state !== 'group' || !groups.has(c.groupId)) gidIndex.delete(c.gid);
  }
  if (c.state === 'limit') {
    const i = limitQueue.indexOf(c); if (i >= 0) limitQueue.splice(i, 1);
    sendLimitPositions();
  }
  if (c.state === 'queue') removeFromQueue(c);
  else if (c.state === 'group' && c.groupId) {
    const g = groups.get(c.groupId);
    const ref = groupRefs.get(c.groupId);
    const mid = c.memberId;
    c.state = 'idle'; c.groupId = null; c.memberId = '';
    if (g) dissolveGroup(g, '有玩家掉线');
    else if (ref) {
      ref.local.delete(mid);
      if (ref.ownerNode && ref.ownerNode !== selfNodeId()) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: mid, kind: 'gone' });
      if (ref.local.size === 0) groupRefs.delete(ref.id);
    }
  } else { if (c.state !== 'hosted') c.state = 'idle'; }
  drainLimitQueue();
}

// ---------------- 托管一体模式：开房与投递 hostStart ----------------
async function launchHostedRoom(group) {
  group.state = 'hostStarting';
  const memberIds = allGroupIds(group);
  const roomRes = await hostRunner.openRoom({ gm: group.gm, size: group.size, mt: group.mt, kt: group.kt });
  if (group.state !== 'hostStarting') {
    // 期间组已被解散：立即回收刚开的房间
    hostRunner.closeRoom(roomRes.roomId, '组已解散', false);
    return;
  }
  const roomId = roomRes.roomId;
  const slots = roomRes.slots;
  const slotOf = new Map(memberIds.map((mid, i) => [mid, slots[i]]));

  // 跨服玩家：通知其归属节点 A 为本节点的房主房间建立透明隧道映射（玩家连本地 A 的 /play 即可）
  const homesList = [...new Set(group.remoteMembers.values())];
  for (const hn of homesList) {
    const keys = [];
    for (const [mid, hnode] of group.homes) if (hnode === hn) keys.push(slotOf.get(mid));
    cluster.sendToNode(hn, { t: 'playTunnelAdd', roomId, keys, ownerNode: selfNodeId(), ownerUrl: cluster.selfBaseUrl() });
  }

  for (const mid of memberIds) {
    deliverGroupMember(group, mid, {
      t: 'hostStart', roomId, key: slotOf.get(mid),
      gm: group.gm, size: group.size, mt: group.mt, kt: group.kt, serverMode: 'host',
    });
  }
  stats.completed++;
  if (groups.has(group.id)) groups.delete(group.id);
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  // 清理远端非协调者镜像（本地 applyOutgoingToLocal 已自动清本地）
  for (const hn of homesList) cluster.sendToNode(hn, { t: 'cgGroupClosed', groupId: group.id });
  log('[host] 已为 ' + memberIds.length + ' 名玩家分配服务器托管房主房间 ' + roomId + '，匹配阶段结束');
  drainLimitQueue();
  scheduleCrossMatch();
}

function failHostedGroup(group, msg) {
  if (!group) return;
  for (const mid of allGroupIds(group)) deliverGroupMember(group, mid, { t: 'hostFailed', msg: String(msg || '托管房间启动失败').slice(0, 120) });
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  groups.delete(group.id);
  for (const hn of new Set(group.remoteMembers.values())) cluster.sendToNode(hn, { t: 'cgGroupClosed', groupId: group.id });
  drainLimitQueue();
}

function onHostRoomClosed(roomId, reason) {
  roomRoutes.delete(roomId);
  // 通知所有集群成员清理该房间的中继映射（无房间的节点收到为无操作）
  try { cluster.broadcastMesh({ t: 'playTunnelDel', roomId }); } catch (e) {}
  drainLimitQueue();
}

// ---------------- 跨服队列摘要 gossip 与预约锁撮合 ----------------
let crossMatchTimer = null, gossipTimer = null;

function localQueueCkEntries() {
  const out = new Map();   // ck -> [{ gid, name, ts, kt, prefer, homeNode, c }]
  for (const [key, map] of queues) {
    for (const c of map.values()) {
      if (c.state !== 'queue' || c.closed) continue;
      const ck = key + '|' + (c.smode || CFG.serverMode);
      if (!out.has(ck)) out.set(ck, []);
      out.get(ck).push({ gid: c.gid || c.cid, name: c.name || '玩家', ts: c.queuedAt || Date.now(), kt: c.kt || 20, prefer: c.prefer || '', homeNode: selfNodeId(), c });
    }
  }
  return out;
}

function scheduleQueueGossip(now) {
  if (!cluster.isEnabled() || cluster.links.size === 0) return;
  const sendOne = () => {
    if (!cluster.isEnabled() || cluster.links.size === 0) return;
    const entries = localQueueCkEntries();
    const queuesObj = {};
    for (const [ck, arr] of entries) {
      queuesObj[ck] = arr.map((x) => ({ gid: x.gid, name: x.name, ts: x.ts, kt: x.kt, prefer: x.prefer }));
    }
    cluster.broadcastMesh({ t: 'qGossip', fromNode: selfNodeId(), queues: queuesObj });
  };
  if (now) sendOne();
  else if (!gossipTimer) {
    gossipTimer = setTimeout(() => { gossipTimer = null; sendOne(); }, 300);
    if (gossipTimer.unref) gossipTimer.unref();
  }
}

function scheduleCrossMatch() {
  if (!cluster.isEnabled() || cluster.links.size === 0) return;
  if (crossMatchTimer) return;
  crossMatchTimer = setTimeout(() => { crossMatchTimer = null; tryCrossMatchAll(); }, 700);
  if (crossMatchTimer.unref) crossMatchTimer.unref();
}

// 本节点收到预约请求：原子预留（要么全部预留成功，要么一个不动）
function localReserveBatch(gids, groupId) {
  const list = [];
  for (const gid of (gids || [])) {
    const c = gidIndex.get(gid);
    if (!c || c.closed || c.state !== 'queue' || !queues.get(c.key) || !queues.get(c.key).has(c.cid)) return { ok: false, gids: [] };
    list.push(c);
  }
  for (const c of list) {
    const q = queues.get(c.key);
    if (q) q.delete(c.cid);
    c.state = 'reserved'; c.claimGroupId = groupId;
    send(c, { t: 'queueInfo', count: q ? q.size : 0, need: c.size });
  }
  for (const c of list) broadcastQueueInfo(c.key);
  scheduleQueueGossip(true);
  return { ok: true, gids: list.map((c) => c.gid) };
}

function localReleaseReserve(groupId, gids) {
  const touchedKeys = new Set();
  for (const c of clients.values()) {
    if (c.closed || c.state !== 'reserved' || c.claimGroupId !== groupId) continue;
    if (gids && gids.length && !gids.includes(c.gid)) continue;
    c.state = 'queue'; c.claimGroupId = '';
    if (!queues.has(c.key)) queues.set(c.key, new Map());
    queues.get(c.key).set(c.cid, c);
    touchedKeys.add(c.key);
  }
  for (const k of touchedKeys) { broadcastQueueInfo(k); tryMatch(k); }
}

async function tryCrossMatchAll() {
  if (!cluster.isEnabled() || cluster.links.size === 0) return;
  // 清理超时的远端队列摘要（>8s 未刷新视为掉线）
  const now = Date.now();
  for (const [fn, map] of remoteQs) {
    for (const [ck, v] of map) if (now - v.ts > 8000) map.delete(ck);
  }

  const mergedByCk = new Map();   // ck -> Map<gid, item>
  const localEntries = localQueueCkEntries();
  for (const [ck, arr] of localEntries) {
    if (!mergedByCk.has(ck)) mergedByCk.set(ck, new Map());
    for (const it of arr) mergedByCk.get(ck).set(it.gid, it);
  }
  for (const [fn, map] of remoteQs) {
    for (const [ck, v] of map) {
      if (!mergedByCk.has(ck)) mergedByCk.set(ck, new Map());
      const m = mergedByCk.get(ck);
      for (const it of v.items) if (it && it.gid && !m.has(it.gid)) m.set(it.gid, Object.assign({}, it, { homeNode: fn }));
    }
  }

  for (const [ck, map] of mergedByCk) {
    if (crossInFlight.has(ck)) continue;
    if (now < (crossCooldown.get(ck) || 0)) continue;
    const parts = ck.split('|');
    const gm = parts[0], size = +parts[1] || 2, mt = parts[2] === 'dm' ? 'dm' : 'elim', smode = parts[3] === 'host' ? 'host' : 'match';
    // 模式一致性保护：托管跨服组只在服务器同为 host 模式时撮合；纯匹配只与纯匹配跨服
    const list = [...map.values()].filter((it) => (smode === 'host' ? true : true));
    if (list.length < size) continue;
    const batch = pickBatchFromList(list, size);
    if (!batch || batch.length < size) continue;
    // 确定性协调者 = batch 中排队最早成员（ts,gid 排序第一）的归属服务器，避免多节点重复撮合同一批人
    const coordNode = batch[0].homeNode;
    if (coordNode !== selfNodeId()) continue;
    if (smode === 'host' && hostRunner.rooms.size >= (CFG.maxHostRooms || 4)) continue;

    crossInFlight.add(ck);
    formCrossBatch(ck, { gm, size, mt, smode }, batch).catch(() => {}).finally(() => {
      crossInFlight.delete(ck);
    });
    // 一轮每 ck 最多成一组，剩余留给下次 tick 防并发
  }
}

async function formCrossBatch(ck, meta, batch) {
  crossCooldown.set(ck, Date.now() + 2000);
  const groupId = 'g' + rndHex(6);
  const byHome = new Map();
  for (const it of batch) {
    if (!byHome.has(it.homeNode)) byHome.set(it.homeNode, []);
    byHome.get(it.homeNode).push(it);
  }
  // 1) 先锁本节点玩家
  const localItems = batch.filter((x) => x.homeNode === selfNodeId());
  const lRes = localReserveBatch(localItems.map((x) => x.gid), groupId);
  if (!lRes.ok) { crossCooldown.set(ck, Date.now() + 3000); return; }

  // 2) 向远端归属节点发预约并等待 Ack（all-or-nothing）
  const remoteNodes = [...byHome.keys()].filter((hn) => hn !== selfNodeId());
  const acks = new Map();
  await new Promise((resolve) => {
    const pr = {
      groupId, remoteNodes, acks,
      finish: (ok) => { if (pr.done) return; pr.done = true; clearTimeout(pr.timer); pendingReserves.delete(groupId); resolve(ok); },
      timer: setTimeout(() => pr.finish(false), 4500),
      done: false,
    };
    pendingReserves.set(groupId, pr);
    pr.timer.unref && pr.timer.unref();
    if (!remoteNodes.length) { pr.finish(true); return; }
    for (const hn of remoteNodes) {
      const gids = byHome.get(hn).map((x) => x.gid);
      cluster.sendToNode(hn, { t: 'cgReserve', groupId, gids });
    }
  });

  const allOk = remoteNodes.every((hn) => acks.get(hn) === true);
  if (!allOk) {
    localReleaseReserve(groupId, localItems.map((x) => x.gid));
    for (const hn of remoteNodes) cluster.sendToNode(hn, { t: 'cgRelease', groupId });
    crossCooldown.set(ck, Date.now() + 1800);
    log('跨服预约未全部成功，已释放预约重新排队尝试（key=' + ck + '）');
    return;
  }

  // 3) 全部预留成功 → 正式建组（组内 memberId 统一 m1..mN，对客户端与纯本地组完全一致）
  const kt = meta.smode === 'host' ? (batch[0].kt || 20) : 20;
  const entries = batch.map((it) => ({
    gid: it.gid, name: it.name, homeNode: it.homeNode,
    localC: it.homeNode === selfNodeId() ? (gidIndex.get(it.gid) || it.c || null) : null, kt: it.kt,
  }));
  createUnifiedGroup({ gm: meta.gm, size: meta.size, mt: meta.mt, smode: meta.smode, kt, entries });
  log('跨服撮合成功：key=' + ck + '，成员分布 ' + [...byHome.entries()].map(([hn, arr]) => (arr[0].nodeName || hn.slice(0, 4)) + ':' + arr.length + '人').join(' + '));
}

// ---------------- 跨服集群业务消息处理 ----------------
cluster.on('qGossip', (d, fromNode) => {
  const m = new Map();
  for (const [ck, arr] of Object.entries(d.queues || {})) {
    if (Array.isArray(arr)) m.set(ck, { items: arr, ts: Date.now() });
  }
  remoteQs.set(fromNode, m);
  scheduleCrossMatch();
});

cluster.on('cgReserve', (d, fromNode) => {
  const res = localReserveBatch(d.gids || [], d.groupId);
  cluster.sendToNode(fromNode, { t: 'cgReserveAck', groupId: d.groupId, ok: res.ok, gids: res.gids });
});

cluster.on('cgReserveAck', (d, fromNode) => {
  const pr = pendingReserves.get(d.groupId);
  if (!pr) return;
  pr.acks.set(fromNode, !!d.ok);
  if (pr.remoteNodes.every((hn) => pr.acks.has(hn))) pr.finish(true);
});

cluster.on('cgRelease', (d) => { localReleaseReserve(d.groupId); });

cluster.on('cgAttach', (d, fromNode) => {
  const ref = { id: String(d.groupId), ownerNode: d.ownerNode || fromNode, local: new Map(), memberHome: new Map() };
  for (const it of (d.items || [])) {
    ref.memberHome.set(it.memberId, it.homeNode || fromNode);
    if (it.homeNode === selfNodeId() && it.gid) {
      const c = gidIndex.get(it.gid);
      if (c && !c.closed) {
        // 本地预留玩家标记为 group 状态并绑定组内 memberId
        c.state = 'group'; c.groupId = ref.id; c.memberId = it.memberId; c.claimGroupId = '';
        ref.local.set(it.memberId, c);
      }
    }
  }
  groupRefs.set(ref.id, ref);
});

cluster.on('cgDeliver', (d, fromNode) => {
  const gid = String(d.groupId || '');
  // 1) 本节点若为组协调者，直接查权威组 g.players；2) 本节点若为非协调者归属服，查镜像 ref.local
  let c = null;
  const g = groups.get(gid);
  if (g && g.players) c = g.players.get(d.memberId) || null;
  let ref = null;
  if (!c) { ref = groupRefs.get(gid); if (ref) c = ref.local.get(d.memberId) || null; }
  if (!c || c.closed) return;
  applyOutgoingToLocal(c, d.payload);
  send(c, d.payload);
  if (ref && ref.local.size === 0) groupRefs.delete(ref.id);
});

cluster.on('cgGroupClosed', (d) => {
  const ref = groupRefs.get(String(d.groupId || ''));
  if (!ref) return;
  for (const [, c] of ref.local) { if (c.state === 'group') { c.state = 'idle'; c.groupId = null; c.memberId = ''; } }
  groupRefs.delete(ref.id);
});

cluster.on('cgEvent', (d, fromNode) => {
  const g = groups.get(String(d.groupId || ''));
  if (!g) return;
  if (d.kind === 'gone') dissolveGroup(g, '有玩家掉线');
  else if (d.kind === 'abort') dissolveGroup(g, '有玩家连接异常，整组重新匹配');
  else if (d.kind === 'cancelSkip') dissolveGroup(g, '有玩家取消了匹配', '', d.memberId);
  else if (d.kind === 'rules') {
    if (g.state === 'rules' && d.memberId === g.hostId) {
      const n = Math.round(Number(d.kt));
      g.kt = Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 20;
      startGroup(g);
    }
  } else if (d.kind === 'done') {
    if (g.state === 'connecting' && d.memberId === g.hostId) doneGroup(g);
  }
});

cluster.on('playTunnelAdd', (d) => {
  if (!d.roomId) return;
  roomRoutes.set(String(d.roomId), {
    ownerNode: d.ownerNode || '', ownerUrl: normalizeWsBase(d.ownerUrl || ''),
    keys: new Set(Array.isArray(d.keys) ? d.keys : []), createdAt: Date.now(),
  });
});
cluster.on('playTunnelDel', (d) => { if (d && d.roomId) roomRoutes.delete(String(d.roomId)); });

// 周期任务：限流队列巡检放行、跨服撮合巡检、队列摘要周期广播、跨服房间路由过期清理
setInterval(() => { try { drainLimitQueue(); } catch (e) {} }, 1000).unref();
setInterval(() => { try { tryCrossMatchAll(); } catch (e) {} }, 1500).unref();
setInterval(() => { try { if (cluster.isEnabled() && cluster.links.size) scheduleQueueGossip(true); } catch (e) {} }, 1500).unref();
setInterval(() => {
  const now = Date.now();
  for (const [rid, r] of roomRoutes) if (now - r.createdAt > 3 * 3600 * 1000) roomRoutes.delete(rid);
  // 跨服已接入托管游戏的玩家若走了中继，不占本机 groupRefs
  for (const [gid, map] of remoteQs) for (const [ck, v] of map) if (now - v.ts > 12000) map.delete(ck);
}, 30000).unref();

// ---------------- 客户端匹配 WS 消息处理 ----------------
function handleMessage(c, text) {
  if (c.aclChecking) { c._heldMsg = text; return; }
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
      send(c, { t: 'welcome', proto: PROTO, ver: SERVER_VERSION, draining: isDrainingNow(), serverMode: CFG.serverMode, maxLoad: CFG.maxLoad, note: CFG.serverNote || '' });
    } else {
      send(c, { t: 'err', code: 'proto', msg: '协议版本不一致，请升级游戏版本后重试' });
      closeConn(c);
    }
    return;
  }

  switch (d.t) {
    case 'ping': send(c, { t: 'pong', ts: d.ts }); break;
    case 'queue': doQueue(c, d); break;
    case 'cancel': {
      if (c.state === 'limit') {
        const i = limitQueue.indexOf(c); if (i >= 0) limitQueue.splice(i, 1);
        c.state = 'idle'; c.limitReason = ''; c._limitSig = '';
        send(c, { t: 'cancelled' }); drainLimitQueue();
      } else if (c.state === 'queue') {
        removeFromQueue(c); send(c, { t: 'cancelled' }); drainLimitQueue();
      } else if (c.state === 'group' && c.groupId) {
        const g = groups.get(c.groupId);
        const ref = groupRefs.get(c.groupId);
        const mid = c.memberId;
        if (g) {
          dissolveGroup(g, '有玩家取消了匹配', c.cid, mid);
        } else if (ref) {
          ref.local.delete(mid);
          c.state = 'idle'; c.groupId = null; c.memberId = '';
          send(c, { t: 'cancelled' });
          cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: mid, kind: 'cancelSkip' });
          if (ref.local.size === 0) groupRefs.delete(ref.id);
        }
      }
      break;
    }
    case 'rules': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (g) {
        if (g.state !== 'rules' || c.memberId !== g.hostId) break;
        const n = Math.round(Number(d.kt));
        g.kt = Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 20;
        startGroup(g);
      } else {
        const ref = groupRefs.get(c.groupId);
        if (ref) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: c.memberId, kind: 'rules', kt: d.kt });
      }
      break;
    }
    case 'sdp': {
      if (c.state !== 'group' || !c.groupId) break;
      const data = d.data;
      if (typeof data !== 'string' || !data.length || data.length > MAX_SDP_LEN || !/^[A-Za-z0-9+/=]+$/.test(data)) break;
      const toId = String(d.to || '');
      const g = groups.get(c.groupId);
      if (g) {
        if (!g.players.has(toId) && !(g.homes && g.homes.has(toId))) break;
        deliverGroupMember(g, toId, { t: 'sdp', from: c.memberId, data });
      } else {
        const ref = groupRefs.get(c.groupId);
        if (!ref) break;
        const targetHome = ref.memberHome.get(toId);
        if (!targetHome) break;
        if (targetHome === selfNodeId() && ref.local.has(toId)) send(ref.local.get(toId), { t: 'sdp', from: c.memberId, data });
        else cluster.sendToNode(targetHome, { t: 'cgDeliver', groupId: ref.id, memberId: toId, payload: { t: 'sdp', from: c.memberId, data } });
      }
      break;
    }
    case 'abort': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (g) dissolveGroup(g, '有玩家连接异常，整组重新匹配');
      else { const ref = groupRefs.get(c.groupId); if (ref) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: c.memberId, kind: 'abort' }); }
      break;
    }
    case 'done': {
      if (c.state !== 'group' || !c.groupId) break;
      const g = groups.get(c.groupId);
      if (g) { if (g.state === 'connecting' && c.memberId === g.hostId) doneGroup(g); }
      else { const ref = groupRefs.get(c.groupId); if (ref) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: c.memberId, kind: 'done' }); }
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
    port: boundSvcPort || CFG.port, adminPort: boundAdmPort || CFG.adminPort,
    domain: CFG.domain || '', httpsPort: CFG.httpsPort || 443,
    adminUser: CFG.adminUser, serverNote: CFG.serverNote, connectTimeoutSec: CFG.connectTimeoutSec,
    rulesTimeoutSec: CFG.rulesTimeoutSec, heartbeatTimeoutSec: CFG.heartbeatTimeoutSec,
    maxConnsPerIp: CFG.maxConnsPerIp, msgRatePerSec: CFG.msgRatePerSec,
    maintenanceEnabled: CFG.maintenanceEnabled, updateTime: CFG.updateTime, autoUpdate: CFG.autoUpdate,
    serverMode: CFG.serverMode, maxLoad: CFG.maxLoad, maxHostRooms: CFG.maxHostRooms,
    aclMode: CFG.aclMode, aclFailOpen: CFG.aclFailOpen, geoipUrl: CFG.geoipUrl,
    ddnsEnabled: CFG.ddnsEnabled, ddnsProvider: CFG.ddnsProvider, ddnsDomain: CFG.ddnsDomain,
    ddnsCred: CFG.ddnsCred ? '********' : '', hasDdnsCred: !!CFG.ddnsCred, ddnsWebhookUrl: CFG.ddnsWebhookUrl, ddnsIntervalMin: CFG.ddnsIntervalMin,
    clusterEnabled: CFG.clusterEnabled, nodeName: CFG.nodeName, nodePublicUrl: CFG.nodePublicUrl,
    clusterSeedsText: CFG.clusterSeedsText, clusterMaxRttMs: CFG.clusterMaxRttMs, clusterMaxLossPct: CFG.clusterMaxLossPct,
    clusterRetrySec: CFG.clusterRetrySec,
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
    port: 8788, adminPort: 8789, domain: '', httpsPort: 443,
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
    for (const k in s) { if (!(k in o) && Object.prototype.toString.call(s[k]) !== '[object Function]') o[k] = s[k]; }
    o.port = clampPort(s.port != null ? s.port : def.port, 8788);
    o.adminPort = clampPort(s.adminPort != null ? s.adminPort : def.adminPort, 8789);
    if (o.port === o.adminPort) o.adminPort = o.port === 8789 ? 8790 : 8789;
    o.domain = String(s.domain || '').trim().toLowerCase().slice(0, 120);
    o.httpsPort = Number.isFinite(Math.round(Number(s.httpsPort))) ? Math.max(1, Math.min(65535, Math.round(Number(s.httpsPort)))) : 443;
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
    const need = ['common.js', 'cli.js', 'admin.html', 'domain.sh', 'wsutil.js', 'wsclient.js', 'acl.js', 'ddns.js', 'cluster.js', 'host-runner.js', 'host-setup.sh', 'game-bundle.tar.gz'].filter((f) => {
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
        fs.chmodSync(tmp, (f === 'cli.js' || f.endsWith('.sh')) ? 0o755 : 0o644);
        fs.renameSync(tmp, path.join(dir, f));
        log('自补齐缺失文件成功：' + f);
      }
      adminHtmlCache = null;
      try { hostRunner.ensureGameExtracted(); } catch (e) {}
      if (fs.existsSync(path.join(dir, 'cli.js'))) {
        try { fs.chmodSync(path.join(dir, 'cli.js'), 0o755); fs.symlinkSync(path.join(dir, 'cli.js'), cliLink); log('已建立命令行工具软链 ' + cliLink); } catch (e) {}
      }
      if (fs.existsSync(path.join(dir, 'domain.sh'))) {
        try { fs.chmodSync(path.join(dir, 'domain.sh'), 0o755); } catch (e) {}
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
      config: publicConfig(), updating: updatingNow, lastUpdateLog, runtimeNotice, domainOpRunning,
      loadNow: loadUsed(), maxLoad: CFG.maxLoad, limitQueued: limitQueue.length,
      acl: acl.status(), ddns: ddns.status(), cluster: cluster.status(), host: hostRunner.status(),
      serverMode: CFG.serverMode,
    });
  }

  if (pathname === '/admin/api/config') {
    return readBody(req, 16384, (err, d) => {
      if (err || !d || typeof d !== 'object') return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const patch = {};
        for (const key in C.CONFIG_META) {
          if (!Object.prototype.hasOwnProperty.call(d, key)) continue;
          if ((key === 'ddnsCred' || key === 'clusterKey') && d[key] === '********') continue;
          patch[key] = C.parseConfigValue(key, d[key]);
        }
        if ((patch.port != null || patch.adminPort != null) && (patch.port || CFG.port) === (patch.adminPort || CFG.adminPort)) {
          return json(res, { ok: false, msg: '服务端口与后台端口不能相同，请换一个端口' }, 400);
        }
        const portTouched = patch.port != null || patch.adminPort != null;
        saveConfig(patch);
        log('后台修改配置已热生效：' + Object.keys(patch).join(','));
        if (!portTouched) return json(res, { ok: true, config: publicConfig() });
        // 端口变更：立即尝试绑定新端口（若占用则自动回退原端口并在响应里说明）
        return rebindPorts().then(() => {
          const failed = (patch.port != null && patch.port !== boundSvcPort) || (patch.adminPort != null && patch.adminPort !== boundAdmPort);
          if (failed) return json(res, { ok: false, msg: runtimeNotice || '端口已被占用，已保持原端口，请切换其它端口', config: publicConfig() }, 409);
          return json(res, { ok: true, config: publicConfig(), msg: '端口已切换生效' });
        }).catch((e) => json(res, { ok: false, msg: '端口切换失败：' + (e && e.message || e) }, 500));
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
  if (pathname === '/admin/api/domain') {
    return readBody(req, 8192, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      runDomainOp(String(d.action || ''), String(d.domain || ''), d.httpsPort, (res2) => json(res, res2));
    });
  }
  if (pathname === '/admin/api/acl') {
    return readBody(req, 16384, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const act = String(d.action || 'list');
        if (act === 'list') return json(res, { ok: true, acl: acl.status() });
        if (act === 'mode') { acl.setMode(d.mode); log('后台修改黑白名单模式为 ' + CFG.aclMode); return json(res, { ok: true, acl: acl.status() }); }
        if (act === 'add') { const r = acl.addRule(d.value, d.ruleAction || d.act || 'block', d.note, d.type); log('新增黑白名单规则 ' + r.action + ' ' + r.type + '=' + r.value); return json(res, { ok: true, rule: r, acl: acl.status() }); }
        if (act === 'del') { const r = acl.removeRule(d.id || d.value); return json(res, { ok: true, removed: r.removed, acl: acl.status() }); }
        if (act === 'toggle') { acl.setEnabled(d.id, d.enabled !== false); return json(res, { ok: true, acl: acl.status() }); }
        if (act === 'clear') { acl.clearRules(); return json(res, { ok: true, acl: acl.status() }); }
        if (act === 'test') { const r = await acl.testIp(d.ip); return json(res, { ok: true, result: r }); }
        return json(res, { ok: false, msg: '未知 ACL 操作' }, 400);
      } catch (e) { return json(res, { ok: false, msg: e.message || 'ACL 操作失败' }, 400); }
    });
  }
  if (pathname === '/admin/api/ddns') {
    return readBody(req, 8192, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (d.action === 'status') return json(res, { ok: true, ddns: ddns.status() });
      if (d.action === 'run') {
        const r = await ddns.runNow(true);
        log('后台手动触发 DDNS：' + r.msg);
        return json(res, { ok: true, result: { ok: !!r.ok, msg: r.msg || '', ip: r.ip || '' }, ddns: ddns.status() });
      }
      return json(res, { ok: false, msg: '未知 DDNS 操作' }, 400);
    });
  }
  if (pathname === '/admin/api/cluster') {
    return readBody(req, 8192, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const act = String(d.action || 'status');
        if (act === 'status') return json(res, { ok: true, cluster: cluster.status() });
        if (act === 'revealKey') return json(res, { ok: true, key: CFG.clusterKey });
        if (act === 'setKey') {
          const k = String(d.key || '').trim();
          if (!/^[A-Za-z0-9_-]{6,64}$/.test(k)) return json(res, { ok: false, msg: '密钥需为 6~64 位字母数字/下划线/短横线' }, 400);
          cluster.leaveCluster();
          saveConfig({ clusterKey: k });
          cluster._scheduleMeshEnsure();
          return json(res, { ok: true, cluster: cluster.status(), msg: '集群密钥已修改，正在按新密钥重新连接' });
        }
        if (act === 'join') {
          saveConfig({ clusterEnabled: true });
          cluster._refreshState();
          const r = await cluster.joinViaSeeds(true);
          return json(res, { ok: true, result: r, cluster: cluster.status() });
        }
        if (act === 'leave') { cluster.leaveCluster(); return json(res, { ok: true, cluster: cluster.status() }); }
        if (act === 'kick') { cluster.kickMember(d.nodeId); return json(res, { ok: true, cluster: cluster.status() }); }
        if (act === 'probe') {
          const r = await cluster.measurePeer(d.url);
          return json(res, { ok: true, result: r, maxRttMs: CFG.clusterMaxRttMs, maxLossPct: CFG.clusterMaxLossPct });
        }
        if (act === 'addSeed') {
          const raw = normalizeWsBase(d.url || '');
          if (!raw || !/^wss?:\/\//i.test(raw)) return json(res, { ok: false, msg: '请输入有效的 ws:// 或 wss:// 地址' }, 400);
          const cur = String(CFG.clusterSeedsText || '').split(',').map((x) => x.trim()).filter(Boolean);
          if (!cur.includes(raw)) cur.push(raw);
          saveConfig({ clusterSeedsText: cur.join(',') });
          cluster._scheduleMeshEnsure();
          return json(res, { ok: true, cluster: cluster.status() });
        }
        return json(res, { ok: false, msg: '未知集群操作' }, 400);
      } catch (e) { return json(res, { ok: false, msg: e.message || '集群操作失败' }, 400); }
    });
  }
  if (pathname === '/admin/api/host') {
    return readBody(req, 8192, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (d.action === 'status') return json(res, { ok: true, host: hostRunner.status() });
      if (d.action === 'setup') {
        runHostSetup((r) => json(res, r));
        return;
      }
      return json(res, { ok: false, msg: '未知托管操作' }, 400);
    });
  }
  return json(res, { ok: false, msg: '接口不存在' }, 404);
}

// 托管环境一键安装（调用 host-setup.sh）
let hostSetupRunning = false, hostSetupLastLog = '';
function runHostSetup(cb) {
  if (hostSetupRunning) return cb({ ok: false, msg: '另一个托管环境安装任务正在运行中' });
  const script = path.join(__dirname, 'host-setup.sh');
  if (!fs.existsSync(script)) return cb({ ok: false, msg: '缺少 host-setup.sh（请先执行 sudo skyduel-match update）' });
  hostSetupRunning = true;
  try {
    const p = spawn('bash', [script, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', errS = '';
    p.stdout.on('data', (c) => { out += c; if (out.length > 200000) out = out.slice(-100000); });
    p.stderr.on('data', (c) => { errS += c; });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, 600000);
    p.on('exit', (code) => {
      clearTimeout(timer);
      hostSetupRunning = false;
      const lines = out.trim().split('\n').filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) { try { parsed = JSON.parse(lines[i]); break; } catch (e) {} }
      hostSetupLastLog = out.slice(-2000) + errS.slice(-1000);
      if (!parsed) return cb({ ok: code === 0, msg: code === 0 ? '托管环境安装完成' : '安装脚本执行失败（code=' + code + '）', log: hostSetupLastLog });
      if (parsed.ok) hostRunner.status();
      cb(parsed);
    });
    p.on('error', (e) => { clearTimeout(timer); hostSetupRunning = false; cb({ ok: false, msg: '无法执行安装脚本：' + e.message }); });
  } catch (e) { hostSetupRunning = false; cb({ ok: false, msg: e.message }); }
}

// ---------------- 域名绑定 / 检测 / 解绑（调用 domain.sh，异步不阻塞 WS 撮合） ----------------
let domainOpRunning = false;
function domainScriptPath() {
  return process.env.MM_DOMAIN_SCRIPT || path.join(__dirname, 'domain.sh');
}
function runDomainOp(action, rawDomain, rawHttpsPort, cb) {
  if (domainOpRunning) return cb({ ok: false, msg: '另一个域名操作正在进行中，请稍候' });
  const domain = String(rawDomain || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').split(':')[0];
  let hp = parseInt(rawHttpsPort, 10);
  if (!Number.isFinite(hp) || hp < 1 || hp > 65535) hp = CFG.httpsPort || 443;
  const script = domainScriptPath();
  if (!fs.existsSync(script)) return cb({ ok: false, msg: '未找到 domain.sh（请执行 sudo skyduel-match update 补齐文件）' });
  const args = [script, action];
  if (action === 'check' || action === 'bind') { args.push(domain, '--https-port', String(hp)); }
  args.push('--json');
  domainOpRunning = true;
  let out = '', done = false;
  const finish = (r) => { if (done) return; done = true; domainOpRunning = false; cb(r); };
  try {
    const p = spawn('bash', args, {
      env: Object.assign({}, process.env, { SVC_PORT: String(boundSvcPort || CFG.port), ADMIN_PORT: String(boundAdmPort || CFG.adminPort) }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} finish({ ok: false, msg: '域名操作超时（请检查网络/DNS 或稍后重试）' }); }, 180000);
    p.stdout.on('data', (c) => { out += c; if (out.length > 200000) out = out.slice(-200000); });
    p.stderr.on('data', () => {});
    p.on('error', (e) => { clearTimeout(timer); finish({ ok: false, msg: '无法执行 domain.sh：' + e.message }); });
    p.on('exit', () => {
      clearTimeout(timer);
      const lines = out.trim().split('\n').filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) { try { parsed = JSON.parse(lines[i]); break; } catch (e) {} }
      if (!parsed) return finish({ ok: false, msg: 'domain.sh 输出解析失败', raw: out.slice(-1000) });
      if (parsed.ok && action === 'bind') {
        saveConfig({ domain: parsed.domain || domain, httpsPort: parsed.httpsPort || hp });
        runtimeNotice = '';
      } else if (parsed.ok && action === 'unbind') {
        saveConfig({ domain: '' });
        runtimeNotice = '';
      }
      finish(parsed);
    });
  } catch (e) { finish({ ok: false, msg: '启动域名脚本异常：' + e.message }); }
}

// 端口切换后若已绑定域名，同步更新 Caddy 反代目标端口
function syncCaddyPortsAfterRebind() {
  if (!CFG.domain || process.platform !== 'linux') return;
  const script = domainScriptPath();
  if (!fs.existsSync(script)) return;
  try {
    const p = spawn('bash', [script, 'reconfig', CFG.domain, '--https-port', String(CFG.httpsPort || 443), '--json'], {
      env: Object.assign({}, process.env, { SVC_PORT: String(boundSvcPort), ADMIN_PORT: String(boundAdmPort) }),
      stdio: 'ignore',
    });
    p.on('error', () => {});
  } catch (e) {}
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

// 服务端口：只提供 /healthz 与 /match WebSocket（/admin 不在服务端口暴露，统一走后台端口或绑定域名后的 /admin）
function handleServiceHttp(req, res) {
  req.on('error', () => {});
  res.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  if (req.method === 'OPTIONS') { json(res, { ok: true }); return; }
  if (pathname === '/healthz' || pathname === '/healthz/') {
    const q = {};
    let queued = 0;
    for (const [key, map] of queues) { q[key] = map.size; queued += map.size; }
    return json(res, {
      ok: true, app: 'skyduel-match', role: 'service', port: boundSvcPort || CFG.port,
      proto: PROTO, ver: SERVER_VERSION, note: CFG.serverNote, domain: CFG.domain || '',
      serverMode: CFG.serverMode, maxLoad: CFG.maxLoad, loadNow: loadUsed(), limitQueued: limitQueue.length,
      hostRooms: hostRunner.rooms.size, clusterState: cluster.clusterState, clusterMembers: cluster.members.size, clusterReject: cluster.lastRejectReason || '',
      updateTime: CFG.updateTime, autoUpdate: CFG.autoUpdate,
      draining: isDrainingNow(), online: clients.size, queued, queues: q, groups: groups.size,
    });
  }
  if (pathname === '/play' || pathname === '/play/') {
    return json(res, { ok: true, app: 'skyduel-match', serverMode: CFG.serverMode, msg: '这是托管一体服玩家游戏 WebSocket 端点（由匹配流程自动分配接入）' });
  }
  if (pathname === '/match' || pathname === '/match/') {
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      return json(res, { ok: true, app: 'skyduel-match', msg: '这是 WebSocket 匹配端点，请在游戏「匹配模式」中填入本服务地址' });
    }
    return;
  }
  json(res, { ok: false, err: 'not-found' }, 404);
}

// 后台端口：只提供 /admin（含 /admin/api/*）与 /healthz
function handleAdminHttp(req, res) {
  req.on('error', () => {});
  res.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  if (pathname === '/') { res.writeHead(302, { location: '/admin', 'cache-control': 'no-store' }); return res.end(); }
  if (pathname === '/healthz' || pathname === '/healthz/') {
    return json(res, { ok: true, app: 'skyduel-match', role: 'admin', ver: SERVER_VERSION, port: boundAdmPort || CFG.adminPort, svcPort: boundSvcPort || CFG.port });
  }
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' });
      return res.end();
    }
    try {
      const r = dispatchAdmin(req, res, pathname);
      if (r && typeof r.catch === 'function') r.catch((e) => { console.error('[admin] 异步异常:', e && e.message); try { if (!res.writableEnded) json(res, { ok: false, msg: '服务器内部错误' }, 500); } catch (e2) {} });
      return r;
    } catch (e) { console.error('[admin] 异常:', e && e.message); return json(res, { ok: false, msg: '服务器内部错误' }, 500); }
  }
  json(res, { ok: false, err: 'not-found' }, 404);
}

function handleUpgrade(req, socket, head) {
  socket.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  const ip = clientIp(req);
  const key = req.headers['sec-websocket-key'];
  const maxPerIp = CFG.maxConnsPerIp || 20;
  if (pathname === '/cluster' || pathname === '/cluster/') {
    cluster.handleUpgrade(req, socket, head, ip);
    return;
  }
  if (pathname === '/cluster-pipe' || pathname === '/cluster-pipe/') {
    handleClusterPipeUpgrade(req, socket, head, ip);
    return;
  }
  if (pathname === '/play' || pathname === '/play/') {
    handlePlayUpgrade(req, socket, head, ip);
    return;
  }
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
  // 黑白名单检查（IP/CIDR 即时判定；含国家/ASN 规则时异步 GeoIP 后再放行 hello）
  const qAcl = acl.quickCheck(ip);
  if (qAcl && !qAcl.allowed) {
    setTimeout(() => { if (!c.closed) { send(c, { t: 'denied', reason: qAcl.reason }); closeConn(c, 4003, qAcl.reason); } }, 30);
  } else if (!qAcl) {
    c.aclChecking = true;
    acl.evaluateAsync(ip, true).then((r) => {
      if (c.closed) return;
      c.aclChecking = false;
      if (!r.allowed) { send(c, { t: 'denied', reason: r.reason }); closeConn(c, 4003, r.reason); return; }
      const held = c._heldMsg; c._heldMsg = null;
      if (held) handleMessage(c, held);
    }).catch(() => { c.aclChecking = false; });
  }
  socket.on('data', (chunk) => { try { feedBytes(c, chunk); } catch (e) { closeConn(c); } });
  socket.on('close', () => onClientGone(c));
  socket.on('end', () => { try { socket.destroy(); } catch (e) {} onClientGone(c); });
  socket.on('error', () => { onClientGone(c); });
  if (head && head.length) feedBytes(c, head);
}

function makeServiceServer() {
  const s = http.createServer(handleServiceHttp);
  s.on('upgrade', handleUpgrade);
  s.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) {} });
  return s;
}
function makeAdminServer() {
  const s = http.createServer(handleAdminHttp);
  s.on('upgrade', (req, socket) => { try { socket.destroy(); } catch (e) {} });
  s.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) {} });
  return s;
}
function listenOnce(srv, port) {
  return new Promise((resolve) => {
    let settled = false;
    const fin = (ok) => { if (settled) return; settled = true; resolve(ok); };
    srv.once('error', (e) => { fin(false); try { srv.close(); } catch (e2) {} });
    try { srv.listen(port, HOST, () => fin(true)); } catch (e) { fin(false); }
  });
}
function gracefulCloseOld(srv) {
  if (!srv) return;
  try { srv.close(); } catch (e) {}
  // 最多保留旧监听上的既有连接 15s（之后断开，新连接已全部走新端口）
  const t = setTimeout(() => { try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (e) {} }, 15000);
  if (t.unref) t.unref();
}

let svcServer = null, admServer = null, rebindingPromise = null;
async function rebindPortsInner() {
  runtimeNotice = '';
  const wantSvc = clampPort(CFG.port, 8788);
  const wantAdm = clampPort(CFG.adminPort, 8789);
  if (wantSvc === wantAdm) {
    runtimeNotice = '服务端口与后台端口不能相同，已保持当前端口';
    saveConfig({ port: boundSvcPort, adminPort: boundAdmPort });
    return;
  }
  let changed = false;
  if (wantSvc !== boundSvcPort) {
    const cand = makeServiceServer();
    if (await listenOnce(cand, wantSvc)) {
      gracefulCloseOld(svcServer);
      svcServer = cand; boundSvcPort = wantSvc; changed = true;
      log('匹配服务端口已切换为 ' + boundSvcPort);
    } else {
      runtimeNotice = (runtimeNotice ? runtimeNotice + '；' : '') + '匹配服务端口 ' + wantSvc + ' 已被占用，已保持原端口 ' + boundSvcPort + '，请切换其它端口';
      log(runtimeNotice);
    }
  }
  if (wantAdm !== boundAdmPort) {
    const cand = makeAdminServer();
    if (await listenOnce(cand, wantAdm)) {
      gracefulCloseOld(admServer);
      admServer = cand; boundAdmPort = wantAdm; changed = true;
      log('后台管理端口已切换为 ' + boundAdmPort);
    } else {
      runtimeNotice = (runtimeNotice ? runtimeNotice + '；' : '') + '后台管理端口 ' + wantAdm + ' 已被其它程序占用，已保持原端口 ' + boundAdmPort + '，请切换其它端口';
      log(runtimeNotice);
    }
  }
  // 若配置里的期望端口与实际监听端口不一致（有端口被占用），回写为实际端口，避免状态混乱
  if (CFG.port !== boundSvcPort || CFG.adminPort !== boundAdmPort) {
    saveConfig({ port: boundSvcPort, adminPort: boundAdmPort });
  }
  if (changed) syncCaddyPortsAfterRebind();
}
function rebindPorts() {
  if (rebindingPromise) return rebindingPromise.then(() => rebindPortsInner());
  rebindingPromise = rebindPortsInner().finally(() => { rebindingPromise = null; });
  return rebindingPromise;
}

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

process.on('uncaughtException', (e) => console.error('[warn] 未捕获异常（服务继续）:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[warn] 未处理 Promise（服务继续）:', e && e.stack || e));

(async () => {
  // 托管游戏包若已下载但未解包，启动时自动用内置 zlib 解包（兼容旧 updater 升级）
  try { if (!process.env.MM_GAME_DIR && (process.platform === 'linux' || CFG.serverMode === 'host') && fs.existsSync(hostRunner.bundlePath())) hostRunner.ensureGameExtracted(); } catch (e) {}
  try { cluster.start(); } catch (e) { log('[cluster] 启动异常:', e && e.message); }
  setInterval(() => { try { ddns.tick(); } catch (e) {} }, 15000).unref();
  setInterval(() => { try { hostRunner.tickMaintenance(CFG); } catch (e) {} }, 5000).unref();
  setTimeout(() => { try { hostRunner.tickMaintenance(CFG); } catch (e) {} }, 1500).unref();
  const p1 = clampPort(CFG.port, 8788), p2 = clampPort(CFG.adminPort, 8789);
  const portA = (p1 === p2) ? 8788 : p1;
  const portB = (p1 === p2) ? 8789 : p2;
  svcServer = makeServiceServer();
  admServer = makeAdminServer();
  const okS = await listenOnce(svcServer, portA);
  const okA = await listenOnce(admServer, portB);
  boundSvcPort = okS ? portA : 0;
  boundAdmPort = okA ? portB : 0;
  if (boundSvcPort) CFG.port = boundSvcPort;
  if (boundAdmPort) CFG.adminPort = boundAdmPort;
  try { C.writeConfigToDisk(CFG); cfgMtime = fs.statSync(C.CONFIG_PATH).mtimeMs; } catch (e) {}
  if (!okS || !okA) {
    console.error('[致命] 启动端口被占用：服务端口 ' + portA + (okS ? ' 正常' : ' 被占用') + '，后台端口 ' + portB + (okA ? ' 正常' : ' 被占用') + '。请切换端口后再启动。');
    process.exit(1);
  }
  log('苍穹对决匹配服务器已启动 v' + SERVER_VERSION + ' → 匹配服务 ws://0.0.0.0:' + boundSvcPort + '/match  后台 http://0.0.0.0:' + boundAdmPort + '/admin');
  selfHealFiles();
})();


// ---------------- 托管玩家接入 WS（/play 本机直连房间 或 跨服透明中继到房主服） ----------------
function handlePlayUpgrade(req, socket, head, ip) {
  const maxPerIp = CFG.maxConnsPerIp || 20;
  if ((ipCounts.get(ip) || 0) >= maxPerIp) { httpReject(socket, 429, "单 IP 连接数超限"); return; }
  const qAcl = acl.quickCheck(ip);
  if (qAcl && !qAcl.allowed) { httpReject(socket, 403, qAcl.reason); return; }

  let u;
  try { u = new URL(req.url, "http://localhost"); } catch (e) { socket.destroy(); return; }
  const roomId = String(u.searchParams.get("room") || "").slice(0, 40);
  const key = String(u.searchParams.get("key") || "").slice(0, 40);

  const c = acceptWsUpgrade(req, socket, head, { ip });
  if (!c) return;
  c.isPlayWs = true;

  // 统一 ACL 检查（本机房主直连与跨服中继都经过，地区/ASN 需异步 GeoIP）
  Promise.resolve(qAcl ? { allowed: qAcl.allowed, reason: qAcl.reason } : acl.evaluateAsync(ip, true)).then((r) => {
    if (c.closed) return;
    if (!r.allowed) { try { c.close(4003, r.reason || "黑白名单拦截"); } catch (e) {} return; }
    ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
    const origClose = c.onClose;
    c.onClose = () => {
      const n = (ipCounts.get(ip) || 1) - 1;
      if (n <= 0) ipCounts.delete(ip); else ipCounts.set(ip, n);
      if (origClose) origClose();
    };
    if (hostRunner.hasLocalRoom(roomId)) {
      hostRunner.attachPlayerSocket(roomId, key, c);
    } else {
      const route = roomRoutes.get(roomId);
      if (!route || (route.keys && route.keys.size && !route.keys.has(key))) { c.close(4004, "对局房间不存在或已结束"); return; }
      routeViaTunnel(c, route, roomId, key);
    }
  }).catch(() => { if (!c.closed) c.close(1001, "ACL error"); });
}

// 跨服玩家隧道：本节点 A 接收玩家 WS，转发到房主服 H 的 /cluster-pipe（A↔H 直连，不经第三台）
function routeViaTunnel(playerC, route, roomId, key) {
  const base = normalizeWsBase(route.ownerUrl || '');
  if (!base) { playerC.close(4004, '跨服房主地址不可用'); return; }
  const upUrl = base + '/cluster-pipe?room=' + encodeURIComponent(roomId) + '&key=' + encodeURIComponent(key) + '&auth=' + encodeURIComponent(CFG.clusterKey || '');
  connectWs(upUrl, { timeoutMs: 8000 }).then((up) => {
    if (playerC.closed) { try { up.close(); } catch (e) {} return; }
    playerC.onMessage = (txt) => { if (up.closed) return; up.send(txt); };
    // 接管前先暂存此前到达的帧
    up.onMessage((txt) => { if (!playerC.closed) playerC.send(txt); });
    up.onClose(() => { if (!playerC.closed) playerC.close(1000, '房主服已断开连接'); });
    playerC.onClose = () => { try { up.close(); } catch (e) {} };
  }).catch(() => {
    if (!playerC.closed) playerC.close(4004, '跨服中继连接失败，请重新匹配');
  });
}

// 房主服 H 接收来自其它节点 A 的跨服玩家管道连接（共享密钥鉴权），直接接入本机房主房间
function handleClusterPipeUpgrade(req, socket, head, ip) {
  if (!CFG.clusterEnabled) { httpReject(socket, 403, '未开启集群功能'); return; }
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { socket.destroy(); return; }
  const auth = String(u.searchParams.get('auth') || '');
  if (!auth || auth !== CFG.clusterKey) { httpReject(socket, 403, '管道鉴权失败'); return; }
  const roomId = String(u.searchParams.get('room') || '').slice(0, 40);
  const key = String(u.searchParams.get('key') || '').slice(0, 40);
  const c = acceptWsUpgrade(req, socket, head, { ip });
  if (!c) return;
  if (!hostRunner.attachPlayerSocket(roomId, key, c, '远端中继玩家')) {
    c.close(4004, '房间不存在');
  }
}

process.on('SIGTERM', () => { try { hostRunner.shutdown(); } catch (e) {} process.exit(0); });
process.on('SIGINT', () => { try { hostRunner.shutdown(); } catch (e) {} process.exit(0); });
