// js/hud.js — HUD 与提示层（v3.4 从 main.js 抽出）
// 职责：DOM 元素引用、横幅/浮层提示（banner/subBanner/menuToast）、命中提示（showPart/showHitmark）、
//       比分圆点（updateScore）、击杀播报（addKillFeed/clearKillFeed）、提示计时器（tickHudTimers）
import { STATE, roster, myPeerId, myName, mode, botNames } from './state.js?v=1599';
import { WIN_ROUNDS, KILL_FEED_MAX, KILL_FEED_TTL } from './config.js?v=1599';

/* ================= DOM ================= */
export const $ = (id) => document.getElementById(id);
export const hud = $('hud'), menu = $('menu'), pauseEl = $('pause');
export const hpFill = $('hpFill'), foeHpFill = $('foeHpFill'), hpLabel = $('hpLabel');
export const speedVal = $('speedVal'), altVal = $('altVal');
export const bannerEl = $('banner'), subBannerEl = $('subBanner'), warnEl = $('warn');
export const hitmarkEl = $('hitmark'), partHitEl = $('partHit'), dmgFlashEl = $('dmgFlash');
export const pipsMeEl = $('pipsMe'), pipsFoeEl = $('pipsFoe'), scoreTextEl = $('scoreText');
export const roundLabelEl = $('roundLabel');
export const matchPanel = $('matchPanel'), matchTitle = $('matchTitle'), matchSub = $('matchSub');
export const fpsValEl = $('fpsVal'), pingValTextEl = $('pingValText');
export const planeReticle = $('planeReticle');
export const rosterPanel = $('rosterPanel'), rosterMineUnits = $('rosterMineUnits'), rosterFoeUnits = $('rosterFoeUnits');
export const killValEl = $('killVal');

/* 常规准星（小准星 #crosshair + 大准星 #planeReticle）的显隐，统一从这里改。
   ★ 各模式在开镜 / 投弹视角会临时隐藏它们，回菜单时模式自己的 sessionEnd 必须还原 ——
   内联 display:none 一旦残留会跨模式带过去。典型症状：玩过直升机（投弹视角）再进
   「防空车突袭 · 练习 · 防空车」，整局看不到准星（该模式从不碰准星，没人把它打开）。 */
export function setReticleVisible(v) {
  const ch = document.getElementById('crosshair');
  const pr = document.getElementById('planeReticle');
  if (ch) ch.style.display = v ? '' : 'none';
  if (pr) pr.style.display = v ? '' : 'none';
}

/* ================= 开镜视角「外框」皮肤（v3.32.6） =================
   四台载具的开镜界面（飞机机炮瞄准镜 / 防空车高炮指挥镜 / 直升机机头枪镜 / 坦克车长观察镜）
   共用这一套外框：暗角 + 镜片反光 + 左上标题 + 右上状态灯 + 左下读数 + 右下弹药 + 装填条 + 底部提示。
   **分划本身归各自载具**：飞机/防空车在 plane.js / aagun.js，直升机在 heli.js，坦克在模式包 ——
   因为它们各自的准星形状是载具特征，换载具就该换分划，外框才是统一语言。
   配色：各载具给自己的根元素设 `--sc`（飞机冷白青 / 防空车军绿 / 直升机青绿 / 坦克黄绿）。 */
let _scopeSkin = false;
/* v3.46：这段样式里还有 body.spectating（观战收 HUD），不能再等"第一次开镜"才注入 ——
   进对局时就挂上，否则没见过瞄准镜的这一局，观战时的准星/血条根本收不掉。 */
if (typeof document !== 'undefined') ensureScopeSkin();
export function ensureScopeSkin() {
  if (_scopeSkin || typeof document === 'undefined') return;
  _scopeSkin = true;
  const st = document.createElement('style');
  st.id = 'scopeSkinCss';
  st.textContent = `
  /* 开镜时把普通 HUD 收起来（不写内联 display：内联残留会跟着进下一个模式）。
     用 !important 压过 #weaponHud 每帧写的 display:block。 */
  body.aimScope #stats,body.aimScope #weaponHud,body.aimScope #zoomTip,
  body.aimScope #mmWrap,body.aimScope #crosshair,body.aimScope #planeReticle{display:none!important}
  /* v3.46：阵亡观战时自己的 HUD 必须收掉（准星/血条/武器条/受击闪光全都挡镜头）。
     战术地图与顶部队伍状态栏保留 —— 观战时要看局势。 */
  body.spectating #stats,body.spectating #weaponHud,body.spectating #zoomTip,
  body.spectating #crosshair,body.spectating #planeReticle,
  body.spectating #hitmark,body.spectating #partHit,body.spectating #dmgFlash{display:none!important}
  .asBox{position:fixed;inset:0;z-index:44;display:none;pointer-events:none;overflow:hidden;
    font-family:"Noto Sans SC","PingFang SC",system-ui,sans-serif;color:var(--sc,#cfe9ff);
    -webkit-user-select:none;user-select:none}
  .asBox.on{display:block}
  .asBox .asVig{position:absolute;inset:0;
    background:radial-gradient(circle at 50% 50%,rgba(0,0,0,0) 32%,rgba(3,10,16,.42) 60%,rgba(1,4,8,.94) 100%)}
  .asBox .asGlare{position:absolute;inset:0;
    background:linear-gradient(118deg,rgba(255,255,255,.07) 0 24%,rgba(255,255,255,.02) 33%,rgba(255,255,255,0) 42% 100%)}
  .asBox .asRing{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);
    width:min(84vh,84vw);height:min(84vh,84vw)}
  .asBox .asRing>svg{display:block;width:100%;height:100%;
    filter:drop-shadow(0 0 2px rgba(0,0,0,.95)) drop-shadow(0 0 1px rgba(0,0,0,.85))}
  .asBox .asTop{position:absolute;left:30px;top:24px;font-size:12px;font-weight:600;line-height:1.4;
    letter-spacing:.06em;text-shadow:0 1px 8px rgba(0,0,0,.9);opacity:.92}
  .asBox .asTop b{font-size:15px;font-weight:700;letter-spacing:.12em}
  .asBox .asTop em{display:block;font-style:normal;font-size:9px;letter-spacing:.3em;opacity:.45;margin-top:4px}
  .asBox .asStat{position:absolute;right:30px;top:27px;display:flex;align-items:center;gap:8px;
    font-size:11px;letter-spacing:.14em;opacity:.8;text-shadow:0 1px 8px rgba(0,0,0,.9)}
  .asBox .asStat i{width:6px;height:6px;border-radius:50%;background:currentColor;
    box-shadow:0 0 9px currentColor;animation:asPulse 1.8s ease-in-out infinite}
  @keyframes asPulse{0%,100%{opacity:.22}50%{opacity:1}}
  .asBox .asData{position:absolute;left:32px;bottom:30px;display:flex;gap:28px}
  .asBox .asData .c{min-width:60px}
  .asBox .asData .lb{display:block;font-style:normal;font-size:10px;letter-spacing:.2em;opacity:.5;margin-bottom:3px}
  .asBox .asData b{font-size:22px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;
    letter-spacing:.02em;text-shadow:0 0 14px rgba(0,0,0,.75)}
  .asBox .asData b i{font-style:normal;font-size:10px;font-weight:400;opacity:.55;margin-left:3px}
  .asBox .asAmmo{position:absolute;right:32px;bottom:30px;text-align:right}
  .asBox .asAmmo span{display:block;font-size:10px;letter-spacing:.2em;opacity:.55;margin-bottom:4px}
  .asBox .asAmmo b{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
  .asBox .asAmmo i{font-style:normal;font-size:11px;opacity:.55;margin-left:5px}
  .asBox.reloading .asAmmo b{color:#ffc46b}
  .asBox .asReload{position:absolute;left:50%;bottom:66px;width:200px;height:3px;border-radius:2px;
    transform:translateX(-50%);background:rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.14);
    overflow:hidden;display:none}
  .asBox .asReload.on{display:block}
  .asBox .asReload i{display:block;height:100%;width:0;background:currentColor;opacity:.8;
    box-shadow:0 0 8px currentColor}
  .asBox .asHint{position:absolute;left:50%;bottom:28px;transform:translateX(-50%);
    font-size:11px;letter-spacing:.12em;opacity:.42;white-space:nowrap}
  `;
  document.head.appendChild(st);
}

export let bannerTimer = 0, partHitTimer = 0, hitmarkTimer = 0;

export function banner(text, color = '#fff', dur = 2.2) {
  bannerEl.textContent = text; bannerEl.style.color = color; bannerEl.style.opacity = 1; bannerTimer = dur;
}
export function subBanner(text, dur = 2.2) {
  subBannerEl.textContent = text; subBannerEl.style.opacity = text ? 1 : 0;
  if (dur > 0) setTimeout(() => { subBannerEl.style.opacity = 0; }, dur * 1000);
}
// 菜单阶段也能看见的通知。banner/subBanner 都挂在 HUD 里，菜单打开时 HUD 整体隐藏
// → 「有人掉线」「你的阵营」这类大厅提示曾经完全不可见（实测踩过），所以走 body 级浮层。
export let menuToastEl = null, menuToastTimer = 0;
export function menuToast(text, color = '#ffd76b', dur = 3) {
  if (!menuToastEl) {
    menuToastEl = document.createElement('div');
    menuToastEl.style.cssText = 'position:fixed;left:50%;top:16%;transform:translateX(-50%);z-index:120;'
      + 'padding:10px 18px;border-radius:10px;background:rgba(10,22,38,.88);'
      + 'font:600 15px/1.5 "Noto Sans SC","PingFang SC",sans-serif;color:#fff;'
      + 'box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:none;transition:opacity .25s;text-align:center;max-width:86vw;';
    document.body.appendChild(menuToastEl);
  }
  menuToastEl.textContent = text;
  menuToastEl.style.color = color;
  menuToastEl.style.opacity = '1';
  clearTimeout(menuToastTimer);
  menuToastTimer = setTimeout(() => { menuToastEl.style.opacity = '0'; }, dur * 1000);
}
/* color 可选：切换武器这类"操作反馈"用 HUD 的浅蓝（与整体 UI 统一），
   命中/跳弹/溅射这类"战斗反馈"保持默认暖黄。 */
export function showPart(text, color) {
  partHitEl.textContent = text;
  partHitEl.style.color = color || '#ffd27a';
  partHitEl.style.textShadow = color ? ('0 0 8px ' + color + '80') : '';
  partHitEl.style.opacity = 1;
  partHitTimer = 0.8;
}
export function showHitmark(kill) { hitmarkEl.classList.toggle('kill', !!kill); hitmarkEl.style.opacity = 1; hitmarkTimer = 0.13; }
/* 误伤队友警示（v3.5.1）：只要对队友造成伤害就弹出，屏幕中下方醒目红字，1.4s 淡出。
   用 body 级浮层而不是写进 HUD DOM —— 不占页面结构、也不会被 hideAllPanels 漏掉
   （与 menuToast 同思路，但定位在下方）。 */
export let ffWarnEl = null, ffWarnTimer = 0;
export function showFriendlyFire() {
  if (!ffWarnEl) {
    ffWarnEl = document.createElement('div');
    ffWarnEl.style.cssText = 'position:fixed;left:50%;bottom:17%;transform:translateX(-50%);z-index:60;'
      + 'padding:8px 22px;border-radius:999px;background:rgba(122,22,16,.84);border:1px solid rgba(255,124,96,.6);'
      + 'font:700 17px/1.4 "Noto Sans SC","PingFang SC",sans-serif;color:#ffdcd6;letter-spacing:3px;'
      + 'text-shadow:0 0 10px rgba(255,80,60,.85);box-shadow:0 6px 22px rgba(0,0,0,.4);'
      + 'pointer-events:none;opacity:0;transition:opacity .18s;';
    document.body.appendChild(ffWarnEl);
  }
  ffWarnEl.textContent = '误伤队友';
  ffWarnEl.style.opacity = '1';
  clearTimeout(ffWarnTimer);
  ffWarnTimer = setTimeout(() => { if (ffWarnEl) ffWarnEl.style.opacity = '0'; }, 1400);
}
export function updateScore() {
  scoreTextEl.textContent = STATE.myScore + ' : ' + STATE.foeScore;
  // 死斗（v3.15）：比分就是两队总击杀，没有"五局三胜"的圆点，只留数字
  if (STATE.matchType === 'dm') {
    pipsMeEl.style.display = 'none';
    pipsFoeEl.style.display = 'none';
    return;
  }
  pipsMeEl.style.display = '';
  pipsFoeEl.style.display = '';
  const build = (el, n, cls) => {
    el.innerHTML = '';
    for (let i = 0; i < WIN_ROUNDS; i++) { const d = document.createElement('span'); d.className = 'pip' + (i < n ? ' on ' + cls : ''); el.appendChild(d); }
  };
  build(pipsMeEl, STATE.myScore, 'me');
  build(pipsFoeEl, STATE.foeScore, 'foe');
}

/* ================= 击杀播报（右上角白字，自动淡出） =================
   权威来源是房主的 recordAuthKill（"谁击杀了谁"只在那里成立）：
   房主记台账 + 本地播报 + 广播 kill 事件；非房主收到事件后播报。练习模式纯本地播报。
   击杀者可能为空（环境伤害/自毁/撞海）→ 播报「X 坠毁」。 */
export const killFeedEl = document.getElementById('killFeed');
export const killFeedRows = [];                 // [{ el, t }] 按加入顺序
// 玩家 id → 显示名（roster 里的真名；自己/人机各给固定文案）
export function nameOfPlayer(id) {
  if (!id) return '';
  // 练习模式没有「房主」这个概念：本地玩家一律叫「你」（旧版会把上一间房留下的 myName=房主 带进来）
  if (id === myPeerId) return (mode === 'practice' ? '' : myName) || '你';
  /* v3.44：练习模式 3v3/5v5 会有多台 AI，名字由各模式 spawnPractice 登记在 state.botNames
     （练习队友1 / 练习对手2 …）。单机位的老 id 'bot' 仍走兜底文案。 */
  const bn = botNames[id];
  if (bn) return bn;
  if (id === 'bot') return '练习对手';   // 1v1 兜底（新流程也会登记成「练习对手1」）
  const p = roster.find(x => x.peerId === id);
  return (p && p.name) || '未知玩家';
}
/* ff = true 表示"误杀队友"（击杀者与受害者同阵营）→ 播报用「误杀」而不是「击败」
   sys（v3.14.3）= 系统播报文案（如「离开了房间」）：没有击杀者，只显示「名字 + 文案」，
   走同一条播报管道（同一位置、同样的 5 条上限与淡出），但用中性色与战斗播报区分。 */
export function addKillFeed(killer, victim, kn, vn, ff, sk, sys) {
  if (!killFeedEl) return;
  const el = document.createElement('div');
  el.className = 'kfItem';
  // 误杀队友 / 自炸（自己误伤自己）都染成红橙色（不用额外 CSS 类，避免动两份 index.html）
  if (ff || sk) el.style.color = '#ff9d86';
  else if (sys) el.style.color = '#a9c2d8';          // 系统播报：淡蓝灰，不是"击杀"也不是"坠毁"
  const a = document.createElement('b');
  // 名字优先用事件里带的（房主解析好的）：玩家端 roster 可能还没同步全，避免显示"未知玩家"
  const killerName = kn !== undefined ? kn : nameOfPlayer(killer);
  const victimName = vn !== undefined ? vn : nameOfPlayer(victim);
  if (sys) {
    a.textContent = victimName;
    const mid = document.createElement('span'); mid.textContent = ' ' + sys;
    el.append(a, mid);
  } else if (killer) {
    a.textContent = killerName;
    const mid = document.createElement('span');
    // sk(自炸)：自己发射的火箭/溅射炸到自己 → 「X 误伤 X」；ff(误杀队友) → 「X 误杀 Y」；常规 → 「X 击败 Y」
    mid.textContent = sk ? ' 误伤 ' : (ff ? ' 误杀 ' : ' 击败 ');
    const b = document.createElement('b'); b.textContent = victimName;
    el.append(a, mid, b);
  } else {
    a.textContent = victimName;
    const mid = document.createElement('span'); mid.textContent = ' 坠毁';   // killer 为空 = 撞海/撞楼/出界等环境死亡
    el.append(a, mid);
  }
  killFeedEl.appendChild(el);
  requestAnimationFrame(() => el.classList.add('on'));
  killFeedRows.push({ el, t: performance.now() });
  while (killFeedRows.length > KILL_FEED_MAX) { const r = killFeedRows.shift(); r.el.remove(); }
  setTimeout(() => {                       // 到点淡出并移除（最多 5 条，超出即踢最早的）
    el.classList.remove('on');
    setTimeout(() => {
      el.remove();
      const i = killFeedRows.findIndex(r => r.el === el);
      if (i >= 0) killFeedRows.splice(i, 1);
    }, 400);
  }, KILL_FEED_TTL);
}
export function clearKillFeed() { for (const r of killFeedRows) r.el.remove(); killFeedRows.length = 0; }

// 提示层计时器（每帧由主循环调用）：横幅/命中提示/部位提示的淡出
export function tickHudTimers(dt) {
  if (bannerTimer > 0) { bannerTimer -= dt; if (bannerTimer <= 0) bannerEl.style.opacity = 0; }
  if (partHitTimer > 0) { partHitTimer -= dt; if (partHitTimer <= 0) partHitEl.style.opacity = 0; }
  if (hitmarkTimer > 0) { hitmarkTimer -= dt; if (hitmarkTimer <= 0) hitmarkEl.style.opacity = 0; }
}
