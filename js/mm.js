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
} from './state.js?v=1623';
import { GAME_VERSION, DM_KILL_TARGET, DM_KILL_TARGET_MIN, DM_KILL_TARGET_MAX } from './config.js?v=1623';
import { loadMode, modeMeta, modeField } from './mode.js?v=1623';
import { $ } from './hud.js?v=1623';
import { audio } from './core.js?v=1623';
import { hideAllPanels, showMenuBox } from './lobby.js?v=1623';
import { resetState } from './match.js?v=1623';
import { Net, cleanName } from './net.js?v=1623';
import { wireNet, resetNetState } from './netev.js?v=1623';
import { resetSdpState } from './sdp.js?v=1623';

const PROTO = 1;
const HTTP_PROBE_MS = 4000;
const PING_INTERVAL_MS = 10000;
const RECONNECT_MS = 5000;
const PEER_CONNECT_LIMIT_MS = 25000;   // 个体 / 小组连接超时（服务端另有 35s 兜底）

const M = {
  urlRaw: '', httpBase: '', wsUrl: '', serverOk: false, serverInfo: null,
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
  timers: { monitor: null, ping: null, retry: null },
};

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
}

// ---------------- URL 归一化 ----------------
function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('请填写匹配服务器链接或域名');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch (e) { throw new Error('链接格式无效，请检查是否多打了字符'); }
  const p = u.protocol.toLowerCase();
  if (p !== 'http:' && p !== 'https:' && p !== 'ws:' && p !== 'wss:') throw new Error('只支持 http(s):// 或 ws(s):// 开头的地址');
  const secure = (p === 'https:' || p === 'wss:');
  if (location.protocol === 'https:' && !secure && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(u.hostname)) {
    throw new Error('当前是 https 网页，浏览器会拦截 ws/http 明文地址，请使用 https:// 或域名地址');
  }
  return { httpBase: (secure ? 'https://' : 'http://') + u.host, wsUrl: (secure ? 'wss://' : 'ws://') + u.host + '/match' };
}

// ---------------- 当前玩法同步（直接取大厅已选玩法，不让玩家重复选）与人数/规则记忆 ----------------
function syncCurGmUI() {
  if (!activeMatchPhase()) M.sel.gm = gamemode || M.sel.gm;
  const el = $('mmCurGm');
  if (el) {
    const gm = activeMatchPhase() ? (M.startGm || M.sel.gm) : (gamemode || M.sel.gm);
    const meta = modeMeta(gm);
    el.textContent = (meta && meta.name) || gm || '当前玩法';
  }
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
      };
    });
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
  M.urlRaw = raw.trim(); M.httpBase = norm.httpBase; M.wsUrl = norm.wsUrl;
  M.serverOk = false; updateConfigLock();
  renderProbeStatus('正在检测服务器…', null);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), HTTP_PROBE_MS);
  try {
    const r = await fetch(M.httpBase + '/healthz', { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('服务器返回 HTTP ' + r.status);
    const d = await r.json();
    if (!d || d.ok !== true || d.app !== 'skyduel-match') throw new Error('该地址不是苍穹对决匹配服务器');
    if ((d.proto | 0) !== PROTO) throw new Error('协议版本不一致（服务器 proto=' + d.proto + '），请确认双方游戏版本一致');
    M.serverOk = true; M.serverInfo = d;
    updateConfigLock();
    const qCount = d.queued != null ? d.queued : 0;
    renderProbeStatus('✓ 连接成功 · 版本 ' + (d.ver || '') + ' · 在线 ' + (d.online | 0) + ' 人 · 排队 ' + qCount + ' 人' +
      (d.note ? ' · ' + d.note : '') + (d.draining ? ' · 服务器维护中（恢复后自动排队）' : ''), true);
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
  clearTimer('retry'); clearTimer('ping');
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
      clearTimer('retry');
      if (!M.timers.ping) {
        M.timers.ping = setInterval(() => wsSend({ t: 'ping', ts: Date.now() }), PING_INTERVAL_MS);
      }
      onSocketResumed(d);
      return;
    }
    onServerMessage(d);
  };
  ws.onclose = () => {
    if (!isCurrent()) return;
    M.ws = null; M.wsOpen = false;
    onSocketUnexpectedClose();
  };
  ws.onerror = () => { /* 浏览器随后会触发 onclose，统一在 onclose 处理 */ };
}

function scheduleReconnect(reasonText) {
  clearTimer('retry');
  if (!activeMatchPhase()) return;
  M.phase = 'reconnect';
  setStatus(reasonText || '与匹配服务器断开，5 秒后自动重连并重新排队…（可随时取消）');
  updateButtons();
  M.timers.retry = setTimeout(() => {
    if (!activeMatchPhase()) return;
    openMatchSocket(null);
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
      M.phase = 'queue';
      M.queuedAt = M.queuedAt || Date.now();
      setStatus('正在排队，寻找 ' + sizeLabel(M.sel.size) + ' ' + (M.sel.mt === 'dm' ? '死斗' : '歼灭') + ' 对手…（队列 ' + M.queueCount + '/' + M.queueNeed + '）');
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
      handleMatched(d);
      break;
    case 'start':
      handleStart(d);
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
  const ok = wsSend({
    t: 'queue', gm: M.sel.gm, size: M.sel.size, mt: M.sel.mt, name: M.name,
    prefer: M.prefer || undefined,
  });
  if (ok) {
    // 若服务器处于维护中，它会紧接着回 maintenance 覆盖为维护重试状态；这里先乐观置 queue
    M.phase = 'queue';
    M.queuedAt = M.queuedAt || Date.now();
    setStatus('正在连接匹配队列…');
    updateButtons();
  }
}

function sizeLabel(n) { return n >= 10 ? '5v5' : (n >= 6 ? '3v3' : '1v1'); }

function startMatchFlow() {
  if (activeMatchPhase()) return;
  audio.init(); audio.resume();
  const nm = cleanName($('mmName') && $('mmName').value);
  if (!nm) { setStatus('请先填写你的名字'); const el = $('mmName'); if (el) el.focus(); return; }
  M.name = nm;
  try { localStorage.setItem('sd_name', nm); } catch (e) {}
  if (!M.serverOk) { setStatus('请先点击「检测连接」确认服务器可用'); return; }

  M.sel.gm = gamemode || M.sel.gm; M.startGm = M.sel.gm; syncCurGmUI();
  M.wantQueue = true; M.queuedAt = 0; M.prefer = '';
  M.queueNeed = M.sel.size; M.queueCount = 1;
  M.phase = 'queue';
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  setStatus('正在连接匹配服务器…');
  updateButtons();
  startMonitor();

  openMatchSocket(null);   // 连上并在 welcome 后由 onSocketResumed 统一发一次 queue，绝不重复发送
  if (M.wsOpen) sendQueueNow();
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
      const okBtn = $('mmKtOk'); if (okBtn) { okBtn.disabled = false; okBtn.textContent = '确认规则并开始连接'; }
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

// 轻量复位（不调 backToMenu / showMenuScene）：
// 匹配阶段的取消、回队列、重开面板只发生在主菜单/选图前，绝不能重建 3D 展示场景（软件渲染下会阻塞点击回调）。
// 只做与 btnHost / hideAllPanels 同级的纯数据与连接清理。
function resetMatchSessionOnly() {
  cleanupPeerConnectionsSoft();
  resetSdpState();
  resetNetState();
  resetState();
  roster.length = 0;
  setMode(null); setIAmHost(false); setHostPeerId(null);
  setMyTeam(0); setMySlot(0);
  setPickPhase(false); setMyPickSide(-1); setPickDealPending(false);
  setLobbyPickedMap(null);
  for (const id of ['pickPanel', 'mapLobbyPanel', 'sbWrap', 'btnSbTxt']) {
    const el = $(id); if (el) el.classList.add('hidden');
  }
  const pz = $('pause'); if (pz) pz.classList.add('hidden');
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

  // 清理上一轮可能残留的连接/定时器（cleanupPeerConnectionsSoft 内部会递增 startSeq，故必须在它之后再取序号！）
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
  // 客户端主动超时比服务端整体超时早 5 秒触发，且随服务端配置联动
  M.peerLimitMs = Math.max(10, (d.ctSec ? (d.ctSec | 0) : 35) - 5) * 1000;
  $('mmRulesBox') && $('mmRulesBox').classList.add('hidden');
  setStatus('规则已确定，正在初始化模式包并建立 P2P 连接…');
  updateButtons();

  try {
    if (d.gm && d.gm !== gamemode) setGamemode(d.gm);
    await loadMode(M.startGm);
  } catch (e) {
    if (mySeq === M.startSeq) wsSend({ t: 'abort' });
    return;
  }
  if (mySeq !== M.startSeq || M.phase !== 'connecting') return;   // 加载期间被取消 / requeue

  resetState();                         // mapFinalized=false、默认地图=当前玩法默认图
  setMyName(M.name);
  setMode('net');
  const isHost = (M.you === M.hostId);
  setIAmHost(isHost);
  setNetSize(d.size | 0 || M.sel.size);
  STATE.matchType = M.startMt;
  STATE.killTarget = M.startKt;
  setPickPhase(false); setMyPickSide(-1); setPickDealPending(false);

  // 与 sdp.js 创建房间时完全一致的房主预分阵营逻辑
  let myT = -1;
  if (modeField('hostPrePick', 'random') === 'none') { setMyTeam(-1); setMySlot(0); myT = -1; }
  else { myT = Math.random() < 0.5 ? 0 : 1; setMyTeam(myT); setMySlot(0); }
  setRoster([{ peerId: myPeerId, team: myT, slot: 0, name: myName }]);
  setHostPeerId(isHost ? myPeerId : null);

  if (isHost) {
    setStatus('你是本局房主，正在为其他 ' + (M.members.length - 1) + ' 名玩家建立连接…');
    const others = M.members.filter((m) => m.id !== M.you);
    for (const m of others) {
      const net = new Net();
      const peerKey = 'foe_' + (M.foeSeq++);
      wireNet(net, peerKey);
      M.pendingHostConns[m.id] = net;
      // 并发创建 offer（各自独立 PeerConnection），生成好一个立刻发给对应成员
      net.createOffer(M.name, M.startGm).then((offer) => {
        if (mySeq !== M.startSeq || M.phase !== 'connecting') { try { net.close(); } catch (e) {} return; }
        wsSend({ t: 'sdp', to: m.id, data: offer });
      }).catch(() => { /* 由统一超时兜底重排 */ });
    }
  } else {
    setStatus('正在与房主建立 P2P 连接…');
  }
}

async function handleSdp(d) {
  if (M.phase !== 'connecting' || !M.wsOpen) return;
  const from = String(d.from || '');
  const data = d.data;
  if (!from || typeof data !== 'string') return;
  const mySeq = M.startSeq;

  if (iAmHost) {
    const net = M.pendingHostConns[from];
    if (!net) return;
    try { await net.acceptAnswer(data); } catch (e) { /* 单条失效由超时整组兜底 */ }
    return;
  }
  // 加入方：只接受房主发来的第一份 offer
  if (from !== M.hostId || M.joinerAnswered) return;
  M.joinerAnswered = true;
  const net = new Net();
  M.joinerNet = net;
  wireNet(net, myPeerId);
  try {
    const ans = await net.join(data, M.name, M.startGm);
    if (mySeq !== M.startSeq || M.phase !== 'connecting') { try { net.close(); } catch (e) {} return; }
    wsSend({ t: 'sdp', to: M.hostId, data: ans });
    setStatus('应答已回传，正在与房主握手…');
  } catch (e) {
    wsSend({ t: 'abort' });
  }
}

// 整组回队列：彻底清理半连接后重发 queue（带 prefer 优先重聚）
function handleRequeue(reason, preferToken) {
  if (!activeMatchPhase()) return;
  resetMatchSessionOnly();
  if (preferToken) M.prefer = preferToken;
  reopenMatchPanel();
  if (myName !== M.name && M.name) setMyName(M.name);

  M.phase = 'queue';
  M.queuedAt = Date.now();
  setStatus((reason ? reason + '：' : '') + '已自动回到队列重新匹配（优先与原成员重聚）…');
  if (M.wsOpen) {
    sendQueueNow();
    setStatus('已自动回到队列重新匹配（优先与原成员重聚）· 当前队列 ' + M.queueCount + '/' + M.queueNeed);
  } else {
    scheduleReconnect('与匹配服务器连接中断，正在自动重连并重新排队…');
  }
}

function reopenMatchPanel() {
  const mm = $('mmPanel');
  if (!mm) return;
  $('menu') && $('menu').classList.remove('hidden');
  try { hideAllPanels(); showMenuBox(); } catch (e) {}
  mm.classList.remove('hidden');
  const mb = $('menuBoxBody'); if (mb) mb.style.display = '';
}

// ---------------- 完成匹配，断开服务器 ----------------
function finishMatchAndDisconnect() {
  if (!activeMatchPhase()) return;
  M.phase = 'off';
  M.wantQueue = false;
  M.startSeq++;                         // 作废所有在途 offer/join 回调（连接已交给房主流程）
  for (const k in M.pendingHostConns) delete M.pendingHostConns[k];
  M.joinerNet = null;
  clearTimer('monitor'); clearTimer('retry'); clearTimer('ping');
  closeMatchSocket();
  // 注意：这里绝不能 close nets 或 backToMenu —— P2P 连接和选图大厅已经交给现有房主流程接管
}

// ---------------- 主动取消 / 返回 ----------------
function cancelMatchToPanel(backToMain) {
  M.wantQueue = false;
  M.phase = 'off';
  M.startSeq++;
  closeMatchSocket();
  resetMatchSessionOnly();
  if (backToMain) {
    M.phase = 'off';
    hideAllPanels();   // 与首次进入主菜单一致：menuBoxBody 保持隐藏，菜单展示 3D 原样保留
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

  // 1) 抵消 netev.js 迟到的 backToMenu（如被踢后 2.6s 的定时器、房主 2s 回大厅定时器）：
  //    只要仍处于匹配阶段且尚未进选图大厅，发现面板被弹走就拉回来并恢复名字。
  const mm = $('mmPanel');
  const menuEl = $('menu');
  const ml = $('mapLobbyPanel'), pk = $('pickPanel');
  // 加入方收到 team 后会立即 startMapLobby()（隐藏 mmPanel、显示选图大厅），这是正常流程，绝不能当成打断！
  // 只有既不在选图大厅/选人阶段、mmPanel 又不可见时，才是被外部 backToMenu 弹回了主菜单。
  const inLobbyOrPick = STATE.mapFinalized || (ml && !ml.classList.contains('hidden')) || (pk && !pk.classList.contains('hidden'));
  const panelHidden = !mm || mm.classList.contains('hidden');
  if (!inLobbyOrPick && (panelHidden || (menuEl && menuEl.classList.contains('hidden')))) {
    if (M.phase === 'connecting') {
      // P2P 阶段被外部流程打断（如被踢 / 掉线回菜单）→ 主动告知服务器整组回队列
      wsSend({ t: 'abort' });
      handleRequeue('本端连接中断', M.prefer);
      return;
    }
    reopenMatchPanel();
  }
  if (myName !== M.name && M.name) setMyName(M.name);

  // 2) 排队等待秒数刷新
  if (M.phase === 'queue' && M.queuedAt) {
    const sec = Math.floor((Date.now() - M.queuedAt) / 1000);
    setStatus('正在排队 · 已等待 ' + sec + ' 秒 · 当前队列 ' + (M.queueCount || 1) + '/' + (M.queueNeed || M.sel.size) +
      (M.prefer ? ' · 优先与原成员重聚中' : ''));
  }

  // 3) connecting 阶段收敛检查
  if (M.phase === 'connecting') {
    const elapsed = Date.now() - M.startAt;
    if (iAmHost) {
      const connCount = roster.filter((p) => p.peerId !== myPeerId && p.team >= 0).length;
      const need = (M.sel.size || 2) - 1;
      if (STATE.mapFinalized && connCount >= need) {
        // 房主已全员 ready 并进入选图大厅 → 通知服务器广播 done 并断开
        wsSend({ t: 'done' });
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
  resetMatchSessionOnly();
  M.phase = 'panel';
  M.wantQueue = false;
  hideAllPanels(); showMenuBox();
  $('mmPanel').classList.remove('hidden');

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

  // 已保存过地址则自动做一次探测，减少操作步骤
  if (u && u.value.trim()) probeServer(true);
  else {
    M.serverOk = false; updateConfigLock();
    renderProbeStatus('未检测 · 填写服务器链接后点击「检测连接」', null);
  }
  setStatus('');
  updateButtons();
}

function bindUi() {
  bindChoices();
  const openBtn = $('btnMm');
  if (openBtn) openBtn.onclick = openMatchPanel;

  // 玩法跟随大厅顶部卡片：切玩法时同步显示（排队/匹配中显示锁定在队列里的玩法，不误导）
  window.addEventListener('sd-gm-change', () => { syncCurGmUI(); });

  // 匹配阶段点其它主入口（练习 / 创建房间 / 加入房间）→ 捕获阶段先静默取消匹配，让新入口正常打开，避免后台残留排队
  for (const id of ['btnPractice', 'btnHost', 'btnJoin']) {
    const b = $(id);
    if (b) b.addEventListener('click', () => {
      if (!activeMatchPhase()) return;
      M.wantQueue = false; M.phase = 'off'; M.startSeq++;
      closeMatchSocket();
      resetMatchSessionOnly();
    }, true);
  }
  const pb = $('mmProbeBtn'); if (pb) pb.onclick = () => { audio.resume(); probeServer(false); };
  const url = $('mmUrl');
  if (url) {
    url.addEventListener('input', () => {
      if (activeMatchPhase()) return;
      if (M.serverOk) { M.serverOk = false; updateConfigLock(); renderProbeStatus('服务器地址已修改，请重新点击「检测连接」', null); }
    });
    url.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !activeMatchPhase()) probeServer(false); });
  }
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
}

bindUi();

// 自动化自测只读接口（不影响正常游戏）
if (typeof window !== 'undefined') {
  window.__MM_STATE__ = () => ({
    phase: M.phase, serverOk: M.serverOk, wsOpen: M.wsOpen,
    gm: M.sel.gm, size: M.sel.size, mt: M.sel.mt,
    groupId: M.groupId, you: M.you, hostId: M.hostId, prefer: M.prefer,
    wantQueue: M.wantQueue, mapFinalized: STATE.mapFinalized, started: STATE.started,
    mode: mode, iAmHost: iAmHost, myTeam: myTeam, matchType: STATE.matchType, killTarget: STATE.killTarget,
    status: M.statusText,
  });
}
