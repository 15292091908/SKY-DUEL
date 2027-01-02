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

// 子进程自重启助手：等旧进程完全退出后，用同一脚本/参数/环境重新拉起（Windows 与无 systemd 环境使用）
if (process.argv[2] === '--restart-helper') {
  const { spawn } = require('child_process');
  const targetPid = Number(process.argv[3]) || 0;
  const script = process.env.MM_RESTART_SCRIPT || process.argv[1];
  let extraArgs = [];
  try { extraArgs = JSON.parse(process.env.MM_RESTART_ARGS || '[]'); } catch (e) {}
  const env = Object.assign({}, process.env);
  delete env.MM_RESTART_ARGS; delete env.MM_RESTART_SCRIPT;
  const iv = setInterval(() => {
    let alive = false;
    try { if (targetPid > 0) { process.kill(targetPid, 0); alive = true; } } catch (e) { alive = false; }
    if (alive) return;
    clearInterval(iv);
    try {
      const p = spawn(process.execPath, [script].concat(extraArgs), { detached: true, stdio: 'ignore', env, cwd: process.cwd() });
      p.unref();
    } catch (e) {}
    setTimeout(() => process.exit(0), 400);
  }, 250);
  return;
}

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { acceptWsUpgrade, httpReject } = require('./wsutil.js');
const { connectWs } = require('./wsclient.js');
const { AclManager } = require('./acl.js');
const { DdnsManager } = require('./ddns.js');
const { ClusterManager, normalizeWsBase } = require('./cluster.js');
const { HostRunner } = require('./host-runner.js');
const { DataLog } = require('./datalog.js');
// 优先引用共享模块 common.js；若旧版 updater 只更新了单文件 match-server.js 而尚未有 common.js，
// 用内联同接口兜底实现保证服务照常启动，随后由 selfHealFiles() 按 manifest 哈希自动补齐 common.js/cli.js/admin.html。
let C = null;
try { C = require('./common.js'); } catch (e) { C = null; }
if (!C) C = makeFallbackCommon();

const SERVER_VERSION = '2.6.0';
const GAME_VERSION_HINT = 'v4.7.0';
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
        const prev = CFG;
        const portChanged = next.port !== prev.port || next.adminPort !== prev.adminPort;
        const clusterChanged = ['clusterRole', 'clusterEnabled', 'clusterKey', 'masterUrl', 'nodePublicUrl', 'port', 'domain', 'httpsPort'].some((k) => next[k] !== prev[k]);
        CFG = next; log('检测到配置文件变更，已热加载新配置');
        if (clusterChanged) {
          if (prev.clusterRole === 'master' && next.clusterRole !== 'master') { try { cluster.leaveCluster(); } catch (e) {} }
          try { cluster.reconfigure(); } catch (e) { log('[cluster] 热加载重配异常：' + (e && e.message)); }
        }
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

// ---------------- 操作审计（主服/子服/后台/CLI 共用，落盘 audit.jsonl，最多保留最近 300 条） ----------------
const auditLog = [];
function auditFilePath() { return path.join(path.dirname(C.CONFIG_PATH), 'audit.jsonl'); }
(function loadAuditFile() {
  try {
    const lines = fs.readFileSync(auditFilePath(), 'utf8').trim().split('\n').filter(Boolean).slice(-200);
    for (const ln of lines.reverse()) {
      try { const e = JSON.parse(ln); if (e && e.action) auditLog.push(e); } catch (err) {}
    }
  } catch (e) {}
})();
function audit(actor, action, detail, ip) {
  const e = {
    ts: Date.now(), actor: String(actor || 'admin').slice(0, 40), ip: String(ip || '').slice(0, 60),
    action: String(action || '').slice(0, 60), detail: String(detail || '').slice(0, 500),
  };
  auditLog.unshift(e);
  if (auditLog.length > 300) auditLog.length = 300;
  try {
    fs.mkdirSync(path.dirname(auditFilePath()), { recursive: true });
    fs.appendFileSync(auditFilePath(), JSON.stringify(e) + '\n');
  } catch (err) {}
  return e;
}
function maskPatch(patch) {
  const o = {};
  for (const k of Object.keys(patch || {})) {
    if (k === 'ddnsCred' || k === 'clusterKey' || k === 'adminPassHash') o[k] = (patch[k] ? '********' : '');
    else o[k] = patch[k];
  }
  return JSON.stringify(o);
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
const stats = { bytesIn: 0, bytesOut: 0, matched: 0, completed: 0, requeue: 0, idleKicks: 0, failover: 0 };
let matchDropCount = 0;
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
const cluster = new ClusterManager({
  getConfig: () => CFG, saveConfig, log,
  getVersion: () => SERVER_VERSION,
  getSvcPort: () => { try { return boundSvcPort || CFG.port; } catch (e) { return CFG.port; } },
  onCtrl: (action, payload, fromNode) => handleChildCtrlRpc(action, payload, fromNode),
  onClusterLog: (ok, msg) => { try { datalog.logEvent({ kind: 'cluster', ok: !!ok, msg, meta: { node: CFG.nodeName || CFG.serverNote || '' } }); } catch (e) {} },
});
const hostRunner = new HostRunner({
  getConfig: () => CFG, log,
  onRoomClosed: (roomId, reason) => onHostRoomClosed(roomId, reason),
});
const datalog = new DataLog({ dir: path.join(path.dirname(C.CONFIG_PATH), 'data'), getConfig: () => CFG, getGeo: (ip) => acl.lookupGeo(ip), log });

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

function queueTotal() {
  let queued = 0;
  for (const m of queues.values()) queued += m.size;
  return queued;
}

function liveSelfStats() {
  return {
    serverMode: CFG.serverMode === 'host' ? 'host' : 'match',
    loadNow: loadUsed(), maxLoad: CFG.maxLoad || 60,
    queued: queueTotal() + limitQueue.length, online: clients.size,
    hostRooms: hostRunner.rooms.size, maxHostRooms: CFG.maxHostRooms || 4,
    note: CFG.serverNote || '', name: CFG.nodeName || CFG.serverNote || '',
    version: SERVER_VERSION, uptimeSec: Math.floor((Date.now() - BOOT_AT) / 1000),
    bytesIn: stats.bytesIn, bytesOut: stats.bytesOut,
    matched: stats.matched, completed: stats.completed, requeue: stats.requeue,
    groups: groups.size, limitQueued: limitQueue.length,
  };
}

// ---------------- 集群汇总（主服 = 本机 + 所有子服最新上报数据） ----------------
function clusterAggregate() {
  const local = { nodeId: selfNodeId(), name: CFG.nodeName || CFG.serverNote || '主服务器', role: CFG.clusterRole || 'none', self: true, connected: true, offline: false, online: clients.size, queued: queueTotal() + limitQueue.length, limitQueued: limitQueue.length, loadNow: loadUsed(), maxLoad: CFG.maxLoad || 60, hostRooms: hostRunner.rooms.size, maxHostRooms: CFG.maxHostRooms || 4, groups: groups.size, bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, matched: stats.matched, completed: stats.completed, requeue: stats.requeue, version: SERVER_VERSION, uptimeSec: Math.floor((Date.now() - BOOT_AT) / 1000) };
  const nodes = [local];
  if (CFG.clusterRole === 'master') {
    for (const [nid, m] of cluster.members) {
      if (nid === selfNodeId() || m.role === 'master') continue;
      const st = m.stats || {}, l = cluster.links.get(nid);
      nodes.push({ nodeId: nid, name: m.name || nid.slice(0, 8), role: 'child', self: false, connected: !!(l && !l.closed), offline: !!m.offline, online: st.online || 0, queued: st.queued || 0, limitQueued: st.limitQueued || 0, loadNow: st.loadNow || 0, maxLoad: st.maxLoad || 0, hostRooms: st.hostRooms || 0, maxHostRooms: st.maxHostRooms || 0, groups: st.groups || 0, bytesIn: st.bytesIn || 0, bytesOut: st.bytesOut || 0, matched: st.matched || 0, completed: st.completed || 0, requeue: st.requeue || 0, version: st.version || m.version || '', uptimeSec: st.uptimeSec || 0 });
    }
  }
  const keys = ['online', 'queued', 'limitQueued', 'loadNow', 'maxLoad', 'hostRooms', 'maxHostRooms', 'groups', 'bytesIn', 'bytesOut', 'matched', 'completed', 'requeue'];
  const totals = { nodes: nodes.length, onlineNodes: nodes.filter((n) => n.connected && !n.offline).length, offlineNodes: nodes.filter((n) => n.offline).length };
  for (const k of keys) totals[k] = 0;
  for (const n of nodes) for (const k of keys) totals[k] += Number(n[k]) || 0;
  return { totals, nodes };
}
const aggHistory = [];
let aggPrevAt = Date.now(), aggPrevIn = 0, aggPrevOut = 0;
function sampleAggregate() {
  const t = clusterAggregate().totals;
  const now = Date.now(), dt = Math.max(0.1, (now - aggPrevAt) / 1000);
  const rx = Math.max(0, (t.bytesIn - aggPrevIn) / dt), tx = Math.max(0, (t.bytesOut - aggPrevOut) / dt);
  aggPrevAt = now; aggPrevIn = t.bytesIn; aggPrevOut = t.bytesOut;
  aggHistory.push({ t: now, rx: Math.round(rx), tx: Math.round(tx), online: t.online, queued: t.queued });
  if (aggHistory.length > 300) aggHistory.shift();
}
setInterval(sampleAggregate, 2000).unref();

function externalBaseFromReq(req) {
  try {
    const host = String(req.headers.host || '').trim();
    if (!host) return '';
    const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = xf || ((req.socket && req.socket.encrypted) ? 'https' : 'http');
    return (proto === 'https' ? 'wss://' : 'ws://') + host;
  } catch (e) { return ''; }
}

// 玩家在主服务器获取的服务器名单：主服务器自己 + 所有在线子服务器（客户端自行测延迟/丢包后选最优）
function serverListPayload(req) {
  const role = CFG.clusterRole || 'none';
  cluster.updateSelfStats(liveSelfStats());
  const list = [];
  const selfName = CFG.nodeName || CFG.serverNote || (role === 'master' ? '主服务器' : '匹配服务器');
  list.push({
    nodeId: selfNodeId(), name: selfName, role: role === 'master' ? 'master' : 'standalone',
    url: cluster.selfBaseUrl(), stats: liveSelfStats(), self: true, online: true,
  });
  if (role === 'master') {
    const st = cluster.status();
    for (const m of st.members) {
      if (m.self || m.role !== 'child' || !m.connected) continue;
      const stt = m.stats || { serverMode: 'match', loadNow: 0, maxLoad: 60, queued: 0, online: 0, hostRooms: 0, maxHostRooms: 4, note: '' };
      list.push({
        nodeId: m.nodeId, name: m.name || m.nodeId.slice(0, 8), role: 'child',
        url: m.url || '', stats: Object.assign({}, stt, { note: stt.note || m.name || '' }),
        linkRtt: m.rtt != null ? m.rtt : null, self: false, online: true,
      });
    }
  }
  if (req) {
    const ext = externalBaseFromReq(req);
    const cur = list[0];
    // 主服自身对外地址优先用请求 Host 推导（经反代/域名访问时最准确）；本地测试也一致
    if (ext) cur.url = ext;
  }
  return { ok: true, proto: PROTO, ver: SERVER_VERSION, role, master: { nodeId: selfNodeId(), name: selfName, serverMode: CFG.serverMode, note: CFG.serverNote || '' }, servers: list };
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
  c.party = (typeof d.party === 'string' && /^[A-Za-z0-9]{2,12}$/.test(d.party)) ? d.party : '';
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

// 选择一批玩家（含 prefer 优先重聚 + 约战口令同组；partyWaitSec 内等待好友凑齐，不被野排拆散）
function pickBatchFromList(list, need, now, partyWaitMs) {
  const tnow = now || Date.now();
  const waitMs = partyWaitMs != null ? partyWaitMs : Math.max(0, (CFG.partyWaitSec || 0) * 1000);
  const arr = list.slice().sort((a, b) => (a.ts - b.ts) || String(a.gid).localeCompare(String(b.gid)));
  if (arr.length < need) return null;
  const byParty = new Map();
  for (const it of arr) {
    if (!it.party) continue;
    if (!byParty.has(it.party)) byParty.set(it.party, []);
    byParty.get(it.party).push(it);
  }
  const partyHeld = (p) => {
    if (!p || waitMs <= 0) return false;
    const ms = byParty.get(p) || [];
    if (ms.length >= need) return false;
    const firstTs = ms.reduce((m, x) => Math.min(m, x.ts || 0), Infinity);
    return (tnow - firstTs) < waitMs;
  };
  const held = (it) => !!(it && it.party && partyHeld(it.party));
  const trySeed = (seed) => {
    if (held(seed)) return null;
    const picked = [seed];
    const add = (it) => {
      if (picked.length >= need) return false;
      if (!it || picked.includes(it) || held(it)) return false;
      picked.push(it); return true;
    };
    if (seed.party) {
      for (const it of (byParty.get(seed.party) || [])) if (it !== seed) add(it);
      if (seed.prefer) for (const it of arr) if (it.prefer === seed.prefer) add(it);
      for (const it of arr) if (!it.party) add(it);
      // 其它完整约战小组：能整组放下才加入，避免拆散别人
      for (const [p, mems] of byParty) {
        if (p === seed.party || held(p)) continue;
        if (mems.every((x) => picked.includes(x))) continue;
        if (picked.length + mems.length <= need) for (const x of mems) add(x);
      }
      for (const it of arr) add(it);
    } else {
      if (seed.prefer) for (const it of arr) if (it.prefer === seed.prefer) add(it);
      for (const it of arr) add(it);
    }
    return picked.length >= need ? picked.slice(0, need) : null;
  };
  for (const seed of arr) {
    const b = trySeed(seed);
    if (b) return b;
  }
  return null;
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
    const batchItems = pickBatchFromList(list.map((c) => ({ gid: c.gid || c.cid, ts: c.queuedAt || 0, prefer: c.prefer, party: c.party || '', ref: c })), need);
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
    for (const c of picked) { c.party = ''; c.prefer = ''; }
    formed++;
  }
  if (!q.size) queues.delete(key);
  broadcastQueueInfo(key);
  if (formed) log('本地成组', formed, '个（key=' + key + '）');
}

function shuffleArr(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}

// 纯本地「纯匹配」组（与 v2.1 行为一致；hostOrder 为房主尝试顺序，连接失败时自动换下一位）
function createLocalMatchGroup(list) {
  const gm = list[0].key.split('|')[0], size = list[0].key.split('|')[1] | 0, mt = list[0].key.split('|')[2];
  const id = 'g' + rndHex(6);
  const players = new Map();
  const memberList = [];
  list.forEach((p, i) => {
    const memberId = 'm' + (i + 1);
    p.state = 'group'; p.memberId = memberId; p.groupId = id; p.prefer = ''; p.party = '';
    players.set(memberId, p);
    memberList.push({ id: memberId, name: p.name || '玩家' });
  });
  const hostOrder = shuffleArr(memberList.map((m) => m.id));
  const hostId = hostOrder[0];
  const group = {
    id, gm, size, mt, smode: 'match', kt: 20, hostId, hostOrder, hostTry: 0, epoch: 0, players, memberList,
    remoteMembers: new Map(), ownerNode: selfNodeId(), isCross: false,
    state: mt === 'dm' ? 'rules' : 'connecting', timer: null, failoverCount: 0,
  };
  groups.set(id, group);
  stats.matched++;
  try { datalog.logEvent({ kind: 'match', ok: true, msg: '纯匹配成组 ' + gm + ' ' + size + '人 ' + mt, meta: { gm, size, mt, smode: 'match', node: CFG.nodeName || CFG.serverNote || '' } }); } catch (e) {}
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
  const players = new Map(), remoteMembers = new Map(), homes = new Map();
  const memberList = [];

  entries.forEach((e, i) => {
    const memberId = 'm' + (i + 1);
    e.memberId = memberId;
    homes.set(memberId, e.homeNode);
    memberList.push({ id: memberId, name: e.name || '玩家', homeNode: e.homeNode });
    if (e.homeNode === selfNodeId() && e.localC) {
      const c = e.localC;
      c.state = 'group'; c.groupId = id; c.memberId = memberId; c.prefer = ''; c.party = ''; c.claimGroupId = '';
      players.set(memberId, c);
    } else {
      remoteMembers.set(memberId, e.homeNode);
    }
  });
  const hostOrder = shuffleArr(memberList.map((m) => m.id));

  const group = {
    id, gm, size, mt, smode, kt: smode === 'host' ? kt : 20, hostId: hostOrder[0], hostOrder, hostTry: 0, epoch: 0,
    players, remoteMembers, homes, memberList, ownerNode: selfNodeId(),
    isCross: remoteMembers.size > 0 || [...players.values()].some((p) => p.smode !== smode),
    state: smode === 'host' ? 'hostStarting' : (mt === 'dm' ? 'rules' : 'connecting'), timer: null, failoverCount: 0,
  };
  group.isCross = remoteMembers.size > 0 || (group.isCross === true);
  groups.set(id, group);
  if (smode === 'host') { try { datalog.logEvent({ kind: 'match', ok: true, msg: '托管匹配成组 ' + gm + ' ' + size + '人 ' + mt, meta: { gm, size, mt, smode: 'host', node: CFG.nodeName || CFG.serverNote || '' } }); } catch (e) {} }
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

function groupStartPayload(group, extra) {
  return Object.assign({
    groupId: group.id, gm: group.gm, size: group.size, mt: group.mt, kt: group.kt,
    hostId: group.hostId, members: publicMembers(group), ctSec: CFG.connectTimeoutSec,
    epoch: group.epoch, attempt: (group.hostTry || 0) + 1,
    maxAttempts: Math.max(1, Math.min(group.hostOrder ? group.hostOrder.length : group.size, CFG.p2pMaxHostTries || 3)),
    failoverSec: Math.max(4, CFG.p2pFailoverSec || 9),
  }, extra || {});
}

function _emitStart(group, type, extra) {
  if (group.timer) { clearTimeout(group.timer); group.timer = null; }
  group.state = 'connecting';
  group.startedAt = Date.now();
  const msg = groupStartPayload(group, Object.assign({ t: type }, extra || {}));
  for (const mid of allGroupIds(group)) deliverGroupMember(group, mid, msg);
  const sec = Math.max(4, CFG.p2pFailoverSec || 9);
  group.timer = setTimeout(() => {
    if (group.state === 'connecting' && group.epoch === msg.epoch) failoverHost(group, '等待房主建立 P2P 连接超时');
  }, sec * 1000);
  if (group.timer.unref) group.timer.unref();
}

function startGroup(group) {
  if (group.state !== 'rules' && group.state !== 'connecting') return;
  if (group.state === 'connecting' && group.startedAt) return;
  if (!group.hostOrder || !group.hostOrder.length) group.hostOrder = [group.hostId].concat(allGroupIds(group).filter((x) => x !== group.hostId));
  group.hostTry = 0;
  group.hostId = group.hostOrder[0];
  group.epoch = (group.epoch || 0) + 1;
  _emitStart(group, 'start');
}

// 纯匹配兜底：当前房主在 failoverSec 内未让全组完成 P2P（或玩家报告连不上房主）→ 自动换下一位房主重试；
// 全部候选房主都失败 → 整组解散并带 preferToken 优先重聚排队。
function failoverHost(group, reason) {
  if (!group || group.state !== 'connecting') return;
  const maxTries = Math.max(1, Math.min(group.hostOrder ? group.hostOrder.length : group.size, CFG.p2pMaxHostTries || 3));
  const cur = group.hostTry || 0;
  if (cur + 1 < maxTries) {
    const prevHost = group.hostId;
    group.hostTry = cur + 1;
    group.hostId = group.hostOrder[group.hostTry];
    group.epoch = (group.epoch || 0) + 1;
    group.failoverCount = (group.failoverCount || 0) + 1;
    stats.failover++;
    log('房主连接异常，自动更换房主（组 ' + group.id + '）：' + prevHost + ' → ' + group.hostId + '（第 ' + (group.hostTry + 1) + '/' + maxTries + ' 次尝试），原因：' + reason);
    _emitStart(group, 'hostSwitch', { prevHost, reason, hostChanged: true });
  } else {
    dissolveGroup(group, '已自动尝试 ' + maxTries + ' 位房主仍未能完成 P2P 连接，整组重新匹配（已优先为您重聚）');
  }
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

// 子服务器离线/被移除：本节点作为接入方持有的跨服托管路由全部以 4100 通知玩家端自动重新匹配
function onClusterNodeRemoved(nodeId, reason) {
  if (!nodeId) return;
  for (const [rid, r] of [...roomRoutes]) {
    if (r.ownerNode !== nodeId) continue;
    if (r.active) {
      for (const pc of [...r.active]) {
        try { pc.close(4100, 'hostLost: 房主服务器异常，正在重新匹配'); } catch (e) {}
      }
    }
    roomRoutes.delete(rid);
  }
}
cluster.onNodeRemoved = (nodeId, reason) => { try { onClusterNodeRemoved(nodeId, reason); } catch (e) {} };

// ---------------- 跨服队列摘要 gossip 与预约锁撮合 ----------------
let crossMatchTimer = null, gossipTimer = null;

function localQueueCkEntries() {
  const out = new Map();   // ck -> [{ gid, name, ts, kt, prefer, homeNode, c }]
  for (const [key, map] of queues) {
    for (const c of map.values()) {
      if (c.state !== 'queue' || c.closed) continue;
      const ck = key + '|' + (c.smode || CFG.serverMode);
      if (!out.has(ck)) out.set(ck, []);
      out.get(ck).push({ gid: c.gid || c.cid, name: c.name || '玩家', ts: c.queuedAt || Date.now(), kt: c.kt || 20, prefer: c.prefer || '', party: c.party || '', homeNode: selfNodeId(), c });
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
      queuesObj[ck] = arr.map((x) => ({ gid: x.gid, name: x.name, ts: x.ts, kt: x.kt, prefer: x.prefer, party: x.party }));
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
    // 确定性协调者：跨服托管按各候选归属服的实时载荷/房间占用选出「最优房主服」（所有节点按同一份 stats 计算）；
    // 选中的节点负责预约锁与开户，即使该节点不在本批玩家归属服中，也可由它统一托管（玩家经各自归属服隧道接入）。
    const homeNodes = [...new Set(batch.map((it) => it.homeNode))];
    let coordNode = homeNodes[0];
    if (smode === 'host') {
      const best = cluster.pickBestHostNode(homeNodes);
      if (best) coordNode = best;
    } else {
      // 纯匹配沿用排队最早成员作为协调者（不增加额外环节）
      coordNode = batch[0].homeNode;
    }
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
cluster.on('candVote', (d, fromNode) => { try { cluster._onCandVote(d, fromNode); } catch (e) {} });
cluster.on('childReport', (d, fromNode) => {
  if (!cluster.isMaster() || !d || !d.report) return;
  const m = cluster.members.get(fromNode);
  if (m) m.stats = d.report;
  cluster.childReports.set(fromNode, d.report);
});
cluster.on('childLeave', (d, fromNode) => {
  if (!cluster.isMaster()) return;
  const m = cluster.members.get(fromNode);
  if (!m) return;
  cluster.members.delete(fromNode);
  cluster.broadcastMesh({ t: 'memberRemoved', nodeId: fromNode, reason: d.paused ? '子服务器主动断开连接' : '子服务器退出集群', members: cluster.membersArray() });
  cluster.logJoin(false, '子服务器「' + m.name + '」' + (d.paused ? '主动断开与主服务器的连接' : '退出集群'));
  onClusterNodeRemoved(fromNode, d.reason || '子服务器离线');
  cluster._refreshState();
});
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
    if (g.state === 'connecting' && d.memberId === g.hostId && (d.epoch == null || (d.epoch | 0) === (g.epoch | 0))) doneGroup(g);
  } else if (d.kind === 'p2pFail') {
    if (g.state === 'connecting' && (d.epoch == null || (d.epoch | 0) === (g.epoch | 0))) {
      failoverHost(g, d.reason ? ('玩家报告与房主 P2P 连接失败：' + String(d.reason).slice(0, 50)) : '玩家报告与房主 P2P 连接失败');
    }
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

// 周期任务：限流队列巡检放行、约战等待组到期释放、跨服撮合巡检、队列摘要周期广播、跨服房间路由过期清理
setInterval(() => { try { drainLimitQueue(); } catch (e) {} }, 1000).unref();
setInterval(() => { for (const key of [...queues.keys()]) { try { tryMatch(key); } catch (e) {} } }, 600).unref();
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
      try { datalog.logEvent({ kind: 'conn', ip: c.ip, ok: true, msg: '玩家连接匹配服', meta: { node: CFG.nodeName || CFG.serverNote || '', mode: CFG.serverMode } }); } catch (e) {}
      send(c, { t: 'welcome', proto: PROTO, ver: SERVER_VERSION, draining: isDrainingNow(), serverMode: CFG.serverMode, maxLoad: CFG.maxLoad, note: CFG.serverNote || '', clusterRole: CFG.clusterRole || 'none' });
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
        if (process.env.MM_TEST_FAIL_FIRST_ATTEMPT === '1' && g.smode !== 'host' && (g.epoch | 0) === 1) break;   // 自测注入：模拟首位房主网络不可达
        if (d.epoch != null && g.epoch != null && (d.epoch | 0) !== (g.epoch | 0)) break;   // 旧房主尝试的迟到 SDP 丢弃
        if (!g.players.has(toId) && !(g.homes && g.homes.has(toId))) break;
        // 仅允许发送给当前房主，或当前房主发给组内成员
        if (c.memberId !== g.hostId && toId !== g.hostId) break;
        deliverGroupMember(g, toId, { t: 'sdp', from: c.memberId, data, epoch: g.epoch });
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
      if (g) {
        if (g.state === 'connecting' && c.memberId === g.hostId && (d.epoch == null || (d.epoch | 0) === (g.epoch | 0))) doneGroup(g);
      } else {
        const ref = groupRefs.get(c.groupId);
        if (ref) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: c.memberId, kind: 'done', epoch: d.epoch });
      }
      break;
    }
    case 'p2pFail': {
      if (c.state !== 'group' || !c.groupId) break;
      const reason = d.reason ? ('玩家报告与房主 P2P 连接失败：' + String(d.reason).slice(0, 50)) : '玩家报告与房主 P2P 连接失败';
      const g = groups.get(c.groupId);
      if (g) {
        if (g.state === 'connecting' && c.memberId !== g.hostId && (d.epoch == null || (d.epoch | 0) === (g.epoch | 0))) failoverHost(g, reason);
      } else {
        const ref = groupRefs.get(c.groupId);
        if (ref) cluster.sendToNode(ref.ownerNode, { t: 'cgEvent', groupId: ref.id, memberId: c.memberId, kind: 'p2pFail', epoch: d.epoch, reason: d.reason || '' });
      }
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
    const need = ['common.js', 'cli.js', 'admin.html', 'child-admin.html', 'domain.sh', 'wsutil.js', 'wsclient.js', 'acl.js', 'ddns.js', 'cluster.js', 'host-runner.js', 'datalog.js', 'host-setup.sh', 'game-bundle.tar.gz'].filter((f) => {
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
      adminHtmlCache = null; childAdminHtmlCache = null;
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

// ---------------- 监控指标 / 告警 / 子服务器控制 / 自重启 ----------------
let cpuPct = 0, memPct = 0;
let _lastCpuUse = process.cpuUsage(), _lastCpuAt = Date.now();
const alertState = { last: {}, sent: 0, lastAlert: null, running: false };
setInterval(() => {
  try {
    const now = Date.now();
    const du = process.cpuUsage(_lastCpuUse);
    _lastCpuUse = process.cpuUsage(); _lastCpuAt = now;
    const dtUs = Math.max(1000, (now - _lastCpuAt + 2000) * 1000);
    const cores = (os.cpus() || []).length || 1;
    cpuPct = Math.min(100, Math.max(0, (du.user + du.system) / (2000 * 1000 * cores) * 100));
    const total = os.totalmem(), free = os.freemem();
    memPct = total > 0 ? Math.max(0, Math.min(100, (1 - free / total) * 100)) : 0;
  } catch (e) {}
}, 2000).unref();

function metricsText() {
  const q = queueTotal();
  const cl = cluster.status();
  const lines = [
    '# HELP skyduel_up 1 if the Sky Duel match server process is up',
    '# TYPE skyduel_up gauge', 'skyduel_up 1',
    '# TYPE skyduel_server_mode_info gauge', 'skyduel_server_mode_info{mode="' + (CFG.serverMode === 'host' ? 'host' : 'match') + '",role="' + (CFG.clusterRole || 'none') + '"} 1',
    '# TYPE skyduel_online gauge', 'skyduel_online ' + clients.size,
    '# TYPE skyduel_queued gauge', 'skyduel_queued ' + q,
    '# TYPE skyduel_limit_queued gauge', 'skyduel_limit_queued ' + limitQueue.length,
    '# TYPE skyduel_groups gauge', 'skyduel_groups ' + groups.size,
    '# TYPE skyduel_load_now gauge', 'skyduel_load_now ' + loadUsed(),
    '# TYPE skyduel_max_load gauge', 'skyduel_max_load ' + (CFG.maxLoad || 60),
    '# TYPE skyduel_host_rooms gauge', 'skyduel_host_rooms ' + hostRunner.rooms.size,
    '# TYPE skyduel_max_host_rooms gauge', 'skyduel_max_host_rooms ' + (CFG.maxHostRooms || 4),
    '# TYPE skyduel_bytes_in_total counter', 'skyduel_bytes_in_total ' + stats.bytesIn,
    '# TYPE skyduel_bytes_out_total counter', 'skyduel_bytes_out_total ' + stats.bytesOut,
    '# TYPE skyduel_matched_total counter', 'skyduel_matched_total ' + stats.matched,
    '# TYPE skyduel_completed_total counter', 'skyduel_completed_total ' + stats.completed,
    '# TYPE skyduel_requeue_total counter', 'skyduel_requeue_total ' + stats.requeue,
    '# TYPE skyduel_failover_total counter', 'skyduel_failover_total ' + stats.failover,
    '# TYPE skyduel_acl_denied_total counter', 'skyduel_acl_denied_total ' + acl.denyCount,
    '# TYPE skyduel_cluster_members gauge', 'skyduel_cluster_members ' + cl.memberCount,
    '# TYPE skyduel_cluster_links gauge', 'skyduel_cluster_links ' + cl.linkCount,
    '# TYPE skyduel_cluster_children_online gauge', 'skyduel_cluster_children_online ' + (cl.childrenOnline || 0),
    '# TYPE skyduel_cpu_pct gauge', 'skyduel_cpu_pct ' + (Math.round(cpuPct * 10) / 10),
    '# TYPE skyduel_mem_pct gauge', 'skyduel_mem_pct ' + (Math.round(memPct * 10) / 10),
    '# TYPE skyduel_rss_bytes gauge', 'skyduel_rss_bytes ' + (process.memoryUsage().rss || 0),
    '# TYPE skyduel_uptime_seconds gauge', 'skyduel_uptime_seconds ' + Math.floor((Date.now() - BOOT_AT) / 1000),
    '# TYPE skyduel_alert_enabled gauge', 'skyduel_alert_enabled ' + (CFG.alertEnabled ? 1 : 0),
    '# TYPE skyduel_alerts_sent_total counter', 'skyduel_alerts_sent_total ' + (alertState.sent || 0),
  ];
  return lines.join('\n') + '\n';
}

async function evaluateAlerts() {
  if (!CFG.alertEnabled || !CFG.alertWebhook || !/^https?:\/\//i.test(CFG.alertWebhook) || alertState.running) return;
  alertState.running = true;
  try {
    const now = Date.now();
    const loadRatio = CFG.maxLoad ? (loadUsed() / CFG.maxLoad) * 100 : 0;
    const queueNow = queueTotal() + limitQueue.length;
    const rules = [
      { key: 'cpu', label: 'CPU 使用率', value: cpuPct, threshold: CFG.alertCpuPct, unit: '%' },
      { key: 'mem', label: '内存使用率', value: memPct, threshold: CFG.alertMemPct, unit: '%' },
      { key: 'queue', label: '排队人数', value: queueNow, threshold: CFG.alertQueueLen, unit: '人' },
      { key: 'load', label: '载荷利用率', value: loadRatio, threshold: CFG.alertLoadPct, unit: '%' },
    ];
    const cdMs = Math.max(10, CFG.alertCooldownSec || 300) * 1000;
    for (const r of rules) {
      if (!(r.value >= r.threshold)) continue;
      if (now - (alertState.last[r.key] || 0) < cdMs) continue;
      alertState.last[r.key] = now;
      const msg = '【苍穹对决】' + (CFG.nodeName || '服务器') + ' ' + r.label + ' ' + (Math.round(r.value * 10) / 10) + r.unit + ' 已达告警阈值 ' + r.threshold + r.unit;
      const body = { app: 'skyduel-match', event: 'alert', node: CFG.nodeName || '', nodeId: selfNodeId(), metric: r.key, value: Math.round(r.value * 10) / 10, threshold: r.threshold, msg, ts: now };
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 5000);
        await fetch(CFG.alertWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal }).catch(() => {});
        clearTimeout(t);
        alertState.sent++; alertState.lastAlert = Object.assign({}, body, { at: now });
        try { datalog.logEvent({ kind: 'alert', ok: false, msg, meta: { metric: r.key, value: Math.round(r.value * 10) / 10, threshold: r.threshold } }); } catch (e) {}
        log('[alert] ' + msg);
      } catch (e) {}
    }
  } finally { alertState.running = false; }
}
setInterval(() => { evaluateAlerts().catch(() => {}); }, 4000).unref();
setInterval(() => { try { evaluateAlerts(); } catch (e) {} }, 12000).unref();

function scheduleSelfRestart() {
  if (process.env.INVOCATION_ID || process.env.MM_SYSTEMD === '1') {
    try {
      const p = spawn('systemctl', ['restart', '--no-block', 'skyduel-match.service'], { detached: true, stdio: 'ignore' });
      p.unref(); return true;
    } catch (e) {}
  }
  try {
    const p = spawn(process.execPath, [__filename, '--restart-helper', String(process.pid)], {
      detached: true, stdio: 'ignore', cwd: process.cwd(),
      env: Object.assign({}, process.env, { MM_RESTART_SCRIPT: __filename, MM_RESTART_ARGS: JSON.stringify(process.argv.slice(2)) }),
    });
    p.unref();
  } catch (e) { setTimeout(() => process.exit(0), 300); return true; }
  setTimeout(() => { try { hostRunner.shutdown(); } catch (e) {} process.exit(0); }, 700);
  return true;
}
function scheduleSelfShutdown() {
  if (process.env.INVOCATION_ID || process.env.MM_SYSTEMD === '1') {
    try {
      const p = spawn('systemctl', ['stop', '--no-block', 'skyduel-match.service'], { detached: true, stdio: 'ignore' });
      p.unref(); return true;
    } catch (e) {}
  }
  setTimeout(() => { try { hostRunner.shutdown(); } catch (e) {} process.exit(0); }, 700);
  return true;
}

const CHILD_LOCKED_KEYS = new Set(['port', 'adminPort', 'domain', 'httpsPort', 'clusterRole', 'clusterEnabled', 'masterUrl', 'clusterKey', 'clusterSeedsText', 'nodeId', 'ddnsLastIp', 'lastAutoDate', 'adminUser', 'adminPassHash', 'authEpoch']);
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
    clusterEnabled: CFG.clusterEnabled, clusterRole: CFG.clusterRole || 'none', masterUrl: CFG.masterUrl || '',
    nodeName: CFG.nodeName, nodePublicUrl: CFG.nodePublicUrl,
    clusterSeedsText: CFG.clusterSeedsText, clusterMaxRttMs: CFG.clusterMaxRttMs, clusterMaxLossPct: CFG.clusterMaxLossPct,
    clusterMinScore: CFG.clusterMinScore, clusterUpdateStaggerSec: CFG.clusterUpdateStaggerSec, clusterRetrySec: CFG.clusterRetrySec,
    dataLogEnabled: CFG.dataLogEnabled !== false, dataRetentionDays: CFG.dataRetentionDays, dataMaxMB: CFG.dataMaxMB,
    hostSelectStrategy: CFG.hostSelectStrategy || 'smart', partyWaitSec: CFG.partyWaitSec,
    p2pFailoverSec: CFG.p2pFailoverSec, p2pMaxHostTries: CFG.p2pMaxHostTries,
    metricsEnabled: CFG.metricsEnabled !== false, alertEnabled: CFG.alertEnabled, alertWebhook: CFG.alertWebhook || '',
    alertCooldownSec: CFG.alertCooldownSec, alertCpuPct: CFG.alertCpuPct, alertMemPct: CFG.alertMemPct,
    alertQueueLen: CFG.alertQueueLen, alertLoadPct: CFG.alertLoadPct,
  };
}

async function runAclAction(d, actor) {
  const act = String(d.action || 'list');
  const out = { ok: true, acl: acl.status() };
  if (act === 'list') return out;
  if (act === 'mode') { acl.setMode(d.mode); audit(actor, 'acl.mode', String(CFG.aclMode)); return out; }
  if (act === 'add') {
    let forSec = Number(d.forSec) || 0;
    if (d.expireMin) forSec = Number(d.expireMin) * 60;
    if (d.expireHours) forSec = Number(d.expireHours) * 3600;
    const r = acl.addRule(d.value, d.ruleAction || d.act || 'block', d.note, d.type, forSec);
    audit(actor, 'acl.add', JSON.stringify({ action: r.action, type: r.type, value: r.value, expireAt: r.expireAt || 0 }));
    return Object.assign(out, { rule: r, acl: acl.status() });
  }
  if (act === 'del') { const r = acl.removeRule(d.id || d.value); audit(actor, 'acl.del', String(d.id || d.value)); return Object.assign(out, { removed: r.removed, acl: acl.status() }); }
  if (act === 'toggle') { acl.setEnabled(d.id, d.enabled !== false); audit(actor, 'acl.toggle', String(d.id) + '=' + (d.enabled !== false)); return out; }
  if (act === 'clear') { acl.clearRules(); audit(actor, 'acl.clear', ''); return { ok: true, acl: acl.status() }; }
  if (act === 'test') { const r = await acl.testIp(d.ip); return Object.assign(out, { result: r }); }
  throw new Error('未知 ACL 操作');
}

function childStateSnapshot() {
  return {
    config: publicConfig(), acl: acl.status(), ddns: ddns.status(), host: hostRunner.status(),
    stats: {
      online: clients.size, queued: queueTotal(), limitQueued: limitQueue.length, groups: groups.size,
      loadNow: loadUsed(), maxLoad: CFG.maxLoad, history: history,
      totals: { bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, matched: stats.matched, completed: stats.completed, requeue: stats.requeue, idleKicks: stats.idleKicks, failover: stats.failover },
      uptimeSec: Math.floor((Date.now() - BOOT_AT) / 1000),
    },
    audit: auditLog.slice(0, 15),
  };
}

async function handleChildCtrlRpc(action, payload, fromNode) {
  if (CFG.clusterRole !== 'child') throw new Error('仅子服务器接受主服务器控制');
  const actor = 'master:' + String(cluster.masterId || fromNode || '').slice(0, 8);
  const p = payload || {};
  if (action === 'getState') return childStateSnapshot();
  if (action === 'setConfig') {
    const raw = p.patch || p || {};
    const patch = {};
    for (const k of Object.keys(C.CONFIG_META)) {
      if (CHILD_LOCKED_KEYS.has(k)) continue;
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      if (k === 'ddnsCred' && raw[k] === '********') continue;
      patch[k] = C.parseConfigValue(k, raw[k]);
    }
    if (!Object.keys(patch).length) throw new Error('没有可下发的配置项');
    saveConfig(patch);
    audit(actor, 'config', maskPatch(patch), 'master');
    log('[ctrl] 主服务器下发配置已热生效：' + Object.keys(patch).join(','));
    return Object.assign(childStateSnapshot(), { msg: '配置已下发并热生效' });
  }
  if (action === 'acl') {
    const r = await runAclAction(p, actor);
    log('[ctrl] 主服务器执行 ACL 操作：' + String(p.action || 'list'));
    return Object.assign(childStateSnapshot(), r);
  }
  if (action === 'ddns') {
    if (p.action === 'run') { const r = await ddns.runNow(true); audit(actor, 'ddns.run', r.msg || ''); return { ddns: ddns.status(), result: { ok: !!r.ok, msg: r.msg || '', ip: r.ip || '' } }; }
    return { ddns: ddns.status() };
  }
  if (action === 'probePeer') {
    const url = String(p.url || '');
    if (!url) throw new Error('缺少被测节点地址');
    const r = await cluster.measurePeer(url);
    return Object.assign({ targetId: p.targetId || '', fromName: CFG.nodeName || CFG.serverNote || '' }, r,
      { minScore: CFG.clusterMinScore, maxRttMs: CFG.clusterMaxRttMs, maxLossPct: CFG.clusterMaxLossPct });
  }
  if (action === 'action') {
    const op = String(p.op || '');
    if (op === 'restart') { setTimeout(() => scheduleSelfRestart(), 500); return { msg: '子服务器正在重启' }; }
    if (op === 'shutdown') { setTimeout(() => scheduleSelfShutdown(), 500); return { msg: '子服务器正在关闭' }; }
    if (op === 'update') { runUpdaterFromAdmin(); return { msg: '已触发子服务器检查更新' }; }
    if (op === 'hostSetup') { return await new Promise((resolve) => runHostSetup((r) => resolve(r))); }
    if (op === 'hostStatus') return { host: hostRunner.status() };
    throw new Error('未知操作：' + op);
  }
  throw new Error('未知控制指令：' + action);
}

let adminHtmlCache = null, childAdminHtmlCache = null;
function getAdminHtml(kind) {
  if (kind === 'child') {
    if (!childAdminHtmlCache) {
      try { childAdminHtmlCache = fs.readFileSync(path.join(__dirname, 'child-admin.html'), 'utf8'); }
      catch (e) { childAdminHtmlCache = '<!doctype html><meta charset="utf-8"><title>子服务器 · 苍穹对决</title><body style="font-family:sans-serif;padding:24px"><h3>子服务器后台</h3><p>child-admin.html 缺失，请更新完整文件。</p></body>'; }
    }
    return childAdminHtmlCache;
  }
  if (!adminHtmlCache) {
    try { adminHtmlCache = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8'); }
    catch (e) { adminHtmlCache = '<!doctype html><meta charset="utf-8"><title>admin.html 缺失</title><h3>未找到 admin.html，请更新完整文件</h3>'; }
  }
  return adminHtmlCache;
}

function dispatchAdmin(req, res, pathname) {
  const isChildNode = CFG.clusterRole === 'child';
  if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { ok: false, msg: '方法不允许' }, 405);
    const body = Buffer.from(getAdminHtml(isChildNode ? 'child' : 'master'), 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'content-length': body.length,
      'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    });
    return res.end(body);
  }
  const isGetAllowed = (pathname === '/admin/api/stats' || pathname === '/admin/api/audit' || pathname === '/admin/api/data');
  if (req.method !== 'POST' && !(isGetAllowed && req.method === 'GET')) {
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
      return json(res, { ok: true, role: CFG.clusterRole || 'none' });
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

  // 子服务器本地仅保留：看流量、断开与主服连接、重启、关闭（其余控制统一由主服务器下发）
  if (isChildNode) {
    const allow = (pathname === '/admin/api/stats' || pathname === '/admin/api/audit' || pathname === '/admin/api/data' || pathname === '/admin/api/child/action');
    if (!allow) return json(res, { ok: false, msg: '子服务器的控制功能由主服务器统一管理，本地仅支持查看流量、断连、关闭、重启' }, 403);
  }

  const actor = 'admin:' + (CFG.adminUser || 'admin');
  const actorIp = clientIp(req);

  if (pathname === '/admin/api/stats') {
    const q = {};
    let queued = 0;
    for (const [k, m] of queues) { q[k] = m.size; queued += m.size; }
    return json(res, {
      ok: true, ver: SERVER_VERSION, appVer: GAME_VERSION_HINT, now: Date.now(), bootAt: BOOT_AT,
      uptimeSec: Math.floor((Date.now() - BOOT_AT) / 1000), draining: isDrainingNow(),
      online: clients.size, queued, groups: groups.size, queues: q, history: history,
      aggregate: Object.assign(clusterAggregate(), { history: aggHistory }), data: datalog.stats(),
      totals: {
        bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, matched: stats.matched,
        completed: stats.completed, requeue: stats.requeue, idleKicks: stats.idleKicks, failover: stats.failover,
      },
      config: publicConfig(), updating: updatingNow, lastUpdateLog, runtimeNotice, domainOpRunning,
      loadNow: loadUsed(), maxLoad: CFG.maxLoad, limitQueued: limitQueue.length,
      acl: acl.status(), ddns: ddns.status(), cluster: cluster.status(), host: hostRunner.status(),
      serverMode: CFG.serverMode, clusterRole: CFG.clusterRole || 'none',
      cpuPct: Math.round(cpuPct * 10) / 10, memPct: Math.round(memPct * 10) / 10,
      alerts: { enabled: !!CFG.alertEnabled, sent: alertState.sent, last: alertState.lastAlert, cooldownSec: CFG.alertCooldownSec },
      audit: auditLog.slice(0, 25),
      metricsEnabled: CFG.metricsEnabled !== false,
      auditFile: auditFilePath(),
    });
  }

  if (pathname === '/admin/api/audit') {
    let limit = 80;
    if (req.method === 'POST') { /* 允许 POST 查询 */ }
    return json(res, { ok: true, logs: auditLog.slice(0, limit) });
  }
  if (pathname === '/admin/api/data') {
    const u = new URL(req.url, 'http://localhost');
    const q = Object.fromEntries(u.searchParams.entries());
    if (req.method === 'POST') {
      return readBody(req, 8192, (err, d) => {
        try {
          const action = String((d && d.action) || 'query');
          if (action === 'prune') { const r = datalog.pruneAll(); return json(res, { ok: true, result: r, data: datalog.stats() }); }
          return json(res, datalog.query(Object.assign({}, q, d || {})));
        } catch (e) { return json(res, { ok: false, msg: e.message || '数据查询失败' }, 400); }
      });
    }
    if (q.export === 'csv') {
      const body = datalog.csv(q);
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="skyduel-data.csv"', 'cache-control': 'no-store' });
      return res.end(body);
    }
    if (q.action === 'stats') return json(res, { ok: true, data: datalog.stats() });
    try { return json(res, datalog.query(q)); } catch (e) { return json(res, { ok: false, msg: e.message || '数据查询失败' }, 400); }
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
        const oldRole = CFG.clusterRole || 'none';
        const nextRole = patch.clusterRole != null ? patch.clusterRole : oldRole;
        const nextMaster = patch.masterUrl != null ? patch.masterUrl : CFG.masterUrl;
        if (nextRole === 'child' && !nextMaster) {
          return json(res, { ok: false, msg: '子服务器必须填写主服务器地址（masterUrl，如 ws://主服IP:8788）' }, 400);
        }
        const connKeys = ['clusterRole', 'clusterEnabled', 'clusterKey', 'masterUrl', 'nodePublicUrl', 'port', 'domain', 'httpsPort'];
        const connChanged = Object.keys(patch).some((k) => connKeys.includes(k));
        const portTouched = patch.port != null || patch.adminPort != null;
        // 主服退出/切换角色前先礼貌通知子服（只有角色真正变化时才暂停子服；仅改密钥/地址不暂停）
        if (connChanged && oldRole === 'master' && nextRole !== 'master') {
          try { cluster.leaveCluster(); } catch (e) {}
        }
        saveConfig(patch);
        audit(actor, 'config', maskPatch(patch), actorIp);
        log('后台修改配置已热生效：' + Object.keys(patch).join(','));
        if (connChanged) { try { cluster.reconfigure(); } catch (e) { log('[cluster] reconfigure 异常：' + (e && e.message)); } }
        if (connChanged && patch.clusterRole && patch.clusterRole !== oldRole) {
          cluster.logJoin(patch.clusterRole === 'master', '集群角色已切换为 ' + ({ master: '主服务器', child: '子服务器', none: '单机' }[patch.clusterRole] || patch.clusterRole));
        }
        if (!portTouched) return json(res, { ok: true, config: publicConfig(), cluster: cluster.status() });
        // 端口变更：立即尝试绑定新端口（若占用则自动回退原端口并在响应里说明）
        return rebindPorts().then(() => {
          const failed = (patch.port != null && patch.port !== boundSvcPort) || (patch.adminPort != null && patch.adminPort !== boundAdmPort);
          if (connChanged) { try { cluster.reconfigure(); } catch (e) {} }
          if (failed) return json(res, { ok: false, msg: runtimeNotice || '端口已被占用，已保持原端口，请切换其它端口', config: publicConfig() }, 409);
          return json(res, { ok: true, config: publicConfig(), cluster: cluster.status(), msg: '端口已切换生效' });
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
      audit(actor, 'account', 'userChanged=' + !!newUser + ' passChanged=' + !!newPass, actorIp);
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
        audit(actor, 'action.update', '', actorIp);
        runUpdaterFromAdmin();
        return json(res, { ok: true, msg: '已开始拉取最新代码检查更新；若有新版本服务会自动重启，请约 20 秒后刷新页面' });
      }
      if (d.action === 'restart') {
        audit(actor, 'action.restart', '', actorIp);
        json(res, { ok: true, msg: '正在重启' });
        setTimeout(() => scheduleSelfRestart(), 450);
        return;
      }
      if (d.action === 'shutdown') {
        audit(actor, 'action.shutdown', '', actorIp);
        json(res, { ok: true, msg: '正在关闭服务器' });
        setTimeout(() => scheduleSelfShutdown(), 450);
        return;
      }
      return json(res, { ok: false, msg: '未知操作' }, 400);
    });
  }

  // 子服务器本地操作：断开与主服连接 / 关闭 / 重启（子服网页后台的唯一控制入口）
  if (pathname === '/admin/api/child/action') {
    return readBody(req, 4096, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (!isChildNode) return json(res, { ok: false, msg: '仅子服务器支持本地断连/关闭/重启快捷操作' }, 400);
      const act = String(d.action || '');
      if (act === 'disconnect') {
        const r = cluster.childPause('子服务器本地操作：断开与主服务器的连接');
        audit('local-child-admin', 'child.disconnect', r.msg || '', actorIp);
        return json(res, { ok: true, msg: r.msg, cluster: cluster.status() });
      }
      if (act === 'restart') {
        audit('local-child-admin', 'child.restart', '', actorIp);
        json(res, { ok: true, msg: '子服务器正在重启…' });
        setTimeout(() => scheduleSelfRestart(), 450);
        return;
      }
      if (act === 'shutdown') {
        audit('local-child-admin', 'child.shutdown', '', actorIp);
        json(res, { ok: true, msg: '子服务器正在关闭…' });
        setTimeout(() => scheduleSelfShutdown(), 450);
        return;
      }
      return json(res, { ok: false, msg: '未知操作（支持 disconnect / restart / shutdown）' }, 400);
    });
  }

  // 主服务器统一控制子服务器：查状态/配置/ACL/DDNS/流量，下发配置、重启、关闭、断开、移出
  if (pathname === '/admin/api/children') {
    return readBody(req, 32768, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const act = String(d.action || 'list');
        if (act === 'list') return json(res, { ok: true, cluster: cluster.status(), servers: serverListPayload(req).servers });
        if (CFG.clusterRole !== 'master') return json(res, { ok: false, msg: '仅主服务器可以控制子服务器' }, 400);
        const nodeId = String(d.nodeId || '');
        if (act === 'state') {
          const data = await cluster.callNode(nodeId, { action: 'getState' });
          return json(res, { ok: true, data });
        }
        if (act === 'config') {
          const data = await cluster.callNode(nodeId, { action: 'setConfig', payload: d.patch || {} });
          audit(actor, 'child.config', nodeId.slice(0, 8) + ' ' + maskPatch(d.patch || {}), actorIp);
          return json(res, { ok: true, data, msg: (data && data.msg) || '配置已下发' });
        }
        if (act === 'acl') {
          const p = Object.assign({}, d); delete p.action; delete p.nodeId; p.action = String(d.op || 'list'); delete p.op;
          const data = await cluster.callNode(nodeId, { action: 'acl', payload: p });
          audit(actor, 'child.acl', nodeId.slice(0, 8) + ' ' + String(p.action || 'list') + ' ' + (p.value || p.id || p.mode || p.ip || ''), actorIp);
          return json(res, { ok: true, data });
        }
        if (act === 'ddns') {
          const p = Object.assign({}, d); delete p.action; delete p.nodeId; p.action = String(d.op || 'status'); delete p.op;
          const data = await cluster.callNode(nodeId, { action: 'ddns', payload: p });
          audit(actor, 'child.ddns', nodeId.slice(0, 8) + ' ' + String(p.action || 'status'), actorIp);
          return json(res, { ok: true, data });
        }
        if (act === 'op') {
          const op = String(d.op || '');
          if (op === 'disconnect' || op === 'remove') {
            const r = cluster.removeChild(nodeId, op === 'remove' ? 'block' : 'disconnect', d.reason || '');
            audit(actor, 'child.' + op, nodeId.slice(0, 8), actorIp);
            return json(res, { ok: true, result: r, cluster: cluster.status() });
          }
          if (op === 'unblock') {
            cluster.unblockNode(nodeId);
            audit(actor, 'child.unblock', nodeId.slice(0, 8), actorIp);
            return json(res, { ok: true, cluster: cluster.status() });
          }
          if (['restart', 'shutdown', 'update', 'hostSetup', 'hostStatus'].includes(op)) {
            let data;
            try { data = await cluster.callNode(nodeId, { action: 'action', payload: { op } }, op === 'hostSetup' ? 620000 : 9000); }
            catch (e) {
              if (op === 'restart' || op === 'shutdown') { audit(actor, 'child.' + op, nodeId.slice(0, 8) + '（连接已随操作断开）', actorIp); return json(res, { ok: true, data: { msg: '指令已发送，子服务器正在' + (op === 'restart' ? '重启' : '关闭') }, msg: '指令已发送' }); }
              throw e;
            }
            audit(actor, 'child.' + op, nodeId.slice(0, 8), actorIp);
            return json(res, { ok: true, data, msg: (data && data.msg) || '指令已执行' });
          }
          return json(res, { ok: false, msg: '未知子服务器操作：' + op }, 400);
        }
        return json(res, { ok: false, msg: '未知子服务器操作' }, 400);
      } catch (e) { return json(res, { ok: false, msg: e.message || '子服务器操作失败' }, 400); }
    });
  }

  if (pathname === '/admin/api/domain') {
    return readBody(req, 8192, (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      runDomainOp(String(d.action || ''), String(d.domain || ''), d.httpsPort, (res2) => {
        if (res2 && res2.ok) audit(actor, 'domain.' + String(d.action || ''), String(d.domain || ''), actorIp);
        json(res, res2);
      });
    });
  }
  if (pathname === '/admin/api/acl') {
    return readBody(req, 16384, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      try {
        const r = await runAclAction(d, actor);
        if (String(d.action || 'list') !== 'list') log('后台黑白名单操作：' + String(d.action || '') + ' ' + String(d.value || d.id || d.mode || ''));
        return json(res, Object.assign({ ok: true }, r));
      } catch (e) { return json(res, { ok: false, msg: e.message || 'ACL 操作失败' }, 400); }
    });
  }
  if (pathname === '/admin/api/ddns') {
    return readBody(req, 8192, async (err, d) => {
      if (err || !d) return json(res, { ok: false, msg: '参数错误' }, 400);
      if (d.action === 'status') return json(res, { ok: true, ddns: ddns.status() });
      if (d.action === 'run') {
        const r = await ddns.runNow(true);
        audit(actor, 'ddns.run', r.msg || '', actorIp);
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
        const role = CFG.clusterRole || 'none';
        if (act === 'status') return json(res, { ok: true, cluster: cluster.status(), servers: serverListPayload(req).servers });
        if (act === 'revealKey') {
          if (role === 'child') return json(res, { ok: false, msg: '请在主服务器查看集群密钥' }, 403);
          return json(res, { ok: true, key: CFG.clusterKey });
        }
        if (act === 'setKey') {
          const k = String(d.key || '').trim();
          if (!/^[A-Za-z0-9_-]{6,64}$/.test(k)) return json(res, { ok: false, msg: '密钥需为 6~64 位字母数字/下划线/短横线' }, 400);
          saveConfig({ clusterKey: k });
          audit(actor, 'cluster.setKey', '', actorIp);
          cluster.reconfigure();
          return json(res, { ok: true, cluster: cluster.status(), msg: '集群密钥已修改；所有子服务器需同步更新为新密钥后才能重新入群' });
        }
        if (act === 'join') {
          if (role === 'master') return json(res, { ok: true, result: { ok: true, msg: '主服务器已就绪' }, cluster: cluster.status() });
          if (role !== 'child') {
            saveConfig({ clusterRole: 'master' });
            audit(actor, 'cluster.enableMaster', '', actorIp);
            cluster.reconfigure();
            return json(res, { ok: true, result: { ok: true, msg: '已切换为主服务器' }, cluster: cluster.status() });
          }
          const r = cluster.manualJoin();
          return json(res, { ok: true, result: r, cluster: cluster.status() });
        }
        if (act === 'leave') {
          if (role === 'master') {
            try { cluster.leaveCluster(); } catch (e) {}
            saveConfig({ clusterRole: 'none' });
            audit(actor, 'cluster.leave', 'master', actorIp);
            cluster.reconfigure();
          } else if (role === 'child') {
            const r = cluster.childPause(d.reason || '后台退出集群');
            audit(actor, 'cluster.leave', 'child', actorIp);
            return json(res, { ok: true, result: r, cluster: cluster.status() });
          }
          return json(res, { ok: true, cluster: cluster.status() });
        }
        if (act === 'kick') {
          if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以移出子服务器' }, 400);
          const mode = d.mode === 'block' ? 'block' : 'disconnect';
          const r = cluster.removeChild(d.nodeId, mode, d.reason || '');
          audit(actor, 'cluster.' + mode, String(d.nodeId || '').slice(0, 8), actorIp);
          return json(res, { ok: true, result: r, cluster: cluster.status() });
        }
        if (act === 'unblock') {
          if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以解除封禁' }, 400);
          cluster.unblockNode(d.nodeId);
          audit(actor, 'cluster.unblock', String(d.nodeId || '').slice(0, 8), actorIp);
          return json(res, { ok: true, cluster: cluster.status() });
        }
        if (act === 'probe') {
          const fromNode = String(d.fromNode || '');
          let url = String(d.url || '');
          const targetId = String(d.targetNodeId || '');
          if ((fromNode && targetId && fromNode === targetId) || (!fromNode && targetId && targetId === selfNodeId()) || (fromNode && fromNode === selfNodeId() && !targetId && !url)) return json(res, { ok: false, msg: '不能自己测自己：请选择与发起方不同的目标节点' }, 400);
          if (fromNode && fromNode === selfNodeId() && url && url === (cluster.selfBaseUrl && cluster.selfBaseUrl())) return json(res, { ok: false, msg: '不能自己测自己' }, 400);
          if (targetId && cluster.members && cluster.members.has(targetId) && !url) url = cluster.members.get(targetId).url || '';
          let r;
          if (fromNode && fromNode !== selfNodeId()) {
            if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以指定子服发起互测' }, 400);
            r = await cluster.callNode(fromNode, { action: 'probePeer', payload: { url, targetId } }, 12000);
          } else {
            r = await cluster.measurePeer(url);
          }
          return json(res, { ok: true, result: r, from: fromNode || selfNodeId(), targetId, minScore: CFG.clusterMinScore, maxRttMs: CFG.clusterMaxRttMs, maxLossPct: CFG.clusterMaxLossPct });
        }
        if (act === 'rejectAdmission') {
          if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以拒绝入群申请' }, 400);
          const r = cluster.rejectAdmission(d.reason || '主服务器管理员拒绝本次入群', !!d.permanent);
          audit(actor, 'cluster.rejectAdmission', String((cluster.status().admissionInfo || {}).nodeId || '').slice(0, 8), actorIp);
          return json(res, { ok: true, result: r, cluster: cluster.status() });
        }
        if (act === 'block') {
          if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以设置拒绝名单' }, 400);
          const r = cluster.blockNode(d.nodeId, d.reason, d.name);
          audit(actor, 'cluster.block', String(d.nodeId || '').slice(0, 8), actorIp);
          return json(res, { ok: true, result: r, cluster: cluster.status() });
        }
        if (act === 'rollingUpdate') {
          if (role !== 'master') return json(res, { ok: false, msg: '只有主服务器可以协调集群分批更新' }, 400);
          const stagger = Math.max(0, Math.min(600, Number(CFG.clusterUpdateStaggerSec) || 0));
          const online = [...cluster.members.values()].filter((m) => m.nodeId !== selfNodeId() && cluster.links.get(m.nodeId) && !cluster.links.get(m.nodeId).closed);
          const steps = [];
          for (let i = 0; i < online.length; i++) {
            const m = online[i];
            if (i > 0 && stagger > 0) await new Promise((r) => setTimeout(r, stagger * 1000));
            try {
              const r = await cluster.callNode(m.nodeId, { action: 'action', payload: { op: 'update' } }, 10000);
              steps.push({ nodeId: m.nodeId, name: m.name, ok: true, msg: (r && r.msg) || '已触发检查更新' });
            } catch (e) {
              steps.push({ nodeId: m.nodeId, name: m.name, ok: false, msg: e.message || '下发失败' });
            }
          }
          runUpdaterFromAdmin();
          audit(actor, 'cluster.rollingUpdate', '子服 ' + online.length + ' 台 + 主服', actorIp);
          return json(res, { ok: true, result: { steps, staggerSec: stagger, master: '已触发本机检查更新' }, cluster: cluster.status() });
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
        audit(actor, 'host.setup', '', actorIp);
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
    const cl = cluster.status();
    return json(res, {
      ok: true, app: 'skyduel-match', role: 'service', port: boundSvcPort || CFG.port,
      proto: PROTO, ver: SERVER_VERSION, note: CFG.serverNote, domain: CFG.domain || '',
      serverMode: CFG.serverMode, maxLoad: CFG.maxLoad, loadNow: loadUsed(), limitQueued: limitQueue.length,
      hostRooms: hostRunner.rooms.size, clusterState: cluster.clusterState, clusterMembers: cluster.members.size,
      clusterRole: CFG.clusterRole || 'none', clusterChildren: cl.childrenOnline || 0, clusterLinks: cl.linkCount || 0,
      clusterPaused: !!cl.paused, clusterReject: cluster.lastRejectReason || '',
      updateTime: CFG.updateTime, autoUpdate: CFG.autoUpdate,
      draining: isDrainingNow(), online: clients.size, queued, queues: q, groups: groups.size,
    });
  }
  if (pathname === '/servers' || pathname === '/servers/') {
    return json(res, serverListPayload(req));
  }
  if (pathname === '/metrics') {
    if (CFG.metricsEnabled === false) return json(res, { ok: false, msg: '指标导出已关闭' }, 404);
    const body = metricsText();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(body);
  }
  if (pathname === '/probe' || pathname === '/probe/') {
    return json(res, { ok: true, app: 'skyduel-match', msg: '测速探测 WebSocket 端点（/probe）' });
  }
  if (pathname.startsWith('/edge/')) {
    return json(res, { ok: false, msg: '主服务器边缘转发仅支持 WebSocket：/edge/<nodeId>/probe|match|play' }, 426);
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
    return json(res, { ok: true, app: 'skyduel-match', role: 'admin', ver: SERVER_VERSION, port: boundAdmPort || CFG.adminPort, svcPort: boundSvcPort || CFG.port, clusterRole: CFG.clusterRole || 'none' });
  }
  if (pathname === '/metrics') {
    if (CFG.metricsEnabled === false) return json(res, { ok: false, msg: '指标导出已关闭' }, 404);
    const body = metricsText();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(body);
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

// ---------------- 边缘转发（主服务器把无域名子服务器的 /probe /match /play 经主服域名转发） ----------------
function edgeSign(pathOnly, ip, ts) {
  return crypto.createHmac('sha256', CFG.clusterKey || '').update(pathOnly + '|' + ip + '|' + ts).digest('hex');
}

// 子服侧校验主服签名：签名有效才信任 xff（真实玩家 IP），用于黑白名单、单 IP 限流与统计
function edgeIpOverride(req) {
  try {
    const u = new URL(req.url, 'http://localhost');
    const via = u.searchParams.get('viaMaster') || '';
    const xff = u.searchParams.get('xff') || '';
    const ts = u.searchParams.get('ts') || '';
    const sig = u.searchParams.get('sig') || '';
    if (!via || !xff || !ts || !sig || !CFG.clusterKey) return null;
    if (!/^[A-Za-z0-9._:\[\]-]{2,64}$/.test(xff)) return null;
    if (Math.abs(Date.now() - Number(ts)) > 120000) return null;
    const p = u.pathname.replace(/\/+$/, '') || '/';
    const expect = edgeSign(p, xff, ts);
    if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    if (CFG.clusterRole === 'child' && cluster.masterId && via !== cluster.masterId) return null;
    if (CFG.clusterRole !== 'child' && via !== CFG.nodeId) return null;
    return { ip: xff, via };
  } catch (e) { return null; }
}

function handleProbeUpgrade(req, socket, head, ip) {
  const maxPerIp = CFG.maxConnsPerIp || 20;
  if ((ipCounts.get(ip) || 0) >= maxPerIp) { httpReject(socket, 429, '单 IP 连接数超限'); return; }
  const qAcl = acl.quickCheck(ip);
  const go = (allowed, reason) => {
    if (socket.destroyed) return;
    if (!allowed) { httpReject(socket, 403, reason || '黑白名单拦截'); return; }
    const c = acceptWsUpgrade(req, socket, head, { ip });
    if (!c) return;
    ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
    let counted = true;
    const release = () => { if (!counted) return; counted = false; const n = (ipCounts.get(ip) || 1) - 1; if (n <= 0) ipCounts.delete(ip); else ipCounts.set(ip, n); };
    const prevClose = c.onClose;
    let timer = null;
    c.onClose = (...a) => { if (timer) clearTimeout(timer); release(); if (prevClose) prevClose(...a); };
    timer = setTimeout(() => { try { c.close(1000, 'probe timeout'); } catch (e) {} }, 12000);
    if (timer.unref) timer.unref();
    c.onMessage = (txt) => {
      let d; try { d = JSON.parse(txt); } catch (e) { return; }
      if (!d || d.t !== 'ping') return;
      const reply = () => { try { c.send({ t: 'pong', seq: d.seq, ts: d.ts }); } catch (e) {} };
      const drop = Number(process.env.MM_TEST_PROBE_DROP_PCT || 0);
      if (drop > 0 && Math.random() * 100 < drop) return;
      const baseDelay = Number(process.env.MM_TEST_PROBE_DELAY_MS || 0);
      const jit = Number(process.env.MM_TEST_PROBE_JITTER_MS || 0);
      const delay = baseDelay + (jit > 0 ? ((c._jpFlip = (c._jpFlip || 0) + 1) % 2 ? jit : 0) : 0);
      if (delay > 0) setTimeout(reply, delay); else reply();
    };
  };
  if (qAcl) go(qAcl.allowed, qAcl.reason);
  else acl.evaluateAsync(ip, true).then((r) => go(r.allowed, r.reason)).catch(() => go(false, 'ACL error'));
}

function mapProxyCloseCode(code, kind) {
  if (kind === 'play' && code === 1006) return 4100;
  if (!Number.isFinite(code) || code < 1000 || code > 4999 || [1004, 1005, 1006, 1015].includes(code)) return 1011;
  return code;
}

function handleEdgeUpgrade(req, socket, head, ip, targetId, kind) {
  if (CFG.clusterRole !== 'master') { httpReject(socket, 403, '仅主服务器提供子服务器边缘转发'); return; }
  const target = cluster.members.get(targetId);
  const l = cluster.links.get(targetId);
  if (!target || target.role === 'master' || !l || l.closed || !target.url) { httpReject(socket, 502, '目标子服务器不在线'); return; }
  const qAcl = acl.quickCheck(ip);
  const go = async (allowed, reason) => {
    if (!allowed) { httpReject(socket, 403, reason || '黑白名单拦截'); return; }
    try {
      const u = new URL(req.url, 'http://localhost');
      const params = new URLSearchParams(u.search);
      const ts = String(Date.now());
      params.set('viaMaster', selfNodeId()); params.set('xff', ip); params.set('ts', ts);
      params.set('sig', edgeSign('/' + kind, ip, ts));
      const upUrl = normalizeWsBase(target.url) + '/' + kind + '?' + params.toString();
      const up = await connectWs(upUrl, { timeoutMs: 8000 });
      if (socket.destroyed || socket.readableEnded) { try { up.close(); } catch (e) {} return; }
      const down = acceptWsUpgrade(req, socket, head, { ip });
      if (!down) { try { up.close(); } catch (e) {} return; }
      down.onMessage = (txt) => { if (!up.closed) { try { up.send(txt); } catch (e) {} } };
      down.onClose = (code, rsn) => {
        if (!up.closed) { try { up.close(mapProxyCloseCode(code, kind), String(rsn || '').slice(0, 100)); } catch (e) {} }
      };
      up.onMessage((txt) => { if (!down.closed) { try { down.send(txt); } catch (e) {} } });
      up.onClose((code, rsn) => {
        if (down.closed) return;
        const c = mapProxyCloseCode(code, kind);
        try { down.close(c, String(rsn || (c === 4100 ? 'hostLost: 房主服务器连接中断' : '')).slice(0, 100)); } catch (e) {}
      });
    } catch (e) {
      if (!socket.destroyed) httpReject(socket, 502, '主服务器转发到子服务器失败：' + ((e && e.message) || e));
    }
  };
  if (qAcl) go(qAcl.allowed, qAcl.reason);
  else acl.evaluateAsync(ip, true).then((r) => go(r.allowed, r.reason)).catch(() => go(false, 'ACL error'));
}

function handleUpgrade(req, socket, head) {
  socket.on('error', () => {});
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}
  let ip = clientIp(req);
  const eo = edgeIpOverride(req);
  if (eo) ip = eo.ip;
  const key = req.headers['sec-websocket-key'];
  if (pathname === '/probe' || pathname === '/probe/') {
    handleProbeUpgrade(req, socket, head, ip);
    return;
  }
  const em = pathname.match(/^\/edge\/([A-Za-z0-9_-]{4,32})\/(probe|match|play)\/?$/);
  if (em) {
    handleEdgeUpgrade(req, socket, head, ip, em[1], em[2]);
    return;
  }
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
  // 仅测试注入：前 N 次 /match WS 升级直接断开，用于验证客户端重试后切换节点
  const dropFirst = Number(process.env.MM_TEST_MATCH_DROP_FIRST || 0);
  if (dropFirst > 0) {
    matchDropCount = (matchDropCount || 0) + 1;
    if (matchDropCount <= dropFirst) { socket.destroy(); return; }
  }
  const maxPerIp = CFG.maxConnsPerIp || 20;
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
    try { datalog.logEvent({ kind: 'acl_deny', ip, ok: false, msg: qAcl.reason || '黑白名单拦截' }); } catch (e) {}
    setTimeout(() => { if (!c.closed) { send(c, { t: 'denied', reason: qAcl.reason }); closeConn(c, 4003, qAcl.reason); } }, 30);
  } else if (!qAcl) {
    c.aclChecking = true;
    acl.evaluateAsync(ip, true).then((r) => {
      if (c.closed) return;
      c.aclChecking = false;
      if (!r.allowed) { try { datalog.logEvent({ kind: 'acl_deny', ip, ok: false, msg: r.reason || '黑白名单拦截' }); } catch (e) {} send(c, { t: 'denied', reason: r.reason }); closeConn(c, 4003, r.reason); return; }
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
  // 自身实时统计 → 集群（主服同步给子服；子服每 1.5 秒向主服上报负载/模式/房间，供服务器名单与跨服托管择优使用）
  const _reportStats = () => {
    try {
      const st = liveSelfStats();
      cluster.updateSelfStats(st);
      if (CFG.clusterRole === 'child' && cluster.admitted && cluster.masterId) cluster.sendToNode(cluster.masterId, { t: 'childReport', report: st });
    } catch (e) {}
  };
  setInterval(_reportStats, 1500).unref();
  setTimeout(_reportStats, 600).unref();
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
  log('苍穹对决匹配服务器已启动 v' + SERVER_VERSION + '（角色 ' + (CFG.clusterRole || 'none') + '）→ 匹配服务 ws://0.0.0.0:' + boundSvcPort + '/match  后台 http://0.0.0.0:' + boundAdmPort + '/admin');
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
    if (!r.allowed) { try { datalog.logEvent({ kind: 'acl_deny', ip, ok: false, msg: r.reason || '黑白名单拦截', meta: { path: '/play' } }); } catch (e) {} try { c.close(4003, r.reason || "黑白名单拦截"); } catch (e) {} return; }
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
// 房主服失联/崩溃（upstream 1006 或连接不上）时以自定义关闭码 4100 + hostLost 关闭玩家连接，客户端收到后自动回匹配队列。
function routeViaTunnel(playerC, route, roomId, key) {
  const base = normalizeWsBase(route.ownerUrl || '');
  if (!base) { playerC.close(4100, 'hostLost: 房主服务器地址不可用，正在重新匹配'); return; }
  if (!route.active) route.active = new Set();
  route.active.add(playerC);
  const dropActive = () => { try { if (route.active) route.active.delete(playerC); } catch (e) {} };
  const prevOnMsg = playerC.onMessage;
  const upUrl = base + '/cluster-pipe?room=' + encodeURIComponent(roomId) + '&key=' + encodeURIComponent(key) + '&auth=' + encodeURIComponent(CFG.clusterKey || '');
  connectWs(upUrl, { timeoutMs: 8000 }).then((up) => {
    if (playerC.closed) { try { up.close(); } catch (e) {} dropActive(); return; }
    playerC.onMessage = (txt) => { if (!up.closed) { try { up.send(txt); } catch (e) {} } };
    // 接管前先暂存此前到达的帧
    up.onMessage((txt) => { if (!playerC.closed) { try { playerC.send(txt); } catch (e) {} } });
    const prevClose = playerC.onClose;
    playerC.onClose = (...a) => { dropActive(); try { up.close(1000, 'player gone'); } catch (e) {} if (prevClose) prevClose(...a); };
    up.onClose((code, reason) => {
      dropActive();
      if (playerC.closed) return;
      if (code === 1006) { try { playerC.close(4100, 'hostLost: 房主服务器连接中断，正在重新匹配'); } catch (e) {} return; }
      if (code === 4004) { try { playerC.close(4004, (reason || '对局房间不存在或已结束').slice(0, 80)); } catch (e) {} return; }
      if (code === 1000) { try { playerC.close(1000, '对局已结束'); } catch (e) {} return; }
      try { playerC.close(1011, (reason || '房主服务器已断开连接').slice(0, 80)); } catch (e) {}
    });
  }).catch(() => {
    dropActive();
    if (!playerC.closed) { try { playerC.close(4100, 'hostLost: 无法连接房主服务器，正在重新匹配'); } catch (e) {} }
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

process.on('SIGTERM', () => { try { if (cluster.isChild() || cluster.isMaster()) cluster.leaveCluster(); } catch (e) {} try { hostRunner.shutdown(); } catch (e) {} process.exit(0); });
process.on('SIGINT', () => { try { if (cluster.isChild() || cluster.isMaster()) cluster.leaveCluster(); } catch (e) {} try { hostRunner.shutdown(); } catch (e) {} process.exit(0); });
