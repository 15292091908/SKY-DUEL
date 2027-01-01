// 苍穹对决 · 多服务器协同（集群）模块 —— 零 npm 依赖
// 用户定案规则：
//   1. 多服务器互相沟通实现跨服联机（黑龙江玩家连黑龙江服、杭州玩家连杭州服，可跨服撮合到同一局）。
//   2. 集群 <3 台两两直连；≥3 台采用 P2P 互联架构（Mesh 全互联：任意两节点直接互连，消息只走两两直连链路，不经中心转发）。
//   3. 配对连接时测双向延迟与丢包：任一方向平均延迟超过 clusterMaxRttMs 或丢包超过 clusterMaxLossPct 拒绝连接。
//   4. 完全图准入：A、B 已成集群时，新节点 C 必须与 A、B 每个现有成员都检测通过才可入群；
//      若 A 过而 B 不过，C 整体被拒绝入群（A 也不会保留与 C 的正式成员关系），C 记录原因并定时重试。

'use strict';

const crypto = require('crypto');
const { connectWs } = require('./wsclient.js');
const { acceptWsUpgrade, httpReject } = require('./wsutil.js');

const PROBE_COUNT = 10;
const PROBE_INTERVAL_MS = 80;

function rnd(n) { return crypto.randomBytes(n || 6).toString('hex'); }

function normalizeWsBase(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  if (!/^[a-z]+:\/\//i.test(s)) s = 'ws://' + s;
  s = s.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://').replace(/\/+$/, '');
  return s.replace(/\/cluster$/, '');
}

// 把服务端 wsutil 连接或客户端 wsclient 连接统一包装成「多订阅者」Link，绝不互相覆盖回调
function wrapLink(raw, isClient) {
  const msgCbs = new Set(), closeCbs = new Set();
  const w = {
    raw, closed: false, helloDone: false, role: '', nodeId: '', peerNodeId: '',
    isInbound: !isClient, candKey: '', nonce: '',
    lastSeen: Date.now(), rtt: null,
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
      return isClient ? raw.send(obj) : raw.send(obj);
    },
    close() { try { raw.close(1000, ''); } catch (e) { try { raw.close(); } catch (e2) {} } w.emitClose(); },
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
    this.ctx = ctx;   // { getConfig, saveConfig, log, getSvcPort }
    this.handlers = new Map();       // 业务消息 type -> handler(d, fromNodeId)
    this.links = new Map();          // 正式成员直连链路 nodeId -> Link
    this.candLinks = new Set();      // 候选/探测/临时 Link 集合
    this.members = new Map();        // 正式成员 nodeId -> { nodeId, name, url }（含自己）
    this.pendingCand = new Map();    // nonce -> { cand, expected, selfVote, ts, committed }
    this.tombstones = new Map();     // nodeId -> expireTs（被拒/被移除冷却墓碑，防 gossip 复活）
    this.pendingOut = new Map();     // nodeId -> [msg] 直连重连补发小队列
    this.probeResults = {};          // nodeId -> { rtt, loss, ok, ts }
    this.joinLog = [];

    this.clusterState = 'disabled';  // disabled | solo | joining | joined | rejected
    this.lastRejectReason = '';
    this.lastRejectBy = '';
    this.nextRetryAt = 0;
    this.joiningNow = false;
    this.admissionBusyNonce = '';

    if (this.selfId()) this.members.set(this.selfId(), this.selfDescriptor());
  }

  cfg() { return this.ctx.getConfig(); }
  selfId() { return String(this.cfg().nodeId || ''); }
  isEnabled() { return !!this.cfg().clusterEnabled && !!this.selfId(); }
  on(type, fn) { this.handlers.set(type, fn); }

  selfDescriptor() {
    const c = this.cfg();
    return {
      nodeId: this.selfId(),
      name: String(c.nodeName || c.serverNote || ('节点-' + this.selfId().slice(0, 4))).slice(0, 40),
      url: this.selfBaseUrl(),
    };
  }

  selfBaseUrl() {
    const c = this.cfg();
    if (c.nodePublicUrl) return normalizeWsBase(c.nodePublicUrl);
    if (c.domain) {
      const pp = c.httpsPort && c.httpsPort !== 443 ? ':' + c.httpsPort : '';
      return 'wss://' + c.domain + pp;
    }
    const pub = process.env.MM_PUBLIC_HOST || '';
    const port = this.ctx.getSvcPort() || c.port || 8788;
    if (pub) return 'ws://' + pub + ':' + port;
    return 'ws://127.0.0.1:' + port;
  }

  clusterUrlOf(base) { return normalizeWsBase(base) + '/cluster'; }

  seedList() {
    const out = [];
    for (const part of String(this.cfg().clusterSeedsText || '').split(/[,;\s]+/)) {
      const p = part.trim();
      if (!p) continue;
      const nb = normalizeWsBase(p);
      if (nb && nb !== normalizeWsBase(this.selfBaseUrl())) out.push(nb);
    }
    return [...new Set(out)];
  }

  logJoin(ok, msg) {
    this.joinLog.unshift({ ts: Date.now(), ok: !!ok, msg: String(msg || '').slice(0, 200) });
    if (this.joinLog.length > 30) this.joinLog.length = 30;
    this.ctx.log('[cluster]', msg);
  }

  // ---------------- 服务端入站升级入口 ----------------
  handleUpgrade(req, socket, head, clientIp) {
    if (!this.isEnabled()) { httpReject(socket, 403, '本服务器未开启集群协同'); return; }
    const c = acceptWsUpgrade(req, socket, head, { ip: clientIp || '' });
    if (!c) return;
    const w = wrapLink(c, false);
    w.onMsg((d) => {
      if (!w.helloDone) {
        if (d.t !== 'helloCluster' || d.clusterKey !== this.cfg().clusterKey || typeof d.nodeId !== 'string' || !d.nodeId) {
          try { w.send({ t: 'err', reason: '集群密钥错误或握手格式无效' }); } catch (e) {}
          w.close();
          return;
        }
        w.helloDone = true;
        w.role = String(d.role || 'member');
        w.peerNodeId = d.nodeId.slice(0, 24);
        w.nodeId = w.peerNodeId;
        w.hello = d;
        this._routeMsg(w, d);
        return;
      }
      this._routeMsg(w, d);
    });
    w.onClose(() => {
      if (w.helloTimer) clearTimeout(w.helloTimer);
      this.candLinks.delete(w);
      if (w.isOfficialLink && this.links.get(w.nodeId) === w) {
        this.links.delete(w.nodeId);
        if (this.isEnabled() && this.members.has(w.nodeId)) this._scheduleMeshEnsure();
      }
    });
    w.helloTimer = setTimeout(() => { if (!w.helloDone) w.close(); }, 6000);
    if (w.helloTimer.unref) w.helloTimer.unref();
  }

  // 外连一个 /cluster（发送 hello 并返回 Link）
  async _dial(baseUrl, role, extra) {
    const raw = await connectWs(this.clusterUrlOf(baseUrl), { timeoutMs: 6000 });
    const w = wrapLink(raw, true);
    w.helloDone = true;
    w.isInbound = false;
    w.role = role;
    w.onMsg((d) => this._routeMsg(w, d));
    w.onClose(() => {
      this.candLinks.delete(w);
      if (w.isOfficialLink && this.links.get(w.nodeId) === w) {
        this.links.delete(w.nodeId);
        if (this.isEnabled() && this.members.has(w.nodeId)) this._scheduleMeshEnsure();
      }
    });
    if (role === 'member') {
      w._roleHandled = true;
      w.nodeId = String((extra && extra.peerNodeId) || '');
      // nodeId 在调用方 _ensureMeshLinks 填充后再 _registerOfficialLink
      w._needReg = true;
    }
    w.send(Object.assign({
      t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(),
      clusterKey: this.cfg().clusterKey, role,
    }, extra || {}));
    return w;
  }

  // ---------------- 消息总路由 ----------------
  _routeMsg(w, d) {
    const t = d.t;
    // 0. 正在进行中的探测处理器优先（仅消费 pPing/pPong/pStat/pDecide）
    if (w._probe && w._probe.handle(d)) return;

    // 1. helloCluster 握手分流（仅处理一次；出站 member 链路在 _dial 时已标记 _roleHandled）
    if (!w._roleHandled) {
      if (t === 'helloCluster') {
        w._roleHandled = true;
        if (this._handleHelloRole(w, d)) return;
        if (w.role === 'candidate') {
          this.candLinks.add(w);
          this._startMemberCandidateProbe(w, w.hello || d);
          return;
        }
        if (w.role === 'seek' || w.role === 'probe') return;
      } else if (w.role === 'probe' || w.role === 'seek') {
        return;
      }
    }
    if (w.role === 'probe') {
      if (t === 'pPing') w.send({ t: 'pPong', probeId: d.probeId, seq: d.seq, ts: d.ts });
      return;
    }
    if (w.role === 'seek') return;

    // 候选入站链路后续消息
    if (w.role === 'candidate') {
      if (t === 'joinAborted') { this._onCandAbortedByCandidate(w, d); return; }
      if (w._probe && w._probe.handle(d)) return;
      return;
    }

    // 2. 内部基础控制帧
    if (t === 'nodePing') { w.send({ t: 'nodePong', ts: d.ts }); return; }
    if (t === 'nodePong') { if (d.ts) w.rtt = Math.max(0, Date.now() - d.ts); return; }
    if (t === 'pingApp') { w.send({ t: 'pongApp', ts: d.ts }); return; }
    if (t === 'pongApp') return;
    if (t === 'commitMember') { this._onCommitMember(d); return; }
    if (t === 'expectCand') { this._onExpectCand(d); return; }
    if (t === 'memberRemoved') { this._onMemberRemoved(d); return; }
    if (t === 'memberAdded') {
      const m = d.member;
      if (m && m.nodeId && m.nodeId !== this.selfId() && !this.tombstones.has(m.nodeId) && w.isOfficialLink) {
        this.members.set(m.nodeId, { nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '' });
        this._refreshState();
        this._scheduleMeshEnsure();
      }
      return;
    }
    if (t === 'seekCommit') { this._handleSeekCommit(w, d); return; }
    if (t === 'syncMembers') { this._mergeSyncMembers(w, d); return; }

    // 3. 正式成员链路业务分发
    if (!w.isOfficialLink || !this.members.has(w.nodeId)) return;
    const fn = this.handlers.get(t);
    if (fn) {
      try { fn(d, w.nodeId); } catch (e) { this.ctx.log('[cluster] 业务异常 ' + t + ': ' + (e && e.message)); }
    }
  }

  _handleHelloRole(w, d) {
    const t = d.t;
    if (t !== 'helloCluster') return false;
    if (w.role === 'candidate') return false;   // 候选链路交给 _routeMsg 的 candidate 分支处理
    if (w.role === 'probe') return true;   // probe 回包由 _routeMsg 顶部 probe 分支统一处理
    if (w.role === 'seek') { this._handleSeek(w, d); return true; }
    if (w.role === 'commit') { w.isCommitLink = true; return true; }
    // role = 'member'
    if (w.nodeId === this.selfId()) { w.close(); return true; }
    if (this.tombstones.has(w.nodeId)) { w.send({ t: 'err', reason: '节点处于冷却/拒绝名单' }); w.close(); return true; }
    if (!this.members.has(w.nodeId)) {
      w.send({ t: 'err', reason: '本节点不在当前集群正式成员名单中（请先通过入群检测）' });
      w.close();
      return true;
    }
    this._registerOfficialLink(w, w.nodeId);
    return true;
  }

  _registerOfficialLink(w, nodeId) {
    const old = this.links.get(nodeId);
    const canon = (this.selfId() < nodeId) ? !w.isInbound : w.isInbound;
    if (old && old !== w && !old.closed) {
      // 同一对节点只保留一条直连：保留 canonical（较小 nodeId 方外连）的那条；都 canonical 时保留旧的
      if ((old._canon && !canon) || (old._canon === canon && old._openTs <= Date.now())) {
        w.close();
        return;
      }
      try { old.close(); } catch (e) {}
    }
    w.nodeId = nodeId;
    w.isOfficialLink = true;
    w._canon = canon;
    w._openTs = Date.now();
    w.rtt = null;
    this.links.set(nodeId, w);
    if (w.isInbound) w.send({ t: 'syncMembers', members: [...this.members.values()] });

    const pend = this.pendingOut.get(nodeId);
    if (pend && pend.length) { this.pendingOut.delete(nodeId); for (const m of pend) w.send(m); }
    this._refreshState();
  }

  _onLinkClosedCleanup() {}

  _replyPong(w, d) {
    const onCandIn = !!(w && w.isInbound && (w.role === "candidate"));
    const extraDelay = Number(process.env.MM_TEST_PING_DELAY_MS || 0) + (onCandIn && process.env.MM_TEST_SLOW_FOR_CAND === "1" ? 260 : 0);
    const dropPct = Number(process.env.MM_TEST_PING_DROP_PCT || 0) + (onCandIn && process.env.MM_TEST_DROP_FOR_CAND === "1" ? 45 : 0);
    if (dropPct > 0 && Math.random() * 100 < dropPct) return;
    const sendIt = () => { try { w.send({ t: "pPong", probeId: d.probeId, seq: d.seq, ts: d.ts }); } catch (e) {} };
    if (extraDelay > 0) setTimeout(sendIt, extraDelay);
    else sendIt();
  }

  // ---------------- 双向延迟与丢包探测（lead/follow 确定性协议） ----------------
  _measure(w, opts) {
    const o = opts || {};
    const probeId = o.probeId || ('pr' + rnd(4));
    const role = o.role || 'lead';
    const maxRtt = Number(o.maxRttMs != null ? o.maxRttMs : this.cfg().clusterMaxRttMs);
    const maxLoss = Number(o.maxLossPct != null ? o.maxLossPct : this.cfg().clusterMaxLossPct);
    const self = this;

    return new Promise((resolve) => {
      const sentTs = new Set(), rtts = [];
      let peerStat = null, done = false, sentCount = 0, lastSentAt = 0, statSent = false, deciding = false;
      const timers = [];
      const startAt = Date.now();

      const localStat = () => {
        const n = rtts.length;
        let rtt = 99999;
        if (n) {
          const sorted = rtts.slice().sort((x, y) => x - y);
          rtt = sorted[Math.floor((n - 1) / 2)];
        }
        return { rtt: Math.round(rtt * 10) / 10, loss: Math.round(((PROBE_COUNT - n) / PROBE_COUNT) * 1000) / 10 };
      };
      const finish = (v) => {
        if (done) return;
        done = true;
        w._probe = null;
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
            rtts.push(Math.max(0, Date.now() - d.ts));
            return true;
          }
          if (d.t === 'pStat') { peerStat = { rtt: Number(d.rtt), loss: Number(d.loss) }; return true; }
          if (d.t === 'pDecide') { finish(d.verdict || { ok: false, rtt: 99999, loss: 100 }); return true; }
          return false;
        },
      };

      let seq = 0;
      timers.push(setInterval(() => {
        if (seq >= PROBE_COUNT || done) return;
        const s = seq++;
        const ts = Date.now();
        sentTs.add(s);
        sentCount = seq;
        lastSentAt = ts;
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
            const ls = localStat(), ps = peerStat || { rtt: 99999, loss: 100 };
            const rtt = Math.round(Math.max(ls.rtt, ps.rtt) * 10) / 10;
            const loss = Math.round(Math.max(ls.loss, ps.loss) * 10) / 10;
            const ok = Number.isFinite(rtt) && rtt <= maxRtt && loss <= maxLoss;
            const v = { ok, rtt, loss, localRtt: ls.rtt, localLoss: ls.loss, peerRtt: ps.rtt, peerLoss: ps.loss };
            try { w.send({ t: 'pDecide', probeId, verdict: v }); } catch (e) {}
            finish(v);
          }));
        }
      }, 40));

      // 兜底超时（15s 内任何极端阻塞也必然出结果）
      timers.push(setTimeout(() => {
        if (done) return;
        const ls = localStat();
        const rtt = role === 'lead' ? Math.round(Math.max(ls.rtt, (peerStat && peerStat.rtt) || ls.rtt)) : ls.rtt;
        const loss = role === 'lead' ? Math.max(ls.loss, (peerStat && peerStat.loss) || ls.loss) : ls.loss;
        const v = { ok: rtt <= maxRtt && loss <= maxLoss, rtt, loss };
        if (role === 'lead') { try { w.send({ t: 'pDecide', probeId, verdict: v }); } catch (e) {} }
        finish(v);
      }, 15000));
    });
  }

  // 后台“测一测”按钮：测当前节点到任意目标服务器的延迟与丢包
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
      const ts = Date.now();
      w.send({ t: 'pPing', probeId: 'mp', seq: seq++, ts });
    }, PROBE_INTERVAL_MS);
    await new Promise((r) => setTimeout(r, 2300));
    clearInterval(iv);
    try { w.close(); } catch (e) {}
    const n = rtts.length;
    const avg = n ? Math.round(rtts.reduce((a, b) => a + b, 0) / n * 10) / 10 : 99999;
    const loss = Math.round(((PROBE_COUNT - n) / PROBE_COUNT) * 1000) / 10;
    return { ok: avg <= this.cfg().clusterMaxRttMs && loss <= this.cfg().clusterMaxLossPct, rtt: avg, loss };
  }

  // ---------------- 成员侧对候选链路的处理与投票 ----------------
  _startMemberCandidateProbe(w, hello) {
    const nonce = String(hello.nonce || '');
    if (!nonce) { w.close(); return; }
    w.nonce = nonce;
    w.candKey = hello.candKey || (nonce + '_' + w.nodeId);
    // 本成员作为 follow 跑探测（同时也在发自己的 pPing，双向测延迟与丢包）
    this._measure(w, { probeId: 'cp_' + nonce.slice(-5), role: 'follow' }).then((verdict) => {
      if (w.closed || w._voted) return;
      w._voted = true;
      const ok = !!verdict.ok;
      let reason = '';
      if (!ok) {
        const rBad = verdict.rtt > this.cfg().clusterMaxRttMs;
        const lBad = verdict.loss > this.cfg().clusterMaxLossPct;
        reason = (rBad ? '平均延迟 ' + verdict.rtt + 'ms 超上限 ' + this.cfg().clusterMaxRttMs + 'ms' : '')
          + (rBad && lBad ? '；' : '')
          + (lBad ? '丢包率 ' + verdict.loss + '% 超上限 ' + this.cfg().clusterMaxLossPct + '%' : '');
        if (!reason) reason = '延迟或丢包未达标';
      }
      // 先落盘自己的投票，再发给候选（保证 C 收到投票后发起 commit 时本机已有 vote 记录）
      let pc = this.pendingCand.get(nonce);
      if (!pc) {
        pc = { cand: { nodeId: w.nodeId, name: (w.hello && w.hello.name) || w.nodeId, url: (w.hello && w.hello.url) || '' }, expected: (hello.expected || []), selfVote: null, ts: Date.now(), committed: false };
        this.pendingCand.set(nonce, pc);
      }
      pc.selfVote = { ok, reason, rtt: verdict.rtt, loss: verdict.loss };
      this.probeResults[w.nodeId] = { rtt: verdict.rtt, loss: verdict.loss, ok, ts: Date.now() };

      w.send({
        t: 'vote', nonce, fromNode: this.selfId(), fromName: this.selfDescriptor().name,
        ok, reason, rtt: verdict.rtt, loss: verdict.loss,
      });
    });
  }

  _onCandAbortedByCandidate(w, d) {
    const nid = w.nodeId || (w.hello && w.hello.nodeId) || '';
    const nonce = String(d.nonce || w.nonce || '');
    this.logJoin(false, '候选节点「' + (nid.slice(0, 8)) + '」入群中途中止：' + (d.reason || '其它成员检测未通过') + '（本节点未将其加入集群）');
    if (nonce) {
      // 本节点不再把该候选提交进集群
      const pc = this.pendingCand.get(nonce);
      if (pc) pc.aborted = true;
    }
    if (nid) this.tombstones.set(nid, Date.now() + 10000);   // 10 秒冷却（到期后自动重试可用）
    w.close();
  }

  _onExpectCand(d) {
    if (!d.nonce || !d.cand || !d.cand.nodeId) return;
    if (!this.pendingCand.has(d.nonce)) {
      this.pendingCand.set(d.nonce, {
        cand: d.cand, expected: d.expected || [], selfVote: null, ts: Date.now(), committed: false, fromSeed: true,
      });
    }
  }

  _handleSeek(w, d) {
    if (d.clusterKey !== this.cfg().clusterKey) { try { w.send({ t: 'seekReply', ok: false, reason: '集群密钥不匹配' }); } catch (e) {} w.close(); return; }
    if (this.admissionBusyNonce) { w.send({ t: 'seekReply', ok: false, reason: '本集群正在处理另一节点入群，请稍后重试' }); w.close(); return; }
    // 若本节点已有 nonce 卡在 60s 内未完成，不重复发新 nonce（直接复用成员列表，生成新 nonce 也行）
    const membersArr = [this.selfDescriptor(), ...[...this.members.values()].filter((m) => m.nodeId !== this.selfId())];
    const nonce = 'jn_' + rnd(6);
    const listIds = membersArr.map((m) => m.nodeId);
    this.pendingCand.set(nonce, {
      cand: { nodeId: d.nodeId, name: String(d.name || '').slice(0, 40), url: String(d.url || '').slice(0, 200) },
      expected: listIds, selfVote: null, ts: Date.now(), committed: false,
    });
    w.send({ t: 'seekReply', ok: true, seedId: this.selfId(), nonce, members: membersArr });
    // 通知其它现有正式成员留意该候选 nonce
    for (const [, l] of this.links) {
      if (listIds.includes(l.nodeId)) l.send({ t: 'expectCand', nonce, cand: this.pendingCand.get(nonce).cand, expected: listIds });
    }
    setTimeout(() => { try { w.close(); } catch (e) {} }, 300);
  }

  _onCommitMember(d) {
    const m = d.member;
    if (!m || !m.nodeId || m.nodeId === this.selfId()) return;
    const pc = this.pendingCand.get(d.nonce || '');
    if (pc) {
      if (pc.aborted) return;
      if (pc.selfVote && !pc.selfVote.ok) {
        this.logJoin(false, '拒绝协调者提交：本节点与「' + (m.name || m.nodeId) + '」链路检测未通过，不纳入正式集群');
        return;
      }
    }
    this.tombstones.delete(m.nodeId);
    this.members.set(m.nodeId, { nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '' });
    this.pendingCand.delete(d.nonce || '');
    // 关闭对应候选链路
    for (const cl of [...this.candLinks]) {
      if (cl.nodeId === m.nodeId || cl.peerNodeId === m.nodeId) { try { cl.close(); } catch (e) {} }
    }
    this._refreshState();
    this._scheduleMeshEnsure();
  }

  _onMemberRemoved(d) {
    const nid = String(d.nodeId || '');
    if (!nid || nid === this.selfId()) return;
    this.tombstones.set(nid, Date.now() + 5 * 60 * 1000);
    this.members.delete(nid);
    const l = this.links.get(nid);
    if (l) { try { l.close(); } catch (e) {} this.links.delete(nid); }
    this._refreshState();
  }

  _mergeSyncMembers(w, d) {
    if (!w.isOfficialLink || !this.members.has(w.nodeId)) return;
    this._pruneTombstones();
    let added = false;
    for (const m of (Array.isArray(d.members) ? d.members : [])) {
      if (!m || !m.nodeId || m.nodeId === this.selfId() || this.tombstones.has(m.nodeId)) continue;
      if (!this.members.has(m.nodeId)) {
        this.members.set(m.nodeId, { nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '' });
        added = true;
      }
    }
    if (added) { this._refreshState(); this._scheduleMeshEnsure(); }
  }

  async _handleSeekCommit(w, d) {
    const nonce = String(d.nonce || '');
    const pc = this.pendingCand.get(nonce);
    const fail = (msg) => {
      try { w.send({ t: 'joinCommitResult', ok: false, reason: msg }); } catch (e) {}
      setTimeout(() => { try { w.close(); } catch (e) {} }, 300);
    };
    if (!pc || pc.committed) return fail('入群会话不存在或已过期，请重新申请加入');
    if (pc.aborted) return fail('入群已被其它成员链路检测否决');
    if (!pc.selfVote) return fail('本节点尚未完成与该候选服务器的链路检测');
    if (!pc.selfVote.ok) return fail('本节点检测未通过：' + pc.selfVote.reason);

    pc.committed = true;
    this.admissionBusyNonce = nonce;
    const candDesc = { nodeId: pc.cand.nodeId || d.nodeId || '', name: pc.cand.name || d.name || '节点', url: pc.cand.url || d.url || '' };
    try {
      // 广播 commitMember 给所有现有成员（各成员会再自查本机投票结果）
      for (const [, l] of this.links) l.send({ t: 'commitMember', nonce, member: candDesc });
      this.tombstones.delete(candDesc.nodeId);
      this.members.set(candDesc.nodeId, candDesc);
      this._refreshState();

      w.send({ t: 'joinCommitResult', ok: true, memberCount: this.members.size });
      setTimeout(() => { try { w.close(); } catch (e) {} }, 400);
      this._scheduleMeshEnsure();
      this.logJoin(true, '节点「' + candDesc.name + '」通过全部现有成员延迟丢包检测，已正式入群（当前 ' + this.members.size + ' 台）');
    } catch (e) {
      fail('入群提交异常：' + (e.message || e));
    } finally {
      this.admissionBusyNonce = '';
      this.pendingCand.delete(nonce);
    }
  }

  // ---------------- 候选节点 C 申请加入 ----------------
  async joinViaSeeds(manual) {
    if (!this.isEnabled()) return { ok: false, msg: '请先开启集群协同开关（cluster-enabled on）' };
    if (this.joiningNow) return { ok: false, msg: '正在申请加入集群中，请稍候' };
    if (this.members.size > 1) {
      this._scheduleMeshEnsure();
      return { ok: true, msg: '本节点已在集群中（成员数 ' + this.members.size + '）' };
    }
    const seeds = this.seedList();
    if (!seeds.length) return { ok: false, msg: '请填写集群种子地址（cluster-seeds，例如 ws://节点A的IP:8788）' };

    this.joiningNow = true;
    this._refreshState();
    const opened = [];
    try {
      let seek = null, lastErr = '';
      for (const s of seeds) {
        try { seek = await this._seekFromSeed(s); if (seek.ok) break; lastErr = seek.reason || '种子拒绝'; }
        catch (e) { lastErr = (e && e.message) || String(e); }
      }
      if (!seek || !seek.ok) throw new Error('无法从种子服务器获取入群许可：' + (lastErr || '连接失败'));

      const nonce = String(seek.nonce || '');
      const members = (seek.members || []).filter((m) => m && m.nodeId && m.nodeId !== this.selfId());
      if (!members.length) throw new Error('种子返回的集群成员列表为空');

      // 与每个现有成员建立直接 WS 候选链路
      for (const m of members) {
        try {
          const raw = await connectWs(this.clusterUrlOf(m.url), { timeoutMs: 6000 });
          const w = wrapLink(raw, true);
          w.role = 'candidateOut'; w.nodeId = m.nodeId; w.mName = m.name || m.nodeId; w.helloDone = true;
          const probeId = 'cp_' + nonce.slice(-5);
          const probeP = this._measure(w, { probeId, role: 'lead' });
          // 挂独立 onMsg 收探测帧与投票（探测期间 _probe.handle 消费 p*，投票由这里收）
          let voteResolve;
          const voteP = new Promise((r) => { voteResolve = r; });
          w.onMsg((d) => {
            if (w._probe && w._probe.handle(d)) return;
            if (d.t === 'vote') { voteResolve({ fromNode: d.fromNode || m.nodeId, fromName: d.fromName || m.name, ok: !!d.ok, reason: d.reason || '', rtt: d.rtt, loss: d.loss }); }
            else if (d.t === 'pPing') { w.send({ t: 'pPong', probeId: d.probeId, seq: d.seq, ts: d.ts }); }
          });
          // 自己发探测 ping（lead 发 ping，follow 发 ping；双向收发由 _measure 的 handle 处理 pPong）
          w.send({
            t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(),
            clusterKey: this.cfg().clusterKey, role: 'candidate', nonce, candKey: nonce + '_' + this.selfId(),
            expected: members.map((x) => x.nodeId),
          });
          opened.push({ m, w, probeP, voteP });
        } catch (e) {
          opened.push({ m, w: null, probeP: Promise.resolve(null), voteP: Promise.resolve({ fromNode: m.nodeId, fromName: m.name || m.nodeId, ok: false, reason: '无法直连节点 ' + (m.name || m.nodeId) + '：' + (e.message || e) }) });
        }
      }

      // 等待所有成员投票（任一失败立即判定整组拒绝）
      const results = await Promise.all(opened.map(async (o) => {
        const vote = await Promise.race([o.voteP, new Promise((r) => setTimeout(() => r({ fromNode: o.m.nodeId, fromName: o.m.name || o.m.nodeId, ok: false, reason: '成员投票超时' }), 6500))]);
        const pv = await Promise.race([o.probeP, Promise.resolve(null)]);
        if (!vote.ok) return vote;
        if (pv && !pv.ok) return { fromNode: o.m.nodeId, fromName: o.m.name || o.m.nodeId, ok: false, reason: '本端侧链路检测未通过（延迟 ' + pv.rtt + 'ms / 丢包 ' + pv.loss + '%）' };
        return vote;
      }));

      const badList = results.filter((r) => !r.ok);
      if (badList.length) {
        const bad = badList[0];
        // 通知所有候选成员（包括已通过检测的 A）整组中止 → A 也绝不把 C 加入集群
        for (const o of opened) {
          if (o.w && !o.w.closed) { try { o.w.send({ t: 'joinAborted', nonce, reason: bad.reason }); } catch (e) {} }
        }
        await new Promise((r) => setTimeout(r, 200));
        for (const o of opened) { if (o.w) try { o.w.close(); } catch (e) {} }
        const why = '被节点「' + (bad.fromName || bad.fromNode) + '」拒绝入群：' + (bad.reason || '延迟或丢包过大');
        this.lastRejectReason = why;
        this.lastRejectBy = bad.fromNode || '';
        this.nextRetryAt = Date.now() + (this.cfg().clusterRetrySec || 30) * 1000;
        this.logJoin(false, why + '（其余已通过测试的成员也已同步撤销与 C 的候选关系）');
        return { ok: false, msg: why, rejected: true };
      }

      // 全部通过 → 向种子协调者提交正式入群
      const seedUrlForCommit = seek.seedUrl || (seek.members.find((x) => x.nodeId === seek.seedId) || {}).url || seeds[0];
      await this._commitJoin(seedUrlForCommit, nonce);

      this.members.clear();
      for (const m of (seek.members || [])) if (m && m.nodeId) this.members.set(m.nodeId, { nodeId: m.nodeId, name: m.name || m.nodeId, url: m.url || '' });
      this.members.set(this.selfId(), this.selfDescriptor());
      this.lastRejectReason = '';
      this.lastRejectBy = '';
      this.tombstones.clear();
      for (const o of opened) { if (o.w) try { o.w.close(); } catch (e) {} }

      this._refreshState();
      this._scheduleMeshEnsure();
      await new Promise((r) => setTimeout(r, 900));
      this.logJoin(true, '成功加入集群！当前共 ' + this.members.size + ' 台服务器（Mesh 两两直连）');
      return { ok: true, msg: '已加入集群（' + this.members.size + ' 台节点 P2P Mesh 互联）', members: this.members.size };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      this.lastRejectReason = msg;
      this.nextRetryAt = Date.now() + (this.cfg().clusterRetrySec || 30) * 1000;
      this.logJoin(false, '入群未成功：' + msg);
      for (const o of opened) { if (o.w) try { o.w.close(); } catch (e2) {} }
      return { ok: false, msg, rejected: true };
    } finally {
      this.joiningNow = false;
      this._refreshState();
    }
  }

  _seekFromSeed(seedBase) {
    return new Promise((resolve) => {
      let c;
      connectWs(this.clusterUrlOf(seedBase), { timeoutMs: 6000 }).then((cc) => {
        c = cc;
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; try { c.close(); } catch (e) {} resolve({ ok: false, reason: '种子响应超时' }); } }, 6500);
        c.onMessage((txt) => {
          let d; try { d = JSON.parse(txt); } catch (e) { return; }
          if (done) return;
          if (d.t === 'seekReply') { done = true; clearTimeout(timer); try { c.close(); } catch (e) {} d.seedUrl = seedBase; resolve(d); }
          else if (d.t === 'err') { done = true; clearTimeout(timer); try { c.close(); } catch (e) {} resolve({ ok: false, reason: d.reason || '种子拒绝' }); }
        });
        c.onClose(() => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, reason: '种子提前断开连接' }); } });
        c.send({ t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(), clusterKey: this.cfg().clusterKey, role: 'seek' });
      }).catch((e) => resolve({ ok: false, reason: (e && e.message) || String(e) }));
    });
  }

  _commitJoin(seedBase, nonce) {
    return new Promise(async (resolve, reject) => {
      let raw;
      try { raw = await connectWs(this.clusterUrlOf(seedBase), { timeoutMs: 6000 }); }
      catch (e) { reject(new Error('入群提交通道连接失败：' + (e.message || e))); return; }
      const timer = setTimeout(() => { try { raw.close(); } catch (e) {} reject(new Error('入群提交超时')); }, 9000);
      raw.onMessage((txt) => {
        let d; try { d = JSON.parse(txt); } catch (e) { return; }
        if (d.t === 'joinCommitResult') {
          clearTimeout(timer);
          try { raw.close(); } catch (e) {}
          if (d.ok) resolve(d); else reject(new Error(d.reason || '协调者拒绝入群提交'));
        } else if (d.t === 'err') {
          clearTimeout(timer);
          try { raw.close(); } catch (e) {}
          reject(new Error(d.reason || '协调者拒绝连接'));
        }
      });
      raw.onClose(() => { clearTimeout(timer); });
      raw.send({ t: 'helloCluster', nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl(), clusterKey: this.cfg().clusterKey, role: 'commit' });
      setTimeout(() => {
        try { raw.send(JSON.stringify({ t: 'seekCommit', nonce, nodeId: this.selfId(), name: this.selfDescriptor().name, url: this.selfBaseUrl() })); } catch (e) {}
      }, 200);
    });
  }

  // ---------------- Mesh 链路维护与消息收发 ----------------
  _scheduleMeshEnsure() {
    if (this._meshEnsureTimer) return;
    this._meshEnsureTimer = setTimeout(() => {
      this._meshEnsureTimer = null;
      this._ensureMeshLinks().catch(() => {});
    }, 400);
    if (this._meshEnsureTimer.unref) this._meshEnsureTimer.unref();
  }

  async _ensureMeshLinks() {
    if (!this.isEnabled()) return;
    this._pruneTombstones();
    if (!this.members.has(this.selfId())) this.members.set(this.selfId(), this.selfDescriptor());
    for (const [nid, l] of this.links) {
      if (!this.members.has(nid) || nid === this.selfId()) { try { l.close(); } catch (e) {} this.links.delete(nid); }
    }
    for (const [nid, m] of this.members) {
      if (nid === this.selfId() || !m.url) continue;
      const ex = this.links.get(nid);
      if (ex && !ex.closed) continue;
      // canonical：nodeId 较小方主动外连；若 12s 未建成，双方都可尝试直连
      const smaller = this.selfId() < nid;
      if (!smaller && this._missSince && this._missSince[nid] && Date.now() - this._missSince[nid] < 12000) continue;
      try {
        const w = await this._dial(m.url, 'member');
        w.nodeId = nid;
        w.onClose(() => {
          if (this.links.get(nid) === w) this.links.delete(nid);
        });
        this._registerOfficialLink(w, nid);
        if (this._missSince) delete this._missSince[nid];
      } catch (e) {
        if (!this._missSince) this._missSince = {};
        if (!this._missSince[nid]) this._missSince[nid] = Date.now();
      }
    }
    this._refreshState();
  }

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
    for (const [nid] of this.links) {
      if (nid !== exceptNodeId && nid !== this.selfId()) this.sendToNode(nid, obj);
    }
  }

  leaveCluster() {
    this.broadcastMesh({ t: 'memberRemoved', nodeId: this.selfId() });
    for (const [, l] of this.links) { try { l.close(); } catch (e) {} }
    this.links.clear();
    for (const l of [...this.candLinks]) { try { l.close(); } catch (e) {} }
    this.candLinks.clear();
    this.members.clear();
    if (this.selfId()) this.members.set(this.selfId(), this.selfDescriptor());
    this.clusterState = this.isEnabled() ? 'solo' : 'disabled';
  }

  kickMember(nodeId) {
    if (!nodeId || nodeId === this.selfId()) throw new Error('不能移除本节点自己');
    this.broadcastMesh({ t: 'memberRemoved', nodeId });
    this.members.delete(nodeId);
    this.tombstones.set(nodeId, Date.now() + 10 * 60 * 1000);
    const l = this.links.get(nodeId);
    if (l) { try { l.close(); } catch (e) {} this.links.delete(nodeId); }
    this._refreshState();
    return { ok: true };
  }

  _pruneTombstones() {
    const now = Date.now();
    for (const [k, exp] of this.tombstones) if (exp < now) this.tombstones.delete(k);
    for (const [n, pc] of this.pendingCand) if (now - pc.ts > 60000) this.pendingCand.delete(n);
  }

  _refreshState() {
    if (!this.isEnabled()) { this.clusterState = 'disabled'; return; }
    if (this.joiningNow) { this.clusterState = 'joining'; return; }
    if (this.members.size > 1) this.clusterState = 'joined';
    else if (this.clusterState !== 'rejected') this.clusterState = 'solo';
  }

  start() {
    // commit 角色链路的 seekCommit 走 handleRawControl 兼容：在 _routeMsg 前插一层（通过 wrap 时统一已走 _routeMsg）
    this._refreshState();
    if (this.isEnabled()) this._scheduleMeshEnsure();

    this._timer = setInterval(() => {
      try {
        this._pruneTombstones();
        if (!this.isEnabled()) { if (this.clusterState !== 'disabled') { this.leaveCluster(); this.clusterState = 'disabled'; } return; }
        this._refreshState();
        for (const [nid, l] of this.links) {
          if (l.closed) { this.links.delete(nid); continue; }
          if (Date.now() - l.lastSeen > 45000) { try { l.close(); } catch (e) {} this.links.delete(nid); continue; }
          l.send({ t: 'nodePing', ts: Date.now() });
        }
        const mem = [...this.members.values()];
        for (const [, l] of this.links) l.send({ t: 'syncMembers', members: mem });

        // 未入群且有种子：自动尝试加入（squad 周期任务）
        if (this.seedList().length && !this.joiningNow && this.members.size <= 1 && Date.now() >= (this.nextRetryAt || 0)) {
          this.joinViaSeeds(false).catch(() => {});
        }
        if (this.members.size > 1) this._scheduleMeshEnsure();
      } catch (e) {}
    }, 4000);
    if (this._timer.unref) this._timer.unref();
  }

  status() {
    const members = [...this.members.values()].map((m) => {
      const l = this.links.get(m.nodeId);
      return {
        nodeId: m.nodeId, name: m.name, url: m.url,
        self: m.nodeId === this.selfId(),
        connected: m.nodeId === this.selfId() ? true : !!(l && !l.closed),
        rtt: l && l.rtt != null ? l.rtt : null,
        lastProbe: this.probeResults[m.nodeId] || null,
      };
    });
    return {
      enabled: this.isEnabled(), state: this.clusterState, nodeId: this.selfId(),
      nodeName: this.selfDescriptor().name, publicUrl: this.selfBaseUrl(),
      memberCount: this.members.size, linkCount: this.links.size, meshExpectedLinks: Math.max(0, this.members.size - 1),
      joining: this.joiningNow, lastRejectReason: this.lastRejectReason, nextRetryAt: this.nextRetryAt || 0,
      maxRttMs: this.cfg().clusterMaxRttMs, maxLossPct: this.cfg().clusterMaxLossPct,
      members, joinLog: this.joinLog.slice(0, 12),
      clusterKey: this.cfg().clusterKey || '',
    };
  }
}

module.exports = { ClusterManager, normalizeWsBase };
