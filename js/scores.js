// js/scores.js — 赛后战绩（v3.4 从 main.js 抽出）
// 房主用权威击杀台账构建排名并广播，两端渲染同一张表；支持导出为等宽 txt。
import { modeDef } from './mode.js?v=1609';
import { roster, planes, aaguns, botNames, myPeerId, myName, myTeam, gamemode, killLedger, sbRows, setSbRows, STATE, mode } from './state.js?v=1609';
import { $, menuToast } from './hud.js?v=1609';
import { sideLabelOf } from './pick.js?v=1609';   // 阵营命名

/* ================= 赛后战绩 =================
   房主用权威击杀台账构建排名并广播，两端渲染同一张表，可导出 txt。 */
// 房主：按权威台账生成排名（净击杀 = 击杀 − 阵亡，可为负）
export function buildScoreRows() {
  const rows = roster.map(p => {
    const L = killLedger[p.peerId] || { k: 0, d: 0 };
    return {
      id: p.peerId,
      name: p.name || (p.peerId === myPeerId ? (mode === 'practice' ? '你' : (myName || '房主')) : '玩家'),
      team: p.team >= 0 ? p.team : 0,
      k: L.k | 0, d: L.d | 0, net: (L.k | 0) - (L.d | 0),
    };
  });
  rows.sort((a, b) => (b.net - a.net) || (b.k - a.k) || (a.d - b.d));
  return rows;
}
/* v3.55：练习模式结算战绩 —— 练习没有 roster（只有本地玩家 + AI 实体），
   旧版 buildScoreRows 直接对 roster 建表得到空表 → 结算面板只剩标题，没有战绩数据。
   这里改用本地击杀台账 + 当前 planes/aaguns 建出与联机同款的表（击杀 / 阵亡 / 净击杀）。 */
export function buildPracticeScoreRows() {
  const rows = [];
  const add = (id, name, team) => {
    const L = killLedger[id] || { k: 0, d: 0 };
    rows.push({
      id, name, team: team === 1 ? 1 : 0,
      k: L.k | 0, d: L.d | 0, net: (L.k | 0) - (L.d | 0),
    });
  };
  add(myPeerId, '你', myTeam);
  for (const id in planes) add(id, botNames[id] || 'AI', planes[id].team);
  for (const id in aaguns) add(id, botNames[id] || 'AI', aaguns[id].team);
  rows.sort((a, b) => (b.net - a.net) || (b.k - a.k) || (a.d - b.d));
  return rows;
}
export function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
export function renderScoreboard(rows) {
  setSbRows(rows || []);
  const t = $('sbTable'); if (!t) return;
  if (!sbRows.length) { $('sbWrap').classList.add('hidden'); return; }
  let html = '<thead><tr><th>#</th><th>玩家</th><th>队伍</th><th>击杀</th><th>阵亡</th><th>净击杀</th></tr></thead><tbody>';
  sbRows.forEach((r, i) => {
    html += '<tr class="' + (r.id === myPeerId ? 'me' : '') + '">'
      + '<td>' + (i + 1) + '</td>'
      + '<td>' + escHtml(r.name) + '</td>'
      + '<td class="t' + (r.team === 1 ? 1 : 0) + '">' + sideLabelOf(r.team) + '</td>'
      + '<td>' + r.k + '</td><td>' + r.d + '</td>'
      + '<td class="' + (r.net >= 0 ? 'pos' : 'neg') + '">' + (r.net > 0 ? '+' + r.net : r.net) + '</td></tr>';
  });
  t.innerHTML = html + '</tbody>';
  $('sbWrap').classList.remove('hidden');
  $('btnSbTxt').classList.remove('hidden');
}
export function scoreboardText() {
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  const modeName = (modeDef() && modeDef().matchName) || '空战对决';   // 玩法名来自「游戏内」模式模块
  const myT = myTeam === 1 ? 1 : 0;
  /* v3.56：死斗平局看 matchDraw（双方同时达标时比分可能不等，例如 21:20 仍算平局） */
  const win = STATE.matchDraw ? '平局' : (STATE.s0 === STATE.s1 ? '平局' : ((myT === 0 ? STATE.s0 : STATE.s1) > (myT === 0 ? STATE.s1 : STATE.s0) ? '本队胜利' : '本队落败'));
  const L = [];
  L.push('苍穹对决 · 战后战绩');
  L.push('时间：' + stamp + '    模式：' + modeName + '    地图：' + (STATE.mapType || '-'));
  L.push('总比分：' + STATE.s0 + ' : ' + STATE.s1 + '（' + win + '）');
  L.push('');
  L.push('#   玩家          队伍      击杀   阵亡   净击杀');
  L.push('--- ------------ --------- ----- ----- ------');
  sbRows.forEach((r, i) => {
    L.push(String(i + 1).padStart(2) + '  '
      + (r.name + '            ').slice(0, 12) + '  '
      + (sideLabelOf(r.team) + '        ').slice(0, 8) + '  '
      + String(r.k).padStart(5) + ' ' + String(r.d).padStart(5) + ' '
      + String(r.net > 0 ? '+' + r.net : r.net).padStart(6));
  });
  L.push('');
  L.push(mode === 'practice'
    ? '净击杀 = 击杀 − 阵亡；数据来源：本地击杀台账（练习模式）'
    : '净击杀 = 击杀 − 阵亡；数据来源：房主权威击杀台账（比赛中每 3 秒同步，赛后以最终台账为准）');
  return L.join('\r\n');
}
export function fileStamp() {
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes());
}
// 下载：一律走 Blob + <a download>（v3.32.7 安卓版下线，原生的分块写文件桥一并移除）
export function downloadFile(name, text) {
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
    return true;
  } catch (e) { return false; }
}
export function downloadScoreboard() {
  if (!sbRows.length) { menuToast('暂无战绩数据', '#ffd76b', 2.2); return; }
  const nm = '苍穹对决_战绩_' + fileStamp() + '.txt';
  if (downloadFile(nm, scoreboardText())) menuToast('已导出 ' + nm, '#7CFC98', 2.4);
  else menuToast('导出失败，请改用网页版', '#ff7a6b', 2.6);
}
