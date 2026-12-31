// 苍穹对决 · 匹配服共享配置与密码工具（供 match-server.js 与 cli.js 共同引用，零 npm 依赖）
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 默认配置文件路径：Linux 生产环境 /etc/skyduel-match/config.json（可用 MM_CONFIG 覆盖）
const CONFIG_PATH = process.env.MM_CONFIG || (process.platform === 'win32' ? path.join(require('os').tmpdir(), 'skyduel-match-config.json') : '/etc/skyduel-match/config.json');

const DEFAULT_CONFIG = {
  port: 8788,                  // 匹配服务端口（/match WebSocket 与 /healthz）
  adminPort: 8789,             // 后台管理端口（/admin 网页与接口）
  domain: '',                  // 已绑定域名（空 = 未绑定，直接用 IP:端口 访问后台）
  httpsPort: 443,              // 域名对外 HTTPS 端口（默认 443，可自定义如 8443）
  adminUser: 'admin',          // 后台管理员用户名（可改）
  adminPassHash: '',           // scrypt$<salt>$<hash>，首次启动自动生成 admin 密码的哈希
  authEpoch: 1,                // 改密码时 +1，使所有已登录后台会话立即失效
  serverNote: '',              // 服务器备注（展示给玩家，例如“某某的公益服”）
  connectTimeoutSec: 35,       // 成组后 P2P 连接完成限时（秒）
  rulesTimeoutSec: 35,         // 死斗房主确认击杀目标限时（秒）
  heartbeatTimeoutSec: 45,     // 无心跳响应判定掉线秒数
  maxConnsPerIp: 20,           // 单 IP 最大并发 WS 连接数
  msgRatePerSec: 40,           // 每连接每秒消息令牌桶速率
  maintenanceEnabled: true,    // 每日维护窗口（提前 5 分钟停新接入）开关
  updateTime: '00:00',         // 每日自动更新时间（HH:MM，服务器本地时区）；维护停新接入为其前 5 分钟
  autoUpdate: true,            // 每日自动更新开关
  lastAutoDate: '',            // 上次自动更新触发的本地日期 YYYY-MM-DD（内部字段，防止同一天重复触发）
};

// 配置项元数据（网页表单与 CLI 共用说明、范围与别名）
const CONFIG_META = {
  port:                { label: '匹配服务端口', type: 'int', min: 1024, max: 65535, aliases: ['service-port', 'serviceport', 'svc-port'] },
  adminPort:           { label: '后台管理端口', type: 'int', min: 1024, max: 65535, aliases: ['admin-port', 'adminport'] },
  serverNote:          { label: '服务器备注（展示给玩家）', type: 'text', minLen: 0, maxLen: 60, aliases: ['note', 'name'] },
  connectTimeoutSec:   { label: 'P2P 连接完成限时（秒）', type: 'int', min: 15, max: 120, aliases: ['connect-timeout', 'ct'] },
  rulesTimeoutSec:     { label: '房主确认规则限时（秒）', type: 'int', min: 10, max: 120, aliases: ['rules-timeout', 'rt'] },
  heartbeatTimeoutSec: { label: '心跳超时判定（秒）', type: 'int', min: 20, max: 180, aliases: ['heartbeat-timeout', 'hb'] },
  maxConnsPerIp:       { label: '单 IP 最大并发连接数', type: 'int', min: 2, max: 200, aliases: ['max-conns-per-ip', 'conns'] },
  msgRatePerSec:       { label: '单连接消息速率上限（条/秒）', type: 'int', min: 10, max: 500, aliases: ['msg-rate', 'rate'] },
  maintenanceEnabled:  { label: '每日维护窗口停新接入', type: 'bool', aliases: ['maintenance', 'maint'] },
  updateTime:          { label: '每日更新时间（HH:MM）', type: 'time', aliases: ['update-time', 'time'] },
  autoUpdate:          { label: '每日自动更新', type: 'bool', aliases: ['auto-update', 'auto'] },
};

function clampInt(v, min, max, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}
function toBool(v, def) {
  if (typeof v === 'boolean') return v;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (['on', 'true', '1', 'yes', '开', '开启', '启用'].includes(s)) return true;
  if (['off', 'false', '0', 'no', '关', '关闭', '禁用'].includes(s)) return false;
  return def;
}

// 规范化一份配置（只返回已知合法字段；传入对象之外的脏字段全部丢弃）
function normalizeConfig(raw, base) {
  const b = Object.assign({}, DEFAULT_CONFIG, base || {});
  const src = raw || {};
  const port = clampInt(src.port != null ? src.port : b.port, 1024, 65535, 8788);
  const adminPort = clampInt(src.adminPort != null ? src.adminPort : b.adminPort, 1024, 65535, 8789);
  const domRaw = String(src.domain != null ? src.domain : b.domain || '').trim().toLowerCase();
  const out = {
    port: port === adminPort ? 8788 : port,     // 两端口绝不能相同
    adminPort: adminPort === (port === adminPort ? 8788 : port) ? 8789 : adminPort,
    domain: validDomain(domRaw) ? domRaw : '',
    httpsPort: clampInt(src.httpsPort != null ? src.httpsPort : b.httpsPort, 1, 65535, 443),
    adminUser: String(src.adminUser != null ? src.adminUser : b.adminUser).trim().slice(0, 32) || 'admin',
    adminPassHash: typeof src.adminPassHash === 'string' && src.adminPassHash.startsWith('scrypt$') ? src.adminPassHash : b.adminPassHash,
    authEpoch: clampInt(src.authEpoch != null ? src.authEpoch : b.authEpoch, 1, 1e9, b.authEpoch),
    serverNote: String(src.serverNote != null ? src.serverNote : b.serverNote).replace(/[\r\n<>]/g, '').trim().slice(0, 60),
    connectTimeoutSec: clampInt(src.connectTimeoutSec != null ? src.connectTimeoutSec : b.connectTimeoutSec, 15, 120, b.connectTimeoutSec),
    rulesTimeoutSec: clampInt(src.rulesTimeoutSec != null ? src.rulesTimeoutSec : b.rulesTimeoutSec, 10, 120, b.rulesTimeoutSec),
    heartbeatTimeoutSec: clampInt(src.heartbeatTimeoutSec != null ? src.heartbeatTimeoutSec : b.heartbeatTimeoutSec, 20, 180, b.heartbeatTimeoutSec),
    maxConnsPerIp: clampInt(src.maxConnsPerIp != null ? src.maxConnsPerIp : b.maxConnsPerIp, 2, 200, b.maxConnsPerIp),
    msgRatePerSec: clampInt(src.msgRatePerSec != null ? src.msgRatePerSec : b.msgRatePerSec, 10, 500, b.msgRatePerSec),
    maintenanceEnabled: toBool(src.maintenanceEnabled != null ? src.maintenanceEnabled : b.maintenanceEnabled, b.maintenanceEnabled),
    updateTime: validTime(src.updateTime != null ? src.updateTime : b.updateTime) || b.updateTime || '00:00',
    autoUpdate: toBool(src.autoUpdate != null ? src.autoUpdate : b.autoUpdate, b.autoUpdate),
    lastAutoDate: String(src.lastAutoDate != null ? src.lastAutoDate : b.lastAutoDate).slice(0, 16),
  };
  return out;
}

// 合法域名（拒绝纯 IP、localhost、非法字符）
function validDomain(v) {
  const s = String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').split(':')[0];
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s) && !/^[0-9.]+$/.test(s);
}
function cleanDomainInput(v) {
  return String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').split(':')[0];
}

function validTime(v) {
  const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

// 将用户传入的 key（支持 camelCase 或短横线别名）解析为标准配置键；非法返回 null
function resolveConfigKey(key) {
  const k = String(key || '').trim();
  if (CONFIG_META[k]) return k;
  const lk = k.toLowerCase();
  for (const name in CONFIG_META) {
    const meta = CONFIG_META[name];
    if (name.toLowerCase() === lk || meta.aliases.some((a) => a.toLowerCase() === lk)) return name;
  }
  return null;
}

// 解析单个字段字符串值为合法值；失败抛 Error（中文可读原因）
function parseConfigValue(key, value) {
  const meta = CONFIG_META[key];
  if (!meta) throw new Error('不支持修改的配置项：' + key);
  if (meta.type === 'int') {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(meta.label + ' 必须是数字');
    const r = Math.round(n);
    if (r < meta.min || r > meta.max) throw new Error(meta.label + ' 必须在 ' + meta.min + '~' + meta.max + ' 之间');
    return r;
  }
  if (meta.type === 'bool') {
    const b = toBool(value, null);
    if (b === null) throw new Error(meta.label + ' 请填 on/off（或 true/false）');
    return b;
  }
  if (meta.type === 'time') {
    const t = validTime(value);
    if (!t) throw new Error('时间格式必须是 HH:MM（24 小时制，例如 00:00 或 04:30）');
    return t;
  }
  return String(value == null ? '' : value).replace(/[\r\n<>]/g, '').trim().slice(0, meta.maxLen || 60);
}

// 密码哈希（Node 内置 crypto.scrypt，零依赖，含随机盐）
function hashPassword(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pass), salt, 32).toString('hex');
  return 'scrypt$' + salt + '$' + h;
}
function verifyPassword(pass, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = parts[1], expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(pass), salt, 32);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (e) { return false; }
}

function readConfigFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return normalizeConfig(raw);
  } catch (e) { return null; }
}

// 原子写配置（先写临时文件再 rename，避免半截 JSON），权限 0600 仅 root 可读
function writeConfigToDisk(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o755 });
  const tmp = CONFIG_PATH + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, CONFIG_PATH);
}

// 首次启动若配置不存在则生成默认配置（默认 admin / admin 哈希）
function ensureConfigOnDisk() {
  let cfg = readConfigFromDisk();
  if (cfg) {
    if (!cfg.adminPassHash) { cfg.adminPassHash = hashPassword('admin'); writeConfigToDisk(cfg); }
    return cfg;
  }
  cfg = normalizeConfig({});
  cfg.adminPassHash = hashPassword('admin');
  try { writeConfigToDisk(cfg); } catch (e) { /* 无写权限时仍可在内存运行默认配置 */ }
  return cfg;
}

// 维护窗口（停新接入）开始时刻：每日 updateTime 往前推 5 分钟，如 00:00 → 23:55
function maintenanceStartMinutes(updateTime) {
  const t = validTime(updateTime) || '00:00';
  const [h, m] = t.split(':').map(Number);
  return (((h * 60 + m) - 5) % 1440 + 1440) % 1440;
}
function localDateStr(d) {
  const dt = d || new Date();
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

module.exports = {
  CONFIG_PATH, DEFAULT_CONFIG, CONFIG_META,
  normalizeConfig, resolveConfigKey, parseConfigValue,
  hashPassword, verifyPassword, readConfigFromDisk, writeConfigToDisk, ensureConfigOnDisk,
  maintenanceStartMinutes, validTime, localDateStr, validDomain, cleanDomainInput,
};
