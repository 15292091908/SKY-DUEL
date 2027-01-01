// js/dedicated.js — 服务器托管一体模式的「服务器房主」页面控制器（仅在 ?dedicated=1 时由 main.js 动态加载）
// 运行在服务器本机无头 Chrome 中：不占玩家席位（isRefHost 纯裁判），复用游戏原版 wireNet / 物理 / 命中仲裁 / 比分回合。
// 支持 pool=1 预热模式：先连 /host-pool 等待服务端下发具体房间参数再初始化（热池秒开）。
import {
  STATE, roster, nets, pickSelections, pickPhase, pickDealPending,
  setIsRefHost, setGamemode, setMode, setIAmHost, setMyName, setNetSize, setMyTeam, setMySlot,
  setLobbyPickedMap,
} from './state.js?v=1630';
import { loadMode, readModes, modeField } from './mode.js?v=1630';
import { WsNet } from './net.js?v=1630';
import { wireNet } from './netev.js?v=1630';
import { completePickAndDeal, startPickPhase } from './pick.js?v=1630';
import { resetState } from './match.js?v=1630';
import { backToMenu } from './reset.js?v=1630';

export function initDedicatedHost() {
  setIsRefHost(true);
  const q = new URLSearchParams(location.search);
  let isPool = q.get('pool') === '1';
  let roomId = String(q.get('room') || '');
  let token = String(q.get('token') || '');
  const bridgeHost = location.host;

  const links = new Map();       // slot -> WsNet（连接本机桥 /host-link）
  let roomCfg = null;
  let setupDone = false, setupAt = 0, closed = false, ctlWs = null, assigned = false;
  let lastAliveAt = Date.now(), matchEndAt = 0, lastStatusAt = 0, lastAutoAt = 0;

  function sendCtl(obj) {
    try { if (ctlWs && ctlWs.readyState === 1) ctlWs.send(JSON.stringify(obj)); } catch (e) {}
  }

  function openLink(slot) {
    if (!slot) return;
    const prev = links.get(slot);
    if (prev && !prev.closed) return;
    const url = 'ws://' + bridgeHost + '/host-link?room=' + encodeURIComponent(roomId)
      + '&slot=' + encodeURIComponent(slot) + '&token=' + encodeURIComponent(token);
    try {
      const n = new WsNet(url);
      links.set(slot, n);
      wireNet(n, 'ref_' + slot);
      n.connect();
    } catch (e) { sendCtl({ t: 'hostError', msg: 'openLink failed: ' + (e && e.message) }); }
  }

  function autoMapAndPick() {
    if (closed || !setupDone || STATE.started || STATE.matchEnded || pickPhase || pickDealPending) return;
    const maps = modeField('maps', []) || [];
    const m = maps.length ? maps[Math.floor(Math.random() * maps.length)] : { id: STATE.mapType || 'base' };
    STATE.mapFinalized = true;
    STATE.mapType = m.id || STATE.mapType;
    setLobbyPickedMap(STATE.mapType);
    startPickPhase();
    scheduleAutoDeal();
  }

  let dealTimer = null;
  function scheduleAutoDeal() {
    if (dealTimer) return;
    dealTimer = setTimeout(() => {
      dealTimer = null;
      autoDealTeams();
    }, 500);
  }

  function autoDealTeams() {
    if (closed || !setupDone || STATE.started || STATE.matchEnded || !pickPhase) return;
    // 含 AI 补位单位一起均衡分队（AI 标记 ai:true，最终名单中明确显示 AI-N）
    const players = roster.filter((p) => p && (p.team >= 0 || p.ai));
    if (players.length < 2) return;
    const half = Math.floor(players.length / 2);
    for (const k in pickSelections) delete pickSelections[k];
    for (const p of players) {
      let t = p.team === 1 ? 1 : 0;
      const cnt0 = Object.keys(pickSelections).filter((id) => pickSelections[id] === 0).length;
      const assignedCnt = Object.keys(pickSelections).length;
      if (t === 0 && cnt0 >= Math.ceil(half)) t = 1;
      else if (t === 1 && (assignedCnt - cnt0) > half) t = 0;
      pickSelections[p.peerId] = t;
    }
    lastAutoAt = Date.now();
    try { completePickAndDeal(); } catch (e) { sendCtl({ t: 'hostError', msg: 'autoDeal failed: ' + (e && e.message) }); }
  }

  window.__onRefPickStart = () => { scheduleAutoDeal(); };

  async function setupRoom(d) {
    if (setupDone || (assigned && !isPool)) return;
    const firstAssign = !assigned;
    assigned = true;
    roomId = String(d.roomId || roomId || '');
    token = String(d.token || token || '');
    setupDone = true;
    roomCfg = d;
    setupAt = Date.now();
    lastAliveAt = setupAt;
    try { backToMenu({ silent: true, keepScene: true, keepPanels: true }); } catch (e) {}
    setIsRefHost(true);
    const gm = String(d.gm || 'dogfight');
    const size = [2, 6, 10].includes(d.size | 0) ? (d.size | 0) : 2;
    const mt = d.mt === 'dm' ? 'dm' : 'elim';
    const kt = Math.max(1, Math.min(100, Math.round(Number(d.kt) || 20)));
    setGamemode(gm);
    try { await loadMode(gm); } catch (e) {
      sendCtl({ t: 'hostError', msg: '模式包加载失败：' + (e && e.message || e) });
      if (!firstAssign) return;
      setupDone = false; assigned = false;
      return;
    }
    resetState();
    setIsRefHost(true);
    setMode('net'); setIAmHost(true); setMyName('服务器房主');
    setNetSize(size); setMyTeam(0); setMySlot(0);
    STATE.matchType = mt; STATE.killTarget = kt;
    STATE.mapFinalized = false;
    roster.length = 0;
    // 托管 AI 补位：把服务端分配的 AI 单位登记进裁判房主名单（人类玩家随后通过 hello 进入）
    for (const a of (Array.isArray(d.ai) ? d.ai : [])) {
      if (!a || !a.id) continue;
      roster.push({ peerId: String(a.id), ai: true, team: -1, slot: 0, name: String(a.name || 'AI') });
    }
    // 只给人类玩家槽位建立 /host-link（AI 槽位由裁判房主本地 AI 控制，不占用链接）
    const openSlots = Array.isArray(d.humanSlots) && d.humanSlots.length ? d.humanSlots : (Array.isArray(d.slots) ? d.slots : []);
    for (const s of openSlots) openLink(s);
    sendCtl({ t: 'roomReady', roomId });
  }

  function connectCtl() {
    if (closed) return;
    const pathPart = (isPool && !assigned)
      ? '/host-pool'
      : ('/host-ctl?room=' + encodeURIComponent(roomId) + '&token=' + encodeURIComponent(token));
    try { ctlWs = new WebSocket('ws://' + bridgeHost + pathPart); } catch (e) { setTimeout(connectCtl, 1500); return; }
    ctlWs.onopen = () => {
      if (isPool && !assigned) { try { ctlWs.send(JSON.stringify({ t: 'poolHello' })); } catch (e) {} }
      else sendCtl({ t: 'hostHello', roomId });
    };
    ctlWs.onmessage = (ev) => {
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (!d || typeof d !== 'object') return;
      if (d.t === 'assign' || d.t === 'initRoom') {
        if (d.t === 'assign') isPool = true;
        setupRoom(d);
      } else if (d.t === 'openLink') openLink(d.slot);
      else if (d.t === 'playerLeft') {
        // 玩家通道关闭由桥接帧 {c:"x"} 触发 WsNet.onClose → wireNet onClose → onPeerClose 完整清理 nets 与 roster，这里不做旁路删除
      }
    };
    ctlWs.onclose = () => { if (!closed) setTimeout(connectCtl, 1500); };
    ctlWs.onerror = () => { try { ctlWs.close(); } catch (e) {} };
  }

  window.addEventListener('error', (ev) => { try { sendCtl({ t: 'hostError', msg: 'window error: ' + (ev.message || ev.error) }); } catch (e) {} });
  window.addEventListener('unhandledrejection', (ev) => { try { sendCtl({ t: 'hostError', msg: 'unhandledrejection: ' + (ev.reason && (ev.reason.stack || ev.reason.message) || ev.reason) }); } catch (e) {} });
  connectCtl();

  // 自动推进与房间守护（1s 一拍）
  setInterval(() => {
    if (closed || !assigned) return;
    const now = Date.now();
    try {
      const netsCount = Object.keys(nets).length;
      if (netsCount > 0) lastAliveAt = now;

      if (setupDone && !STATE.started && !STATE.matchEnded && !pickDealPending && !pickPhase && now - lastAutoAt > 3500) {
        const readyPlayers = roster.filter((p) => p && (p.team >= 0 || p.ai)).length;
        if (STATE.mapFinalized && readyPlayers >= Math.max(2, (roomCfg && roomCfg.size) || 2)) {
          lastAutoAt = now;
          autoMapAndPick();
        }
      }

      if (now - lastStatusAt >= 2000) {
        lastStatusAt = now;
        let closeRoom = false, reason = '';
        if (setupDone) {
          if (netsCount === 0 && now - lastAliveAt > 20000 && now - setupAt > 60000) { closeRoom = true; reason = '所有玩家已离开'; }
          else if (netsCount === 0 && now - setupAt > 75000) { closeRoom = true; reason = '玩家未接入房间（超时回收）'; }
          else if (STATE.matchEnded) {
            if (!matchEndAt) matchEndAt = now;
            if (now - matchEndAt > 150000) { closeRoom = true; reason = '结算后长时间未重赛，自动回收'; }
          } else matchEndAt = 0;
          if (!closeRoom && !STATE.started && now - setupAt > 90000) {
            const readyP = roster.filter((p) => p && (p.team >= 0 || p.ai)).length;
            if (readyP < ((roomCfg && roomCfg.size) || 2)) { closeRoom = true; reason = '房间人数不足未能开局，自动回收'; }
          }
        }
        sendCtl({ t: 'status', started: STATE.started, matchEnded: STATE.matchEnded, players: netsCount, closeRoom, reason });
      }
    } catch (e) { /* 定时器不中断 */ }
  }, 1000);

  window.__DED_DEBUG__ = () => ({
    roomId, setupDone, started: STATE.started, matchEnded: STATE.matchEnded,
    roster: roster.map((p) => ({ id: p.peerId, t: p.team, s: p.slot, name: p.name || '' })),
    nets: Object.keys(nets).length, gm: STATE.mapType, s0: STATE.s0, s1: STATE.s1,
  });
}
