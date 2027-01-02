// js/lobby.js — 选图大厅 + 主菜单按钮（v3.4.1 从 main.js 抽出）
// 地图卡/阵营卡动态渲染（名字与八字介绍来自 js/world/ 地图文件）、联机选图大厅、
// 主菜单玩法切换与练习模式面板。跨模块仅运行时函数调用（startPickPhase/startPractice 在 main.js）。
import {
  gamemode, setGamemode, mode, iAmHost, STATE, setLobbyPickedMap, setMapLobbyTimerId,
  meIsAAGun, myAAGun, meAAGun, aaguns,
  isRefHost } from './state.js?v=1631';
import { AAGUN_BODY_R, DM_KILL_TARGET, DM_KILL_TARGET_MIN, DM_KILL_TARGET_MAX } from './config.js?v=1631';
import { modeField, loadMode, modeList } from './mode.js?v=1631';   // 模式读取器/装载器
import { $, banner } from './hud.js?v=1631';
import { audio } from './core.js?v=1631';
import { clearMenuProps, showMenuScene } from './scene3d.js?v=1631';
import { backToMenu } from './reset.js?v=1631';   // 软重置（返回菜单不刷新）
import { startPractice } from './match.js?v=1631';
import { startPickPhase } from './pick.js?v=1631';
import { scheduleBackToMenu } from './netclose.js?v=1631';

/* ================= 选图大厅（主机选图广播） ================= */
const MP_PANEL_IDS = ['practicePanel', 'hostPanel', 'joinPanel', 'mmPanel', 'mapLobbyPanel'];

export function hideAllPanels() {
  MP_PANEL_IDS.concat(['pickPanel']).forEach(id => { const el = $(id); if (el) el.classList.add('hidden'); });
  const mb = $('menuBoxBody'); if (mb) mb.style.display = 'none';
  const mp = $('mpPage'); if (mp) { mp.classList.add('hidden'); mp.classList.remove('mpInLobby'); }
  try { document.body.classList.remove('mpOpen'); } catch (e) {}
  const hp = $('helpPanel'); if (hp) hp.classList.add('hidden');
}

// 全屏独立模式页：只显示指定子页（大厅顶部玩法卡与底部按钮被不透明全屏层完全隔离，点不到）
export function showMpSub(subId) {
  const page = $('mpPage');
  if (!page) return;
  for (const id of MP_PANEL_IDS) { const el = $(id); if (el) el.classList.toggle('hidden', id !== subId); }
  const m = $('menu'); if (m) m.classList.remove('hidden');
  const mb = $('menuBoxBody'); if (mb) mb.style.display = 'none';
  page.classList.toggle('mpInLobby', subId === 'mapLobbyPanel');
  page.classList.remove('hidden');
  try { document.body.classList.add('mpOpen'); } catch (e) {}
  document.querySelectorAll('#mpTabs .mpTab').forEach(t => t.classList.toggle('sel', t.dataset.mp === subId));
  syncMpCurGmLabel();
}

export function isMpPageOpen() {
  const mp = $('mpPage');
  return !!(mp && !mp.classList.contains('hidden'));
}

// 全屏独立页只展示当前玩法名称（纯文本，不提供第二处玩法选择；换玩法须回大厅选择后再进）
function syncMpCurGmLabel() {
  const el = $('mpCurGmName');
  if (!el) return;
  const meta = (modeList() || []).find(m => m.id === gamemode);
  el.textContent = (meta && meta.name) || gamemode || '';
}

/* 用户定案（v4.2.0）：切到浏览器其它标签页、最小化、Alt+Tab 或切到 Windows 其它软件后台【不断连】，
   方便玩家切出去复制邀请码/发给好友。只有主动关闭联机页（返回/断开并返回）或在全屏页内互切标签才断开所有连接。 */
export function showMenuBox() { const mb = $('menuBoxBody'); if (mb) mb.style.display = ''; }

// 阵营已定 → 正式开局前的短暂等待窗口（2.5s）：仍停在全屏独立页内，隐藏地图卡与重设按钮，绝不裸露主大厅
export function showMpPreparing(titleText, statusText) {
  if (STATE.started) return;
  showMpSub('mapLobbyPanel');
  $('mapLobbyTitle').textContent = titleText || '准备开战';
  $('mapLobbyStatus').textContent = statusText || '即将开始游戏…';
  const lc = $('lobbyMapChoice'); if (lc) lc.style.display = 'none';
  const rr = $('lobbyRePickRow'); if (rr) rr.classList.add('hidden');
  const bk = $('btnBackFromMapLobby'); if (bk) bk.textContent = '断开并返回';
  const pk = $('pickPanel'); if (pk) pk.classList.add('hidden');
}
// 地图卡片动态渲染：名字/介绍来自**当前模式包**的 maps.js（MODE.maps），
// 新增/删除地图只改 js/modes/<模式>/maps/ + maps.js，大厅无需改一行代码。
// （v2.4.1 修复：兜底分支原写成 $('#'+id)，$ 是 getElementById 不带 #，导致单层结构的
//   #lobbyMapChoice 两路都查空 → 选图大厅一张卡都不渲染）
export function renderMapCards(containerId, onPick) {
  const box = document.querySelector('#' + containerId + ' .mapChoice') || document.getElementById(containerId);
  if (!box) return;
  box.innerHTML = '';
  for (const m of (modeField('maps', []) || [])) {
    const card = document.createElement('div');
    card.className = 'mapCard';
    card.dataset.map = m.id;
    const nm = document.createElement('div'); nm.className = 'mapName'; nm.textContent = m.name;
    const ds = document.createElement('div'); ds.className = 'mapDesc'; ds.textContent = m.desc;
    card.append(nm, ds);
    card.onclick = () => {
      box.querySelectorAll('.mapCard').forEach(c => c.classList.remove('sel'));
      card.classList.add('sel');
      onPick(m);
    };
    box.appendChild(card);
  }
}
// 阵营卡片动态渲染：空战 = 红队/蓝队（出生空域南北对换），防空车 = 飞机/防空车
export function renderSideCards(containerId, onPick) {
  const box = document.querySelector('#' + containerId + ' .sideChoice') || document.getElementById(containerId);
  if (!box) return;
  box.innerHTML = '';
  // 阵营卡片来自当前模式包（js/modes/<目录>/index.js 的 MODE.sides）；未加载时退回空战默认
  const sides = modeField('sides', [
    { side: 0, name: '🔴 红队', desc: '南侧空域\n向北突进' },
    { side: 1, name: '🔵 蓝队', desc: '北侧空域\n向南压制' }]);
  for (const s of sides) {
    const card = document.createElement('div');
    card.className = 'sideCard';
    card.dataset.side = s.side;
    const nm = document.createElement('div'); nm.className = 'sideName'; nm.textContent = s.name;
    const ds = document.createElement('div'); ds.className = 'sideDesc'; ds.innerHTML = s.desc.replace('\n', '<br>');
    card.append(nm, ds);
    card.onclick = () => {
      box.querySelectorAll('.sideCard').forEach(c => c.classList.remove('sel'));
      card.classList.add('sel');
      onPick(s.side);
    };
    box.appendChild(card);
  }
}
// 联机模式：P2P 接通后主机选图、广播给对方
// 统一流程（v2.4）：所有玩法、所有规模都先选图 → 再进选阵营 → 开局
export function startMapLobby() {
  if (mode !== 'net') return;
  if (STATE.mapFinalized) return;
  STATE.mapFinalized = true;     // 防止重复进入
  clearMenuProps();              // 进入正式流程：清掉菜单 3D 展示实体。否则房主选图 rebuildWorld
                                 // 换地图后，展示飞机仍挂在场景里的旧坐标（base 跑道）——
                                 // 空战选海岛/都市后那个点成了海面/街区，选阵营展示的 2.5s 空窗
                                 // 会看到"水上飘着的飞机"（防空车因唯一地图恰好还是 base 而未穿帮）
  showMpSub('mapLobbyPanel');
  // 对局规则提示（v3.15）：加入方在选图阶段就能看到本房是歼灭还是死斗
  const ruleTag = STATE.matchType === 'dm' ? ' · 死斗（先到 ' + (STATE.killTarget || DM_KILL_TARGET) + ' 杀）' : '';
  if (iAmHost) {
    if (isRefHost) {
      // 服务器纯裁判房主：自动随机选一张地图进入分配阵营（无需人工点选）
      const maps = modeField('maps', []) || [];
      const m = maps.length ? maps[Math.floor(Math.random() * maps.length)] : { id: STATE.mapType || 'base' };
      $('mapLobbyTitle').textContent = modeField('lobbyTitle', '选择地图');
      $('mapLobbyStatus').textContent = '服务器自动选图：' + (m.name || m.id);
      $('lobbyMapChoice').style.display = 'none';
      setLobbyPickedMap(m.id);
      STATE.mapType = m.id;
      startPickPhase();
      try { if (window.__onRefPickStart) window.__onRefPickStart(); } catch (e) {}
      return;
    }
    $('mapLobbyTitle').textContent = modeField('lobbyTitle', '选择地图');
    $('mapLobbyStatus').textContent = ruleTag ? ruleTag.slice(3) : '';
    $('lobbyMapChoice').style.display = '';
    renderMapCards('lobbyMapChoice', (m) => {
      setLobbyPickedMap(m.id);     // 只记录：换图推迟到「完成阵营分配 → 开战瞬间」（与加入方对齐）
      startPickPhase();          // 所有玩法/规模都走选阵营（1v1 也分红蓝 / 飞机防空车）
    });
  } else {
    $('mapLobbyTitle').textContent = '等待主机选择地图';
    $('mapLobbyStatus').textContent = ruleTag ? ruleTag.slice(3) : '';
    // 非房主：从一开始就完全隐藏地图选择卡片
    $('lobbyMapChoice').style.display = 'none';
    // 超时兜底：仅防主机冻结失联（不可提前开局，否则选阵营 45s 窗口内会抢跑且地图错误）
    setMapLobbyTimerId(setTimeout(() => { if (!STATE.started) { banner('主机长时间未响应，请重新加入', '#ff7a6b', 3); scheduleBackToMenu(2200, () => backToMenu()); } }, 60000));
  }
}

// 防空车之间的碰撞体积：不扣血、不判死，只挡路（用户 2026-09-29 定）。
// 实现要点：
//  · 半径取车体半长（与弱点盒「车体 r: 2.65」一致），两车阈值 = 2×2.65 ≈ 5.3m
//  · 只推「自己」这一台：远端车的坐标来自房主快照（20Hz），本地推它会被快照拉回去 → 抖动；
//    两端各自推自己 → 双方自然并排停住，且与现有地形碰撞一样是"回退到上一帧位置"的手感
//  · 只在本地车移动时调用（位置只有移动时才变），无伤害、无击杀、不参与任何权威结算
export function blockedByAAGun() {
  if (!meIsAAGun || !myAAGun || !meAAGun) return false;
  const p = myAAGun.group.position;
  const lim = (AAGUN_BODY_R * 2) * (AAGUN_BODY_R * 2);
  for (const id in aaguns) {
    const ag = aaguns[id];
    if (!ag || !ag.aagun || ag === meAAGun || !ag.alive) continue;
    const q = ag.aagun.group.position;
    const dx = p.x - q.x, dz = p.z - q.z;
    if (dx * dx + dz * dz < lim) return true;   // 只算水平距离：贴地行驶，高度差无意义
  }
  return false;
}

/* ================= 主菜单按钮 ================= */
/* 玩法选择：COD 式折叠卡片带（v3.32.9）
   - 卡片仍然由 /js/modes.json 渲染（增删 js/modes/ 文件夹即可，HTML 不写死）
   - 滚轮 / 拖动 / 左右箭头切换；右上角按钮把整条收成一颗药丸（看 3D 场景时用）
   - ★ 保留 .gmPill[data-gm] 契约：自动化脚本、setMenuGm、各模式的大厅逻辑都按它找卡片 */
let gmDeckBound = false;

function gmTrack() { return document.getElementById('menuGmTabs'); }

/* 把卡片滚到可视区中间（COD 的选中项永远居中） */
function centerGmCard(card, instant) {
  const track = gmTrack();
  if (!track || !card) return;
  const r = card.getBoundingClientRect(), br = track.getBoundingClientRect();
  const left = track.scrollLeft + (r.left - br.left) - (br.width - r.width) / 2;
  track.scrollTo({ left: Math.max(0, left), behavior: instant ? 'auto' : 'smooth' });
}

/* 高亮 / 箭头可用状态 / 折叠药丸上的当前玩法名，统一在这里同步 */
function syncGmDeck(instant) {
  const track = gmTrack();
  if (!track) return;
  const cards = [...track.querySelectorAll('.gmPill')];
  const cur = cards.find(c => c.classList.contains('on')) || null;
  const now = document.getElementById('gmNow');
  if (now && cur) {
    const label = now.querySelector('span');
    const name = cur.querySelector('.t') ? cur.querySelector('.t').textContent : cur.textContent;
    if (label && label.textContent !== name) label.textContent = name;
    const accent = cur.style.getPropertyValue('--accent');
    if (accent) now.style.setProperty('--accent', accent);
  }
  const i = cur ? cards.indexOf(cur) : -1;
  const prev = document.getElementById('gmPrev'), next = document.getElementById('gmNext');
  if (prev) prev.disabled = i <= 0;
  if (next) next.disabled = i < 0 || i >= cards.length - 1;
  if (cur) centerGmCard(cur, instant);
}

function bindGmDeck() {
  if (gmDeckBound) return;
  gmDeckBound = true;
  const track = gmTrack();
  const deck = document.getElementById('gmDeck');
  if (!track || !deck) return;
  const step = (dir) => {
    const cards = [...track.querySelectorAll('.gmPill')];
    const i = cards.findIndex(c => c.classList.contains('on'));
    const t = cards[Math.max(0, Math.min(cards.length - 1, i + dir))];
    if (t && t.dataset.gm !== gamemode) setMenuGm(t.dataset.gm);
  };
  const bp = document.getElementById('gmPrev'); if (bp) bp.onclick = () => step(-1);
  const bn = document.getElementById('gmNext'); if (bn) bn.onclick = () => step(1);
  const bf = document.getElementById('gmFold');
  const bNow = document.getElementById('gmNow');
  if (bf) bf.onclick = () => { deck.classList.add('folded'); };
  if (bNow) bNow.onclick = () => { deck.classList.remove('folded'); syncGmDeck(false); };
  /* 滚轮：竖向滚轮 → 横向滑动（普通鼠标没有横向滚轮，也能翻卡片） */
  track.addEventListener('wheel', (e) => {
    const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!d) return;
    e.preventDefault();
    track.scrollLeft += d;
  }, { passive: false });
  /* 拖动 / 划动：手机与触控板都能直接拨 */
  let down = false, sx = 0, sl = 0, moved = 0;
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    down = true; moved = 0; sx = e.clientX; sl = track.scrollLeft;
    track.classList.add('dragging');
  });
  const end = () => { down = false; track.classList.remove('dragging'); };
  window.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - sx;
    if (Math.abs(dx) > moved) moved = Math.abs(dx);
    track.scrollLeft = sl - dx;
  });
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  /* 拖动结束后那一下 click 不算"点卡片" */
  track.addEventListener('click', (e) => {
    if (moved > 6) { e.preventDefault(); e.stopPropagation(); }
  }, true);
}

// 玩法卡片：从 /js/modes.json 清单渲染（增删 js/modes/ 里的文件夹 → 大厅自动多/少一张卡片）
export function renderModeTabs() {
  const bar = document.getElementById('menuGmTabs');
  if (!bar) return;
  bar.innerHTML = '';
  const list = modeList();
  list.forEach((m, i) => {
    const b = document.createElement('button');
    b.className = 'gmPill' + (m.id === gamemode ? ' on' : '');
    b.dataset.gm = m.id;
    if (m.accent) b.style.setProperty('--accent', m.accent);
    const no = document.createElement('i'); no.className = 'n';
    no.textContent = String(i + 1).padStart(2, '0');
    const nm = document.createElement('b'); nm.className = 't'; nm.textContent = m.name;
    const ds = document.createElement('span'); ds.className = 'd'; ds.textContent = m.tagline || '';
    b.append(no, nm, ds);
    b.title = m.name;
    b.onclick = () => setMenuGm(m.id);
    bar.appendChild(b);
  });
  bindGmDeck();
  syncGmDeck(true);
}

// 切换玩法：先清上一模式的展示件（归属正确），再按需加载新模式，最后切 3D 展示
let modeSwitch = null;                   // 当前切换的 Promise（大按钮在切换期间禁用）
let switchSeq = 0;                       // 切换序号：只让最后一次切换决定菜单 3D

export async function setMenuGm(gm) {
  // 任何联机/练习二级窗口开着时切顶部玩法卡：关闭小窗口并断开所有连接（与关闭窗口规则一致）
  const openIds = ['practicePanel', 'hostPanel', 'joinPanel', 'mmPanel', 'mapLobbyPanel', 'pickPanel'];
  const anySubOpen = isMpPageOpen() || openIds.some(id => { const el = $(id); return el && !el.classList.contains('hidden'); });
  if (anySubOpen && !STATE.started) backToMenu({ silent: true });
  const seq = ++switchSeq;
  setGamemode(gm);
  try { window.dispatchEvent(new CustomEvent('sd-gm-change', { detail: gm })); } catch (e) {}   // 通知匹配面板同步当前玩法
  document.querySelectorAll('#menuGmTabs .gmPill').forEach(p => p.classList.toggle('on', p.dataset.gm === gm));
  syncGmDeck(false);   // v3.32.9：选中项居中 + 折叠药丸改名 + 左右箭头可用状态
  syncMpCurGmLabel();
  const run = (async () => {
    const def = await loadMode(gm);      // 按需取用：切到该玩法才加载它的模式包
    if (seq !== switchSeq) return;       // 快速连点：已有更新的切换，别再改场景
    if (!def || def.id !== gm) return;
    // 不在加载前清场：旧展示件先留着，新模式就绪后 showMenuScene 内部按 menuPropOwner 一次性换场，
    // 避免慢网络下大厅出现 1~2 秒"空跑道"的空窗
    showMenuScene(def.menu.scene);       // 本模式自己的菜单 3D 展示（内部 clearMenuProps）
  })();
  modeSwitch = run;
  try { await run; } finally {
    if (modeSwitch === run) modeSwitch = null;
  }
}

// 练习模式（v2.4 与联机同流程）：先选地图、再选阵营，选齐后点「开始战斗」
// v3.44：再加「规模（1v1/3v3/5v5）」与「AI 难度（低/中/高）」
// v3.54：再加「规则（歼灭 / 死斗）」—— 死斗与联机房间同一套（阵亡后重生 + 击杀目标可自调）
let practiceSel = { map: null, side: -1, size: 2, diff: 'mid', rule: 'elim', kill: DM_KILL_TARGET };
function practiceSizeLabel(n) { return n >= 10 ? '5v5' : (n >= 6 ? '3v3' : '1v1'); }
function practiceDiffLabel(k) { return k === 'low' ? '低' : (k === 'high' ? '高' : '中'); }
/* 击杀目标夹紧 —— 与联机 sdp.js 的 clampKillTarget 同一区间（1~100），
   练习模式没有"房主"，直接本地夹紧即可 */
function clampPracticeKill(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return DM_KILL_TARGET;
  return Math.max(DM_KILL_TARGET_MIN, Math.min(DM_KILL_TARGET_MAX, n));
}
function practiceRuleLabel(k, kill) {
  return k === 'dm' ? '死斗（先到 ' + clampPracticeKill(kill) + ' 杀）' : '歼灭（五局三胜）';
}
/* v3.55：状态行的进入动词按玩法区分 —— 只有纯空战玩法说「升空」；
   含陆地载具的玩法（防空车突袭 / 直升机突袭 / 坦克对决）说「进入战场」。
   判据用模式契约：groundBoth（坦克，两队都开地面载具）或 groundTeam >= 0（单边地面载具）。 */
function practiceEnterVerb() {
  const hasGround = !!modeField('groundBoth', false) || (modeField('groundTeam', -1) >= 0);
  return hasGround ? '进入战场' : '升空';
}
function updatePracticeStart() {
  const ok = !!practiceSel.map && practiceSel.side >= 0;
  const btn = $('btnPracticeStart');
  if (btn) btn.disabled = !ok;
  const st = $('practiceStatus');
  if (st) {
    st.textContent = ok
      ? (practiceSizeLabel(practiceSel.size) + ' · ' + practiceRuleLabel(practiceSel.rule, practiceSel.kill)
        + ' · AI 难度「' + practiceDiffLabel(practiceSel.diff) + '」 · 点「开始战斗」' + practiceEnterVerb())
      : '选择地图与阵营后开始';
  }
  /* 击杀目标只在「死斗」下有意义：歼灭是五局三胜，没有击杀目标这回事 */
  const ktRow = $('practiceKillTargetRow');
  if (ktRow) ktRow.classList.toggle('hidden', practiceSel.rule !== 'dm');
}
function bindPracticeChoices() {
  const sizeBox = $('practiceSizeChoice');
  if (sizeBox) {
    sizeBox.querySelectorAll('.sizeCard').forEach((c) => {
      c.classList.toggle('sel', (+c.dataset.size) === practiceSel.size);
      c.onclick = () => {
        practiceSel.size = (+c.dataset.size) || 2;
        sizeBox.querySelectorAll('.sizeCard').forEach((x) => x.classList.toggle('sel', x === c));
        updatePracticeStart();
      };
    });
  }
  const diffBox = $('practiceDiffChoice');
  if (diffBox) {
    diffBox.querySelectorAll('.sizeCard').forEach((c) => {
      c.classList.toggle('sel', c.dataset.diff === practiceSel.diff);
      c.onclick = () => {
        practiceSel.diff = c.dataset.diff || 'mid';
        diffBox.querySelectorAll('.sizeCard').forEach((x) => x.classList.toggle('sel', x === c));
        updatePracticeStart();
      };
    });
  }
  /* v3.54：对局规则（歼灭 / 死斗）—— 标题行内的胶囊，死斗走联机同一套重生与计分 */
  const ruleBox = $('practiceRuleChoice');
  if (ruleBox) {
    ruleBox.querySelectorAll('.rulePill').forEach((c) => {
      c.classList.toggle('sel', (c.dataset.rule || 'elim') === practiceSel.rule);
      c.onclick = () => {
        practiceSel.rule = c.dataset.rule === 'dm' ? 'dm' : 'elim';
        ruleBox.querySelectorAll('.rulePill').forEach((x) => x.classList.toggle('sel', x === c));
        updatePracticeStart();
      };
    });
  }
  /* v3.54.1：击杀目标步进器（数字框 + 加减）—— 与联机房间同一个 1~100 区间 */
  const num = $('practiceKillTargetNum');
  const syncKill = (v, force) => {
    practiceSel.kill = clampPracticeKill(v);
    /* force = 明确提交（回车/失焦/加减按钮）→ 一定写回夹紧后的值；
       打字过程中（oninput）不抢光标也不改内容，允许暂时越界。 */
    if (num && (force || document.activeElement !== num)) num.value = String(practiceSel.kill);
    updatePracticeStart();
  };
  if (num) {
    num.value = String(clampPracticeKill(practiceSel.kill));
    num.oninput = () => {                       // 打字过程不夹紧，别抢光标
      const v = parseInt(num.value, 10);
      if (isFinite(v)) { practiceSel.kill = v; updatePracticeStart(); }
    };
    num.onchange = () => syncKill(num.value, true);   // 回车/失焦 → 夹紧并回显
    num.onblur = () => syncKill(num.value, true);
  }
  const minus = $('pktMinus'), plus = $('pktPlus');
  if (minus) minus.onclick = () => syncKill(clampPracticeKill(practiceSel.kill) - 1, true);
  if (plus) plus.onclick = () => syncKill(clampPracticeKill(practiceSel.kill) + 1, true);
}
export function refreshPracticePanel() {
  practiceSel = {
    map: null, side: -1,
    size: practiceSel.size || 2,
    diff: practiceSel.diff || 'mid',
    rule: practiceSel.rule === 'dm' ? 'dm' : 'elim',
    kill: clampPracticeKill(practiceSel.kill),
  };
  renderMapCards('practiceMapChoice', (m) => { practiceSel.map = m.id; updatePracticeStart(); });
  renderSideCards('practiceSideChoice', (side) => { practiceSel.side = side; updatePracticeStart(); });
  bindPracticeChoices();
  updatePracticeStart();
}
/* 帮助弹层：网页版已把它移到落地页「游戏指南」，这里保留判空绑定兼容老页面。
   必须判空再绑 —— 拿不到元素时直接 $('btnHelp').onclick 会抛 TypeError，整个模块初始化中断。 */
const bh = $('btnHelp'), bch = $('btnCloseHelp');
if (bh) bh.onclick = () => { hideAllPanels(); const hp = $('helpPanel'); if (hp) hp.classList.remove('hidden'); };
if (bch) bch.onclick = () => { hideAllPanels(); };
$('btnPractice').onclick = async () => {
  // 从任何联机窗口切到「练习模式」：立即断开全部联机连接/信令/匹配队列
  backToMenu({ silent: true, keepScene: true, keepPanels: true });
  if (modeSwitch) { try { await modeSwitch; } catch (e) {} }   // 模式还没切完就点了练习：等它切完
  /* 页面刚打开、初始模式包还在加载时就点「练习模式」：modeDef 还是空的，
     地图卡会渲染成 0 张且之后没人补渲染。这里补一次 loadMode（已加载时是空操作）。 */
  if (!(modeField('maps', []) || []).length) { try { await loadMode(gamemode); } catch (e) {} }
  audio.init(); audio.resume();
  refreshPracticePanel();
  showMpSub('practicePanel');
};
{ const b = $('btnBackFromPractice'); if (b) b.onclick = () => backToMenu(); }
// 全屏独立页头部：返回大厅 + 四个标签切换（切换标签直接复用主按钮的完整清理与初始化流程）
{
  const mpBack = $('mpBackLobby'); if (mpBack) mpBack.onclick = () => backToMenu();
  const tabBtn = { practicePanel: 'btnPractice', hostPanel: 'btnHost', joinPanel: 'btnJoin', mmPanel: 'btnMm' };
  document.querySelectorAll('#mpTabs .mpTab').forEach((t) => {
    t.onclick = () => {
      if (t.classList.contains('sel')) return;   // 点当前已激活标签不重置页面
      audio.init(); audio.resume();
      const b = $(tabBtn[t.dataset.mp] || 'btnPractice');
      if (b && b.onclick) b.onclick.call(b);
    };
  });
}
{ const b = $('btnBackFromMapLobby'); if (b) b.onclick = () => backToMenu(); }
$('btnPracticeStart').onclick = () => {
  if (!practiceSel.map || practiceSel.side < 0) return;
  startPractice(gamemode, practiceSel.side, practiceSel.map, practiceSel.size, practiceSel.diff,
    practiceSel.rule, clampPracticeKill(practiceSel.kill));
};
