// 苍穹对决 · 服务器运行数据日志（零 npm 依赖）
// 记录玩家连接、匹配成组、ACL 拦截、集群节点、告警等事件，按天写入 data/events-YYYY-MM-DD.jsonl。
// 保留最长 30 天（dataRetentionDays，1~30）；总大小超过 dataMaxMB 或磁盘剩余空间不足时自动删除最旧的日文件（"存储不够就少一点"）。
// 每条事件结构：{ ts, kind, ip?, country?, asn?, region?, city?, ok?, msg?, meta? }；IP 归属地/ASN 异步补齐（24h 缓存）。

'use strict';
const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 3600 * 1000;
const MAX_PER_DAY_LINES = 30000;      // 单日最多条数（防止单日文件无限增长）
const MAX_PER_DAY_BYTES = 8 * 1024 * 1024;  // 单日文件最大 8MB
const MIN_FREE_MB = 120;              // 磁盘剩余空间低于该值时删最旧日档

function dayStr(ts) {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function clampInt(v, a, b, def) { const n = Number(v); if (!Number.isFinite(n)) return def; return Math.max(a, Math.min(b, Math.round(n))); }
function cleanStr(s, max) { return String(s == null ? '' : s).replace(/[\r\n\t\u0000-\u001f]/g, ' ').trim().slice(0, max || 120); }

class DataLog {
  constructor(opts) {
    const o = opts || {};
    this.dir = o.dir || path.join(process.cwd(), 'data');
    this.getConfig = o.getConfig || (() => ({}));
    this.getGeo = o.getGeo || null;
    this.log = o.log || function () {};
    this.queue = [];
    this.flushing = false;
    this.geoCache = new Map();
    this.dayCounts = new Map();
    this.statusInfo = { diskFreeMB: null, prunedAt: 0, prunedFiles: 0 };
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) {}
    this._initCounts();
    this._prune();
    const t1 = setInterval(() => { this._prune(); }, 10 * 60 * 1000); if (t1.unref) t1.unref();
    const t2 = setInterval(() => this.flush(), 1200); if (t2.unref) t2.unref();
  }

  enabled() { return this.getConfig().dataLogEnabled !== false; }
  retentionDays() { return clampInt(this.getConfig().dataRetentionDays, 1, 30, 30); }
  maxMB() { return clampInt(this.getConfig().dataMaxMB, 10, 5000, 200); }

  _fileFor(day) { return path.join(this.dir, 'events-' + day + '.jsonl'); }
  _listFiles() {
    let names = [];
    try { names = fs.readdirSync(this.dir).filter((n) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort(); } catch (e) { return []; }
    return names.map((n) => {
      const p = path.join(this.dir, n), day = n.slice(7, 17);
      let st = null; try { st = fs.statSync(p); } catch (e) {}
      return { day, name: n, path: p, bytes: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 };
    });
  }
  _initCounts() {
    this.dayCounts.clear();
    for (const f of this._listFiles()) {
      if (f.day !== dayStr()) continue;
      let lines = 0;
      try { lines = fs.readFileSync(f.path, 'utf8').split('\n').filter(Boolean).length; } catch (e) {}
      this.dayCounts.set(f.day, lines);
    }
  }

  _freeMB() {
    try {
      if (typeof fs.statfsSync === 'function') {
        const s = fs.statfsSync(this.dir);
        return Math.round((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
      }
    } catch (e) {}
    return null;
  }

  // 清理超过保留天数的文件；总大小超上限或磁盘不足时删除最旧日文件（当天文件保留）
  _prune() {
    const today = dayStr();
    const cutoff = Date.now() - this.retentionDays() * DAY_MS;
    let files = this._listFiles();
    let removed = 0;
    for (const f of files) {
      const t = new Date(f.day + 'T23:59:59').getTime();
      if (t < cutoff) { try { fs.unlinkSync(f.path); removed++; } catch (e) {} }
    }
    files = this._listFiles();
    const maxBytes = this.maxMB() * 1024 * 1024;
    let total = files.reduce((a, b) => a + b.bytes, 0);
    const freeMB = this._freeMB();
    this.statusInfo.diskFreeMB = freeMB;
    for (const f of files) {
      const overSize = total > maxBytes;
      const lowDisk = freeMB != null && freeMB < MIN_FREE_MB;
      if (!overSize && !lowDisk) break;
      if (f.day === today) continue;   // 至少保留当天文件
      try { fs.unlinkSync(f.path); total -= f.bytes; removed++; this.log('[datalog] 存储受限，删除最旧日档 ' + f.day + '（' + Math.round(f.bytes / 1024) + 'KB）'); } catch (e) { break; }
      if (lowDisk) this.statusInfo.diskFreeMB = this._freeMB();
    }
    if (removed) { this.statusInfo.prunedAt = Date.now(); this.statusInfo.prunedFiles += removed; }
    this.statusInfo.lastPruneAt = Date.now();
    return removed;
  }

  async _enrich(ev) {
    if (!ev.ip || ev.country || !this.getGeo) return;
    const ip = ev.ip;
    const c = this.geoCache.get(ip);
    if (c && Date.now() - c.ts < DAY_MS) { Object.assign(ev, c.geo); return; }
    if (this.geoCache.size > 6000) { const k = this.geoCache.keys().next().value; this.geoCache.delete(k); }
    try {
      const geo = await Promise.race([
        Promise.resolve().then(() => this.getGeo(ip)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('geo timeout')), 1800)),
      ]);
      if (geo) {
        const g = { country: cleanStr(geo.country || '', 8), asn: cleanStr(geo.asn || '', 16), region: cleanStr(geo.region || '', 24), city: cleanStr(geo.city || '', 24) };
        this.geoCache.set(ip, { ts: Date.now(), geo: g });
        Object.assign(ev, g);
      }
    } catch (e) {
      this.geoCache.set(ip, { ts: Date.now(), geo: { country: '', asn: '', region: '', city: '' } });
      ev.country = ev.country || ''; ev.asn = ev.asn || '';
    }
  }

  logEvent(ev) {
    if (!this.enabled() || !ev) return;
    const e = { ts: Number(ev.ts) || Date.now(), kind: cleanStr(ev.kind || 'event', 20) };
    if (ev.ip) e.ip = cleanStr(ev.ip, 46);
    if (ev.country) e.country = cleanStr(ev.country, 8).toUpperCase();
    if (ev.asn) e.asn = cleanStr(ev.asn, 16).toUpperCase();
    if (ev.ok != null) e.ok = !!ev.ok;
    if (ev.msg) e.msg = cleanStr(ev.msg, 300);
    if (ev.meta && typeof ev.meta === 'object') {
      const m = {};
      for (const k of Object.keys(ev.meta).slice(0, 12)) {
        const v = ev.meta[k];
        if (v == null) continue;
        m[k] = typeof v === 'number' || typeof v === 'boolean' ? v : cleanStr(v, 120);
      }
      if (Object.keys(m).length) e.meta = m;
    }
    this.queue.push(e);
    if (this.queue.length > 800) this.queue.splice(0, this.queue.length - 800);
    if (!this.flushing) this.flush();
  }

  async flush() {
    if (this.flushing) return;
    if (!this.queue.length) return;
    this.flushing = true;
    try {
      let guard = 0;
      while (this.queue.length && guard++ < 80) {
        const e = this.queue.shift();
        try { await this._enrich(e); } catch (err) {}
        this._append(e);
      }
    } finally { this.flushing = false; }
  }

  _append(e) {
    const day = dayStr(e.ts);
    const f = this._fileFor(day);
    const curLines = this.dayCounts.get(day) || 0;
    let size = 0; try { size = fs.statSync(f).size; } catch (err) {}
    if (curLines >= MAX_PER_DAY_LINES || size >= MAX_PER_DAY_BYTES) {
      if (curLines === MAX_PER_DAY_LINES && !this._capLogged) { this._capLogged = true; this.log('[datalog] 今日日志已达上限（' + MAX_PER_DAY_LINES + ' 条），后续事件不再写入'); }
      return;
    }
    try {
      fs.appendFileSync(f, JSON.stringify(e) + '\n');
      this.dayCounts.set(day, curLines + 1);
    } catch (err) { /* 写入失败不阻塞服务 */ }
  }

  listDayFiles() { return this._listFiles(); }

  parseFilters(q) {
    const o = q || {};
    const now = Date.now();
    let from = Number(o.from) || 0, to = Number(o.to) || 0;
    const minFrom = now - 30 * DAY_MS;
    if (from && from < minFrom) from = minFrom;
    if (!to) to = now;
    if (to - from > 30 * DAY_MS) from = to - 30 * DAY_MS;
    if (from > to) { const tmp = from; from = to; to = tmp; }
    return {
      from, to,
      kind: cleanStr(o.kind || '', 20),
      ip: cleanStr(o.ip || '', 46),
      country: cleanStr(o.country || '', 8).toUpperCase(),
      asn: cleanStr(o.asn || '', 16).toUpperCase(),
      q: cleanStr(o.q || '', 60).toLowerCase(),
    };
  }

  // 按时间 / 地点(国家) / IP / ASN / 类型 / 关键词 过滤；返回最新在前
  query(q) {
    const f = this.parseFilters(q);
    const fromDay = dayStr(f.from), toDay = dayStr(f.to);
    const files = this._listFiles().filter((x) => x.day >= fromDay && x.day <= toDay);
    const limit = clampInt(q && q.limit, 1, 500, 100), offset = clampInt(q && q.offset, 0, 1000000, 0);
    const items = [];
    const stats = { byKind: {}, byCountry: {}, byAsn: {}, byDay: {} };
    let scanned = 0, matched = 0, truncated = false;
    for (const file of files.slice().reverse()) {
      let text = '';
      try { text = fs.readFileSync(file.path, 'utf8'); } catch (e) { continue; }
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const ln = lines[i]; if (!ln) continue;
        if (++scanned > 600000) { truncated = true; break; }
        let e; try { e = JSON.parse(ln); } catch (err) { continue; }
        if (!e || typeof e.ts !== 'number') continue;
        if (e.ts < f.from || e.ts > f.to) continue;
        if (f.kind && e.kind !== f.kind) continue;
        if (f.ip && !(String(e.ip || '') === f.ip || String(e.ip || '').startsWith(f.ip))) continue;
        if (f.country && String(e.country || '').toUpperCase() !== f.country) continue;
        if (f.asn && String(e.asn || '').toUpperCase() !== f.asn) continue;
        if (f.q) {
          const hay = (e.msg || '') + ' ' + JSON.stringify(e.meta || {});
          if (hay.toLowerCase().indexOf(f.q) < 0) continue;
        }
        matched++;
        stats.byKind[e.kind] = (stats.byKind[e.kind] || 0) + 1;
        if (e.country) stats.byCountry[e.country] = (stats.byCountry[e.country] || 0) + 1;
        if (e.asn) stats.byAsn[e.asn] = (stats.byAsn[e.asn] || 0) + 1;
        const d = dayStr(e.ts);
        stats.byDay[d] = (stats.byDay[d] || 0) + 1;
        if (matched > offset && items.length < limit) items.push(e);
      }
      if (truncated) break;
    }
    return { ok: true, filters: f, total: matched, items, scanned, truncated, stats, retention: this.stats() };
  }

  csv(q) {
    const r = this.query(Object.assign({}, q, { limit: 500, offset: 0 }));
    const head = ['time', 'kind', 'ip', 'country', 'asn', 'ok', 'msg', 'meta'];
    const rows = [head.join(',')];
    for (const e of r.items) {
      const cols = [new Date(e.ts).toISOString(), e.kind || '', e.ip || '', e.country || '', e.asn || '', e.ok == null ? '' : (e.ok ? '1' : '0'), e.msg || '', e.meta ? JSON.stringify(e.meta) : ''];
      rows.push(cols.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(','));
    }
    return '\ufeff' + rows.join('\r\n');
  }

  pruneAll() {
    const removed = this._prune();
    return { ok: true, removed, retention: this.stats() };
  }

  stats() {
    const files = this._listFiles();
    let totalBytes = 0, totalLines = 0;
    const days = [];
    for (const f of files) {
      let lines = 0;
      if (f.day === dayStr()) lines = this.dayCounts.get(f.day) || 0;
      else { try { lines = fs.readFileSync(f.path, 'utf8').split('\n').filter(Boolean).length; } catch (e) {} }
      totalBytes += f.bytes; totalLines += lines;
      days.push({ day: f.day, bytes: f.bytes, lines });
    }
    return {
      enabled: this.enabled(), dir: this.dir, retentionDays: this.retentionDays(), maxMB: this.maxMB(),
      fileCount: days.length, totalBytes, totalLines, days: days.slice(-31),
      diskFreeMB: this.statusInfo.diskFreeMB, lastPruneAt: this.statusInfo.lastPruneAt || 0, prunedFiles: this.statusInfo.prunedFiles || 0,
      pending: this.queue.length,
    };
  }
}

module.exports = { DataLog, dayStr };
