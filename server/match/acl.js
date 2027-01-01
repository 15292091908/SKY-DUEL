// 苍穹对决 · 黑白名单与 IP/地区/ASN 筛选（零 npm 依赖）
// 语义：
//   aclMode = 'off'       → 不启用黑白名单，全部放行
//   aclMode = 'blacklist' → 默认放行；命中 block 规则拒绝（allow 规则不能覆盖 block，block 优先级最高）
//   aclMode = 'whitelist' → 默认拒绝；命中 allow 规则放行；同时命中 block 的仍拒绝
// 规则 value 支持自动识别：IP/CIDR（如 1.2.3.4、10.0.0.0/8、2001:db8::/32）、国家/地区码（如 CN、US、HK）、ASN（AS4134 或 4134）。

'use strict';

const crypto = require('crypto');

function isPrivateOrLocal(ip) {
  const s = String(ip || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '0:0:0:0:0:0:0:1') return true;
  if (s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
  let v4 = s.startsWith('::ffff:') ? s.slice(7) : s;
  const m = v4.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 0) return true;
  }
  return false;
}

function parseIpv4(v) {
  const m = String(v || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const b = [];
  for (let i = 1; i <= 4; i++) { const n = +m[i]; if (n < 0 || n > 255) return null; b.push(n); }
  return Buffer.from(b);
}

function parseIpv6(v) {
  let s = String(v || '').trim().toLowerCase().split('%')[0];
  if (!s.includes(':')) return null;
  // 处理 IPv4 嵌入（如 ::ffff:1.2.3.4）
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    const v4 = parseIpv4(s.slice(idx + 1));
    if (!v4) return null;
    const h1 = ((v4[0] << 8) | v4[1]).toString(16), h2 = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, idx + 1) + h1 + ':' + h2;
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
  if (parts.length === 1 && left.length !== 8) return null;
  const totalMissing = 8 - left.length - right.length;
  if (parts.length === 2 && totalMissing < 0) return null;
  const full = parts.length === 1 ? left : [...left, ...Array(Math.max(0, totalMissing)).fill('0'), ...right];
  if (full.length !== 8) return null;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(full[i])) return null;
    buf.writeUInt16BE(parseInt(full[i], 16), i * 2);
  }
  return buf;
}

function ipBytesForFamily(ip, fam) {
  let s = String(ip || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const v4 = parseIpv4(s.startsWith('::ffff:') || s.startsWith('::FFFF:') ? s.slice(7) : s);
  if (fam === 4) return v4;
  if (v4) {
    const b = Buffer.alloc(16);
    b[10] = 0xff; b[11] = 0xff;
    v4.copy(b, 12);
    return b;
  }
  return parseIpv6(s);
}

function parseCidr(value) {
  const raw = String(value || '').trim();
  const [addr, pfx] = raw.split('/');
  const b4 = ipBytesForFamily(addr, 4);
  if (b4) {
    const bits = pfx !== undefined ? Number(pfx) : 32;
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    return { fam: 4, bytes: b4, prefix: bits };
  }
  const b6 = ipBytesForFamily(addr, 6);
  if (b6) {
    const bits = pfx !== undefined ? Number(pfx) : 128;
    if (!Number.isInteger(bits) || bits < 0 || bits > 128) return null;
    return { fam: 6, bytes: b6, prefix: bits };
  }
  return null;
}

function matchCidr(ip, cidr) {
  const ib = ipBytesForFamily(ip, cidr.fam);
  if (!ib || ib.length !== cidr.bytes.length) return false;
  const fullBytes = Math.floor(cidr.prefix / 8);
  const remBits = cidr.prefix % 8;
  for (let i = 0; i < fullBytes; i++) if (ib[i] !== cidr.bytes[i]) return false;
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((ib[fullBytes] & mask) !== (cidr.bytes[fullBytes] & mask)) return false;
  }
  return true;
}

// 规范化规则输入 → { type: 'ip'|'country'|'asn', value } 或抛错
function normalizeRuleValue(rawValue, rawType) {
  const s = String(rawValue == null ? '' : rawValue).trim();
  if (!s) throw new Error('规则内容不能为空');
  let t = String(rawType || '').trim().toLowerCase();
  if (t && !['ip', 'cidr', 'country', 'region', 'asn'].includes(t)) throw new Error('规则类型只能是 ip / country / asn');
  if (!t) {
    if (s.includes('.') || s.includes(':')) t = 'ip';
    else if (/^AS\d+$/i.test(s) || /^\d+$/.test(s)) t = 'asn';
    else t = 'country';
  }
  if (t === 'ip' || t === 'cidr') {
    const c = parseCidr(s);
    if (!c) throw new Error('无效的 IP 或 CIDR 段：' + s + '（示例：1.2.3.4 或 1.2.3.0/24）');
    return { type: 'ip', value: s.includes('/') ? s : (s.includes(':') ? s + '/128' : s + '/32') };
  }
  if (t === 'asn') {
    const m = s.replace(/^AS/i, '').match(/^\d{1,10}$/);
    if (!m) throw new Error('无效的 ASN：' + s + '（示例：AS4134 或 4134）');
    return { type: 'asn', value: 'AS' + parseInt(m[0], 10) };
  }
  // country / region：2 位国家码（CN/US/HK/TW 等）或 LOCAL（内网本机）
  const up = s.toUpperCase();
  if (up === 'LOCAL') return { type: 'country', value: 'LOCAL' };
  if (!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(up)) {
    // 兼容常见中文国家名输入
    const cnMap = { '中国': 'CN', '中国大陆': 'CN', '香港': 'HK', '中国香港': 'HK', '澳门': 'MO', '台湾': 'TW', '中国台湾': 'TW', '美国': 'US', '日本': 'JP', '韩国': 'KR', '新加坡': 'SG' };
    if (cnMap[s]) return { type: 'country', value: cnMap[s] };
    throw new Error('国家/地区请填两位代码（如 CN、US、HK），ASN 填 AS4134，IP 填 IP 或 CIDR');
  }
  return { type: 'country', value: up };
}

function geoOfCountryRule(ruleVal, geo) {
  // 支持 'CN' 匹配国家码，'CN-ZJ' 形式（若 GeoIP 提供 region code 时做前缀兼容）
  const g = String(geo.country || '').toUpperCase();
  if (ruleVal === 'LOCAL') return !!geo.isLocal;
  if (g === ruleVal) return true;
  const reg = String(geo.regionCode || '').toUpperCase();
  return !!(reg && ruleVal === reg);
}

class AclManager {
  constructor(opts) {
    this.o = opts || {};
    this.getConfig = this.o.getConfig || (() => ({}));
    this.saveConfig = this.o.saveConfig || (() => {});
    this.geoCache = new Map();     // ip -> { geo, ts, inflight }
    this.denyLog = [];             // 最近拦截记录
    this.denyCount = 0;
    this.allowCount = 0;
  }

  mode() { return String(this.getConfig().aclMode || 'off'); }

  // 编译当前规则缓存
  _compiled() {
    const cfg = this.getConfig();
    const list = Array.isArray(cfg.aclRules) ? cfg.aclRules : [];
    const now = Date.now();
    const out = [];
    for (const r of list) {
      if (!r || r.enabled === false) continue;
      if (r.expireAt && Number(r.expireAt) > 0 && Number(r.expireAt) <= now) continue;   // 限时规则到期自动失效
      if (r.type === 'ip') {
        const c = parseCidr(r.value);
        if (c) out.push({ r, c });
      } else out.push({ r });
    }
    return out;
  }

  _cleanupExpired() {
    const cfg = this.getConfig();
    const list = Array.isArray(cfg.aclRules) ? cfg.aclRules : [];
    const now = Date.now();
    const active = list.filter((r) => !(r && r.expireAt && Number(r.expireAt) > 0 && Number(r.expireAt) <= now));
    if (active.length !== list.length) {
      try { this.saveConfig({ aclRules: active }); } catch (e) {}
      return list.length - active.length;
    }
    return 0;
  }

  needsGeo(cfg) {
    const m = cfg.aclMode || 'off';
    if (m === 'off') return false;
    const rules = Array.isArray(cfg.aclRules) ? cfg.aclRules : [];
    return rules.some((r) => r && r.enabled !== false && (r.type === 'country' || r.type === 'asn'));
  }

  // 纯 IP 同步快路径（upgrade 握手前立刻拦截）：返回 { allowed, reason }，需 GeoIP 时返回 null
  quickCheck(ip) {
    const cfg = this.getConfig();
    const mode = cfg.aclMode || 'off';
    if (mode === 'off') return { allowed: true, reason: 'ACL 未启用' };
    const rules = this._compiled();
    let hasAllow = false;
    for (const item of rules) {
      if (item.r.type !== 'ip') continue;
      if (matchCidr(ip, item.c)) {
        if (item.r.action === 'block') return { allowed: false, reason: 'IP 在黑名单中（命中规则 ' + item.r.value + '）' };
        hasAllow = true;
      }
    }
    if (hasAllow) return { allowed: true, reason: '命中 IP 白名单例外' };
    // 若规则里没有任何 country/asn 规则，也不需要查 GeoIP，可直接按模式判定
    if (!rules.some((x) => x.r.type === 'country' || x.r.type === 'asn')) {
      if (mode === 'whitelist') return { allowed: false, reason: '不在服务器 IP 白名单中' };
      return { allowed: true, reason: '未命中黑名单' };
    }
    return null;   // 需要异步 GeoIP
  }

  async lookupGeo(ip, force) {
    if (isPrivateOrLocal(ip)) return { country: 'LOCAL', region: '', regionCode: '', city: '', asn: '', isp: '', isLocal: true };
    const now = Date.now();
    const cached = this.geoCache.get(ip);
    if (!force && cached) {
      if (cached.inflight) return cached.inflight;
      if (now - cached.ts < 24 * 3600 * 1000) return cached.geo;
    }
    const tpl = this.getConfig().geoipUrl || 'https://ipwho.is/{ip}';
    const url = tpl.includes('{ip}') ? tpl.split('{ip}').join(encodeURIComponent(ip)) : (tpl.replace(/\/+$/, '') + '/' + encodeURIComponent(ip));
    const p = (async () => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4500);
      try {
        const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('GeoIP HTTP ' + r.status);
        const d = await r.json();
        const conn = d.connection || {};
        const asRaw = d.asn || conn.asn || d.as || '';
        const asnStr = String(asRaw).match(/\d+/) ? 'AS' + String(asRaw).match(/\d+/)[0] : '';
        const geo = {
          country: String(d.country_code || d.countryCode || d.country || '').toUpperCase().slice(0, 8),
          region: String(d.region || d.regionName || '').slice(0, 40),
          regionCode: String(d.region_code || d.regionCode || '').toUpperCase().slice(0, 12),
          city: String(d.city || '').slice(0, 40),
          asn: asnStr,
          isp: String(d.isp || conn.isp || conn.org || '').slice(0, 50),
          isLocal: false,
        };
        if (this.geoCache.size > 8000) {
          const oldest = this.geoCache.keys().next().value;
          this.geoCache.delete(oldest);
        }
        this.geoCache.set(ip, { geo, ts: Date.now() });
        return geo;
      } finally { clearTimeout(t); }
    })();
    this.geoCache.set(ip, { ts: now, inflight: p });
    try {
      return await p;
    } catch (e) {
      this.geoCache.delete(ip);
      throw e;
    }
  }

  _decideWithGeo(ip, geo, geoErr) {
    const cfg = this.getConfig();
    const mode = cfg.aclMode || 'off';
    if (mode === 'off') return { allowed: true, reason: 'ACL 未启用' };
    const rules = this._compiled();
    let allowHit = null;
    const hasGeoRules = rules.some((x) => x.r.type === 'country' || x.r.type === 'asn');

    for (const item of rules) {
      const r = item.r;
      let hit = false;
      if (r.type === 'ip') hit = matchCidr(ip, item.c);
      else if (geo && !geoErr) {
        if (r.type === 'country') hit = geoOfCountryRule(r.value, geo);
        else if (r.type === 'asn') hit = !!(geo.asn && geo.asn.toUpperCase() === r.value.toUpperCase());
      }
      if (hit && r.action === 'block') {
        return { allowed: false, reason: '命中黑名单规则 ' + r.type + '=' + r.value + (r.note ? '（' + r.note + '）' : '') };
      }
      if (hit && r.action === 'allow' && !allowHit) allowHit = r;
    }
    if (geoErr && hasGeoRules) {
      const failOpen = cfg.aclFailOpen !== false;
      if (allowHit) return { allowed: true, reason: 'GeoIP 查询失败，但命中 allow 规则 ' + allowHit.value };
      if (!failOpen) return { allowed: false, reason: 'GeoIP 地区/ASN 查询失败（aclFailOpen 已关闭，按严格策略拒绝）' };
    }
    if (mode === 'whitelist') {
      if (allowHit) return { allowed: true, reason: '命中白名单规则 ' + allowHit.value };
      return { allowed: false, reason: '不在服务器白名单中' };
    }
    return { allowed: true, reason: allowHit ? '命中白名单例外 ' + allowHit.value : '未命中黑名单' };
  }

  async evaluateAsync(ip, record) {
    const cfg = this.getConfig();
    if ((cfg.aclMode || 'off') === 'off') return { allowed: true, reason: 'ACL 未启用', geo: null };
    const geoRes = await (async () => {
      if (!isPrivateOrLocal(ip) && this.needsGeo(cfg)) {
        try { return { geo: await this.lookupGeo(ip), err: '' }; } catch (e) { return { geo: null, err: e && e.message || String(e) }; }
      }
      if (isPrivateOrLocal(ip) && this._compiled().some((x) => x.r.type === 'country')) {
        return { geo: { country: 'LOCAL', isLocal: true, asn: '' }, err: '' };
      }
      return { geo: null, err: '' };
    })();
    const d = this._decideWithGeo(ip, geoRes.geo, geoRes.err);
    if (!d.allowed) {
      this.denyCount++;
      if (record !== false) {
        this.denyLog.unshift({ ts: Date.now(), ip, reason: d.reason, geo: geoRes.geo ? (geoRes.geo.country + ' ' + geoRes.geo.asn).trim() : (geoRes.err || '') });
        if (this.denyLog.length > 30) this.denyLog.length = 30;
      }
    } else {
      this.allowCount++;
    }
    return Object.assign({}, d, { geo: geoRes.geo, geoError: geoRes.err || undefined });
  }

  async testIp(ip) {
    const clean = String(ip || '').trim();
    if (!clean || (!parseIpv4(clean) && !parseIpv6(clean))) throw new Error('请输入合法的 IPv4 或 IPv6 地址');
    const q = this.quickCheck(clean);
    if (q) return { ip: clean, quick: true, allowed: q.allowed, reason: q.reason, mode: this.mode(), geo: isPrivateOrLocal(clean) ? { country: 'LOCAL', isLocal: true } : null };
    return await this.evaluateAsync(clean, false);
  }

  listRules() {
    return (this.getConfig().aclRules || []).map((r) => ({
      id: r.id, action: r.action, type: r.type, value: r.value, note: r.note || '',
      enabled: r.enabled !== false, createdAt: r.createdAt || 0, expireAt: Number(r.expireAt) || 0,
    }));
  }

  addRule(value, action, note, type, expireSec) {
    const cfg = this.getConfig();
    this._cleanupExpired();
    const norm = normalizeRuleValue(value, type);
    const act = String(action || 'block').toLowerCase();
    if (act !== 'block' && act !== 'allow') throw new Error('规则动作只能是 block（黑名单/拒绝）或 allow（白名单/放行）');
    const rules = Array.isArray(this.getConfig().aclRules) ? this.getConfig().aclRules.slice() : [];
    if (rules.length >= 500) throw new Error('规则数量已达上限 500 条');
    const dup = rules.find((r) => r.type === norm.type && r.value.toUpperCase() === norm.value.toUpperCase() && r.action === act);
    if (dup) throw new Error('相同规则已存在：' + dup.value);
    const sec = Number(expireSec) || 0;
    const item = {
      id: 'r' + crypto.randomBytes(4).toString('hex'), action: act, type: norm.type, value: norm.value,
      note: String(note || '').slice(0, 40), enabled: true, createdAt: Date.now(),
      expireAt: sec > 0 ? Date.now() + Math.min(366 * 86400, sec) * 1000 : 0,
    };
    rules.push(item);
    this.saveConfig({ aclRules: rules });
    return item;
  }

  removeRule(idOrValue) {
    const cfg = this.getConfig();
    const key = String(idOrValue || '').trim();
    const rules = Array.isArray(cfg.aclRules) ? cfg.aclRules : [];
    const next = rules.filter((r) => r.id !== key && r.value.toUpperCase() !== key.toUpperCase());
    if (next.length === rules.length) throw new Error('未找到该规则：' + key);
    this.saveConfig({ aclRules: next });
    return { removed: rules.length - next.length };
  }

  setEnabled(id, on) {
    const cfg = this.getConfig();
    const rules = (cfg.aclRules || []).map((r) => (r.id === id ? Object.assign({}, r, { enabled: !!on }) : r));
    this.saveConfig({ aclRules: rules });
  }

  clearRules() { this.saveConfig({ aclRules: [] }); }

  setMode(mode) {
    const m = String(mode || '').trim().toLowerCase();
    if (!['off', 'blacklist', 'whitelist'].includes(m)) throw new Error('ACL 模式只能是 off（关闭）、blacklist（黑名单）或 whitelist（白名单）');
    this.saveConfig({ aclMode: m });
    return m;
  }

  status() {
    this._cleanupExpired();
    const all = Array.isArray(this.getConfig().aclRules) ? this.getConfig().aclRules : [];
    const now = Date.now();
    const expired = all.filter((r) => r && r.expireAt && Number(r.expireAt) > 0 && Number(r.expireAt) <= now).length;
    return {
      mode: this.mode(),
      rules: this.listRules(),
      expiredCount: expired,
      denyCount: this.denyCount,
      allowCount: this.allowCount,
      recentDenies: this.denyLog.slice(0, 15),
      cacheSize: this.geoCache.size,
    };
  }
}

module.exports = { AclManager, parseCidr, matchCidr, normalizeRuleValue, isPrivateOrLocal };
