// 苍穹对决 · DDNS 动态域名解析（零 npm 依赖，支持 Cloudflare / DNSPod / 阿里云 / Webhook 自定义回调）
'use strict';

const crypto = require('crypto');

function isValidIp(v) {
  const s = String(v || '').trim();
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) return s.split('.').every((x) => +x <= 255);
  return /^[0-9a-fA-F:]+$/.test(s) && s.includes(':');
}

function rootDomainOf(full) {
  const parts = String(full || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  const compound = ['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'com.hk', 'co.uk', 'org.uk', 'co.jp'];
  if (compound.includes(last2) && parts.length >= 3) return parts.slice(-3).join('.');
  return last2;
}

function subDomainOf(full) {
  const root = rootDomainOf(full);
  const f = String(full || '').toLowerCase();
  if (f === root) return '@';
  return f.slice(0, f.length - root.length - 1) || '@';
}

function rfc3986(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function httpJson(url, opts) {
  const ctl = new AbortController();
  const o = Object.assign({}, opts || {});
  const timeout = o.timeoutMs || 10000;
  delete o.timeoutMs;
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, Object.assign({}, o, { signal: ctl.signal }));
    const txt = await r.text();
    let j = null;
    try { j = JSON.parse(txt); } catch (e) {}
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: j, text: txt.slice(0, 500) };
  } finally { clearTimeout(t); }
}

class DdnsManager {
  constructor(opts) {
    this.o = opts || {};
    this.getConfig = this.o.getConfig || (() => ({}));
    this.saveConfig = this.o.saveConfig || (() => {});
    this.lastCheckAt = 0;
    this.lastIp = String(this.getConfig().ddnsLastIp || '');
    this.lastOk = null;
    this.lastMsg = '尚未执行';
    this.logs = [];
    this.running = false;
  }

  baseUrl(provider) {
    const envBase = process.env.MM_DDNS_BASE_URL || '';
    if (envBase) return envBase.replace(/\/+$/, '');
    if (provider === 'cloudflare') return 'https://api.cloudflare.com/client/v4';
    if (provider === 'dnspod') return 'https://dnsapi.cn';
    if (provider === 'aliyun') return 'https://alidns.aliyuncs.com';
    return '';
  }

  async getPublicIp() {
    if (this.o.publicIpOverride) {
      const ip = await this.o.publicIpOverride();
      if (!isValidIp(ip)) throw new Error('公网 IP 检测结果无效：' + ip);
      return String(ip).trim();
    }
    const urls = (process.env.MM_DDNS_IP_URL || '').split(',').map((s) => s.trim()).filter(Boolean);
    const list = urls.length ? urls : ['https://api.ipify.org', 'https://4.ipw.cn', 'https://ifconfig.me/ip', 'https://ipv4.icanhazip.com'];
    let lastErr = '';
    for (const u of list) {
      try {
        const r = await fetch(u, { cache: 'no-store' });
        if (!r.ok) { lastErr = u + ' HTTP ' + r.status; continue; }
        const txt = (await r.text()).trim().split(/\s+/)[0];
        if (isValidIp(txt)) return txt;
        lastErr = u + ' 返回非 IP 内容';
      } catch (e) { lastErr = u + ' ' + (e && e.message || e); }
    }
    throw new Error('无法获取公网 IP（所有查询源均失败：' + lastErr + '）');
  }

  _log(entry) {
    this.logs.unshift(Object.assign({ ts: Date.now() }, entry));
    if (this.logs.length > 15) this.logs.length = 15;
  }

  async _updateCloudflare(domain, ip, cred) {
    const token = String(cred || '').trim();
    if (!token) throw new Error('Cloudflare 需要填写 API Token（权限 Zone → DNS → Edit）');
    const base = this.baseUrl('cloudflare');
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const root = rootDomainOf(domain);
    const zr = await httpJson(base + '/zones?name=' + encodeURIComponent(root), { headers });
    if (!zr.ok || !zr.json || !zr.json.success) throw new Error('Cloudflare 查询 Zone 失败：' + (zr.json && zr.json.errors ? JSON.stringify(zr.json.errors) : zr.text));
    const zones = zr.json.result || [];
    let zone = zones.find((z) => z.name === root) || zones[0];
    if (!zone) {
      // 退而拉取全部 zone 匹配最长后缀
      const all = await httpJson(base + '/zones?per_page=50', { headers });
      const cands = (all.json && all.json.result || []).filter((z) => domain === z.name || domain.endsWith('.' + z.name));
      cands.sort((a, b) => b.name.length - a.name.length);
      zone = cands[0];
    }
    if (!zone) throw new Error('Cloudflare 账户下找不到域名 ' + root + ' 的 Zone，请确认 Token 有该域名权限');
    const type = ip.includes(':') ? 'AAAA' : 'A';
    const lr = await httpJson(base + '/zones/' + zone.id + '/dns_records?type=' + type + '&name=' + encodeURIComponent(domain), { headers });
    const recs = (lr.json && lr.json.result) || [];
    const body = JSON.stringify({ type, name: domain, content: ip, ttl: 120 });
    const r = recs.length
      ? await httpJson(base + '/zones/' + zone.id + '/dns_records/' + recs[0].id, { method: 'PUT', headers, body })
      : await httpJson(base + '/zones/' + zone.id + '/dns_records', { method: 'POST', headers, body });
    if (!r.ok || !r.json || !r.json.success) throw new Error('Cloudflare 更新记录失败：' + (r.json && r.json.errors ? JSON.stringify(r.json.errors) : r.text));
    return recs.length ? '已更新 Cloudflare A 记录（record ' + recs[0].id + '）' : '已新建 Cloudflare A 记录';
  }

  async _updateDnspod(domain, ip, cred) {
    const parts = String(cred || '').split(',');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) throw new Error('DNSPod 凭据格式应为 ID,Token（例如 12345,abcdef123456）');
    const token = encodeURIComponent(parts[0].trim() + ',' + parts[1].trim());
    const base = this.baseUrl('dnspod');
    const root = rootDomainOf(domain);
    const sub = subDomainOf(domain);
    const type = ip.includes(':') ? 'AAAA' : 'A';
    const post = (path, params) => httpJson(base + '/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'login_token=' + token + '&format=json&' + params,
    });
    const lr = await post('record.list', 'domain=' + encodeURIComponent(root) + '&sub_domain=' + encodeURIComponent(sub));
    const records = (lr.json && lr.json.records) || [];
    const rec = records.find((x) => x.type === type) || records[0];
    if (rec) {
      const r = await post('record.modify', 'domain=' + encodeURIComponent(root) + '&record_id=' + encodeURIComponent(rec.id)
        + '&sub_domain=' + encodeURIComponent(sub) + '&record_type=' + type + '&record_line=' + encodeURIComponent('默认') + '&value=' + encodeURIComponent(ip));
      if (!r.json || r.json.status.code !== '1') throw new Error('DNSPod record.modify 失败：' + (r.json && r.json.status ? r.json.status.message : r.text));
      return '已更新 DNSPod 记录 id=' + rec.id;
    }
    const r = await post('record.create', 'domain=' + encodeURIComponent(root) + '&sub_domain=' + encodeURIComponent(sub) + '&record_type=' + type + '&record_line=' + encodeURIComponent('默认') + '&value=' + encodeURIComponent(ip));
    if (!r.json || r.json.status.code !== '1') throw new Error('DNSPod record.create 失败：' + (r.json && r.json.status ? r.json.status.message : r.text));
    return '已新建 DNSPod 记录 id=' + (r.json.record && r.json.record.id);
  }

  async _updateAliyun(domain, ip, cred) {
    const parts = String(cred || '').split(',');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) throw new Error('阿里云凭据格式应为 AccessKeyId,AccessKeySecret');
    const ak = parts[0].trim(), sk = parts[1].trim() + '&';
    const base = this.baseUrl('aliyun');
    const root = rootDomainOf(domain), sub = subDomainOf(domain), type = ip.includes(':') ? 'AAAA' : 'A';

    const call = async (action, extra) => {
      const params = Object.assign({
        Format: 'JSON', Version: '2015-01-09', AccessKeyId: ak,
        SignatureMethod: 'HMAC-SHA1', Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        SignatureVersion: '1.0', SignatureNonce: crypto.randomBytes(16).toString('hex'), Action: action,
      }, extra);
      const canonical = Object.keys(params).sort().map((k) => rfc3986(k) + '=' + rfc3986(params[k])).join('&');
      const sign = crypto.createHmac('sha1', sk).update('GET&%2F&' + rfc3986(canonical)).digest('base64');
      const qs = 'Signature=' + rfc3986(sign) + '&' + canonical;
      return httpJson(base + '/?' + qs, { method: 'GET' });
    };

    const lr = await call('DescribeDomainRecords', { DomainName: root, RRKeyWord: sub === '@' ? '' : sub, Type: type });
    if (!lr.json || !lr.json.DomainRecords) throw new Error('阿里云 DescribeDomainRecords 失败：' + lr.text);
    const recs = (lr.json.DomainRecords.Record || []).filter((r) => r.RR === sub && r.Type === type);
    if (recs.length) {
      const ur = await call('UpdateDomainRecord', { RecordId: recs[0].RecordId, RR: sub, Type: type, Value: ip, TTL: '120' });
      if (!ur.json || !ur.json.RecordId) throw new Error('阿里云 UpdateDomainRecord 失败：' + ur.text);
      return '已更新阿里云解析 RecordId=' + ur.json.RecordId;
    }
    const ar = await call('AddDomainRecord', { DomainName: root, RR: sub, Type: type, Value: ip, TTL: '120' });
    if (!ar.json || !ar.json.RecordId) throw new Error('阿里云 AddDomainRecord 失败：' + ar.text);
    return '已新建阿里云解析 RecordId=' + ar.json.RecordId;
  }

  async _updateWebhook(domain, ip, urlTpl) {
    const tpl = String(urlTpl || '').trim();
    if (!tpl || !/^https?:\/\//i.test(tpl)) throw new Error('Webhook URL 必须以 http:// 或 https:// 开头');
    let url;
    if (tpl.includes('{ip}') || tpl.includes('{domain}')) {
      url = tpl.split('{ip}').join(encodeURIComponent(ip)).split('{domain}').join(encodeURIComponent(domain));
    } else {
      url = tpl + (tpl.includes('?') ? '&' : '?') + 'ip=' + encodeURIComponent(ip) + '&domain=' + encodeURIComponent(domain);
    }
    const r = await httpJson(url, { method: 'GET', timeoutMs: 12000 });
    if (!r.ok) throw new Error('Webhook 返回 HTTP ' + r.status + '：' + r.text.slice(0, 120));
    return 'Webhook 调用成功（HTTP ' + r.status + '）';
  }

  async runNow(manual) {
    if (this.running) return { ok: false, msg: '上一次 DDNS 更新还在执行中，请稍候' };
    const cfg = this.getConfig();
    const domain = String(cfg.ddnsDomain || cfg.domain || '').trim().toLowerCase();
    const provider = String(cfg.ddnsProvider || 'webhook').trim().toLowerCase();
    if (!domain) {
      this.lastMsg = '未填写 DDNS 域名';
      return { ok: false, msg: '请先填写要更新的域名（ddns-domain），或先绑定域名' };
    }
    this.running = true;
    this.lastCheckAt = Date.now();
    try {
      const ip = await this.getPublicIp();
      const prev = this.lastIp;
      const force = !!manual;
      if (prev === ip && !force) {
        this.lastIp = ip;
        this.lastOk = true;
        this.lastMsg = '公网 IP 未变化（' + ip + '），无需更新';
        return { ok: true, msg: this.lastMsg, ip, changed: false };
      }
      let detail = '';
      if (provider === 'cloudflare') detail = await this._updateCloudflare(domain, ip, cfg.ddnsCred);
      else if (provider === 'dnspod') detail = await this._updateDnspod(domain, ip, cfg.ddnsCred);
      else if (provider === 'aliyun') detail = await this._updateAliyun(domain, ip, cfg.ddnsCred);
      else detail = await this._updateWebhook(domain, ip, cfg.ddnsWebhookUrl);

      this.lastIp = ip;
      this.lastOk = true;
      this.lastMsg = (prev && prev !== ip ? prev + ' → ' + ip : ip) + ' · ' + detail;
      this._log({ ok: true, msg: this.lastMsg, domain, ip });
      this.saveConfig({ ddnsLastIp: ip });
      return { ok: true, msg: this.lastMsg, ip, prevIp: prev, changed: prev !== ip };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this.lastOk = false;
      this.lastMsg = 'DDNS 更新失败：' + msg;
      this._log({ ok: false, msg: this.lastMsg, domain });
      return { ok: false, msg: this.lastMsg };
    } finally { this.running = false; }
  }

  tick() {
    const cfg = this.getConfig();
    if (!cfg.ddnsEnabled || this.running) return;
    const intervalMs = Math.max(1, Number(cfg.ddnsIntervalMin) || 5) * 60000;
    if (Date.now() - this.lastCheckAt < intervalMs) return;
    this.runNow(false).catch(() => {});
  }

  status() {
    const cfg = this.getConfig();
    return {
      enabled: !!cfg.ddnsEnabled,
      provider: cfg.ddnsProvider || 'webhook',
      domain: cfg.ddnsDomain || cfg.domain || '',
      intervalMin: cfg.ddnsIntervalMin || 5,
      hasCred: !!cfg.ddnsCred,
      hasWebhook: !!cfg.ddnsWebhookUrl,
      lastIp: this.lastIp || '',
      lastCheckAt: this.lastCheckAt || 0,
      lastOk: this.lastOk,
      lastMsg: this.lastMsg,
      running: this.running,
      logs: this.logs,
    };
  }
}

module.exports = { DdnsManager, isValidIp, rootDomainOf, subDomainOf };
