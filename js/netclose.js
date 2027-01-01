// js/netclose.js — 联机连接统一回收中心（只依赖 state.js / net.js，零循环依赖）
//
// 规则：只要关闭联机小窗口（返回大厅、切到另一个联机面板、切练习、切顶部玩法），
// 就断开所有连接：所有 WebRTC（含未进 nets 的半连接）、房间码轮询与 MQTT、匹配服 WS 与重连定时器。
import {
  nets, roster, pingProbe, mapLobbyTimerId, pickTimer, setMapLobbyTimerId, setPickTimer,
} from './state.js?v=1628';
import { closeAllNets } from './net.js?v=1628';

let sessionSeq = 1;
export function netSessionSeq() { return sessionSeq; }

const hooks = new Set();
let tearing = false;
export function onNetTeardown(fn) { if (typeof fn === 'function') hooks.add(fn); }

// 延迟回菜单定时器（被踢/断开后 1.6~3.2s 回大厅）：若期间玩家已手动关闭窗口或打开新面板，旧定时器不得再生效
const delayedTimers = new Set();
export function clearDelayedBackTimers() {
  for (const t of delayedTimers) clearTimeout(t);
  delayedTimers.clear();
}
export function scheduleBackToMenu(ms, fn) {
  clearDelayedBackTimers();
  const seq = sessionSeq;
  const t = setTimeout(() => {
    delayedTimers.delete(t);
    if (seq !== sessionSeq) return;
    try { fn(); } catch (e) {}
  }, ms);
  delayedTimers.add(t);
  return t;
}

// 断开全部联机连接与排队/信令会话（同步执行；不重建 3D 场景、不动面板显隐，由调用方决定）
export function disconnectAllNet() {
  sessionSeq++;
  clearDelayedBackTimers();
  if (!tearing) {
    tearing = true;
    try { for (const fn of [...hooks]) { try { fn(); } catch (e) {} } } finally { tearing = false; }
  }
  closeAllNets();
  for (const id in nets) { try { nets[id].close(); } catch (e) {} delete nets[id]; }
  for (const k in pingProbe) { if (pingProbe[k] && pingProbe[k].timer) clearTimeout(pingProbe[k].timer); delete pingProbe[k]; }
  if (mapLobbyTimerId) { clearTimeout(mapLobbyTimerId); setMapLobbyTimerId(null); }
  if (pickTimer) { clearTimeout(pickTimer); setPickTimer(null); }
  roster.length = 0;
}
