// js/mm.js — 匹配模式（v4.0.0）：连接玩家自部署的 WS 匹配服务器，撮合完成后纯 P2P 直连并断开匹配服
//
// 流程：
//   ① 输入服务器链接 →「检测连接」（HTTP GET /healthz，4s 超时）通过后才解锁玩法/人数/对局模式；
//   ② 点「开始匹配」→ WS 连 /match（hello 握手带 proto）→ 发送 queue(gm,size,mt,name)；
//   ③ 服务器凑满 N 人随机指定房主 → matched：死斗由房主在此面板填击杀目标并确认 → 全员收 start；
//      歼灭收 matched 后服务器直接发 start。
//   ④ start：本地切到对应玩法模式包、按房主规则初始化 STATE（之后 team 报文自动把 mt/kt 带给全员），
//      星型建连（房主并发为每个成员 createOffer，经服务器 sdp 转发；加入方收 offer 回 answer），
//      复用 wireNet 的 hello / team / hostPingCheck / startMapLobby，零改动房主权威代码。
//   ⑤ 房主确认全员 hello 完成且延迟达标进入选图大厅（STATE.mapFinalized）→ 发 done 给服务器 →
//      服务器广播 done，全员关闭匹配服 WS（之后掉线、重赛全部交给房主，与匹配服无关）。
//
// 兜底：
//   · 成组后有人 25s 未连上（或 35s 服务端超时）、被延迟踢出、P2P 断开、WS 断线 → 整组回队列并优先重聚
//     （preferToken 只在下一轮优先聚团一次，成组后服务端即消费）。
//   · 每日 23:55~00:00 维护停新接入 / 更新重启断 WS：匹配阶段每 5s 自动重连并重新排队，直到恢复或玩家取消。
//   · 守卫定时器（300ms）只在匹配阶段激活：抵消 netev.js 里迟到 2s/2.6s 的 backToMenu 回调把面板弹走。
import {
  STATE, roster, nets, gamemode, mode, iAmHost, myPeerId, myName, netSize,
  mapLobbyTimerId, pickTimer, myTeam,
  setMode, setIAmHost, setMyTeam, setMySlot, setNetSize, setRoster, setMyName, setHostPeerId,
  setMapLobbyTimerId, setPickTimer, setGamemode, setPickPhase, setMyPickSide, setPickDealPending, setLobbyPickedMap,
} from './state.js?v=1630';
import { GAME_VERSION, DM_KILL_TARGET, DM_KILL_TARGET_MIN, DM_KILL_TARGET_MAX } from './config.js?v=1630';
import { loadMode, modeField } from './mode.js?v=1630';
import { $ } from './hud.js?v=1630';
import { audio } from './core.js?v=1630';
import { hideAllPanels, showMenuBox, showMpSub } from './lobby.js?v=1630';
import { resetState } from './match.js?v=1630';
import { Net, WsNet, cleanName } from './net.js?v=1630';
import { wireNet, resetNetState } from './netev.js?v=1630';
import { resetSdpState } from './sdp.js?v=1630';
import { backToMenu } from './reset.js?v=1630';
import { onNetTeardown } from './netclose.js?v=1630';

const PROTO = 1;
const HTTP_PROBE_MS = 4000;
const PING_INTERVAL_MS = 10000;
const RECONNECT_MS = 5000;
const PEER_CONNECT_LIMIT_MS = 25000;   // 个体 / 小组连接超时（服务端另有 35s 兜底）

const M = {
  urlRaw: '', httpBase: '', wsUrl: '', serverOk: false, serverInfo: null,
  // 主服务器地址（玩家只填这一个）：httpBase/wsBase 指向主服；最终撮合连接的是测速选出的最优节点
  masterRaw: '', masterHttpBase: '', masterWsBase: '', srvList: [], selResults: [], candList: [], candIdx: 0, candTries: 0, connectingNode: false,
  selected: { nodeId: '', name: '', role: '', mode: '', base: '', epMode: '' },
  selSeq: 0, epoch: 0, attempt: 0, maxAttempts: 0, failoverSec: 9, prevHost: '', party: '',
  hostedActive: false, recoveringHostLoss: false, favs: [],
  diag: { events: [], failovers: 0, reason: '', show: false },
  ws: null, wsOpen: false, wantQueue: false, manualClose: false,
  phase: 'off',          // off 未参与 | panel 面板空闲 | queue 排队中 | rules 已成组等房主规则 | connecting 建 P2P 中 | reconnect 维护或断线自动重试中
  sel: { gm: 'dogfight', size: 2, mt: 'elim' },
  lastKt: DM_KILL_TARGET, peerLimitMs: 25000,
  name: '', prefer: '',
  groupId: '', you: '', hostId: '', members: [], startGm: '', startMt: 'elim', startKt: DM_KILL_TARGET,
  pendingHostConns: {},   // memberId -> Net（房主：open 后 wireNet 自动登记到 nets）
  joinerNet: null, joinerAnswered: false, foeSeq: 1,
  startSeq: 0,            // 每次开新连接组 / 取消 / 回队列递增，使在途 async 结果作废
  queuedAt: 0, startAt: 0, queueCount: 0, queueNeed: 2,
  statusText: '',
  rulesSubmitted: false,
  serverMode: 'match',   // 当前连接的服务器类型：match 纯匹配服 | host 托管一体服
  limitInfo: null,        // 限流排队信息 { pos, total }
  dedicatedNet: null,     // 托管模式到服务器房主的 WsNet
  timers: { monitor: null, ping: null, retry: null, connect: null },
};

function pushDiag(ev) {
  const t = Math.floor((performance.now() / 1000) * 10) / 10;
  M.diag.events.push(t + 's ' + ev);
  if (M.diag.events.length > 30) M.diag.events.shift();
  renderDiag();
}
function renderDiag(showNow) {
  const btn = $('mmDiagBtn'), box = $('mmDiagBox');
  if (!btn || !box) return;
  if (M.diag.events.length || M.diag.failovers) btn.classList.remove('hidden');
  if (showNow != null) M.diag.show = !!showNow;
  if (!M.diag.show) { box.classList.add('hidden'); return; }
  const failTxt = M.diag.failovers ? ('已自动更换房主 ' + M.diag.failovers + ' 次；') : '';
  const advice = M.diag.failovers ? '\n建议：若反复连不上房主，说明 P2P 直连受阻，可让服主开启「托管一体模式」由服务器担任房主。' : '';
  box.textContent = '连接诊断：' + failTxt + (M.diag.reason ? ('最近原因：' + M.diag.reason + '；') : '') + '\n' + M.diag.events.slice(-12).join('\n') + advice;
  box.classList.remove('hidden');
}

function activeMatchPhase() {
  return M.phase === 'queue' || M.phase === 'rules' || M.phase === 'connecting' || M.phase === 'reconnect';
}

function clampKt(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return DM_KILL_TARGET;
  return Math.max(DM_KILL_TARGET_MIN, Math.min(DM_KILL_TARGET_MAX, n));
}

function setStatus(text) {
  M.statusText = text || '';
  const el = $('mmStatus');
  if (el) el.textContent = M.statusText;
}

function renderProbeStatus(text, ok) {
  const el = $('mmProbeStatus');
  if (!el) return;
  el.textContent = text;
  el.style.color = ok === true ? '#15803d' : (ok === false ? '#b91c1c' : '');
}

function updateConfigLock() {
  const area = $('mmConfigArea');
  if (area) area.classList.toggle('mmLocked', !M.serverOk);
}

function updateButtons() {
  const busy = activeMatchPhase();
  const start = $('mmStartBtn'), cancel = $('mmCancelBtn');
  if (start) start.classList.toggle('hidden', busy);
  if (cancel) cancel.classList.toggle('hidden', !busy);
  const url = $('mmUrl'), pb = $('mmProbeBtn'), nm = $('mmName');
  if (url) url.disabled = busy;
  if (pb) pb.disabled = busy;
  if (nm) nm.disabled = busy;
  for (const id of ['mmSizeChoice', 'mmMtChoice']) {
    const box = $(id);
    if (box) box.style.pointerEvents = busy ? 'none' : '';
  }
  for (const id of ['mmParty', 'mmInviteBtn', 'mmFavBtn']) { const el = $(id); if (el) el.disabled = busy; }
}

// ---------------- URL 归一化 ----------------
function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('请填写主服务器链接或域名');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch (e) { throw new Error('链接格式无效，请检查是否多打了字符'); }
  const p = u.protocol.toLowerCase();
  if (p !== 'http:' && p !== 'https:' && p !== 'ws:' && p !== 'wss:') throw new Error('只支持 http(s):// 或 ws(s):// 开头的地址');
  const secure = (p === 'https:' || p === 'wss:');
  if (location.protocol === 'https:' && !secure && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(u.hostname)) {
    throw new Error('当前是 https 网页，浏览器会拦截 ws/http 明文地址，请使用 https:// 或域名地址');
  }
  const wsBase = (secure ? 'wss://' : 'ws://') + u.host;
  return { httpBase: (secure ? 'https://' : 'http://') + u.host, wsBase, wsUrl: wsBase + '/match' };
}

// ---------------- 当前玩法同步（直接取大厅已选玩法，不让玩家重复选）与人数/规则记忆 ----------------
function syncCurGmUI() {
  if (!activeMatchPhase()) M.sel.gm = gamemode || M.sel.gm;
}

function paintSizeAndMt() {
  document.querySelectorAll('#mmSizeChoice .sizeCard').forEach((x) => x.classList.toggle('sel', (+x.dataset.size) === M.sel.size));
  document.querySelectorAll('#mmMtChoice .sizeCard').forEach((x) => x.classList.toggle('sel', (x.dataset.mt || 'elim') === M.sel.mt));
}

function bindChoices() {
  for (const id of ['mmSizeChoice', 'mmMtChoice']) {
    const box = $(id);
    if (!box) continue;
    box.querySelectorAll('.sizeCard').forEach((c) => {
      c.onclick = () => {
        if (activeMatchPhase()) return;
        audio.resume();
        box.querySelectorAll('.sizeCard').forEach((x) => x.classList.remove('sel'));
        c.classList.add('sel');
        if (id === 'mmSizeChoice') { M.sel.size = (+c.dataset.size) || 2; try { localStorage.setItem('sd_mm_size', String(M.sel.size)); } catch (e) {} }
        else { M.sel.mt = c.dataset.mt === 'dm' ? 'dm' : 'elim'; try { localStorage.setItem('sd_mm_mt', M.sel.mt); } catch (e) {} }
        updateModeUi();
      };
    });
  }
}

// ---------------- 集群节点测速与服务器选择（加权评分：丢包 60% > 抖动 28% > 延迟 12%） ----------------
function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function pageAllowsWs(base) {
  try {
    const u = new URL(base);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return false;
    if (location.protocol === 'https:' && u.protocol === 'ws:' && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])$/i.test(u.hostname)) return false;
    return true;
  } catch (e) { return false; }
}
function buildServerEndpoints(s) {
  const eps = [];
  const isMasterEntry = !!(s.self || s.role === 'master' || (M.masterNodeId && s.nodeId === M.masterNodeId));
  if (isMasterEntry) {
    if (M.masterWsBase) eps.push({ base: M.masterWsBase, epMode: 'direct' });
    return eps;
  }
  const direct = String(s.url || '').replace(/\/+$/, '');
  if (direct && pageAllowsWs(direct)) eps.push({ base: direct, epMode: 'direct' });
  if (s.role === 'child' && s.nodeId && M.masterWsBase) eps.push({ base: M.masterWsBase + '/edge/' + encodeURIComponent(s.nodeId), epMode: 'edge' });
  return eps;
}
// 统一网络质量评分（0~100%，越接近 100 越好；与服务端 common.js netScoreOf 一致）
// 丢包分×60% + 抖动分×28% + 延迟分×12%；单位扣分：1% 丢包=1.8 分，1ms 抖动=0.42 分，1ms 延迟=0.06 分
function netScore(st) {
  const loss = Math.max(0, Number(st.loss) || 0);
  const jitter = Math.max(0, Number(st.jitter) || 0);
  const rtt = Math.max(0, Number(st.rtt) || 0);
  if (loss >= 100 || rtt >= 90000) return 0;
  const lossS = Math.max(0, 100 - loss * 3);
  const jitterS = Math.max(0, 100 - jitter * 1.5);
  const rttS = Math.max(0, 100 - rtt * 0.5);
  return Math.round((lossS * 0.60 + jitterS * 0.28 + rttS * 0.12) * 10) / 10;
}
function jitterOf(rttList) {
  const a = (rttList || []).filter((x) => Number.isFinite(x) && x >= 0);
  if (a.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < a.length; i++) sum += Math.abs(a[i] - a[i - 1]);
  return Math.round((sum / (a.length - 1)) * 10) / 10;
}
function scoreCompare(a, b) {
  return ((b.score != null ? b.score : netScore(b)) - (a.score != null ? a.score : netScore(a)))
    || ((a.loss >= 100 ? 1 : 0) - (b.loss >= 100 ? 1 : 0))
    || ((a.loss || 0) - (b.loss || 0))
    || ((a.jitter || 0) - (b.jitter || 0))
    || ((a.rtt || 0) - (b.rtt || 0))
    || ((a.order || 0) - (b.order || 0));
}
// 单个节点 /probe 测速：发出 6 个探测包，短截止 420ms 内未回包记为丢包（浏览器 WS 无法读网卡丢包，用超时/重传丢失率作为口径），中位 RTT、相邻 RTT 差均值作抖动，再算综合评分
function probeEndpoint(base) {
  return new Promise((resolve) => {
    const N = 6, INTERVAL = 70, DEADLINE = 420;
    const st = new Array(N).fill('pending'), sentTs = new Array(N).fill(0), rttBySeq = new Array(N).fill(-1), rtts = [];
    let ws = null, sent = 0, done = false;
    const finish = () => {
      if (done) return; done = true; clearTimeout(totalTimer);
      try { if (ws) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; ws.close(); } } catch (e) {}
      let ok = 0; for (const x of st) if (x === 'ok') ok++;
      const loss = Math.round(((N - ok) / N) * 1000) / 10;
      let rtt = 9999;
      if (rtts.length) { const a = rtts.slice().sort((x, y) => x - y); rtt = Math.round(a[Math.floor((a.length - 1) / 2)] * 10) / 10; }
      const jitter = jitterOf(rttBySeq.filter((x) => x >= 0));
      const score = loss >= 100 ? 0 : netScore({ loss, jitter, rtt });
      resolve({ loss, jitter, rtt, score, ok: ok > 0 });
    };
    const totalTimer = setTimeout(finish, 4000);
    const maybe = () => { if (done || sent < N) return; for (const x of st) if (x === 'pending') return; finish(); };
    try { ws = new WebSocket(base + '/probe'); } catch (e) { finish(); return; }
    ws.onopen = () => {
      for (let i = 0; i < N; i++) {
        setTimeout(() => {
          if (done) return;
          sentTs[i] = performance.now(); sent++;
          try { ws.send(JSON.stringify({ t: 'ping', seq: i, ts: Date.now() })); }
          catch (e) { st[i] = 'lost'; maybe(); return; }
          setTimeout(() => { if (!done && st[i] === 'pending') { st[i] = 'lost'; maybe(); } }, DEADLINE);
        }, i * INTERVAL);
      }
    };
    ws.onmessage = (ev) => {
      if (done) return;
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (!d || d.t !== 'pong' || typeof d.seq !== 'number') return;
      const s = d.seq;
      if (s < 0 || s >= N || st[s] !== 'pending') return;
      const r = Math.max(0, performance.now() - sentTs[s]);
      st[s] = 'ok'; rttBySeq[s] = r; rtts.push(r); maybe();
    };
    ws.onerror = () => { if (sent === 0) finish(); };
    ws.onclose = () => { if (!done) { for (let i = 0; i < N; i++) if (st[i] === 'pending') st[i] = 'lost'; finish(); } };
  });
}
function paintServerList(stage) {
  const box = $('mmServerList'); if (!box) return;
  if (!M.srvList || M.srvList.length <= 1) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const res = M.selResults || [];
  const rows = M.srvList.map((s) => {
    const r = res.find((x) => x.server === s) || null;
    const st = s.stats || {};
    const mode = (st.serverMode === 'host') ? '托管' : '纯匹配';
    const load = (st.loadNow != null ? st.loadNow : 0) + '/' + (st.maxLoad != null ? st.maxLoad : '-');
    const isSel = !!(M.selected && s.nodeId && s.nodeId === M.selected.nodeId);
    let metric = '等待测速';
    if (r) {
      if (r.loss >= 100) metric = '不可达';
      else metric = '评分 ' + (r.score != null ? r.score : netScore(r)) + '% · 丢包 ' + (r.loss || 0) + '% · 抖动 ' + (r.jitter != null ? r.jitter : 0) + 'ms · 延迟 ' + (r.rtt >= 9999 ? '-' : r.rtt + 'ms') + (r.epMode === 'edge' ? ' · 主服转发' : ' · 直连');
    }
    return '<div class="mmSrvRow' + (isSel ? ' sel' : '') + '"><span class="mmSrvName">' + (isSel ? '★ ' : '') + escHtml(s.name || s.nodeId) + '</span>'
      + '<span class="mmSrvTag">' + (s.role === 'master' ? '主服' : (s.role === 'child' ? '子服' : '节点')) + ' · ' + mode + '</span>'
      + '<span class="mmSrvStat">' + escHtml(metric) + '</span><span class="mmSrvLoad">载荷 ' + escHtml(load) + '</span></div>';
  }).join('');
  const hint = stage === 'probing' ? '正在测速：按加权评分择优（丢包权重最大、抖动其次、延迟最小）…'
    : (stage === 'done' ? '已按加权评分（越接近 100% 越优先）自动选择节点（★ 为当前选用）' : '集群节点名单（开始匹配时自动测速评分择优）');
  box.innerHTML = '<div class="mmSrvHint">' + hint + '</div>' + rows;
  box.classList.remove('hidden');
}
async function fetchServerList() {
  let srv = [], masterId = '';
  try {
    const r = await fetch(M.masterHttpBase + '/servers', { cache: 'no-store' });
    if (r.ok) {
      const d = await r.json();
      if (d && d.ok && Array.isArray(d.servers) && d.servers.length) { srv = d.servers; masterId = (d.master && d.master.nodeId) || ''; }
    }
  } catch (e) {}
  if (!srv.length) srv = [{ nodeId: M.masterNodeId || 'master', name: '主服务器', role: 'standalone', url: M.masterWsBase, stats: { serverMode: M.serverMode }, self: true, online: true }];
  srv.forEach((s, i) => { s._idx = i; if (!s.nodeId) s.nodeId = 'node' + i; });
  M.srvList = srv;
  if (masterId) M.masterNodeId = masterId;
  return srv;
}
async function measureAndRankServers() {
  const srv = M.srvList && M.srvList.length ? M.srvList : await fetchServerList();
  if (srv.length <= 1) {
    const s = srv[0];
    M.selResults = [{ server: s, base: M.masterWsBase, epMode: 'direct', loss: 0, jitter: 0, rtt: 0, score: 100, order: 0 }];
    paintServerList('idle');
    return [{ server: s, base: M.masterWsBase, epMode: 'direct', loss: 0, jitter: 0, rtt: 0, score: 100, order: 0 }];
  }
  M.selResults = []; paintServerList('probing');
  const jobs = [];
  srv.forEach((s, si) => {
    const eps = buildServerEndpoints(s);
    eps.forEach((ep, ei) => { jobs.push({ s, ep, order: si * 10 + ei }); });
  });
  await Promise.all(jobs.map(async (j) => { const r = await probeEndpoint(j.ep.base); j.loss = r.loss; j.jitter = r.jitter; j.rtt = r.rtt; j.score = r.score; }));
  const bestBySrv = new Map();
  for (const j of jobs) {
    const cur = bestBySrv.get(j.s);
    if (!cur || scoreCompare(j, cur) < 0) {
      bestBySrv.set(j.s, { server: j.s, base: j.ep.base, epMode: j.ep.epMode, loss: j.loss, jitter: j.jitter, rtt: j.rtt, score: j.score, order: j.order });
    }
  }
  const all = [...bestBySrv.values()];
  M.selResults = all.map((x) => Object.assign({}, x));
  all.sort(scoreCompare);   // 综合评分越接近 100% 越优先；同分再比丢包、抖动、延迟、名单顺序
  return all;
}
function closeMatchSocketOnly() {
  clearTimer('retry'); clearTimer('ping');
  const ws = M.ws; M.ws = null; M.wsOpen = false;
  if (ws) { try { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; } catch (e) {} try { ws.close(1000, 'switch-node'); } catch (e) {} }
}
function onSelectExhausted() {
  M.connectingNode = false; clearTimer('connect');
  if (M.phase === 'reconnect') { scheduleReconnect('所有集群节点暂时无法连接，5 秒后自动重试…'); return; }
  M.wantQueue = false; M.phase = 'panel';
  clearTimer('monitor');
  setStatus('无法连接任何匹配服务器：请检查主服务器是否在线，或稍后重试');
  renderDiag(true);
  updateButtons();
}
function onCandidateConnectFail(reason) {
  if (!M.connectingNode) return;
  M.connectingNode = false; clearTimer('connect');
  const ws = M.ws; M.ws = null; M.wsOpen = false;
  if (ws) { try { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; } catch (e) {} try { ws.close(); } catch (e) {} }
  const mySel = M.selSeq;
  M.candTries = (M.candTries || 0) + 1;
  // 同一节点先快速重试一次（共 2 次），仍失败则切到评分排名下一台服务器
  if (M.candTries < 2) {
    pushDiag('节点 ' + (M.selected.name || '') + ' 第 1 次连接失败：' + reason + '，0.8 秒后重试该节点');
    setStatus((M.selected.name || '节点') + ' 连接失败，正在重试（1/2）…');
    M.connectingNode = true;   // 重试间隙保持“正在选服连接”状态，避免巡检误判为掉线
    M.timers.connect = setTimeout(() => {
      if (M.selSeq !== mySel || !M.connectingNode || !M.wantQueue) return;
      clearTimer('connect');
      M.timers.connect = setTimeout(() => { if (M.connectingNode && !M.wsOpen && M.wantQueue) onCandidateConnectFail('连接超时'); }, 4500);
      openMatchSocket();
    }, 800);
    return;
  }
  pushDiag('节点 ' + (M.selected.name || '') + ' 重试 2 次仍失败（' + reason + '），切换下一个节点');
  if (M.candIdx + 1 < M.candList.length) {
    setStatus((M.selected.name || '节点') + ' 暂时不可用，正在切换下一个节点…');
    connectCandidate(M.candIdx + 1, mySel);
  } else onSelectExhausted();
}
function connectCandidate(i, mySel) {
  if (mySel != null && mySel !== M.selSeq) return;
  if (!M.wantQueue || M.phase === 'off' || M.phase === 'panel') return;
  if (i >= M.candList.length) { onSelectExhausted(); return; }
  const c = M.candList[i]; M.candIdx = i; M.candTries = 0;
  M.selected = {
    nodeId: (c.server && c.server.nodeId) || '', name: (c.server && c.server.name) || '匹配服务器',
    role: (c.server && c.server.role) || '', mode: c.serverMode, base: c.base, epMode: c.epMode,
  };
  M.matchBase = c.base; M.wsUrl = c.base + '/match';
  M.serverMode = c.serverMode === 'host' ? 'host' : 'match';
  updateModeUi();
  M.selResults = (M.selResults || []).map((x) => Object.assign({}, x, { chosen: !!(x.server && c.server && x.server.nodeId === c.server.nodeId) }));
  paintServerList('done');
  M.connectingNode = true;
  clearTimer('connect'); clearTimer('retry');
  closeMatchSocketOnly();
  const scoreTxt = c.score != null ? c.score + '%' : netScore(c) + '%';
  pushDiag('选择节点「' + M.selected.name + '」（评分 ' + scoreTxt + ' · ' + (c.epMode === 'edge' ? '主服转发' : '直连') + '，丢包 ' + (c.loss | 0) + '%，抖动 ' + (c.jitter != null ? c.jitter : 0) + 'ms，延迟 ' + (c.rtt >= 9999 ? '-' : c.rtt + 'ms') + '）');
  M.timers.connect = setTimeout(() => { if (M.connectingNode && !M.wsOpen && M.wantQueue) onCandidateConnectFail('连接超时'); }, 4500);
  openMatchSocket();
  setStatus('已选「' + M.selected.name + '」（评分 ' + scoreTxt + ' · 丢包 ' + (c.loss | 0) + '% · 抖动 ' + (c.jitter != null ? c.jitter : 0) + 'ms · 延迟 ' + (c.rtt >= 9999 ? '-' : c.rtt + 'ms') + '）· 正在连接…');
  updateButtons();
}
async function beginServerSelection() {
  const mySel = ++M.selSeq;
  if (!M.masterWsBase) { M.phase = 'panel'; M.wantQueue = false; setStatus('未配置主服务器地址'); updateButtons(); return; }
  M.connectingNode = false; closeMatchSocketOnly();
  if (M.srvList && M.srvList.length > 1) { setStatus('正在测速并按加权评分选择最优服务器…'); paintServerList('probing'); }
  else setStatus('正在连接主服务器…');
  updateButtons();
  let ranked = [];
  try {
    await fetchServerList();
    if (mySel !== M.selSeq || !M.wantQueue || M.phase === 'off' || M.phase === 'panel') return;
    ranked = await measureAndRankServers();
  } catch (e) {
    ranked = [{ server: { nodeId: M.masterNodeId || 'master', name: '主服务器', role: 'standalone' }, base: M.masterWsBase, epMode: 'direct', loss: 0, jitter: 0, rtt: 0, score: 100, order: 0 }];
  }
  if (mySel !== M.selSeq || !M.wantQueue || M.phase === 'off' || M.phase === 'panel') return;
  if (!ranked || !ranked.length) { onSelectExhausted(); return; }
  M.candList = ranked.map((r) => Object.assign({}, r, { serverMode: ((r.server && r.server.stats && r.server.stats.serverMode) || M.serverMode || 'match') }));
  M.candList.sort(scoreCompare);
  if (M.srvList && M.srvList.length > 1) {
    const best = M.candList[0];
    setStatus('测速完成：将连接「' + ((best.server && best.server.name) || '节点') + '」（评分 ' + (best.score != null ? best.score : netScore(best)) + '% · 丢包 ' + (best.loss | 0) + '% · 抖动 ' + (best.jitter != null ? best.jitter : 0) + 'ms · 延迟 ' + (best.rtt >= 9999 ? '-' : best.rtt + 'ms') + '）');
  }
  connectCandidate(0, mySel);
}

// ---------------- 收藏与约战口令 ----------------
function favKey(u) { return String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^wss?:\/\//, '').replace(/\/+$/, ''); }
function paintFavDatalist() {
  const dl = $('mmUrlList');
  if (dl) dl.innerHTML = (M.favs || []).map((u) => '<option value="' + escHtml(u) + '"></option>').join('');
  const b = $('mmFavBtn');
  if (b) { const cur = (($('mmUrl') && $('mmUrl').value) || '').trim(); const has = !!cur && (M.favs || []).some((u) => favKey(u) === favKey(cur)); b.textContent = has ? '★ 已收藏' : '☆ 收藏'; }
}
function loadFavs() {
  try { const a = JSON.parse(localStorage.getItem('sd_mm_favs') || '[]'); M.favs = Array.isArray(a) ? a.filter((x) => typeof x === 'string').slice(0, 12) : []; } catch (e) { M.favs = []; }
  paintFavDatalist();
}
function toggleFav() {
  const el = $('mmUrl'); const cur = el ? el.value.trim() : '';
  if (!cur) { setStatus('请先填写主服务器地址再收藏'); return; }
  const k = favKey(cur); const i = M.favs.findIndex((u) => favKey(u) === k);
  if (i >= 0) { M.favs.splice(i, 1); setStatus('已取消收藏该服务器入口'); }
  else { M.favs.unshift(cur); if (M.favs.length > 12) M.favs.length = 12; setStatus('已收藏该主服务器入口（下次可在输入框下拉选择）'); }
  try { localStorage.setItem('sd_mm_favs', JSON.stringify(M.favs)); } catch (e) {}
  paintFavDatalist();
}
function readPartyInput() {
  const el = $('mmParty');
  let v = String(el ? el.value : (M.party || '')).trim().replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  if (el && el.value !== v) el.value = v;
  return v.length >= 2 ? v : '';
}
function buildInviteLink() {
  if (!M.serverOk || !M.urlRaw) return '';
  const gm = gamemode || M.sel.gm || 'dogfight';
  const u = new URL(location.href);
  u.search = ''; u.hash = '';
  u.searchParams.set('mm', '1');
  u.searchParams.set('srv', M.urlRaw);
  u.searchParams.set('gm', gm);
  u.searchParams.set('size', String(M.sel.size));
  u.searchParams.set('mt', M.sel.mt);
  u.searchParams.set('kt', String(M.lastKt || DM_KILL_TARGET));
  const party = readPartyInput();
  if (party) u.searchParams.set('party', party);
  u.searchParams.set('auto', '1');
  return u.href;
}
async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch (e) {
    try {
      const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch (e2) { return false; }
  }
}

// ---------------- 探测 ----------------
async function probeServer(silent) {
  if (activeMatchPhase()) return false;
  const raw = $('mmUrl') ? $('mmUrl').value : M.urlRaw;
  let norm;
  try { norm = normalizeUrl(raw); } catch (e) {
    M.serverOk = false; updateConfigLock();
    renderProbeStatus('✕ ' + e.message, false);
    return false;
  }
  M.urlRaw = raw.trim(); M.masterRaw = M.urlRaw;
  M.httpBase = norm.httpBase; M.masterHttpBase = norm.httpBase; M.masterWsBase = norm.wsBase; M.wsUrl = norm.wsUrl;
  M.serverOk = false; updateConfigLock();
  renderProbeStatus('正在检测主服务器…', null);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), HTTP_PROBE_MS);
  try {
    const r = await fetch(M.masterHttpBase + '/healthz', { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('服务器返回 HTTP ' + r.status);
    const d = await r.json();
    if (!d || d.ok !== true || d.app !== 'skyduel-match') throw new Error('该地址不是苍穹对决匹配服务器');
    if ((d.proto | 0) !== PROTO) throw new Error('协议版本不一致（服务器 proto=' + d.proto + '），请确认双方游戏版本一致');
    M.serverOk = true; M.serverInfo = d;
    M.serverMode = d.serverMode === 'host' ? 'host' : 'match';
    M.selected = { nodeId: '', name: '', role: '', mode: '', base: '', epMode: '' };
    M.selResults = [];
    await fetchServerList();
    updateConfigLock();
    updateModeUi();
    paintServerList('idle');
    paintFavDatalist();
    const qCount = d.queued != null ? d.queued : 0;
    const n = M.srvList.length;
    const modeTag = M.serverMode === 'host' ? '托管一体服（服务器当房主）' : '纯匹配服（玩家直连）';
    const head = n > 1 ? ('主服务器（集群 ' + n + ' 台 · 自动按加权评分择优）') : (d.clusterRole === 'master' ? '主服务器 · 子服务器均离线' : modeTag);
    renderProbeStatus('✓ ' + head + ' · 在线 ' + (d.online | 0) + ' 人 · 排队 ' + qCount + ' 人' +
      (n <= 1 && M.serverMode === 'match' ? ' · 上限载荷 ' + (d.maxLoad || '') : '') +
      (d.note ? ' · ' + d.note : '') + (d.draining ? ' · 维护中' : ''), true);
    try { localStorage.setItem('sd_mm_url', M.urlRaw); } catch (e) {}
    return true;
  } catch (e) {
    M.serverOk = false; updateConfigLock();
    let msg = '无法连接服务器';
    if (e && e.name === 'AbortError') msg = '检测超时（4 秒无响应）';
    else if (e && e.message && e.message !== 'Failed to fetch') msg = e.message;
    else msg = '无法连接服务器（检查域名解析、80/443 端口是否放行、证书是否生效）';
    renderProbeStatus('✕ ' + msg, false);
    return false;
  } finally { clearTimeout(timer); }
}

// ---------------- WebSocket 连接管理 ----------------
function wsSend(obj) {
  try {
    if (M.ws && M.ws.readyState === 1) { M.ws.send(JSON.stringify(obj)); return true; }
  } catch (e) {}
  return false;
}

function clearTimer(k) { if (M.timers[k]) { clearInterval(M.timers[k]); clearTimeout(M.timers[k]); M.timers[k] = null; } }

function closeMatchSocket() {
  clearTimer('retry'); clearTimer('ping'); clearTimer('connect');
  M.connectingNode = false;
  const ws = M.ws;
  M.ws = null; M.wsOpen = false;
  if (ws) {
    try { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; } catch (e) {}
    try { ws.close(1000, 'match-done'); } catch (e) {}
  }
}

function openMatchSocket() {
  clearTimer('retry');
  if (M.ws && (M.ws.readyState === 0 || M.ws.readyState === 1)) return;
  let ws;
  try { ws = new WebSocket(M.wsUrl); } catch (e) {
    if (M.connectingNode) { onCandidateConnectFail('地址无效'); return; }
    scheduleReconnect();
    return;
  }
  M.ws = ws; M.wsOpen = false;
  const isCurrent = () => M.ws === ws;
  ws.onopen = () => {
    if (!isCurrent()) return;
    try { ws.send(JSON.stringify({ t: 'hello', proto: PROTO, ver: GAME_VERSION })); } catch (e) {}
  };
  ws.onmessage = (ev) => {
    if (!isCurrent()) return;
    let d = null; try { d = JSON.parse(ev.data); } catch (e) { return; }
    if (!d || typeof d !== 'object') return;
    if (d.t === 'welcome') {
      M.wsOpen = true;
      M.connectingNode = false; clearTimer('connect');
      if (d.serverMode) { M.serverMode = d.serverMode === 'host' ? 'host' : 'match'; updateModeUi(); }
      clearTimer('retry');
      pushDiag('已连接「' + (M.selected.name || d.note || '匹配服务器') + '」· 服务端 v' + (d.ver || '?') + ' · ' + (M.serverMode === 'host' ? '托管一体' : '纯匹配'));
      if (!M.timers.ping) {
        M.timers.ping = setInterval(() => wsSend({ t: 'ping', ts: Date.now() }), PING_INTERVAL_MS);
      }
      onSocketResumed(d);
      return;
    }
    onServerMessage(d);
  };
  ws.onclose = (ev) => {
    if (!isCurrent()) return;
    M.ws = null; M.wsOpen = false;
    // 黑白名单拒绝（服务端 close code 4003）：不自动重连，直接展示拒绝原因
    if (ev && (ev.code === 4003 || ev.code === 4001)) {
      M.wantQueue = false; M.phase = 'off'; M.connectingNode = false; clearTimer('connect');
      clearTimer('monitor'); clearTimer('retry');
      const why = (ev.reason && ev.reason !== 'close') ? ev.reason : '不在白名单或已被列入黑名单';
      M.diag.reason = why; pushDiag('服务器拒绝接入：' + why); renderDiag(true);
      setStatus('服务器拒绝接入：' + why);
      updateButtons();
      return;
    }
    if (M.connectingNode) { onCandidateConnectFail('连接失败（code ' + ((ev && ev.code) || 1006) + '）'); return; }
    onSocketUnexpectedClose();
  };
  ws.onerror = () => { /* 浏览器随后会触发 onclose，统一在 onclose 处理 */ };
}

function reconnectMatchSocket() {
  if (!activeMatchPhase()) return;
  if (M.srvList && M.srvList.length > 1) { beginServerSelection(); return; }
  openMatchSocket(null);
}

function scheduleReconnect(reasonText) {
  clearTimer('retry');
  if (!activeMatchPhase()) return;
  M.phase = 'reconnect';
  setStatus(reasonText || '与匹配服务器断开，5 秒后自动重连并重新排队…（可随时取消）');
  updateButtons();
  M.timers.retry = setTimeout(() => {
    if (!activeMatchPhase()) return;
    reconnectMatchSocket();
  }, RECONNECT_MS);
}

// 握手成功（初次或重连）后按当前意图恢复
function onSocketResumed(d) {
  if (M.phase === 'panel' || M.phase === 'off') return;
  if (M.wantQueue) sendQueueNow();
}

function onSocketUnexpectedClose() {
  if (!activeMatchPhase()) return;      // 主动取消 / done 断开不会重连
  // 连接中途 WS 断开：服务器已把组解散（别人会收到 requeue），本端清理半连接后自动重连重排
  if (M.phase === 'rules' || M.phase === 'connecting') {
    cleanupPeerConnectionsSoft();
  }
  scheduleReconnect('与匹配服务器连接中断，正在自动重连并重新排队…');
}

function onServerMessage(d) {
  switch (d.t) {
    case 'pong': break;
    case 'denied':
      M.wantQueue = false; M.phase = 'off';
      clearTimer('monitor');
      M.diag.reason = d.reason || d.msg || '黑白名单限制'; pushDiag('拒绝接入：' + M.diag.reason); renderDiag(true);
      setStatus('服务器拒绝接入：' + M.diag.reason);
      updateButtons();
      break;
    case 'limitQueued': {
      if (!M.wantQueue) break;
      M.phase = 'queue';
      M.queuedAt = M.queuedAt || Date.now();
      M.limitInfo = { pos: d.pos | 0, total: d.total | 0, reason: d.reason || '' };
      const baseTxt = d.reason === 'rooms' ? '托管房间已满，排队等待空房' : '服务器已达最大载荷，限流排队中';
      setStatus(baseTxt + ' · 第 ' + (d.pos | 0) + '/' + (d.total | 0) + ' 位');
      updateButtons();
      break;
    }
    case 'hostStart':
      handleHostStart(d);
      break;
    case 'hostFailed':
      M.wantQueue = false; M.phase = 'panel';
      clearTimer('monitor'); clearTimer('retry');
      if (M.dedicatedNet) { try { M.dedicatedNet.close(); } catch (e) {} M.dedicatedNet = null; }
      setStatus(d.msg || '服务器托管房间启动失败');
      updateButtons();
      break;
    case 'err':
      setStatus(d.msg || '服务器返回错误');
      if (d.code === 'proto') { M.wantQueue = false; resetToIdlePanel(); }
      break;
    case 'maintenance':
      // 23:55 停新接入：保持想排队的意愿，每 5 秒自动重发 queue，直到维护结束
      if (!M.wantQueue) break;
      M.phase = 'reconnect';
      setStatus(d.msg || '服务器维护更新中，恢复后自动为您重新排队…');
      clearTimer('retry');
      M.timers.retry = setTimeout(() => {
        if (!M.wantQueue || M.phase !== 'reconnect') return;
        if (M.wsOpen) sendQueueNow();
        else openMatchSocket(null);
      }, RECONNECT_MS);
      updateButtons();
      break;
    case 'queued':
      if (!M.wantQueue) return;
      M.limitInfo = null;
      M.phase = 'queue';
      M.queuedAt = M.queuedAt || Date.now();
      setStatus('正在排队（' + (M.serverMode === 'host' ? '服务器托管' : '玩家直连') + '）· ' + sizeLabel(M.sel.size) + ' ' + (M.sel.mt === 'dm' ? '死斗' : '歼灭'));
      updateButtons();
      break;
    case 'queueInfo':
      M.queueCount = d.count | 0; M.queueNeed = d.need | 0 || M.sel.size;
      if (M.phase === 'queue') {
        const sec = M.queuedAt ? Math.floor((Date.now() - M.queuedAt) / 1000) : 0;
        setStatus('正在排队 · 已等待 ' + sec + ' 秒 · 当前队列 ' + M.queueCount + '/' + M.queueNeed +
          (M.prefer ? ' · 优先与原成员重聚中' : ''));
      }
      break;
    case 'matched':
      M.diag.reason = ''; pushDiag('已凑齐 ' + (Array.isArray(d.members) ? d.members.length : M.sel.size) + ' 人 · 房主 ' + (d.hostId || '?')); 
      handleMatched(d);
      break;
    case 'start':
      handleStart(d);
      break;
    case 'hostSwitch':
      handleHostSwitch(d);
      break;
    case 'sdp':
      handleSdp(d);
      break;
    case 'requeue':
      handleRequeue(d.reason || '部分玩家未完成连接，整组重新匹配', d.preferToken || '');
      break;
    case 'cancelled':
      break;
    case 'done':
      // 房主确认全员连通并过延迟门槛 → 服务器广播完成 → 全员断开匹配服
      finishMatchAndDisconnect();
      break;
    default: break;
  }
}

function sendQueueNow() {
  let ktVal;
  if (M.serverMode === 'host' && M.sel.mt === 'dm') {
    ktVal = clampKt(($('mmHostKtNum') && $('mmHostKtNum').value) || M.lastKt || DM_KILL_TARGET);
    M.lastKt = ktVal;
    try { localStorage.setItem('sd_dm_kt', String(ktVal)); } catch (e) {}
  }
  const ok = wsSend({
    t: 'queue', gm: M.sel.gm, size: M.sel.size, mt: M.sel.mt, name: M.name, kt: ktVal,
    prefer: M.prefer || undefined, party: M.party || undefined,
  });
  if (ok) {
    // 若服务器处于维护中，它会紧接着回 maintenance 覆盖为维护重试状态；这里先乐观置 queue
    M.phase = 'queue';
    M.queuedAt = M.queuedAt || Date.now();
    setStatus('正在连接匹配队列…');
    updateButtons();
  }
}


function updateModeUi() {
  const row = $('mmHostKtRow');
  if (row) {
    const show = M.serverMode === 'host' && M.sel.mt === 'dm';
    row.classList.toggle('hidden', !show);
    const inp = $('mmHostKtNum');
    if (show && inp && !inp.dataset.touched) inp.value = String(M.lastKt || DM_KILL_TARGET);
    if (inp && !inp.dataset.bound) {
      inp.dataset.bound = '1';
      inp.onchange = () => {
        const v = clampKt(inp.value);
        inp.value = String(v); M.lastKt = v; inp.dataset.touched = '1';
        try { localStorage.setItem('sd_dm_kt', String(v)); } catch (e) {}
      };
    }
  }
  // 托管模式歼灭/死斗仍自选；人数与玩法逻辑不变
}

// 托管一体服：收到服务器分配的托管房间 → 通过 WebSocket 连接服务器房主（不走 WebRTC P2P），
// 连接握手完成后立即断开匹配服 WS，后续选图分队开局对局全部交给服务器房主。
async function handleHostStart(d) {
  if (!M.wantQueue) return;
  if (M.dedicatedNet && !M.dedicatedNet.closed) return;

  M.startGm = String(d.gm || M.sel.gm);
  M.startMt = d.mt === 'dm' ? 'dm' : 'elim';
  M.startKt = clampKt(d.kt || DM_KILL_TARGET);
  M.sel.gm = M.startGm;
  M.sel.size = [2, 6, 10].includes(d.size | 0) ? (d.size | 0) : M.sel.size;
  M.sel.mt = M.startMt;
  if (!M.name) M.name = cleanName($('mmName') && $('mmName').value) || ('玩家' + String(myPeerId).slice(0, 4));

  // 清理上一轮残留（内部会触发 onNetTeardown，但 keepWsOnReset=true 不关匹配服 WS），恢复意愿后取新序号
  resetMatchSessionOnly();
  M.wantQueue = true;
  const mySeq = M.startSeq;
  M.phase = 'connecting';
  M.startAt = Date.now();
  setStatus('已分配托管房间（' + (M.serverMode === 'host' ? '服务器房主' : '服务器') + '），正在连接…');
  updateButtons();

  try {
    if (M.startGm !== gamemode) setGamemode(M.startGm);
    await loadMode(M.startGm);
  } catch (e) {
    if (mySeq === M.startSeq) handleRequeue('模式包加载失败', '');
    return;
  }
  if (mySeq !== M.startSeq || !M.wantQueue) return;

  setMode('net'); setIAmHost(false); setMyTeam(-1); setMySlot(0);
  setNetSize(M.sel.size); setMyName(M.name);
  STATE.matchType = M.startMt; STATE.killTarget = M.startKt;
  STATE.mapFinalized = false;
  roster.length = 0;

  let playUrl = '';
  const base = String(M.matchBase || M.wsUrl || '').replace(/\/match\/?$/, '');
  if (!base) { handleRequeue('服务器地址无效', ''); return; }
  playUrl = base + '/play?room=' + encodeURIComponent(d.roomId || '') + '&key=' + encodeURIComponent(d.key || '');

  M.hostedActive = false;
  const n = new WsNet(playUrl);
  M.dedicatedNet = n;
  wireNet(n, myPeerId);
  const baseOpen = n.onOpen, baseClose = n.onClose;
  n.onOpen = () => {
    try { if (baseOpen) baseOpen(); } catch (e) {}
    if (mySeq !== M.startSeq || M.dedicatedNet !== n) return;
    // 通道已建立且 hello 已发出：匹配阶段结束，断开匹配服 WS；进入托管对局（若房主服失联则自动重排）
    M.hostedActive = true;
    closeMatchSocket();
    clearTimer('ping');
    M.wsOpen = false; M.wantQueue = false;
    setStatus('已连接服务器房主');
  };
  n.onClose = () => {
    try { if (baseClose) baseClose(); } catch (e) {}
    if (M.dedicatedNet === n) M.dedicatedNet = null;
    maybeAutoRequeueAfterHostLoss(n);
  };
  n.connect();
  startMonitor();
}

// 托管模式下房主服务器失联（跨服/边缘 4100，或直连 1006 异常断开）：自动清理对局并回到匹配页重新选服排队
function maybeAutoRequeueAfterHostLoss(n) {
  if (!M.hostedActive || M.recoveringHostLoss) return;
  const code = (n && n.closeCode) || 0;
  const why = (n && n.closeReason) || '';
  const lost = code === 4100 || code === 1006;
  if (!lost) return;
  M.hostedActive = false; M.recoveringHostLoss = true;
  const sel = { gm: M.sel.gm, size: M.sel.size, mt: M.sel.mt };
  const party = M.party || '';
  const lastKt = M.lastKt;
  pushDiag('房主服务器失联（' + (code === 4100 ? (why || 'hostLost') : '连接异常断开 1006') + '），自动重新匹配');
  try { resetMatchSessionOnly(); } catch (e) {}
  M.sel = sel; M.party = party; M.lastKt = lastKt;
  M.startSeq++; M.selSeq++;
  M.wantQueue = true; M.phase = 'queue'; M.queuedAt = Date.now(); M.prefer = '';
  M.startGm = sel.gm;
  reopenMatchPanel();
  if (M.name) setMyName(M.name);
  paintSizeAndMt(); updateModeUi(); updateButtons();
  setStatus('房主服务器异常，已自动为您重新匹配（沿用原玩法与条件）…');
  startMonitor();
  M.recoveringHostLoss = false;
  beginServerSelection().catch(() => {});
}

function sizeLabel(n) { return n >= 10 ? '5v5' : (n >= 6 ? '3v3' : '1v1'); }

function startMatchFlow() {
  if (activeMatchPhase()) return;
  audio.init(); audio.resume();
  const nm = cleanName($('mmName') && $('mmName').value);
  if (!nm) { setStatus('请先填写你的名字'); const el = $('mmName'); if (el) el.focus(); return; }
  M.name = nm;
  try { localStorage.setItem('sd_name', nm); } catch (e) {}
  if (!M.serverOk) { setStatus('请先点击「检测连接」'); return; }

  M.sel.gm = gamemode || M.sel.gm; M.startGm = M.sel.gm; syncCurGmUI();
  M.party = readPartyInput();
  if (M.party) { try { localStorage.setItem('sd_mm_party', M.party); } catch (e) {} }
  M.wantQueue = true; M.queuedAt = Date.now(); M.prefer = '';
  M.queueNeed = M.sel.size; M.queueCount = 1;
  M.phase = 'queue';
  M.rulesSubmitted = false;
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  setStatus('正在测速选择最优服务器…');
  updateButtons();
  startMonitor();
  M.diag.failovers = 0; M.diag.reason = ''; M.diag.show = false; renderDiag(false);
  pushDiag('开始匹配：' + M.sel.gm + ' · ' + sizeLabel(M.sel.size) + ' · ' + (M.sel.mt === 'dm' ? '死斗' : '歼灭') + (M.party ? (' · 约战口令 ' + M.party) : ''));
  beginServerSelection().catch(() => {});
}

// ---------------- 撮合完成 / 规则确认 ----------------
function handleMatched(d) {
  if (!M.wantQueue) return;
  M.groupId = String(d.groupId || '');
  M.you = String(d.you || '');
  M.hostId = String(d.hostId || '');
  M.members = Array.isArray(d.members) ? d.members : [];
  clearTimer('retry');
  const hostMember = M.members.find((m) => m.id === M.hostId);
  const hostName = (hostMember && hostMember.name) || '房主';

  if (d.ktRequired) {
    M.phase = 'rules';
    M.rulesSubmitted = false;
    const box = $('mmRulesBox'); if (box) box.classList.remove('hidden');
    const title = $('mmRulesTitle'); if (title) title.textContent = (M.you === M.hostId) ? '你已被选为房主 · 填写死斗击杀目标' : '死斗 · 击杀目标（由房主填写）';
    const row = $('mmKtInputRow');
    if (M.you === M.hostId) {
      if (row) row.classList.remove('hidden');
      const num = $('mmKtNum'); if (num) { num.value = String(M.lastKt); num.disabled = false; }
      const okBtn = $('mmKtOk'); if (okBtn) { okBtn.disabled = false; okBtn.textContent = '确认并开始连接'; }
      const rtSec = d.rtSec ? (d.rtSec | 0) : 35;
      setStatus('已凑齐 ' + M.members.length + ' 人，你是本局房主：请确认击杀目标（' + rtSec + ' 秒内）');
    } else {
      if (row) row.classList.add('hidden');
      setStatus('已凑齐 ' + M.members.length + ' 人，房主「' + hostName + '」正在确认击杀目标…');
    }
  } else {
    M.phase = 'rules';   // 极短暂过渡：服务器随即下发 start
    $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
    setStatus('已凑齐 ' + M.members.length + ' 人（房主：' + hostName + '），准备建立连接…');
  }
  updateButtons();
}

function confirmHostRules() {
  if (M.phase !== 'rules' || M.you !== M.hostId || M.rulesSubmitted) return;
  audio.resume();
  const num = $('mmKtNum');
  const kt = clampKt(num ? num.value : DM_KILL_TARGET);
  if (num) num.value = String(kt);
  M.rulesSubmitted = true;
  M.startKt = kt; M.lastKt = kt;
  try { localStorage.setItem('sd_dm_kt', String(kt)); } catch (e) {}
  wsSend({ t: 'rules', kt });
  if (num) num.disabled = true;
  const okBtn = $('mmKtOk'); if (okBtn) { okBtn.disabled = true; okBtn.textContent = '已提交，即将开始连接…'; }
  setStatus('已确认击杀目标 ' + kt + '，正在向全员下发规则…');
}

// ---------------- P2P 连接阶段 ----------------
function cleanupPeerConnectionsSoft() {
  M.startSeq++;
  for (const k in M.pendingHostConns) { try { M.pendingHostConns[k].close(); } catch (e) {} delete M.pendingHostConns[k]; }
  if (M.joinerNet) { try { M.joinerNet.close(); } catch (e) {} M.joinerNet = null; }
  if (!STATE.started) {
    for (const id in nets) { try { nets[id].close(); } catch (e) {} delete nets[id]; }
    if (mapLobbyTimerId) { clearTimeout(mapLobbyTimerId); setMapLobbyTimerId(null); }
    if (pickTimer) { clearTimeout(pickTimer); setPickTimer(null); }
    STATE.mapFinalized = false;
  }
}

// 轻量复位（backToMenu 的 keepScene/keepPanels 模式）：
// 断开全部 P2P/半连接、信令与匹配服会话、清定时器与状态，但不重建 3D 场景、不动面板显隐。
let keepWsOnReset = false;   // 整组重排时保留与匹配服的 WS 立即重排；关闭窗口/切面板时为 false 彻底断开 WS
function resetMatchSessionOnly() {
  cleanupPeerConnectionsSoft();
  keepWsOnReset = true;
  try { backToMenu({ silent: true, keepScene: true, keepPanels: true }); }
  finally { keepWsOnReset = false; }
  resetSdpState();
  resetNetState();
}

// 任何外部「关闭联机窗口 / 断开所有连接」都会触发：彻底关闭匹配服 WS、重连定时器与未完成的 P2P 半连接
onNetTeardown(() => {
  M.wantQueue = false;
  M.phase = 'off';
  M.startSeq++;
  M.selSeq++;
  M.connectingNode = false; clearTimer('connect');
  M.hostedActive = false; M.recoveringHostLoss = false;
  for (const k in M.pendingHostConns) { try { M.pendingHostConns[k].close(); } catch (e) {} delete M.pendingHostConns[k]; }
  if (M.joinerNet) { try { M.joinerNet.close(); } catch (e) {} M.joinerNet = null; }
  if (M.dedicatedNet) { try { M.dedicatedNet.close(); } catch (e) {} M.dedicatedNet = null; }
  clearTimer('monitor'); clearTimer('retry'); clearTimer('connect');
  if (!keepWsOnReset) {
    M.manualClose = true;
    clearTimer('ping');
    closeMatchSocket();
  }
});

function armP2PFailureWatch(net, mySeq) {
  const pc = net && net.pc; if (!pc) return;
  let fired = false;
  const bad = (why) => {
    if (fired || mySeq !== M.startSeq || M.phase !== 'connecting' || !M.wantQueue || net.connected) return;
    fired = true;
    pushDiag('P2P 连接异常（' + why + '），上报服务器请求更换房主');
    wsSend({ t: 'p2pFail', epoch: M.epoch, reason: why });
  };
  try {
    pc.addEventListener('iceconnectionstatechange', () => { if (pc.iceConnectionState === 'failed') bad('ICE failed'); });
    pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'failed') bad('connection failed'); });
  } catch (e) {}
  const waitMs = Math.max(3500, (M.failoverSec || 9) * 1000 - 1800);
  setTimeout(() => { if (!net.connected && !net.closed && mySeq === M.startSeq && M.phase === 'connecting') bad('P2P 连接超时'); }, waitMs);
}

function setupP2PAttempt(d, mySeq) {
  resetState();
  setMyName(M.name);
  setMode('net');
  const isHost = (M.you === M.hostId);
  setIAmHost(isHost);
  setNetSize(d.size | 0 || M.sel.size);
  STATE.matchType = M.startMt;
  STATE.killTarget = M.startKt;
  setPickPhase(false); setMyPickSide(-1); setPickDealPending(false);
  let myT = -1;
  if (modeField('hostPrePick', 'random') === 'none') { setMyTeam(-1); setMySlot(0); myT = -1; }
  else { myT = Math.random() < 0.5 ? 0 : 1; setMyTeam(myT); setMySlot(0); }
  setRoster([{ peerId: myPeerId, team: myT, slot: 0, name: myName }]);
  setHostPeerId(isHost ? myPeerId : null);
  if (isHost) {
    setStatus('你是本局房主，正在为其他 ' + (M.members.length - 1) + ' 名玩家建立连接…' + (M.attempt > 1 ? ('（第 ' + M.attempt + ' 位房主）') : ''));
    const others = M.members.filter((m) => m.id !== M.you);
    for (const m of others) {
      const net = new Net();
      const peerKey = 'foe_' + (M.foeSeq++);
      wireNet(net, peerKey);
      M.pendingHostConns[m.id] = net;
      net.createOffer(M.name, M.startGm).then((offer) => {
        if (mySeq !== M.startSeq || M.phase !== 'connecting') { try { net.close(); } catch (e) {} return; }
        armP2PFailureWatch(net, mySeq);
        wsSend({ t: 'sdp', to: m.id, data: offer, epoch: M.epoch });
      }).catch(() => { /* 由服务端换房主/超时重排兜底 */ });
    }
  } else {
    setStatus('正在与房主建立 P2P 连接…' + (M.attempt > 1 ? ('（第 ' + M.attempt + ' 位房主）') : ''));
  }
  updateButtons();
}

async function handleStart(d) {
  if (!M.wantQueue) return;
  if (M.phase === 'connecting' && M.groupId === d.groupId) return;
  M.groupId = String(d.groupId || M.groupId);
  M.you = M.you || String(d.you || '');
  M.hostId = String(d.hostId || M.hostId);
  M.members = Array.isArray(d.members) && d.members.length ? d.members : M.members;
  M.startGm = String(d.gm || M.sel.gm);
  M.startMt = d.mt === 'dm' ? 'dm' : 'elim';
  M.startKt = clampKt(d.kt);
  M.sel.gm = M.startGm; M.sel.size = d.size | 0 || M.sel.size; M.sel.mt = M.startMt;
  M.epoch = d.epoch | 0 || 1; M.attempt = d.attempt | 0 || 1; M.maxAttempts = d.maxAttempts | 0 || 1;
  M.failoverSec = d.failoverSec ? (d.failoverSec | 0) : 9; M.prevHost = '';

  cleanupPeerConnectionsSoft();
  const mySeq = ++M.startSeq;
  for (const k in M.pendingHostConns) delete M.pendingHostConns[k];
  M.joinerNet = null; M.joinerAnswered = false;
  if (mapLobbyTimerId) { clearTimeout(mapLobbyTimerId); setMapLobbyTimerId(null); }
  if (pickTimer) { clearTimeout(pickTimer); setPickTimer(null); }
  resetSdpState(); resetNetState();
  roster.length = 0;

  M.phase = 'connecting';
  M.startAt = Date.now();
  M.peerLimitMs = Math.max(30000, ((M.failoverSec || 9) * (M.maxAttempts || 1) + 6) * 1000);
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  setStatus('正在建立 P2P 连接…' + (M.attempt > 1 ? ('（第 ' + M.attempt + ' 位房主）') : ''));
  pushDiag('开始建立 P2P 连接：共 ' + (M.members.length || M.sel.size) + ' 人，房主 ' + M.hostId + '（第 ' + M.attempt + '/' + M.maxAttempts + ' 位）');
  updateButtons();

  try {
    if (d.gm && d.gm !== gamemode) setGamemode(d.gm);
    await loadMode(M.startGm);
  } catch (e) {
    if (mySeq === M.startSeq) wsSend({ t: 'abort' });
    return;
  }
  if (mySeq !== M.startSeq || M.phase !== 'connecting') return;   // 加载期间被取消 / requeue
  setupP2PAttempt(d, mySeq);
}

// 纯匹配兜底：服务器判定当前房主连接超时 / 被玩家上报失败 → 自动换下一位房主，全员无感重新建连
function handleHostSwitch(d) {
  if (!M.wantQueue) return;
  if (d.groupId && M.groupId && String(d.groupId) !== M.groupId) return;
  M.epoch = d.epoch | 0 || (M.epoch + 1);
  M.attempt = d.attempt | 0 || (M.attempt + 1);
  M.maxAttempts = d.maxAttempts | 0 || M.maxAttempts;
  M.failoverSec = d.failoverSec ? (d.failoverSec | 0) : M.failoverSec;
  M.prevHost = String(d.prevHost || M.hostId || '');
  M.hostId = String(d.hostId || M.hostId);
  if (Array.isArray(d.members) && d.members.length) M.members = d.members;
  if (d.gm) { M.startGm = String(d.gm); M.sel.gm = M.startGm; }
  if (d.mt) M.startMt = d.mt === 'dm' ? 'dm' : 'elim';
  if (d.kt != null) M.startKt = clampKt(d.kt);
  M.diag.failovers++; M.diag.reason = d.reason || '房主连接失败';
  pushDiag('服务器自动更换房主：' + (M.prevHost || '?') + ' → ' + M.hostId + '（第 ' + M.attempt + '/' + M.maxAttempts + ' 次尝试，原因：' + M.diag.reason + '）');
  cleanupPeerConnectionsSoft();
  const mySeq = ++M.startSeq;
  for (const k in M.pendingHostConns) delete M.pendingHostConns[k];
  M.joinerNet = null; M.joinerAnswered = false;
  if (mapLobbyTimerId) { clearTimeout(mapLobbyTimerId); setMapLobbyTimerId(null); }
  if (pickTimer) { clearTimeout(pickTimer); setPickTimer(null); }
  resetSdpState(); resetNetState();
  roster.length = 0;
  M.phase = 'connecting';
  M.startAt = Date.now();
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  const isHost = (M.you === M.hostId);
  setStatus((isHost ? '原房主连接异常，你已被自动切换为新房主，正在重新建立连接…' : '原房主连接异常，已自动更换房主，正在重新建立连接…') + '（第 ' + M.attempt + '/' + M.maxAttempts + ' 次）');
  renderDiag(true);
  setupP2PAttempt(d, mySeq);
}

async function handleSdp(d) {
  if (M.phase !== 'connecting' || !M.wsOpen) return;
  const from = String(d.from || '');
  const data = d.data;
  if (!from || typeof data !== 'string') return;
  if (d.epoch != null && (d.epoch | 0) !== (M.epoch | 0)) return;   // 旧房主尝试的迟到信令丢弃
  const mySeq = M.startSeq;

  if (iAmHost) {
    const net = M.pendingHostConns[from];
    if (!net) return;
    try { await net.acceptAnswer(data); } catch (e) { /* 单条失效由换房主兜底 */ }
    return;
  }
  // 加入方：只接受当前房主发来的第一份 offer
  if (from !== M.hostId || M.joinerAnswered) return;
  M.joinerAnswered = true;
  const net = new Net();
  M.joinerNet = net;
  wireNet(net, myPeerId);
  try {
    const ans = await net.join(data, M.name, M.startGm);
    if (mySeq !== M.startSeq || M.phase !== 'connecting') { try { net.close(); } catch (e) {} return; }
    armP2PFailureWatch(net, mySeq);
    wsSend({ t: 'sdp', to: M.hostId, data: ans, epoch: M.epoch });
    setStatus('应答已回传，正在与房主握手…');
  } catch (e) {
    wsSend({ t: 'abort' });
  }
}

// 整组回队列：彻底清理半连接后重发 queue（带 prefer 优先重聚）
function handleRequeue(reason, preferToken) {
  if (!activeMatchPhase()) return;
  const why = reason || '整组重新匹配';
  M.diag.reason = why;
  pushDiag('整组回队列：' + why);
  resetMatchSessionOnly();               // 内部会触发 onNetTeardown 把 phase/wantQueue 归零
  M.wantQueue = true;                    // 复位之后再恢复本轮匹配意愿
  M.phase = 'queue';
  if (preferToken) M.prefer = preferToken;
  reopenMatchPanel();
  if (M.name) setMyName(M.name);
  startMonitor();

  M.queuedAt = Date.now();
  setStatus(why + '，已优先为您重新排队…');
  renderDiag(!!M.diag.failovers);
  if (M.wsOpen) {
    sendQueueNow();
  } else {
    scheduleReconnect('连接已断开，自动重连中…');
  }
}

function reopenMatchPanel() {
  showMpSub('mmPanel');
}

// ---------------- 完成匹配，断开服务器 ----------------
function finishMatchAndDisconnect() {
  if (!activeMatchPhase()) return;
  M.phase = 'off';
  M.wantQueue = false;
  M.startSeq++;                         // 作废所有在途 offer/join 回调（连接已交给房主流程）
  for (const k in M.pendingHostConns) delete M.pendingHostConns[k];
  M.joinerNet = null;
  clearTimer('monitor'); clearTimer('retry'); clearTimer('ping'); clearTimer('connect');
  closeMatchSocket();
  // 注意：这里绝不能 close nets 或 backToMenu —— P2P 连接和选图大厅已经交给现有房主流程接管
}

// ---------------- 主动取消 / 返回 ----------------
function cancelMatchToPanel(backToMain) {
  M.wantQueue = false;
  M.phase = 'off';
  M.startSeq++; M.selSeq++;
  M.connectingNode = false;
  closeMatchSocket();
  resetMatchSessionOnly();
  renderDiag(false);
  if (backToMain) {
    M.phase = 'off';
    backToMenu({ silent: true, keepScene: true });   // 关闭窗口：隐藏全部面板、断开所有连接、复位状态（3D 菜单原样保留）
    setStatus('');
    updateButtons();
    return;
  }
  M.phase = 'panel';
  reopenMatchPanel();
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  setStatus('已取消匹配');
  updateButtons();
}

function resetToIdlePanel() {
  M.wantQueue = false;
  M.selSeq++; M.connectingNode = false;
  closeMatchSocket();
  resetMatchSessionOnly();
  M.phase = 'panel';
  reopenMatchPanel();
  setStatus('已退出匹配队列');
  updateButtons();
}

// ---------------- 状态守卫与超时监测（仅匹配阶段运行） ----------------
function startMonitor() {
  clearTimer('monitor');
  M.timers.monitor = setInterval(guardTick, 300);
}

function guardTick() {
  if (!activeMatchPhase()) { clearTimer('monitor'); return; }
  if (STATE.started) {                    // 已开局：立即撒手，绝不干预对局
    finishMatchAndDisconnect();
    return;
  }

  // 面板被外部关闭时绝不强行拉回（onNetTeardown 已负责断连；这里兜底停掉匹配）
  const mm = $('mmPanel');
  const ml = $('mapLobbyPanel'), pk = $('pickPanel');
  const inLobbyOrPick = STATE.mapFinalized || (ml && !ml.classList.contains('hidden')) || (pk && !pk.classList.contains('hidden'));
  const panelHidden = !mm || mm.classList.contains('hidden');
  if (!inLobbyOrPick && panelHidden) {
    M.wantQueue = false; M.phase = 'off';
    closeMatchSocket();
    clearTimer('monitor');
    return;
  }
  if (myName !== M.name && M.name) setMyName(M.name);

  // 2) 排队等待秒数刷新（正在测速/切换节点连接时不覆盖状态文案）
  if (M.phase === 'queue' && M.queuedAt && M.wsOpen && !M.connectingNode) {
    const sec = Math.floor((Date.now() - M.queuedAt) / 1000);
    if (M.limitInfo) {
      setStatus((M.limitInfo.reason === 'rooms' ? '托管房间满载，等待空房' : '服务器满载限流排队中') + ' · 第 ' + M.limitInfo.pos + '/' + M.limitInfo.total + ' 位 · 已等 ' + sec + ' 秒');
    } else {
      setStatus('正在排队 · 已等待 ' + sec + ' 秒 · 当前队列 ' + (M.queueCount || 1) + '/' + (M.queueNeed || M.sel.size) + (M.prefer ? ' · 优先与原成员重聚中' : '') + (M.party ? (' · 约战口令 ' + M.party) : ''));
    }
  }

  // 3) connecting 阶段收敛检查
  if (M.phase === 'connecting' && M.dedicatedNet) {
    // 托管一体服：等待与服务器房主完成 hello/team 握手（之后选图分队开局全部自动）
    const self = roster.find((p) => p.peerId === myPeerId);
    if (self && self.team >= 0) { M.phase = 'off'; clearTimer('monitor'); }
    else if (Date.now() - M.startAt > 25000) {
      const n = M.dedicatedNet; M.dedicatedNet = null;
      try { n.close(); } catch (e) {}
      handleRequeue('连接服务器房主超时，重新排队', '');
    }
    return;
  }
  if (M.phase === 'connecting') {
    const elapsed = Date.now() - M.startAt;
    if (iAmHost) {
      const connCount = roster.filter((p) => p.peerId !== myPeerId && p.team >= 0).length;
      const need = (M.sel.size || 2) - 1;
      if (STATE.mapFinalized && connCount >= need) {
        // 房主已全员 ready 并进入选图大厅 → 通知服务器广播 done 并断开
        wsSend({ t: 'done', epoch: M.epoch });
        finishMatchAndDisconnect();
        return;
      }
      if (elapsed > M.peerLimitMs) {
        wsSend({ t: 'abort' });
        // 不本地立刻解散，等服务器广播 requeue；若服务器无响应由下一轮继续发
        if (elapsed > M.peerLimitMs + 2000) handleRequeue('连接超时，重新排队', M.prefer);
      }
    } else {
      // 加入方：self.team >= 0 表示已收到房主 team 报文
      const self = roster.find((p) => p.peerId === myPeerId);
      const assigned = !!(self && self.team >= 0);
      if (elapsed > M.peerLimitMs && !assigned) {
        wsSend({ t: 'abort' });
        if (elapsed > M.peerLimitMs + 2000) handleRequeue('连接房主超时，重新排队', M.prefer);
      }
    }
  }
}

// ---------------- 绑定入口 ----------------
function openMatchPanel() {
  audio.init(); audio.resume();
  if (STATE.started) return;
  if (activeMatchPhase()) return;       // 已在匹配中重复点忽略

  // 在复位 STATE 之前先取出大厅/创建房间当前的选择（供首次进匹配同步默认值）
  const prevNetSize = netSize, prevMt = STATE.matchType, prevKt = STATE.killTarget;
  const prevRoomName = ($('hostName') && $('hostName').value.trim()) || ($('joinName') && $('joinName').value.trim()) || '';
  // 打开匹配窗口前先断开上一联机窗口的所有连接（建房邀请码/信令/选图大厅），不重建 3D 场景
  backToMenu({ silent: true, keepScene: true, keepPanels: true });
  M.phase = 'panel';
  M.wantQueue = false;
  showMpSub('mmPanel');

  const nm = $('mmName');
  if (nm && !nm.value.trim()) {
    let savedN = '';
    try { savedN = localStorage.getItem('sd_name') || ''; } catch (e) {}
    nm.value = savedN || prevRoomName || '';
  }
  const u = $('mmUrl');
  if (u && !u.value) {
    let saved = '';
    try { saved = localStorage.getItem('sd_mm_url') || ''; } catch (e) {}
    u.value = saved;
  }
  loadFavs();
  const pe = $('mmParty');
  if (pe && !pe.value) { try { pe.value = localStorage.getItem('sd_mm_party') || ''; } catch (e) {} }

  // 玩法直接沿用大厅上方已选玩法（不重复选）
  M.sel.gm = gamemode || 'dogfight';
  syncCurGmUI();

  // 人数与规则：玩家在匹配里显式选过后记忆；从未选过则自动跟随创建房间当前人数与对局模式
  let savedSize = 0, savedMt = '', savedKt = 0;
  try {
    savedSize = parseInt(localStorage.getItem('sd_mm_size'), 10) || 0;
    savedMt = localStorage.getItem('sd_mm_mt') || '';
    savedKt = parseInt(localStorage.getItem('sd_dm_kt'), 10) || 0;
  } catch (e) {}
  M.sel.size = [2, 6, 10].indexOf(savedSize) >= 0 ? savedSize : ([2, 6, 10].indexOf(prevNetSize) >= 0 ? prevNetSize : 2);
  M.sel.mt = (savedMt === 'dm' || savedMt === 'elim') ? savedMt : (prevMt === 'dm' ? 'dm' : 'elim');
  M.lastKt = clampKt(savedKt || prevKt || DM_KILL_TARGET);
  paintSizeAndMt();
  updateModeUi();

  // 已保存过地址则自动做一次探测，减少操作步骤
  if (u && u.value.trim()) probeServer(true);
  else {
    M.serverOk = false; updateConfigLock();
    renderProbeStatus('未检测', null);
  }
  setStatus('');
  updateButtons();
}

function bindUi() {
  bindChoices();
  const openBtn = $('btnMm');
  if (openBtn) openBtn.onclick = openMatchPanel;

  // 玩法跟随大厅顶部卡片（排队中若切玩法，lobby.js 会先关闭联机窗口并断开全部连接）
  window.addEventListener('sd-gm-change', () => { syncCurGmUI(); });
  const pb = $('mmProbeBtn'); if (pb) pb.onclick = () => { audio.resume(); probeServer(false); };
  const url = $('mmUrl');
  if (url) {
    url.addEventListener('input', () => {
      paintFavDatalist();
      if (activeMatchPhase()) return;
      if (M.serverOk) { M.serverOk = false; updateConfigLock(); renderProbeStatus('地址已修改，请重新检测', null); }
    });
    url.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !activeMatchPhase()) probeServer(false); });
  }
  const favBtn = $('mmFavBtn'); if (favBtn) favBtn.onclick = () => { audio.resume(); toggleFav(); };
  const partyInp = $('mmParty');
  if (partyInp) {
    partyInp.addEventListener('input', () => { partyInp.value = partyInp.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12); });
  }
  const invBtn = $('mmInviteBtn');
  if (invBtn) invBtn.onclick = async () => {
    audio.resume();
    if (!M.serverOk) { setStatus('请先检测连接主服务器，再生成好友邀请链接'); return; }
    const link = buildInviteLink();
    if (!link) { setStatus('生成邀请链接失败：请先检测主服务器'); return; }
    const ok = await copyToClipboard(link);
    setStatus(ok ? '邀请链接已复制：好友打开后只需填名字即可自动进入同一主服/约战口令匹配' : ('请手动复制邀请链接：' + link));
  };
  const diagBtn = $('mmDiagBtn'); if (diagBtn) diagBtn.onclick = () => { renderDiag(!M.diag.show); };
  const st = $('mmStartBtn'); if (st) st.onclick = startMatchFlow;
  const cc = $('mmCancelBtn'); if (cc) cc.onclick = () => cancelMatchToPanel(false);
  const bb = $('mmBackBtn'); if (bb) bb.onclick = () => cancelMatchToPanel(true);

  const minus = $('mmKtMinus'), plus = $('mmKtPlus'), num = $('mmKtNum');
  const syncKt = (v) => { if (num) num.value = String(clampKt(v)); };
  if (minus) minus.onclick = () => syncKt((parseInt(num && num.value, 10) || DM_KILL_TARGET) - 1);
  if (plus) plus.onclick = () => syncKt((parseInt(num && num.value, 10) || DM_KILL_TARGET) + 1);
  if (num) {
    num.onchange = () => syncKt(num.value);
    num.onkeydown = (e) => { if (e.key === 'Enter') confirmHostRules(); };
  }
  const ok = $('mmKtOk'); if (ok) ok.onclick = confirmHostRules;
  loadFavs();
}

// 好友约战邀请链接：?mm=1&srv=主服地址&gm=&size=&mt=&kt=&party=&auto=1 → 自动打开匹配页、填条件、检测主服、自动开始匹配
async function initInviteFromUrl() {
  let q;
  try { q = new URLSearchParams(location.search); } catch (e) { return; }
  if (q.get('mm') !== '1' || !q.get('srv')) return;
  const srv = String(q.get('srv') || '').trim();
  if (!srv) return;
  const gm = String(q.get('gm') || '').trim();
  const validGm = ['dogfight', 'aavs', 'heli', 'heli2', 'tank'];
  if (validGm.includes(gm)) { try { setGamemode(gm); } catch (e) {} }
  const u0 = $('mmUrl'); if (u0) u0.value = srv;
  openMatchPanel();
  const size = parseInt(q.get('size'), 10); if ([2, 6, 10].includes(size)) M.sel.size = size;
  const mt = q.get('mt'); if (mt === 'dm' || mt === 'elim') M.sel.mt = mt;
  const kt = parseInt(q.get('kt'), 10); if (Number.isFinite(kt)) M.lastKt = clampKt(kt);
  const party = String(q.get('party') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  M.party = party.length >= 2 ? party : '';
  const pe = $('mmParty'); if (pe) pe.value = M.party;
  paintSizeAndMt(); updateModeUi(); paintFavDatalist();
  const ok = await probeServer(true);
  if (!ok) return;
  if (q.get('auto') === '1') {
    const nm = $('mmName');
    if (!M.name) M.name = cleanName(nm && nm.value) || '';
    if (!M.name) { setStatus('已填入好友邀请的服务器与条件：请填写你的名字后点击「开始匹配」'); return; }
    startMatchFlow();
  }
}

bindUi();
let _inviteInited = false;
function runInviteInit() { if (_inviteInited) return; _inviteInited = true; try { initInviteFromUrl(); } catch (e) {} }
window.addEventListener('sd-boot-done', () => setTimeout(runInviteInit, 80));
setTimeout(runInviteInit, 3000);

// 自动化自测只读接口（不影响正常游戏）
if (typeof window !== 'undefined') {
  window.__MM_STATE__ = () => ({
    phase: M.phase, serverOk: M.serverOk, wsOpen: M.wsOpen,
    gm: M.sel.gm, size: M.sel.size, mt: M.sel.mt,
    groupId: M.groupId, you: M.you, hostId: M.hostId, prefer: M.prefer, party: M.party,
    wantQueue: M.wantQueue, mapFinalized: STATE.mapFinalized, started: STATE.started,
    mode: mode, iAmHost: iAmHost, myTeam: myTeam, matchType: STATE.matchType, killTarget: STATE.killTarget,
    status: M.statusText, serverMode: M.serverMode, rosterN: roster.length, netsN: Object.keys(nets).length,
    epoch: M.epoch, attempt: M.attempt, maxAttempts: M.maxAttempts, failovers: M.diag.failovers, diag: M.diag.events.slice(-8),
    hostedActive: M.hostedActive, selected: Object.assign({}, M.selected), srvList: (M.srvList || []).map((s) => ({ nodeId: s.nodeId, name: s.name, role: s.role, mode: (s.stats && s.stats.serverMode) || '' })),
    selResults: (M.selResults || []).map((x) => ({ name: (x.server && x.server.name) || '', nodeId: (x.server && x.server.nodeId) || '', epMode: x.epMode, loss: x.loss, jitter: x.jitter, rtt: x.rtt, score: x.score, chosen: !!x.chosen })),
    ded: M.dedicatedNet ? { closed: M.dedicatedNet.closed, connected: M.dedicatedNet.connected, url: M.dedicatedNet.url, code: M.dedicatedNet.closeCode || 0, reason: M.dedicatedNet.closeReason || '' } : null,
  });
}
