// 苍穹对决 · 多服务器协同（主服务器 + 子服务器架构）—— 零 npm 依赖
//
// 拓扑与规则（v4.4.0 定案）：
//   · 1 台主服务器（clusterRole=master）+ N 台子服务器（clusterRole=child）。主服务器既是控制面，也可参与撮合/托管。
//   · 子服务器之间的链路：除主↔子直连外，所有子服务器两两直接建立 P2P 全互联（Mesh 完全图，不经第三台转发）。
//   · 入群准入（严格全员通过 + 双向实连）：新子服 C 连接主服后，主服协调 C 与「主服自己 + 所有现有子服」逐一直连，
//     既测 C→现有子服也测现有子服→C 的实际建链；双向均按加权评分（丢包 60% > 抖动 28% > 延迟 12%）与红线检测；
//     任一现有成员不通过（或反复连不上/超时），主服整体拒绝 C 入群，同时通知所有成员中止候选关系；主服与其它已通过成员都不会保留 C。
//   · 子服务器可以没有域名：子服对外只需一个主服与其它子服能直连的集群地址（默认自动取本机 IP:服务端口）；
//     玩家浏览器侧由主服 /edge/<nodeId>/... 反向代理兜底（主服域名 HTTPS 即可），玩家只需记住主服地址。
//   · 控制面：子服务器的配置/黑白名单/DDNS/重启/关闭/断开等由主服通过 ctrlReq 统一下发；子服本地只保留断连、关闭、重启、看流量。

'use strict';

const crypto = require('crypto');
const os = require('os');
const { connectWs } = require('./wsclient.js');
const { acceptWsUpgrade, httpReject } = require('./wsutil.js');
let netScoreOf, jitterOf;
try { ({ netScoreOf, jitterOf } = require('./common.js')); } catch (e) {}
if (typeof netScoreOf !== 'function') {
  netScoreOf = (st) => {
    const o = st || {}, loss = Math.max(0, Number(o.loss) || 0), jitter = Math.max(0, Number(o.jitter) || 0), rtt = Math.max(0, Number(o.rtt) || 0);
    if (loss >= 100 || rtt >= 90000) return 0;
    return Math.round((Math.max(0, 100 - loss * 3) * 0.60 + Math.max(0, 100 - jitter * 1.5) * 0.28 + Math.min(100, Math.max(0, 100 - rtt * 0.5)) * 0.12) * 10) / 10;
  };
  jitterOf = (list) => {
    const a = (list || []).filter((x) => Number.isFinite(x) && x >= 0);
    if (a.length < 2) return 0;
    let s = 0; for (let i = 1; i < a.length; i++) s += Math.abs(a[i] - a[i - 1]);
    return Math.round((s / (a.length - 1)) * 10) / 10;
  };
}

const PROBE_COUNT = 10;
const PROBE_INTERVAL_MS = 80;

function rnd(n) { return crypto.randomBytes(n || 6).toString('hex'); }

function normalizeWsBase(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  if (!/^[a-z]+:\/\//i.test(s)) s = 'ws://' + s;
  s = s.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://').replace(/\/+$/, '');
  return s.replace(/\/cluster$/i, '');
}

function localIPv4() {
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const a of ifs[name] || []) {
        if (a && a.family === 'IPv4' && !a.internal && a.address && !a.address.startsWith('169.254.')) return a.address;
      }
    }
  } catch (e) {}
  return '';
}

function wrapLink(raw, isClient) {
  const msgCbs = new Set(), closeCbs = new Set();
  const w = {
    raw, closed: false, helloDone: false, role: '', nodeId: '', peerNodeId: '',
    isInbound: !isClient, isOfficialLink: false, isMasterLink: false,
    lastSeen: Date.now(), rtt: null, _canon: false, _roleHandled: false,
    _msgCbs: msgCbs, _closeCbs: closeCbs,
    onMsg(cb) { msgCbs.add(cb); return () => msgCbs.delete(cb); },
    onClose(cb) { closeCbs.add(cb); },
    emitMsg(d) { for (const cb of [...msgCbs]) { try { cb(d); } catch (e) {} } },
    emitClose() {
      if (w.closed) return;
      w.closed = true;
      for (const cb of [...closeCbs]) { try { cb(); } catch (e) {} }
    },
    send(obj) {
      if (w.closed) return false;
      try { return raw.send(obj); } catch (e) { return false; }
    },
    close() { if (w.closed) return; try { raw.close(1000, ''); } catch (e) { try { raw.close(); } catch (e2) {} } w.emitClose(); },
  };
  const onText = (txt) => {
    let d; try { d = JSON.parse(txt); } catch (e) { return; }
    if (d && typeof d === 'object') { w.lastSeen = Date.now(); w.emitMsg(d); }
  };
  if (isClient) { raw.onMessage(onText); raw.onClose(() => w.emitClose()); }
  else { raw.onMessage = onText; raw.onClose = () => w.emitClose(); }
  return w;
}

class ClusterManager {
  constructor(ctx) {
    this.ctx = ctx;   // { getConfig, saveConfig, log, getSvcPort, onCtrl? }
    this.handlers = new Map();
    this.links = new Map();          // 正式链路 nodeId -> Link（主服：子服；子服：主服 + 其它子服）
    this.candLinks = new Set();      // 入站候选/探测链路
    this.members = new Map();        // 正式成员 nodeId -> { nodeId, name, url, role, stats? }（含自己）
    this.masterId = '';
    this.admitted = false;
    this.admission = null;           // 主服正在处理的入群会话
    this.pendingCand = new Map();    // 子服侧：nonce -> { cand, w, timer, voted }
    this.tombstones = new Map();     // nodeId -> expireTs（入群被拒/移除后的冷却）
    this.blockedNodes = new Map();   // 主服手动移出的节点 nodeId -> { reason, ts }
    this.pendingOut = new Map();
    this.probeResults = {};
    this.joinLog = [];
    this.childReports = new Map();   // 主服：最近一次子服上报
    this.pendingCalls = new Map();   // ctrl RPC id -> { resolve, reject, timer }
    this.onNodeRemoved = null;       // (nodeId, reason) 业务回调：清理跨服房间路由/通知玩家重新匹配

    this.paused = false;             // 子服运行态：手动断连 / 被主服暂停后不再自动重连（重启进程恢复）
    this.pauseReason = '';
    this.joiningNow = false;
    this.joinSession = null;
    this.nextRetryAt = 0;
    this.nextDialAt = 0;
    this._missSince = {};
    this.lastRejectReason = '';
    this.lastRejectBy = '';
    this.clusterState = 'disabled';
    this._timer = null;

    if (this.isEnabled() && this.selfId()) {
      this.members.set(this.selfId(), this.selfDescriptor());
      if (this.isMaster()) { this.admitted = true; this.clusterState = 'master'; }
    }
  }

  cfg() { return this.ctx.getConfig(); }
  selfId() { return String(this.cfg().nodeId || ''); }
  role() { const r = String(this.cfg().clusterRole || 'none'); return (r === 'master' || r === 'child') ? r : 'none'; }
  isMaster() { return this.role() === 'master'; }
  isChild() { return this.role() === 'child'; }
  isEnabled() { return this.role() !== 'none' && !!this.selfId(); }
  on(type, fn) { this.handlers.set(type, fn); }

  selfDescriptor() {
    const c = this.cfg();
    const prev = this.members ? this.members.get(this.selfId()) : null;
    return {
      nodeId: this.selfId(),
      name: String(c.nodeName || c.serverNote || ('节点-' + this.selfId().slice(0, 4))).slice(0, 40),
      url: this.selfBaseUrl(),
      role: this.role() === 'master' ? 'master' : 'child',
      stats: (prev && prev.stats) || null,
      version: String(this.ctx.getVersion ? this.ctx.getVersion() : ''),
    };
  }

  selfBaseUrl() {
    const c = this.cfg();
    if (c.nodePublicUrl) return normalizeWsBase(c.nodePublicUrl);
    if (c.domain) {
      const pp = c.httpsPort && c.httpsPort !== 443 ? ':' + c.httpsPort : '';
      return 'wss://' + c.domain + pp;
    }
    const port = this.ctx.getSvcPort() || c.port || 8788;
    const pub = process.env.MM_PUBLIC_HOST || localIPv4() || '127.0.0.1';
    return 'ws://' + pub + ':' + port;
  }

  clusterUrlOf(base) { return normalizeWsBase(base) + '/cluster'; }
  masterUrlBase() {
    const c = this.cfg();
    let u = normalizeWsBase(c.masterUrl || '');
    if (!u) {
      const first = String(c.clusterSeedsText || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean)[0] || '';
      u = normalizeWsBase(first);
    }
    return u;
  }

  logJoin(ok, msg) {
    this.joinLog.unshift({ ts: Date.now(), ok: !!ok, msg: String(msg || '').slice(0, 240) });
    if (this.joinLog.length > 40) this.joinLog.length = 40;
    this.ctx.log('[cluster]', msg);
    if (this.ctx.onClusterLog) { try { this.ctx.onClusterLog(ok, msg); } catch (e) {} }
  }

  updateSelfStats(stats) {
    const me = this.members.get(this.selfId());
    if (me) me.stats = stats || null;
  }

  membersArray() {
    return [...this.members.values()].map((m) => ({
      nodeId: m.nodeId, name: m.name, url: m.url, role: m.role,
      stats: m.stats || null,
      offline: !!m.offline, offlineSince: m.offlineSince || 0, version: m.version || '',
    }));
  }

  // ---------------- 入站升级 ----------------
  handleUpgrade(req, socket, head) {
    if (!this.isEnabled()) { httpReject(socket, 403, '本服务器未开启集群协同'); return; }
    const c = acceptWsUpgrade(req, socket, head, { ip: 'cluster' });
    if (!c) return;
    const w = wrapLink(c, false);
    w.helloTimer = setTimeout(() => { if (!w.helloDone) w.close(); }, 6000);
    if (w.helloTimer.unref) w.helloTimer.unref();
    w.onMsg((d) => {
      if (!w.helloDone) {
        if (d.t !== 'helloCluster' || d.clusterKey !== this.cfg().clusterKey || typeof d.nodeId !== 'string' || !d.nodeId) {
          try { w.send({ t: 'err', reason: '集群密钥错误或握手格式无效' }); } catch (e) {}
          w.close();
          return;
        }
        w.helloDone = true;
        if (w.helloTimer) clearTimeout(w.helloTimer);
        w.role = String(d.role || 'member');
        w.nodeId = String(d.nodeId).slice(0, 24);
        w.hello = d;
        this._onInboundHello(w, d);
        return;
      }
      this._routeMsg(w, d);
    });
    w.onClose(() => {
      if (w.helloTimer) clearTimeout(w.helloTimer);
      this.candLinks.delete(w);
      if (w.isOfficialLink && this.links.get(w.nodeId) === w) {
        this.links.delete(w.nodeId);
        if (w.nodeId === this.masterId && this.isChild()) this._missSince[w.nodeId] = Date.now();
      }
      // 主服：候选 join 链路提前断开 → 清理入群会话
      if (this.admission && this.admission.w === w && !this.admission.decided) {
        this._failAdmission(this.admission, '候选节点在入群检测完成前断开连接');
      }
      if (w.isJoinLink && this.joinSession && this.joinSession.w === w && !this.joinSession.done) {
        this._joinFailed('与主服务器的入群连接中断：' + (this.lastRejectReason || '连接失败'));
      }
    });
  }

  _onInboundHello(w, d) {
    if (this.role() === 'none') { w.close(); return; }
    if (w.role === 'join') {
      if (!this.isMaster()) { w.send({ t: 'err', reason: '目标服务器不是主服务器，请填写主服务器地址' }); w.close(); return; }
      this._masterHandleJoin(w, d);
      return;
    }
    if (w.role === 'candidate') {
      if (this.isMaster() || !this.admitted) { w.send({ t: 'err', reason: '当前节点不接受候选链路' }); w.close(); return; }
      this._onCandidateInbound(w, d);
      return;
    }
    // 现有子服 → 候选节点的反向实连预检（验证候选 nodePublicUrl 对全部现有成员真实可达）
    if (w.role === 'prelink') {
      if (this.isMaster() || this.admitted || !this.joinSession || !this.joinSession.nonce || this.joinSession.nonce !== d.nonce) {
        w.send({ t: 'err', reason: '当前节点不接受反向实连预检' }); w.close(); return;
      }
      if (process.env.MM_TEST_REVERSE_FAIL === '1') {
        w.send({ t: 'err', reason: '反向实连预检被拒绝（测试注入）' }); w.close(); return;
      }
      const probeId = String(d.probeId || 'rp_' + this.joinSession.nonce.slice(-5));
      this._measure(w, { role: 'lead', probeId, maxRttMs: this.cfg().clusterMaxRttMs, maxLossPct: this.cfg().clusterMaxLossPct, minScore: this.cfg().clusterMinScore })
        .then((v) => {
          try { w.send({ t: 'pDecide', probeId, verdict: v }); } catch (e) {}
          setTimeout(() => { try { w.close(); } catch (e) {} }, 350);
        });
      return;
    }
    // 主服/子服后台「测一测」的短连接探测：只回 pong，不加入集群
    if (w.role === 'probe') {
      w.role = 'probe';
      w.onMsg((msg) => { if (msg && msg.t === 'pPing') this._replyPong(w, msg); });
      const t = setTimeout(() => { try { w.close(); } catch (e) {} }, 5000);
      if (t.unref) t.unref();
      return;
    }
    if (w.role === 'member') {
      if (!this.members.has(w.nodeId) || w.nodeId === this.selfId()) {
        w.send({ t: 'notMember', reason: '本节点不在当前集群成员名单中，请重新入群' });
        setTimeout(() => w.close(), 150);
        return;
      }
      this._registerOfficialLink(w, w.nodeId, w.nodeId === this.masterId);
      return;
    }
    w.send({ t: 'err', reason: '未知集群角色' });
    w.close();
  }

  // 外连一个 /cluster（附带 helloCluster）
  async _dial(baseUrl, role, extra) {
    const raw = await connectWs(this.clusterUrlOf(baseUrl), { timeoutMs: 6000 });
    const w = wrapLink(raw, true);
    w.helloDone = true;
    w.role = role;
    w._roleHandled = true;
    w.send(Object.assign({
      t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(),
      clusterKey: this.cfg().clusterKey, role,
    }, extra || {}));
    return w;
  }

  // ---------------- 消息总路由 ----------------
  _routeMsg(w, d) {
    const t = d.t;
    if (w._probe && w._probe.handle(d)) return;
    if (t === 'nodePing') { w.send({ t: 'nodePong', ts: d.ts }); return; }
    if (t === 'nodePong') { if (d.ts) w.rtt = Math.max(0, Date.now() - d.ts); return; }

    // 入站候选链路（子服侧）走自己的专用处理器
    if (w.role === 'candidate') return;

    // 入群会话链路（子服 C ↔ 主服）
    if (w.isJoinLink) {
      this._onJoinLinkMessage(w, d);
      return;
    }
    if (t === 'notMember') {
      if (this.isChild()) this._onNotMember(w, d);
      return;
    }
    if (t === 'childPause' || t === 'childBlocked') {
      this._onChildPausedByMaster(d);
      return;
    }
    if (t === 'memberAdded') {
      if (!w.isOfficialLink || w.nodeId !== this.masterId) return;
      const m = d.member;
      if (m && m.nodeId && m.nodeId !== this.selfId() && !this.tombstones.has(m.nodeId)) {
        this.members.set(m.nodeId, { nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '', role: m.role || 'child', stats: m.stats || null });
        if (Array.isArray(d.members)) this._mergeMembers(d.members, true);
        this._refreshState();
        this._scheduleMeshEnsure();
      }
      return;
    }
    if (t === 'memberRemoved') {
      if (!w.isOfficialLink || w.nodeId !== this.masterId) return;
      const nid = String(d.nodeId || '');
      if (nid === this.selfId()) { this._onRemovedSelf(d); return; }
      if (!nid) return;
      this.members.delete(nid);
      const l = this.links.get(nid);
      if (l) { try { l.close(); } catch (e) {} this.links.delete(nid); }
      if (this.onNodeRemoved) { try { this.onNodeRemoved(nid, d.reason || '节点已离开集群'); } catch (e) {} }
      this._refreshState();
      return;
    }
    if (t === 'membersSync') {
      if (!w.isOfficialLink || w.nodeId !== this.masterId) return;
      this._mergeMembers(d.members || [], true);
      this._scheduleMeshEnsure();
      return;
    }
    if (t === 'memberStatus') {
      if (!w.isOfficialLink || w.nodeId !== this.masterId) return;
      const nid = String(d.nodeId || ''), m = this.members.get(nid);
      if (m) {
        m.offline = !!d.offline; m.offlineSince = d.offlineSince || 0;
        this._refreshState();
      }
      return;
    }
    if (t === 'expectCandidate') {
      if (this.isMaster() || !w.isOfficialLink || w.nodeId !== this.masterId) return;
      this._onExpectCandidate(d);
      return;
    }
    if (t === 'candAbort') {
      if (!w.isOfficialLink) return;
      this._onCandAbort(d);
      return;
    }
    if (t === 'ctrlReq') {
      if (!w.isOfficialLink || !this.isChild() || w.nodeId !== this.masterId) return;
      this._handleCtrlReq(w, d);
      return;
    }
    if (t === 'ctrlRes') {
      if (!w.isOfficialLink) return;
      const p = this.pendingCalls.get(d.id);
      if (p) {
        this.pendingCalls.delete(d.id); clearTimeout(p.timer);
        if (d.ok) p.resolve(d.data); else p.reject(new Error(d.error || '主服务器指令执行失败'));
      }
      return;
    }
    if (!w.isOfficialLink || !this.members.has(w.nodeId)) return;
    const fn = this.handlers.get(t);
    if (fn) {
      try { fn(d, w.nodeId); } catch (e) { this.ctx.log('[cluster] 业务异常 ' + t + ': ' + (e && e.message)); }
    }
  }

  _mergeMembers(list, replace) {
    const incoming = (Array.isArray(list) ? list : []).filter((m) => m && m.nodeId && m.role !== 'master' || (m && m.nodeId));
    const next = new Map();
    if (!replace) for (const [k, v] of this.members) next.set(k, v);
    for (const m of incoming) {
      if (!m || !m.nodeId) continue;
      if (this.tombstones.has(m.nodeId) && m.nodeId !== this.selfId()) continue;
      next.set(m.nodeId, {
        nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '',
        role: m.role === 'master' ? 'master' : 'child', stats: m.stats || (this.members.get(m.nodeId) || {}).stats || null,
        offline: !!m.offline, offlineSince: m.offlineSince || 0, version: m.version || '',
      });
    }
    if (!next.has(this.selfId())) next.set(this.selfId(), this.selfDescriptor());
    if (this.masterId && next.has(this.masterId)) next.get(this.masterId).role = 'master';
    this.members = next;
    for (const [nid, l] of [...this.links]) {
      if (!this.members.has(nid) || nid === this.selfId()) { try { l.close(); } catch (e) {} this.links.delete(nid); }
    }
  }

  // ---------------- 延迟/丢包探测（lead/follow，数据窗口完成后取中位数，防高负载误判） ----------------
  _replyPong(w, d) {
    const onCandIn = !!(w && w.isInbound && (w.role === 'candidate' || w.role === 'prelink'));
    const extraDelay = Number(process.env.MM_TEST_PING_DELAY_MS || 0) + (onCandIn && process.env.MM_TEST_SLOW_FOR_CAND === '1' ? 260 : 0);
    const jitterMs = Number(process.env.MM_TEST_PING_JITTER_MS || 0) + (onCandIn && process.env.MM_TEST_JITTER_FOR_CAND === '1' ? 260 : 0);
    const delay = extraDelay + (jitterMs > 0 ? ((w._jpFlip = (w._jpFlip || 0) + 1) % 2 ? jitterMs : 0) : 0);
    const dropPct = Number(process.env.MM_TEST_PING_DROP_PCT || 0) + (onCandIn && process.env.MM_TEST_DROP_FOR_CAND === '1' ? 45 : 0);
    if (dropPct > 0 && Math.random() * 100 < dropPct) return;
    const sendIt = () => { try { w.send({ t: 'pPong', probeId: d.probeId, seq: d.seq, ts: d.ts }); } catch (e) {} };
    if (delay > 0) setTimeout(sendIt, delay); else sendIt();
  }

  _measure(w, opts) {
    const o = opts || {};
    const probeId = o.probeId || ('pr' + rnd(4));
    const role = o.role || 'lead';
    const maxRtt = Number(o.maxRttMs != null ? o.maxRttMs : this.cfg().clusterMaxRttMs);
    const maxLoss = Number(o.maxLossPct != null ? o.maxLossPct : this.cfg().clusterMaxLossPct);
    const minScore = Number(o.minScore != null ? o.minScore : this.cfg().clusterMinScore);
    const self = this;
    return new Promise((resolve) => {
      const sentTs = new Set(), rtts = [], rttBySeq = {};
      let peerStat = null, done = false, sentCount = 0, lastSentAt = 0, statSent = false, deciding = false;
      const timers = [];
      const localStat = () => {
        const n = rtts.length;
        let rtt = 99999;
        if (n) {
          // 准入判定取最小 RTT 作为基础延迟，抖动单列（相邻 RTT 差均值），避免宿主机调度抖动重复压低延迟分
          const sorted = rtts.slice().sort((x, y) => x - y);
          rtt = sorted[0];
        }
        const loss = Math.round(((PROBE_COUNT - n) / PROBE_COUNT) * 1000) / 10;
        const seqOrder = Object.keys(rttBySeq).map(Number).sort((a, b) => a - b).map((k) => rttBySeq[k]);
        const jitter = jitterOf(seqOrder);
        const rttR = Math.round(rtt * 10) / 10;
        return { rtt: rttR, loss, jitter, score: netScoreOf({ rtt: rttR, loss, jitter }) };
      };
      const finish = (v) => {
        if (done) return;
        done = true; w._probe = null;
        for (const t of timers) { clearInterval(t); clearTimeout(t); }
        resolve(v);
      };
      const dataWindowReady = () => sentCount >= PROBE_COUNT && (rtts.length >= PROBE_COUNT || (lastSentAt > 0 && Date.now() - lastSentAt >= maxRtt * 3));
      w._probe = {
        handle: (d) => {
          if (d.probeId !== probeId) return false;
          if (d.t === 'pPing') { self._replyPong(w, d); return true; }
          if (d.t === 'pPong') {
            if (!sentTs.has(d.seq) || typeof d.ts !== 'number') return true;
            sentTs.delete(d.seq);
            const r = Math.max(0, Date.now() - d.ts);
            rttBySeq[d.seq] = r; rtts.push(r);
            return true;
          }
          if (d.t === 'pStat') { peerStat = { rtt: Number(d.rtt), loss: Number(d.loss), jitter: Number(d.jitter) || 0 }; return true; }
          if (d.t === 'pDecide') { finish(d.verdict || { ok: false, rtt: 99999, loss: 100 }); return true; }
          return false;
        },
        cancel: (reason) => finish({ ok: false, rtt: 99999, loss: 100, jitter: 0, score: 0, reason: reason || '链路探测中止' }),
      };
      let seq = 0;
      timers.push(setInterval(() => {
        if (seq >= PROBE_COUNT || done) return;
        const s = seq++; const ts = Date.now();
        sentTs.add(s); sentCount = seq; lastSentAt = ts;
        w.send({ t: 'pPing', probeId, seq: s, ts });
      }, PROBE_INTERVAL_MS));
      timers.push(setInterval(() => {
        if (done) return;
        if (!statSent && dataWindowReady()) {
          statSent = true;
          setImmediate(() => { if (!done) w.send({ t: 'pStat', probeId, ...localStat() }); });
        }
        if (role === 'lead' && peerStat && !deciding && dataWindowReady()) {
          deciding = true;
          setImmediate(() => setImmediate(() => {
            if (done) return;
            const ls = localStat(), ps = peerStat || { rtt: 99999, loss: 100, jitter: 0 };
            const rtt = Math.round(Math.max(ls.rtt, ps.rtt) * 10) / 10;
            const loss = Math.round(Math.max(ls.loss, ps.loss) * 10) / 10;
            const jitter = Math.round(Math.max(ls.jitter, ps.jitter || 0) * 10) / 10;
            const score = netScoreOf({ rtt, loss, jitter });
            const ok = Number.isFinite(rtt) && rtt <= maxRtt && loss <= maxLoss && score >= minScore;
            const v = { ok, rtt, loss, jitter, score, minScore, localRtt: ls.rtt, localLoss: ls.loss, localJitter: ls.jitter, peerRtt: ps.rtt, peerLoss: ps.loss, peerJitter: ps.jitter };
            try { w.send({ t: 'pDecide', probeId, verdict: v }); } catch (e) {}
            finish(v);
          }));
        }
      }, 40));
      timers.push(setTimeout(() => {
        if (done) return;
        const ls = localStat();
        const rtt = role === 'lead' ? Math.round(Math.max(ls.rtt, (peerStat && peerStat.rtt) || ls.rtt)) : ls.rtt;
        const loss = role === 'lead' ? Math.max(ls.loss, (peerStat && peerStat.loss) || ls.loss) : ls.loss;
        const jitter = role === 'lead' ? Math.max(ls.jitter, (peerStat && peerStat.jitter) || 0) : ls.jitter;
        const score = netScoreOf({ rtt, loss, jitter });
        const v = { ok: rtt <= maxRtt && loss <= maxLoss && score >= minScore, rtt, loss, jitter, score, minScore };
        if (role === 'lead') { try { w.send({ t: 'pDecide', probeId, verdict: v }); } catch (e) {} }
        finish(v);
      }, 15000));
    });
  }

  _verdictBody(v) {
    const minScore = this.cfg().clusterMinScore, maxRtt = this.cfg().clusterMaxRttMs, maxLoss = this.cfg().clusterMaxLossPct;
    const score = v.score != null ? v.score : netScoreOf(v);
    const rBad = v.rtt > maxRtt, lBad = v.loss > maxLoss, sBad = score < minScore;
    const parts = [];
    if (lBad) parts.push('丢包 ' + v.loss + '% 超红线 ' + maxLoss + '%');
    if (rBad) parts.push('延迟 ' + v.rtt + 'ms 超红线 ' + maxRtt + 'ms');
    if (sBad && !lBad && !rBad) parts.push('综合评分 ' + score + '% 低于准入下限 ' + minScore + '%（丢包权重最大、抖动其次、延迟最小）');
    if (!parts.length) parts.push('双向实连或加权评分未达标（评分 ' + score + '% · 丢包 ' + v.loss + '% · 抖动 ' + (v.jitter || 0) + 'ms · 延迟 ' + v.rtt + 'ms）');
    return parts.join('；');
  }

  _verdictReason(v, peerName) {
    let s = v && v.reason ? v.reason : this._verdictBody(v || {});
    return (peerName ? '被节点「' + peerName + '」拒绝入群：' : '') + s;
  }

  // 后台“测一测”：测当前节点到任意目标服务器的延迟与丢包
  async measurePeer(baseUrl) {
    const raw = await connectWs(this.clusterUrlOf(baseUrl), { timeoutMs: 6000 });
    const w = wrapLink(raw, true);
    const rtts = [];
    let seq = 0;
    w.onMsg((d) => {
      if (d.t === 'pPong' && d.probeId === 'mp') rtts.push(Math.max(0, Date.now() - d.ts));
    });
    w.send({ t: 'helloCluster', nodeId: this.selfId(), clusterKey: this.cfg().clusterKey, role: 'probe' });
    const iv = setInterval(() => {
      if (seq >= PROBE_COUNT) { clearInterval(iv); return; }
      w.send({ t: 'pPing', probeId: 'mp', seq: seq++, ts: Date.now() });
    }, PROBE_INTERVAL_MS);
    await new Promise((r) => setTimeout(r, 2300));
    clearInterval(iv);
    try { w.close(); } catch (e) {}
    const n = rtts.length;
    const avg = n ? Math.round(rtts.reduce((a, b) => a + b, 0) / n * 10) / 10 : 99999;
    const loss = Math.round(((PROBE_COUNT - n) / PROBE_COUNT) * 1000) / 10;
    const jitter = jitterOf(rtts);
    const score = netScoreOf({ rtt: avg, loss, jitter });
    const ok = avg <= this.cfg().clusterMaxRttMs && loss <= this.cfg().clusterMaxLossPct && score >= this.cfg().clusterMinScore;
    return { ok, rtt: avg, loss, jitter, score, minScore: this.cfg().clusterMinScore };
  }

  // ================= 主服务器：入群准入（严格全员通过） =================
  _masterHandleJoin(w, d) {
    const nid = w.nodeId;
    if (nid === this.selfId()) { w.send({ t: 'joinRejected', reason: '节点 ID 与本机相同' }); w.close(); return; }
    if (this.blockedNodes.has(nid)) {
      w.send({ t: 'joinRejected', reason: '已被主服务器移出集群：' + (this.blockedNodes.get(nid).reason || '联系管理员'), permanent: true });
      w.close(); return;
    }
    if (this.members.has(nid)) {
      // 已在成员名单中（旧链路重连）：直接恢复正式链路并回发成员表
      w.role = 'member';
      w.isJoinLink = false;
      this._registerOfficialLink(w, nid, false);
      w.send({ t: 'joinCommit', nonce: '', masterId: this.selfId(), master: this.selfDescriptor(), member: this.members.get(nid), members: this.membersArray() });
      return;
    }
    if (this.admission && !this.admission.decided) {
      w.send({ t: 'joinRejected', reason: '主服务器正在处理另一台子服的入群检测，请稍后重试', busy: true });
      w.close(); return;
    }
    const cand = { nodeId: nid, name: String(d.name || '').slice(0, 40) || nid, url: normalizeWsBase(d.url || ''), role: 'child' };
    if (!cand.url) { w.send({ t: 'joinRejected', reason: '候选节点未提供可直连的集群地址（nodePublicUrl）' }); w.close(); return; }
    const nonce = 'jn_' + rnd(6);
    const children = [...this.members.values()].filter((m) => m.nodeId !== this.selfId() && m.role === 'child' && !m.offline);
    const offlineN = [...this.members.values()].filter((m) => m.nodeId !== this.selfId() && m.role === 'child' && m.offline).length;
    if (offlineN) this.logJoin(false, '集群当前有 ' + offlineN + ' 台离线成员，未参与本次全员准入检测；可在主服后台决定是否手动移出');
    const allMembers = this.membersArray();
    w.nodeId = nid;
    w.role = 'join';
    w.isJoinLink = true;
    const adm = {
      nonce, cand, w, ts: Date.now(), decided: false,
      childrenExpected: children.map((c) => c.nodeId),
      votes: new Map(), masterVerdict: null, timer: null,
    };
    this.admission = adm;
    // 1) 先让现有子服准备候选链路探测
    for (const ch of children) this.sendToNode(ch.nodeId, { t: 'expectCandidate', nonce, cand });
    // 2) 把成员表与阈值发给候选节点（它据此向每个现有子服发起候选直连）
    w.send({ t: 'joinTicket', nonce, master: this.selfDescriptor(), members: allMembers, thresholds: { maxRttMs: this.cfg().clusterMaxRttMs, maxLossPct: this.cfg().clusterMaxLossPct, minScore: this.cfg().clusterMinScore } });
    // 3) 主服自己与候选节点做双向测速（lead）
    this._measure(w, { role: 'lead', probeId: 'jm_' + nonce.slice(-5) }).then((v) => {
      if (adm.decided) return;
      adm.masterVerdict = v;
      this._checkAdmission(adm);
    });
    adm.timer = setTimeout(() => {
      if (adm.decided) return;
      const missing = adm.childrenExpected.filter((id) => !adm.votes.has(id));
      let msg = '入群检测超时';
      if (!adm.masterVerdict) msg += '（主服务器与候选节点链路检测未完成）';
      else if (missing.length) msg += '（子服 ' + missing.map((id) => (this.members.get(id) || {}).name || id.slice(0, 6)).join('、') + ' 未完成检测，可能无法与候选节点直连）';
      this._failAdmission(adm, msg);
    }, 9500);
    if (adm.timer.unref) adm.timer.unref();
    this.ctx.log('[cluster] 收到入群申请：' + cand.name + '（' + nid.slice(0, 8) + '），开始全员延迟/丢包检测');
  }

  _onCandVote(d, fromNode) {
    if (!this.isMaster() || !this.admission) return;
    const adm = this.admission;
    if (adm.decided || d.nonce !== adm.nonce) return;
    if (!adm.childrenExpected.includes(fromNode)) return;
    const cand = d.cand && d.cand.nodeId ? d.cand : null;
    if (cand && cand.nodeId !== adm.cand.nodeId) return;
    adm.votes.set(fromNode, {
      fromNode, fromName: d.fromName || (this.members.get(fromNode) || {}).name || fromNode,
      ok: !!d.ok, reason: d.reason || '', rtt: d.rtt, loss: d.loss, jitter: d.jitter || 0, score: d.score,
    });
    this.probeResults[adm.cand.nodeId] = { rtt: d.rtt, loss: d.loss, jitter: d.jitter || 0, score: d.score, ok: !!d.ok, ts: Date.now(), by: fromNode };
    this._checkAdmission(adm);
  }

  _checkAdmission(adm) {
    if (!adm || adm.decided || this.admission !== adm) return;
    if (adm.masterVerdict) {
      if (!adm.masterVerdict.ok) {
        this._failAdmission(adm, this._verdictReason(adm.masterVerdict, '主服务器'), this.selfId());
        return;
      }
    }
    for (const id of adm.childrenExpected) {
      const v = adm.votes.get(id);
      if (!v) return;   // 还没投完
      if (!v.ok) {
        const reason = v.reason
          ? '被节点「' + v.fromName + '」拒绝入群：' + v.reason
          : this._verdictReason({ rtt: v.rtt, loss: v.loss, ok: false }, v.fromName);
        this._failAdmission(adm, reason, id);
        return;
      }
    }
    if (!adm.masterVerdict) return;   // 等主服自己的检测结果
    this._commitAdmission(adm);
  }

  _failAdmission(adm, reason, byId) {
    if (!adm || adm.decided) return;
    adm.decided = true;
    if (adm.timer) clearTimeout(adm.timer);
    if (this.admission === adm) this.admission = null;
    this.lastRejectReason = reason;
    this.lastRejectBy = byId || '';
    const cand = adm.cand;
    if (cand && cand.nodeId) this.tombstones.set(cand.nodeId, Date.now() + 10000);
    this.logJoin(false, '拒绝节点「' + (cand && cand.name || '未知') + '」入群：' + reason + '（其余已通过检测的成员同步撤销候选关系，不保留该节点）');
    try { adm.w.send({ t: 'joinRejected', nonce: adm.nonce, reason, rejectedBy: byId || '' }); } catch (e) {}
    this.broadcastMesh({ t: 'candAbort', nonce: adm.nonce, candId: cand && cand.nodeId, reason });
    setTimeout(() => { try { adm.w.close(); } catch (e) {} }, 350);
    this._refreshState();
  }

  _commitAdmission(adm) {
    if (!adm || adm.decided) return;
    adm.decided = true;
    if (adm.timer) clearTimeout(adm.timer);
    if (this.admission === adm) this.admission = null;
    const desc = Object.assign({}, adm.cand, { role: 'child', stats: null });
    this.tombstones.delete(desc.nodeId);
    this.members.set(desc.nodeId, desc);
    adm.w.isJoinLink = false;
    adm.w.role = 'member';
    this._registerOfficialLink(adm.w, desc.nodeId, false);
    try {
      adm.w.send({
        t: 'joinCommit', nonce: adm.nonce, masterId: this.selfId(), master: this.selfDescriptor(),
        member: desc, members: this.membersArray(),
      });
    } catch (e) {}
    this.broadcastMesh({ t: 'memberAdded', member: desc, members: this.membersArray() }, desc.nodeId);
    this.logJoin(true, '节点「' + desc.name + '」通过主服务器与全部现有子服的延迟/丢包检测，正式加入集群（当前 ' + this.members.size + ' 台：1 主 + ' + (this.members.size - 1) + ' 子，全互联）');
    this._refreshState();
  }

  // ================= 子服务器：申请入群 =================
  async _startJoin() {
    if (!this.isChild() || this.paused || this.joiningNow) return;
    const masterBase = this.masterUrlBase();
    if (!masterBase) { this.lastRejectReason = '未配置主服务器地址（masterUrl）'; this.clusterState = 'unconfigured'; return; }
    this.joiningNow = true;
    this.lastRejectReason = ''; this.lastRejectBy = '';
    this._refreshState();
    let w = null;
    try {
      w = await this._dial(masterBase, 'join');
    } catch (e) {
      this.joiningNow = false;
      this.lastRejectReason = '无法连接主服务器（' + masterBase + '）：' + ((e && e.message) || e);
      this.nextRetryAt = Date.now() + Math.min(10, Math.max(3, this.cfg().clusterRetrySec || 5)) * 1000;
      this.logJoin(false, this.lastRejectReason);
      this._refreshState();
      return;
    }
    w.isJoinLink = true;
    w._joinMasterNodeId = '';
    this.joinSession = { w, nonce: '', candLinks: new Map(), done: false, masterBase, measureP: null };
    w.onMsg((d) => this._routeMsg(w, d));
    w.onClose(() => {
      if (this.joinSession && this.joinSession.w === w && !this.joinSession.done) {
        this._joinFailed('入群会话连接中断');
      }
    });
  }

  _onJoinLinkMessage(w, d) {
    const t = d.t;
    if (this.isMaster() && t === 'joinLinkFail') {
      const adm = this.admission;
      if (adm && !adm.decided && d.nonce === adm.nonce) {
        this._failAdmission(adm, d.reason || '候选节点无法与现有子服建立直连链路', d.peerId || '');
      }
      return;
    }
    if (t === 'joinTicket') {
      this._onJoinTicket(w, d);
      return;
    }
    if (t === 'joinCommit') {
      this._onJoinCommit(w, d);
      return;
    }
    if (t === 'joinRejected') {
      const busy = !!d.busy;
      this.lastRejectReason = d.reason || '主服务器拒绝入群';
      this.lastRejectBy = d.rejectedBy || '';
      this._joinFailed(this.lastRejectReason, true, busy);
      return;
    }
    if (t === 'err') {
      this.lastRejectReason = d.reason || '主服务器拒绝连接';
      this._joinFailed(this.lastRejectReason, true);
      return;
    }
  }

  _onJoinTicket(w, d) {
    const s = this.joinSession;
    if (!s || s.w !== w || s.nonce) return;
    s.nonce = String(d.nonce || '');
    if (!s.nonce) { this._joinFailed('主服务器返回的入群票据无效'); return; }
    const members = (Array.isArray(d.members) ? d.members : []).filter((m) => m && m.nodeId);
    const master = d.master || members.find((m) => m.role === 'master') || null;
    if (!master || !master.nodeId) { this._joinFailed('主服务器未返回有效的成员列表'); return; }
    s.master = master;
    s.members = members;
    s.thresholds = d.thresholds || {};
    // 与主服务器的正式 join 链路同时作为入群测速链路：follow 角色
    const probeId = 'jm_' + s.nonce.slice(-5);
    s.masterMeasureP = this._measure(w, { role: 'follow', probeId, maxRttMs: s.thresholds.maxRttMs, maxLossPct: s.thresholds.maxLossPct, minScore: s.thresholds.minScore });
    // 向每个现有子服发起候选直连测速（主服除外；主服由当前链路直接测）
    const peers = members.filter((m) => m.nodeId !== this.selfId() && m.nodeId !== master.nodeId && !m.offline);
    for (const m of peers) this._spawnCandidateLink(s, m);
    if (!peers.length) { /* 只有主服时，主服会独自完成检测并直接下发 joinCommit */ }
  }

  async _spawnCandidateLink(s, m) {
    const base = normalizeWsBase(m.url || '');
    const info = { nodeId: m.nodeId, name: m.name || m.nodeId, w: null, probeP: null };
    s.candLinks.set(m.nodeId, info);
    if (!base) {
      try { s.w.send({ t: 'joinLinkFail', nonce: s.nonce, peerId: m.nodeId, peerName: info.name, reason: '候选节点与「' + info.name + '」无法直连：对方未提供集群地址' }); } catch (e) {}
      return;
    }
    let raw;
    try { raw = await connectWs(this.clusterUrlOf(base), { timeoutMs: 6000 }); }
    catch (e) {
      if (s.done || s.w.closed) return;
      const reason = '无法直连节点「' + info.name + '」：' + ((e && e.message) || e);
      this.probeResults[m.nodeId] = { ok: false, rtt: 99999, loss: 100, ts: Date.now(), reason };
      try { s.w.send({ t: 'joinLinkFail', nonce: s.nonce, peerId: m.nodeId, peerName: info.name, reason }); } catch (e2) {}
      return;
    }
    if (s.done || s.w.closed) { try { raw.close(); } catch (e) {} return; }
    const cw = wrapLink(raw, true);
    cw.role = 'candidateOut'; cw.nodeId = m.nodeId; cw.helloDone = true;
    info.w = cw;
    const probeId = 'cp_' + s.nonce.slice(-5);
    const probeP = this._measure(cw, { role: 'lead', probeId, maxRttMs: s.thresholds.maxRttMs, maxLossPct: s.thresholds.maxLossPct, minScore: s.thresholds.minScore });
    info.probeP = probeP;
    // 探测帧由 _probe.handle 消费；其余 vote / abort 帧这里忽略或处理
    cw.onMsg((d2) => {
      if (cw._probe && cw._probe.handle(d2)) return;
      if (d2.t === 'candAbort' || d2.t === 'err') { /* 主服会通过 joinRejected 通知，这里不重复处理 */ }
    });
    cw.onClose(() => {
      if (!s.done && info.probeP) {
        // 候选链路提前断开 → 由 probe 兜底超时或上报失败
      }
    });
    cw.send({
      t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(),
      clusterKey: this.cfg().clusterKey, role: 'candidate', nonce: s.nonce,
      candKey: s.nonce + '_' + this.selfId(),
    });
    probeP.then((v) => {
      if (s.done) return;
      this.probeResults[m.nodeId] = { rtt: v.rtt, loss: v.loss, ok: !!v.ok, ts: Date.now() };
      if (!v.ok) {
        const reason = '与节点「' + info.name + '」链路检测未通过：' + this._verdictBody(v);
        try { s.w.send({ t: 'joinLinkFail', nonce: s.nonce, peerId: m.nodeId, peerName: info.name, reason }); } catch (e2) {}
      }
    });
  }

  _onJoinCommit(w, d) {
    const s = this.joinSession;
    if (!s || s.w !== w) return;
    s.done = true;
    this.joiningNow = false;
    this.joinSession = null;
    this.paused = false; this.pauseReason = '';
    const masterId = String(d.masterId || (d.master && d.master.nodeId) || '');
    this.masterId = masterId;
    this.admitted = true;
    this.lastRejectReason = ''; this.lastRejectBy = '';
    this.nextRetryAt = 0;
    const list = Array.isArray(d.members) ? d.members : [];
    this.members = new Map();
    for (const m of list) {
      if (!m || !m.nodeId) continue;
      this.members.set(m.nodeId, {
        nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '',
        role: m.role === 'master' ? 'master' : 'child', stats: m.stats || null,
      });
    }
    if (!this.members.has(this.selfId())) this.members.set(this.selfId(), this.selfDescriptor());
    this.tombstones.clear();
    for (const [, info] of s.candLinks) { if (info.w) { try { info.w.close(); } catch (e) {} } }
    s.candLinks.clear();
    w.isJoinLink = false;
    w.role = 'member';
    w.nodeId = masterId;
    this._registerOfficialLink(w, masterId, true);
    this.logJoin(true, '成功加入主服务器集群！当前共 ' + this.members.size + ' 台（1 主 + ' + Math.max(0, this.members.size - 1) + ' 子，子服之间全互联）');
    this._refreshState();
    this._scheduleMeshEnsure();
  }

  _joinFailed(reason, rejected, busy) {
    const s = this.joinSession;
    this.joiningNow = false;
    this.joinSession = null;
    if (s) {
      s.done = true;
      for (const [, info] of s.candLinks) { if (info.w) { try { info.w.close(); } catch (e) {} } }
      s.candLinks.clear();
      try { s.w.close(); } catch (e) {}
    }
    this.lastRejectReason = reason || '入群失败';
    if (rejected) this.clusterState = 'rejected';
    const wait = busy ? 5 : Math.max(3, this.cfg().clusterRetrySec || 30);
    this.nextRetryAt = Date.now() + wait * 1000;
    this.logJoin(false, '入群未成功：' + reason + '（' + wait + ' 秒后自动重试）');
    this._refreshState();
  }

  // 现有子服 D：响应主服 expectCandidate
  // 双向实连预检：① 等待候选 C→D 的入站候选链路测速；② 主动反复实连 C 的 nodePublicUrl 测速
  // 两向都通过（评分与红线均达标）才向主服投赞成票；任一方向反复连不上立即投反对票
  _onExpectCandidate(d) {
    const nonce = String(d.nonce || '');
    const cand = d.cand || {};
    if (!nonce || !cand.nodeId) return;
    if (this.pendingCand.has(nonce)) return;
    const entry = {
      nonce, cand: { nodeId: cand.nodeId, name: cand.name || cand.nodeId, url: normalizeWsBase(cand.url || '') },
      w: null, voted: false, inbound: null, reverse: null, ts: Date.now(), timer: null,
      tryVote: () => {
        if (entry.voted) return;
        const ib = entry.inbound, rv = entry.reverse;
        if (!ib || !rv) return;
        entry.voted = true;
        if (entry.timer) clearTimeout(entry.timer);
        const cur = this.pendingCand.get(nonce);
        if (cur === entry) this.pendingCand.delete(nonce);
        const ok = !!ib.ok && !!rv.ok;
        const rtt = Math.round(Math.max(ib.rtt || 0, rv.rtt || 0) * 10) / 10;
        const loss = Math.max(ib.loss || 0, rv.loss || 0);
        const jitter = Math.max(ib.jitter || 0, rv.jitter || 0);
        const score = Math.min(ib.score != null ? ib.score : netScoreOf(ib), rv.score != null ? rv.score : netScoreOf(rv));
        const bad = !ib.ok ? ib : (!rv.ok ? rv : null);
        const reason = ok ? '' : ((bad && bad.reason) || this._verdictBody({ rtt, loss, jitter, score }));
        this.probeResults[cand.nodeId] = { rtt, loss, jitter, score, ok, ts: Date.now() };
        try { if (entry.w) entry.w.send({ t: 'vote', nonce, fromNode: this.selfId(), fromName: this.selfDescriptor().name, ok, reason, rtt, loss, jitter, score }); } catch (e) {}
        this.sendToNode(this.masterId, {
          t: 'candVote', nonce, cand: entry.cand, fromName: this.selfDescriptor().name,
          ok, reason, rtt, loss, jitter, score,
        });
        setTimeout(() => {
          try { if (entry.w) entry.w.close(); } catch (e) {}
          this.candLinks.delete(entry.w);
        }, 250);
      },
    };
    entry.timer = setTimeout(() => {
      if (entry.voted) return;
      const fail = { ok: false, reason: '候选节点与本节点双向实连检测超时', rtt: 99999, loss: 100, jitter: 0, score: 0 };
      if (!entry.reverse) entry.reverse = Object.assign({}, fail, { reason: '本节点反复无法反向直连候选节点「' + entry.cand.name + '」（检测超时）' });
      if (!entry.inbound) entry.inbound = Object.assign({}, fail, { reason: '候选节点无法直连本节点（检测超时）' });
      entry.tryVote();
    }, 7500);
    if (entry.timer.unref) entry.timer.unref();
    this.pendingCand.set(nonce, entry);
    this._spawnReversePrelink(entry);
  }

  // 现有子服 D 主动实连候选节点 C（重试 3 次），验证 C 的对外集群地址真实可达
  async _spawnReversePrelink(entry) {
    const base = entry.cand.url;
    const probeId = 'rp_' + entry.nonce.slice(-5);
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (entry.voted || this.pendingCand.get(entry.nonce) !== entry) return;
      if (!base) { lastErr = '候选节点未提供可直连的集群地址'; break; }
      let raw;
      try { raw = await connectWs(this.clusterUrlOf(base), { timeoutMs: 2500 }); }
      catch (e) { lastErr = (e && e.message) || String(e); await new Promise((r) => setTimeout(r, 450)); continue; }
      if (entry.voted || this.pendingCand.get(entry.nonce) !== entry) { try { raw.close(); } catch (e) {} return; }
      const w = wrapLink(raw, true);
      w.role = 'prelink'; w.nodeId = entry.cand.nodeId; w.helloDone = true;
      let gotErr = '';
      w.onMsg((d) => {
        if (w._probe && w._probe.handle(d)) return;
        if ((d.t === 'err' || d.t === 'notMember') && !gotErr) {
          gotErr = d.reason || '候选节点拒绝反向实连预检';
          if (w._probe && w._probe.cancel) w._probe.cancel(gotErr);
        }
      });
      w.send({ t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(),
        clusterKey: this.cfg().clusterKey, role: 'prelink', nonce: entry.nonce, probeId });
      const v = await this._measure(w, { role: 'follow', probeId,
        maxRttMs: this.cfg().clusterMaxRttMs, maxLossPct: this.cfg().clusterMaxLossPct, minScore: this.cfg().clusterMinScore });
      try { w.close(); } catch (e) {}
      if (gotErr || !v.ok) {
        lastErr = gotErr || this._verdictBody(v);
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
      entry.reverse = Object.assign({}, v, { reason: '' });
      entry.tryVote();
      return;
    }
    if (entry.voted || this.pendingCand.get(entry.nonce) !== entry) return;
    entry.reverse = { ok: false, rtt: 99999, loss: 100, jitter: 0, score: 0,
      reason: '本节点连续 3 次无法反向直连候选节点「' + entry.cand.name + '」：' + (lastErr || '连接失败') };
    entry.tryVote();
  }

  // 现有子服 D：收到候选节点 C 的入站候选链路 → 测速并等待反向实连结果一起投票
  _onCandidateInbound(w, d) {
    const nonce = String(d.nonce || '');
    if (!nonce) { w.close(); return; }
    const candId = w.nodeId;
    if (this.tombstones.has(candId)) { w.close(); return; }
    let entry = this.pendingCand.get(nonce);
    if (!entry) {
      entry = {
        nonce, cand: { nodeId: candId, name: d.name || candId, url: normalizeUrlSafe(d.url) },
        w: null, voted: false, inbound: null, reverse: null, ts: Date.now(), timer: null, tryVote: () => {},
      };
      this.pendingCand.set(nonce, entry);
    }
    entry.w = w;
    w.role = 'candidate'; w.nodeId = candId;
    this.candLinks.add(w);
    const probeId = 'cp_' + nonce.slice(-5);
    const maxRttMs = this.cfg().clusterMaxRttMs, maxLossPct = this.cfg().clusterMaxLossPct, minScore = this.cfg().clusterMinScore;
    this._measure(w, { role: 'follow', probeId, maxRttMs, maxLossPct, minScore }).then((v) => {
      if (entry.voted) return;
      entry.inbound = Object.assign({}, v, { reason: v.ok ? '' : ('候选节点直连本节点评分/红线未达标：' + this._verdictBody(v)) });
      entry.tryVote();
    });
  }

  _onCandAbort(d) {
    const nonce = String(d.nonce || '');
    const candId = String(d.candId || '');
    if (candId) { this.tombstones.set(candId, Date.now() + 10000); this.probeResults[candId] = { ok: false, ts: Date.now(), reason: d.reason || '入群被中止' }; }
    const entry = this.pendingCand.get(nonce);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.voted = true;
      if (entry.w) { try { entry.w.send({ t: 'candAbort', nonce, reason: d.reason || '' }); } catch (e) {} try { entry.w.close(); } catch (e) {} }
      this.pendingCand.delete(nonce);
    }
    for (const cl of [...this.candLinks]) {
      if (cl.nodeId === candId || (cl.hello && !nonce)) { try { cl.close(); } catch (e) {} this.candLinks.delete(cl); }
    }
    if (candId) this.logJoin(false, '主服务器已中止节点「' + candId.slice(0, 8) + '」入群：' + (d.reason || '其它成员检测未通过') + '（本节点未将其加入集群）');
  }

  // ================= 正式链路注册 / 维护 =================
  _isCanonical(w, nodeId) {
    if (this.isMaster() || nodeId === this.masterId) return w.isInbound;   // 主↔子：子服外连到主服，主服侧入站为正式
    return (this.selfId() < nodeId) ? !w.isInbound : w.isInbound;          // 子↔子：nodeId 较小方外连
  }

  _registerOfficialLink(w, nodeId, isMasterLink) {
    const old = this.links.get(nodeId);
    const canon = this._isCanonical(w, nodeId);
    if (old && old !== w && !old.closed) {
      if (old._canon && !canon) { w.close(); return; }
      if (old._canon === canon) { w.close(); return; }
      try { old.close(); } catch (e) {}
    }
    w.nodeId = nodeId;
    w.isOfficialLink = true;
    w.isMasterLink = !!isMasterLink;
    w._canon = canon;
    w._openTs = Date.now();
    w.rtt = null;
    this.links.set(nodeId, w);
    delete this._missSince[nodeId];
    const mem = this.members.get(nodeId);
    if (mem && mem.offline) {
      mem.offline = false; mem.offlineSince = 0;
      this._offlineNotified = this._offlineNotified || new Set();
      this._offlineNotified.delete(nodeId);
      this.logJoin(true, '子服务器「' + mem.name + '」重新连上，离线标记已清除');
      if (this.isMaster()) this.broadcastMesh({ t: 'memberStatus', nodeId, offline: false, offlineSince: 0 });
    }
    if (!w._closeCleanupBound) {
      w._closeCleanupBound = true;
      w.onClose(() => {
        if (this.links.get(nodeId) === w) {
          this.links.delete(nodeId);
          if (this.isChild() && nodeId === this.masterId) this._missSince[nodeId] = Date.now();
        }
      });
    }
    // 入站链路注册后把当前成员表与统计发给对端（主服发；子服收到后合并）
    if (this.isMaster() && isMasterLink === false) {
      w.send({ t: 'membersSync', members: this.membersArray(), masterId: this.selfId() });
    }
    if (w.isInbound && this.isMaster()) {
      // 主服对子服官方链路可继续发送数据，无需额外握手
    }
    this._refreshState();
    const pend = this.pendingOut.get(nodeId);
    if (pend && pend.length) { this.pendingOut.delete(nodeId); for (const m of pend) { try { w.send(m); } catch (e) {} } }
  }

  _onNotMember(w, d) {
    if (w.isJoinLink) return;
    // 子服仍以为自己在集群里，但主服已不承认 → 清空重建，重新走完整入群检测
    if (w.isOfficialLink && (w.nodeId === this.masterId || !this.masterId)) {
      this._resetAdmission('主服务器已不再承认本节点成员身份：' + (d.reason || '需重新入群检测'));
      this.nextRetryAt = Date.now() + 1500;
    }
  }

  _onRemovedSelf(d) {
    this._resetAdmission(d.reason || '已被主服务器移出集群');
    this.paused = true; this.pauseReason = d.reason || '已被主服务器移出集群';
    this.clusterState = 'paused';
  }

  _onChildPausedByMaster(d) {
    const blocked = !!(d.t === 'childBlocked');
    this.paused = true;
    this.pauseReason = d.reason || (blocked ? '已被主服务器移出集群' : '已被主服务器断开连接');
    this.lastRejectReason = this.pauseReason;
    this._resetAdmission(this.pauseReason, true);
    this.paused = true; this.clusterState = 'paused';
    this.logJoin(false, this.pauseReason + '（本地已停止自动重连；重启服务后可重新申请入群' + (blocked ? '，封禁需主服解除' : '') + '）');
    this._refreshState();
  }

  _resetAdmission(reason, keepPaused) {
    this.joiningNow = false;
    if (this.joinSession) {
      const s = this.joinSession; s.done = true; this.joinSession = null;
      for (const [, info] of s.candLinks) { if (info.w) { try { info.w.close(); } catch (e) {} } }
      try { s.w.close(); } catch (e) {}
    }
    for (const [, l] of [...this.links]) { try { l.close(); } catch (e) {} }
    this.links.clear();
    for (const cl of [...this.candLinks]) { try { cl.close(); } catch (e) {} }
    this.candLinks.clear();
    for (const [, p] of this.pendingCand) if (p.timer) clearTimeout(p.timer);
    this.pendingCand.clear();
    this.members.clear();
    this.admitted = false;
    this.masterId = '';
    this._missSince = {};
    if (this.selfId()) this.members.set(this.selfId(), this.selfDescriptor());
    if (reason) this.lastRejectReason = reason;
    if (!keepPaused) { this.paused = false; }
    this._refreshState();
  }

  _scheduleMeshEnsure() {
    if (this._meshEnsureTimer) return;
    this._meshEnsureTimer = setTimeout(() => {
      this._meshEnsureTimer = null;
      this._ensureMeshLinks().catch(() => {});
    }, 350);
    if (this._meshEnsureTimer.unref) this._meshEnsureTimer.unref();
  }

  async _ensureMeshLinks() {
    if (!this.isEnabled()) return;
    if (this.isMaster()) return;   // 主服只接受子服入站，不主动外连
    if (!this.admitted || this.paused) return;
    // 1) 主服链路缺失 → 用 role=member 重连（已在成员名单中则直接恢复；否则主服回 notMember → 重走完整入群检测）
    if (this.masterId && this.members.has(this.masterId)) {
      const ml = this.links.get(this.masterId);
      if (!ml || ml.closed) {
        const now = Date.now();
        if (now >= (this._nextMasterDialAt || 0) && !this._masterDialing) {
          this._nextMasterDialAt = now + 2500;
          this._masterDialing = true;
          const base = this.masterUrlBase();
          this._dialOfficial(this.masterId, base, true).catch(() => {}).finally(() => { this._masterDialing = false; });
        }
      }
    }
    // 2) 子服之间两两直连（canonical：nodeId 较小方外连；12s 未建成双方都尝试）
    for (const [nid, m] of [...this.members]) {
      if (nid === this.selfId() || m.nodeId === this.masterId || m.role === 'master') continue;
      if (!m.url) continue;
      const ex = this.links.get(nid);
      if (ex && !ex.closed) continue;
      const smaller = this.selfId() < nid;
      if (!smaller && this._missSince[nid] && Date.now() - this._missSince[nid] < 12000) continue;
      if (this._dialing && this._dialing[nid]) continue;
      this._dialing = this._dialing || {};
      this._dialing[nid] = true;
      this._dialOfficial(nid, m.url, false).then(() => { delete this._missSince[nid]; })
        .catch(() => { if (!this._missSince[nid]) this._missSince[nid] = Date.now(); })
        .finally(() => { delete this._dialing[nid]; });
    }
  }

  async _dialOfficial(nodeId, baseUrl, isMaster) {
    const w = await this._dial(baseUrl, 'member', { target: nodeId });
    w.nodeId = nodeId;
    w.onMsg((d) => {
      if (d.t === 'notMember' || d.t === 'err') {
        if (this.links.get(nodeId) === w) this.links.delete(nodeId);
        try { w.close(); } catch (e) {}
        this._onNotMember(w, d);
        return;
      }
      this._routeMsg(w, d);
    });
    w.onClose(() => {
      if (this.links.get(nodeId) === w) {
        this.links.delete(nodeId);
        if (isMaster) this._missSince[nodeId] = Date.now();
      }
    });
    this._registerOfficialLink(w, nodeId, isMaster);
    return w;
  }

  // ================= 跨服业务消息 =================
  sendToNode(nodeId, obj) {
    if (!nodeId || nodeId === this.selfId()) return false;
    const l = this.links.get(nodeId);
    if (l && !l.closed && l.send(obj)) return true;
    if (!this.pendingOut.has(nodeId)) this.pendingOut.set(nodeId, []);
    const q = this.pendingOut.get(nodeId);
    if (q.length < 150) q.push(obj);
    this._scheduleMeshEnsure();
    return false;
  }

  broadcastMesh(obj, exceptNodeId) {
    for (const [nid, l] of this.links) {
      if (nid !== exceptNodeId && nid !== this.selfId() && l && !l.closed) { try { l.send(obj); } catch (e) {} }
    }
  }

  // 主服向子服发起控制 RPC
  callNode(nodeId, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!nodeId || nodeId === this.selfId()) return reject(new Error('不能对本机发起远程控制'));
      const l = this.links.get(nodeId);
      if (!l || l.closed) return reject(new Error('子服务器当前未连接'));
      const id = 'q' + rnd(4);
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error('子服务器响应超时'));
      }, timeoutMs || 9000);
      this.pendingCalls.set(id, { resolve, reject, timer });
      if (!l.send(Object.assign({ t: 'ctrlReq', id }, payload || {}))) {
        clearTimeout(timer); this.pendingCalls.delete(id); reject(new Error('指令发送失败'));
      }
    });
  }

  async _handleCtrlReq(w, d) {
    const id = d.id;
    const reply = (ok, data, error) => { try { w.send({ t: 'ctrlRes', id, ok, data: data || null, error: error || '' }); } catch (e) {} };
    if (!this.ctx.onCtrl) return reply(false, null, '子服务器未注册控制处理器');
    try {
      const data = await this.ctx.onCtrl(d.action, d.payload || {}, w.nodeId);
      reply(true, data);
    } catch (e) { reply(false, null, (e && e.message) || String(e)); }
  }

  // 子服本地“断开主服务器连接”（运行态暂停重连，重启服务后恢复）
  childPause(reason) {
    if (!this.isChild()) return { ok: false, msg: '仅子服务器支持此操作' };
    const r = reason || '本机手动断开与主服务器的连接';
    this.paused = true;
    this.pauseReason = r;
    try { if (this.masterId) this.sendToNode(this.masterId, { t: 'childLeave', paused: true, reason: r }); } catch (e) {}
    this._resetAdmission(r, true);
    this.paused = true;
    this.clusterState = 'paused';
    this.logJoin(false, r + '（已停止自动重连；重启服务后将重新申请入群）');
    this._refreshState();
    return { ok: true, msg: r + '（重启服务后可重新连接主服务器）' };
  }

  // 主服：移除/断开某台子服
  removeChild(nodeId, mode, reason) {
    if (!this.isMaster()) throw new Error('只有主服务器可以移除子服务器');
    if (!nodeId || nodeId === this.selfId()) throw new Error('不能移除主服务器自己');
    const m = this.members.get(nodeId);
    const l = this.links.get(nodeId);
    const pauseMode = mode !== 'block';
    const msg = reason || (pauseMode ? '已被主服务器断开连接' : '已被主服务器移出集群');
    if (l && !l.closed) { try { l.send({ t: pauseMode ? 'childPause' : 'childBlocked', reason: msg }); } catch (e) {} }
    if (!pauseMode) this.blockedNodes.set(nodeId, { reason: msg, ts: Date.now() });
    this.members.delete(nodeId);
    if (l) { setTimeout(() => { try { l.close(); } catch (e) {} }, 200); }
    this.links.delete(nodeId);
    this.broadcastMesh({ t: 'memberRemoved', nodeId, reason: msg, members: this.membersArray() });
    this.logJoin(false, '主服务器已' + (pauseMode ? '断开' : '移出') + '子服务器「' + ((m && m.name) || nodeId.slice(0, 8)) + '」：' + msg);
    if (this.onNodeRemoved) { try { this.onNodeRemoved(nodeId, msg); } catch (e) {} }
    this._refreshState();
    return { ok: true, mode: pauseMode ? 'disconnect' : 'remove' };
  }

  unblockNode(nodeId) {
    if (!this.isMaster()) throw new Error('只有主服务器可以解除封禁');
    this.blockedNodes.delete(String(nodeId || ''));
    this.tombstones.delete(String(nodeId || ''));
    return { ok: true };
  }

  // 主服：手动拒绝正在申请入群的候选节点（可选永久禁止其再次申请）
  rejectAdmission(reason, permanent) {
    if (!this.isMaster()) throw new Error('只有主服务器可以拒绝入群申请');
    const adm = this.admission;
    if (!adm || adm.decided) throw new Error('当前没有待处理的入群申请');
    const nid = adm.cand && adm.cand.nodeId;
    const msg = String(reason || '主服务器管理员手动拒绝本次入群').slice(0, 120);
    if (permanent && nid) this.blockedNodes.set(nid, { reason: msg, name: (adm.cand && adm.cand.name) || nid, ts: Date.now() });
    this.logJoin(false, '主服务器手动拒绝节点「' + ((adm.cand && adm.cand.name) || nid || '未知') + '」入群：' + msg + (permanent ? '（已加入永久拒绝名单）' : ''));
    this._failAdmission(adm, msg, this.selfId());
    return { ok: true, reason: msg, permanent: !!permanent };
  }

  // 主服：把节点加入永久拒绝名单（不必等到它申请入群）
  blockNode(nodeId, reason, name) {
    if (!this.isMaster()) throw new Error('只有主服务器可以设置拒绝名单');
    const nid = String(nodeId || '').trim();
    if (!nid) throw new Error('请填写要拒绝的节点 ID');
    const msg = String(reason || '主服管理员手动拒绝加入').slice(0, 120);
    this.blockedNodes.set(nid, { reason: msg, name: name || nid, ts: Date.now() });
    this.logJoin(false, '主服务器已将节点「' + (name || nid.slice(0, 8)) + '」加入拒绝名单：' + msg);
    return { ok: true, nodeId: nid, reason: msg };
  }

  kickMember(nodeId, mode) { return this.removeChild(nodeId, mode || 'disconnect'); }

  // 兼容旧名：子服手动重新触发入群检测；主服直接返回已在集群
  joinViaSeeds() {
    if (this.isMaster()) return Promise.resolve({ ok: true, msg: '主服务器已就绪，等待子服务器申请加入' });
    if (!this.isChild()) return Promise.resolve({ ok: false, msg: '请先把集群角色设为 master（主服务器）或 child（子服务器）' });
    if (this.paused) return Promise.resolve({ ok: false, msg: '子服务器当前处于断开/暂停状态：' + (this.pauseReason || '') + '（重启服务后可重新入群）', paused: true });
    if (this.admitted) return Promise.resolve({ ok: true, msg: '已在集群中（成员数 ' + this.members.size + '）' });
    this.nextRetryAt = 0;
    if (!this.joiningNow) this._startJoin();
    return Promise.resolve({ ok: true, pending: true, msg: '已发起入群检测（主服将协调与主服及全部现有子服的延迟/丢包检测）' });
  }

  manualJoin() {
    if (!this.isChild()) return { ok: false, msg: '当前不是子服务器角色' };
    this.paused = false; this.pauseReason = ''; this.nextRetryAt = 0;
    if (!this.admitted && !this.joiningNow) this._startJoin();
    return { ok: true, msg: this.admitted ? '已在集群中' : '已触发入群检测' };
  }

  // 选择最优跨服托管房主节点（所有节点依据主服同步的同一份 stats 计算，结果确定一致）
  _hostScore(m) {
    const st = (m && m.stats) || null;
    if (!st) return 10 + (m && m.nodeId ? (m.nodeId.charCodeAt(0) % 7) * 0.001 : 0);
    const loadRatio = st.maxLoad > 0 ? st.loadNow / st.maxLoad : 1;
    const roomRatio = st.maxHostRooms > 0 ? st.hostRooms / st.maxHostRooms : 1;
    const full = (st.hostRooms >= st.maxHostRooms) || (st.loadNow >= st.maxLoad);
    return (full ? 5 : 0) + loadRatio * 0.6 + roomRatio * 0.4;
  }

  pickBestHostNode(candidateIds) {
    const ids = (Array.isArray(candidateIds) ? candidateIds : []).filter(Boolean);
    if (!ids.length) return '';
    if (String(this.cfg().hostSelectStrategy || 'smart') !== 'smart') return ids[0];
    const scored = ids.map((id) => {
      const m = this.members.get(id) || { nodeId: id, role: id === this.selfId() ? this.role() : 'child', stats: null };
      return { id, score: this._hostScore(m), stats: m.stats || null };
    });
    scored.sort((a, b) => (a.score - b.score) || String(a.id).localeCompare(String(b.id)));
    return scored[0].id;
  }

  // 主服周期/事件同步：成员表 + 各节点实时统计（负载/房间/延迟）
  _masterPublish() {
    if (!this.isMaster()) return;
    // 失联超过 15s 只标记为离线并提示管理员手动移出，绝不自动从成员名单删除
    const now = Date.now();
    for (const [nid, m] of [...this.members]) {
      if (nid === this.selfId() || m.role === 'master') continue;
      const l = this.links.get(nid);
      if (l && !l.closed) {
        delete this._missSince[nid];
        if (m.offline) {
          m.offline = false; m.offlineSince = 0;
          this._offlineNotified = this._offlineNotified || new Set();
          this._offlineNotified.delete(nid);
          this.logJoin(true, '子服务器「' + m.name + '」链路已恢复，离线标记自动清除');
          this.broadcastMesh({ t: 'memberStatus', nodeId: nid, offline: false, offlineSince: 0 });
        }
        continue;
      }
      if (!this._missSince[nid]) this._missSince[nid] = now;
      if (now - this._missSince[nid] > 15000 && !m.offline) {
        m.offline = true; m.offlineSince = now;
        this.logJoin(false, '子服务器「' + m.name + '」失联超过 15 秒，已标记为离线（未自动移除，请在主服后台决定是否手动移出）');
        this.broadcastMesh({ t: 'memberStatus', nodeId: nid, offline: true, offlineSince: now });
        this._offlineNotified = this._offlineNotified || new Set();
        if (!this._offlineNotified.has(nid)) {
          this._offlineNotified.add(nid);
          if (this.onNodeRemoved) { try { this.onNodeRemoved(nid, '子服务器失联超时'); } catch (e) {} }
        }
      }
    }
    for (const [nid, l] of this.links) {
      if (l && !l.closed) {
        if (l.rtt != null && this.members.has(nid)) this.members.get(nid).linkRtt = l.rtt;
      }
    }
    const payload = { t: 'membersSync', members: this.membersArray(), masterId: this.selfId() };
    this.broadcastMesh(payload);
    // 发送主服当前 children 统计给上游展示
  }

  // 主服向子服下发入群被拒/候选中止之外的控制类消息
  broadcastCtrl(msg) { this.broadcastMesh(msg); }

  start() {
    this._refreshState();
    if (this.isEnabled()) setTimeout(() => { this._reconcile(); this._scheduleMeshEnsure(); }, 150).unref();
    this._timer = setInterval(() => {
      try {
        this._tick();
      } catch (e) { this.ctx.log('[cluster] tick 异常:', e && e.message); }
    }, 1000);
    if (this._timer.unref) this._timer.unref();
  }

  _reconcile() {
    if (!this.isEnabled()) { this._closeAll('集群已关闭'); this.clusterState = 'disabled'; return; }
    if (this.isMaster()) {
      this.admitted = true;
      if (!this.members.has(this.selfId())) this.members.set(this.selfId(), this.selfDescriptor());
      this.clusterState = 'master';
    } else {
      this.masterId = this.masterId || '';
      if (!this.members.has(this.selfId())) this.members.set(this.selfId(), this.selfDescriptor());
      this._refreshState();
    }
  }

  _tick() {
    const role = this.role();
    if (role === 'none') { this.clusterState = 'disabled'; return; }
    if (role === 'master') {
      this.members.set(this.selfId(), Object.assign(this.members.get(this.selfId()) || {}, this.selfDescriptor()));
      this.admitted = true;
      for (const [nid, l] of [...this.links]) {
        if (l.closed) { this.links.delete(nid); continue; }
        if (Date.now() - l.lastSeen > 45000) { try { l.close(); } catch (e) {} this.links.delete(nid); continue; }
        l.send({ t: 'nodePing', ts: Date.now() });
      }
      this._masterPublish();
      this._prune();
      this._refreshState();
      return;
    }
    // child
    if (this.paused) {
      for (const [nid, l] of [...this.links]) { try { l.close(); } catch (e) {} this.links.delete(nid); }
      this.clusterState = 'paused';
      return;
    }
    if (this.admitted) {
      for (const [nid, l] of [...this.links]) {
        if (l.closed) { this.links.delete(nid); continue; }
        if (Date.now() - l.lastSeen > 45000) { try { l.close(); } catch (e) {} this.links.delete(nid); continue; }
        l.send({ t: 'nodePing', ts: Date.now() });
      }
      this._scheduleMeshEnsure();
      const ml = this.masterId ? this.links.get(this.masterId) : null;
      if (!ml || ml.closed) {
        // 主服链路断了：若超时仍未连回，先保持重连；超过 30s 则重置回未入群状态重新入群
        if (this._missSince[this.masterId] && Date.now() - this._missSince[this.masterId] > 30000) {
          this._resetAdmission('与主服务器的连接中断超过 30 秒，重新申请入群');
          this.nextRetryAt = Date.now() + 1000;
        }
      }
    } else if (!this.joiningNow && Date.now() >= (this.nextRetryAt || 0)) {
      this._startJoin();
    }
    this._prune();
    this._refreshState();
  }

  _prune() {
    const now = Date.now();
    for (const [k, exp] of this.tombstones) if (exp < now) this.tombstones.delete(k);
    for (const [n, e] of [...this.pendingCand]) {
      if (!e.w && !e.timer) this.pendingCand.delete(n);
    }
  }

  _closeAll() {
    for (const [, l] of [...this.links]) { try { l.close(); } catch (e) {} }
    this.links.clear();
    for (const cl of [...this.candLinks]) { try { cl.close(); } catch (e) {} }
    this.candLinks.clear();
    if (this.joinSession) {
      const s = this.joinSession; s.done = true; this.joinSession = null;
      for (const [, info] of s.candLinks) { if (info.w) { try { info.w.close(); } catch (e) {} } }
      try { s.w.close(); } catch (e) {}
    }
    for (const [, p] of this.pendingCand) if (p.timer) clearTimeout(p.timer);
    this.pendingCand.clear();
    this.joiningNow = false;
  }

  // 主服退出/集群关闭：通知子服并断开；子服退出：通知主服并断开
  leaveCluster() {
    try {
      if (this.isMaster()) {
        this.broadcastMesh({ t: 'childPause', reason: '主服务器已关闭集群协同' });
        setTimeout(() => { for (const [, l] of [...this.links]) { try { l.close(); } catch (e) {} } }, 200);
      } else if (this.admitted && this.masterId) {
        this.sendToNode(this.masterId, { t: 'childLeave', paused: false, reason: '子服务器主动退出集群' });
      }
    } catch (e) {}
    if (this.admission && !this.admission.decided) this._failAdmission(this.admission, '集群关闭，入群检测中止');
    this._closeAll();
    this.members.clear();
    this.childReports.clear();
    this.admitted = this.isMaster();
    this.masterId = '';
    if (this.selfId()) this.members.set(this.selfId(), this.selfDescriptor());
    if (this.isMaster()) { this.admitted = true; this.clusterState = 'master'; }
    else this.clusterState = this.isEnabled() ? (this.paused ? 'paused' : 'solo') : 'disabled';
  }

  reconfigure() {
    this._closeAll();
    if (this.admission && !this.admission.decided) { this.admission.decided = true; if (this.admission.timer) clearTimeout(this.admission.timer); this.admission = null; }
    this.members.clear();
    this.childReports.clear();
    this.pendingOut.clear();
    this.paused = false; this.pauseReason = '';
    this.admitted = false; this.masterId = '';
    this.joiningNow = false; this.joinSession = null;
    this.nextRetryAt = 0; this.nextDialAt = 0; this.nextRetryAt = 0;
    this.lastRejectReason = ''; this.lastRejectBy = '';
    this.tombstones.clear(); this.blockedNodes.clear();
    this.candLinks.clear(); this.pendingCand.clear(); this.links.clear();
    if (this.isEnabled() && this.selfId()) {
      this.members.set(this.selfId(), this.selfDescriptor());
      if (this.isMaster()) { this.admitted = true; this.clusterState = 'master'; }
    }
    this._refreshState();
    this._reconcile();
    this._scheduleMeshEnsure();
  }

  _refreshState() {
    const role = this.role();
    if (role === 'none' || !this.selfId()) { this.clusterState = 'disabled'; return; }
    if (role === 'master') { this.clusterState = 'master'; return; }
    if (this.paused) { this.clusterState = 'paused'; return; }
    if (this.admitted) { this.clusterState = 'joined'; return; }
    if (this.joiningNow) { this.clusterState = 'joining'; return; }
    if (!this.masterUrlBase()) { this.clusterState = 'unconfigured'; return; }
    if (this.clusterState !== 'rejected') this.clusterState = 'connecting';
  }

  status() {
    const role = this.role();
    const members = [...this.members.values()].map((m) => {
      const l = this.links.get(m.nodeId);
      return {
        nodeId: m.nodeId, name: m.name, url: m.url, role: m.role || 'child',
        self: m.nodeId === this.selfId(),
        connected: m.nodeId === this.selfId() ? true : !!(l && !l.closed),
        offline: !!m.offline, offlineSince: m.offlineSince || 0, version: m.version || '',
        rtt: l && l.rtt != null ? l.rtt : null,
        stats: m.stats || null,
        lastProbe: this.probeResults[m.nodeId] || null,
        blocked: this.blockedNodes.has(m.nodeId),
        blockReason: (this.blockedNodes.get(m.nodeId) || {}).reason || '',
      };
    });
    // 主服额外列出被移出（封禁）的子服
    if (this.isMaster()) {
      for (const [nid, b] of this.blockedNodes) {
        if (!this.members.has(nid)) members.push({ nodeId: nid, name: (b && b.name) || nid.slice(0, 8), url: '', role: 'child', self: false, connected: false, rtt: null, stats: null, blocked: true, blockReason: b.reason || '' });
      }
    }
    const childCount = [...this.members.values()].filter((m) => m.nodeId !== this.selfId() && (m.role || 'child') === 'child').length;
    const childrenOnline = [...this.members.values()].filter((m) => m.nodeId !== this.selfId() && (m.role || 'child') === 'child' && this.links.get(m.nodeId) && !this.links.get(m.nodeId).closed).length;
    return {
      enabled: this.isEnabled(), role, state: this.clusterState, nodeId: this.selfId(),
      nodeName: this.selfDescriptor().name, publicUrl: this.selfBaseUrl(),
      masterUrl: this.masterUrlBase(), masterId: this.masterId, admitted: this.admitted,
      childCount, childrenOnline,
      memberCount: this.members.size, linkCount: [...this.links.values()].filter((l) => l && !l.closed).length,
      meshExpectedLinks: Math.max(0, this.members.size - 1),
      paused: this.paused, pauseReason: this.pauseReason,
      joining: this.joiningNow, lastRejectReason: this.lastRejectReason, lastRejectBy: this.lastRejectBy,
      nextRetryAt: this.nextRetryAt || 0,
      minScore: this.cfg().clusterMinScore, staggerSec: this.cfg().clusterUpdateStaggerSec,
      maxRttMs: this.cfg().clusterMaxRttMs, maxLossPct: this.cfg().clusterMaxLossPct,
      retrySec: this.cfg().clusterRetrySec,
      hostSelectStrategy: this.cfg().hostSelectStrategy || 'smart',
      members, joinLog: this.joinLog.slice(0, 16),
      pendingAdmission: !!(this.admission && !this.admission.decided),
      admissionInfo: (this.admission && !this.admission.decided) ? {
        nodeId: this.admission.cand.nodeId, name: this.admission.cand.name, url: this.admission.cand.url,
        startedAt: this.admission.ts, votes: [...this.admission.votes.entries()].map(([id, v]) => ({ nodeId: id, name: v.fromName, ok: v.ok, reason: v.reason, score: v.score })),
        masterVerdict: this.admission.masterVerdict,
      } : null,
      offlineNodes: members.filter((m) => m.offline).map((m) => ({ nodeId: m.nodeId, name: m.name, since: m.offlineSince })),
      blockedList: [...this.blockedNodes.entries()].map(([id, b]) => ({ nodeId: id, name: b.name || id, reason: b.reason || '', ts: b.ts })),
      selfVersion: String(this.ctx.getVersion ? this.ctx.getVersion() : ''),
      versionMismatch: members.filter((m) => m.version && this.ctx.getVersion && m.version !== this.ctx.getVersion()).map((m) => ({ nodeId: m.nodeId, name: m.name, version: m.version })),
    };
  }
}

function normalizeUrlSafe(u) { return normalizeWsBase(u || ''); }

module.exports = { ClusterManager, normalizeWsBase };
