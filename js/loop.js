// js/loop.js — 输入（键鼠/触屏）+ 主循环 tick + 调试钩子（v3.4.1 从 main.js 抽出）
// main.js 现在是纯入口：只负责 resetState() 与菜单展示场景的启动，本模块承载每帧逻辑与全部输入绑定。
import * as THREE from 'three';
import { AudioEngine } from './audio.js?v=1628';
import { modeField } from './mode.js?v=1628';   // 「游戏内」模式模块（武器/参数由模式描述符决定）
import { createWorld, WORLD } from './world/index.js?v=1628';
import { buildPlane, makeFighter, applyFlight, forwardOf, updatePlaneScope } from './plane.js?v=1628';
import { buildAAGun, makeAAGun, forwardOfTurret, forwardOfBody, applyAAGun, updateWeakAAGun, updateAAGunScope } from './aagun.js?v=1628';
import { Effects } from './effects.js?v=1628';
import { Net, makePeerId, cleanName } from './net.js?v=1628';
import { signalProbe, signalCreate, signalHostPoll, signalHostOffer, signalJoin, signalJoinPoll, signalJoinAnswer, signalBeaconRefresh, signalShutdown, makeRoomCode } from './signal.js?v=1628';
import { myPeerId, sbRows, setSbRows, STATE, planes, aaguns, nets, killLedger, pingProbe, crashPairs, hitSettled, markerPool, lastEventSeq, lastUpdSeq, lastSyncSeq, pickSelections, myTeam, mySlot, mode, practiceSize, netSize, hostPeerId, roster, iAmHost, myName, hostNameHint, pickDealPending, myPlane, me, myAAGun, meAAGun, meIsAAGun, bot, gamemode, world, fireT, killCount, aagunWeapon, rocketAmmo, planeWeapon, heAmmo, lastDmgFrom, pickPhase, pickRound, pickTimer, pickDrag, pickBtnsBound, myPickSide, pickStartTs, mapLobbyTimerId, lobbyPickedMap, myFireSeq, crashCd, aimYaw, aimPitch, zoom, setAimYaw, setAimPitch, setZoom, setMyTeam, setMySlot, setMode, setPracticeSize, setNetSize, setHostPeerId, setRoster, setIAmHost, setMyName, setHostNameHint, setPickDealPending, setMyPlane, setMe, setMyAAGun, setMeAAGun, setMeIsAAGun, setBot, setGamemode, setWorld, setFireT, setKillCount, setAagunWeapon, setRocketAmmo, setPlaneWeapon, setHeAmmo, setLastDmgFrom, setPickPhase, setPickRound, setPickTimer, setPickDrag, setPickBtnsBound, setMyPickSide, setPickStartTs, setMapLobbyTimerId, setLobbyPickedMap, setMyFireSeq, setCrashCd, magAmmo, magReload, magLoaded, isRefHost } from './state.js?v=1628';
import { magReloadTime, magWantNow as magKeyNow, playerMagSelect, playerMagGate, playerMagUse, playerMagTick } from './magazine.js?v=1628';
import { canvas, renderer, scene, camera, effects, audio, GFX, isTouch, post } from './core.js?v=1628';
import {
  $, hud, menu, pauseEl, hpFill, foeHpFill, hpLabel, speedVal, altVal, bannerEl, subBannerEl, warnEl,
  hitmarkEl, partHitEl, dmgFlashEl, pipsMeEl, pipsFoeEl, scoreTextEl, roundLabelEl, matchPanel, matchTitle, matchSub,
  fpsValEl, pingValTextEl, planeReticle, rosterPanel, rosterMineUnits, rosterFoeUnits, killValEl,
  banner, subBanner, menuToast, showPart, showHitmark, showFriendlyFire, updateScore, addKillFeed, clearKillFeed, nameOfPlayer, tickHudTimers
} from './hud.js?v=1628';
import { buildScoreRows, renderScoreboard, scoreboardText, downloadScoreboard } from './scores.js?v=1628';
import {
  Z_AXIS, ROCKET_NOSE_AXIS, _agDir, _agPos, _botAim, _fireDir, _rkDir, applyMatchEnd, applyMeAAGunDamage, applyMeDamage, applyPeerDamage, bullets, bulletNetParams, bulletDmgFactor, unitVelocity, checkAAGunHit, checkBulletHit, checkRoundEnd, collideTerrain, detonateRocket, fireGun, fireGunAAGun, firePlaneRocket, fireRocket, hitWorldAt, hostSettleHit, lastRocketBlast, ledgerOf, markCrashPair, matchOver, peerDie, presentHit, processNetReconcile, rayHitWorld, resetKillLedger, rockets, selectWeapon, selfDestruct, selfDestructAAGun, settleRound, spawnBullet, spawnRocketFx, rocketFlightTime, aiRocketAim, splashDamageAt, switchAAGunWeapon, syncScoreFromWorld, teamAliveCount, tmpHitPos, updateWeaponHud, partBlast, broadcastCrashHit, planeWeaponLabel
} from './combat.js?v=1628';
import { Bot, AAGunBot } from './ai.js?v=1628';
import { backToMenu } from './reset.js?v=1628';
import { toggleMicSend, toggleVoiceRx, syncVoiceBtn, setVoiceBtnsVisible, onVoiceMsg, voiceDropPeer } from './voice.js?v=1628';
import { rebuildWorld, showMenuScene, updateMenuScene, clearMenuProps, menuSceneType, menuCamOrbitYaw, menuCamOrbitPitch, menuCamDist } from './scene3d.js?v=1628';
import { spec, specPick, specTargetObj, specUpdateActive, updateRoster } from './spectate.js?v=1628';
import { spawnPos, aagunSpawnPos, clearUnits, makeAAGunUnit, buildAllUnits } from './units.js?v=1628';
import { updateMarkers } from './markers.js?v=1628';
import { updateLiveHud, toggleLiveStats } from './live.js?v=1628';   // 左上战术地图 + F 实时战绩（v3.22）
import { updateCamera } from './camera.js?v=1628';
import { updateWreckSystem, wreckDebug } from './wreck.js?v=1628';   // v3.57：统一残骸 / 解体 / 入水下沉
import { updateKillcam } from './killcam.js?v=1628';
import { hideAllPanels, showMenuBox, renderMapCards, renderSideCards, startMapLobby, blockedByAAGun, setMenuGm, refreshPracticePanel } from './lobby.js?v=1628';
import { sideLabelOf, returnToLobby, setupPickUI, upsertRoster, resetPickCounts } from './pick.js?v=1628';
import { netBroadcast, netSendState, netSendEventTo, wireNet, broadcastRoster, onPeerClose, onPeerState, onPeerEvent, requestRematch } from './netev.js?v=1628';
import { beginMatch } from './sdp.js?v=1628';
import { resetState, applyRematch, hasOpponent, lockPointer } from './match.js?v=1628';
import { pushWorldSync } from './netev.js?v=1628';
import { GAME_VERSION, MODE_SIZE, SPAWN_Z, AAGUN_HP, ROCKET_AVG_SPEED, ROCKET_BOOST_ACCEL, ROCKET_FUEL_T, ROCKET_IGNITE_T, ROCKET_V_MAX, ROCKET_GRAVITY, ROCKET_LIFE, ROCKET_PROX_R, ROCKET_BLAST_R, ROCKET_DMG, ROCKETS_PER_AAGUN, ROCKET_HIT_R, BOMB_HIT_R, WHIZ_R, WHIZ_R_ROCKET, MAX_MARKERS, BASE_DMG, SPEED_MIN, SPEED_MAX, SENS, TOUCH_SENS, WIN_ROUNDS, MAX_AIM, TURN_RATE, PITCH_RATE, SCOPE_SENS, MENU_PITCH_MIN, MENU_PITCH_MAX, MENU_DIST_MIN, MENU_DIST_MAX, SPLASH_R, SPLASH_DMG, HE_DMG_MULT, HE_SPLASH_MULT, HIT_TOLERANCE, PING_KICK_MS, PING_SAMPLES, AAGUN_DMG, FUSE_R, KILL_FEED_MAX, KILL_FEED_TTL, VOICE_RATE, VOICE_CHUNK, AAGUN_BODY_R, BULLET_DRAG_Q, BULLET_MUZZLE, dragQAt, BULLET_GRAVITY, ROCKET_DRAG_Q } from './config.js?v=1628';

/* 版本标签 / 设备检测 / 渲染器 / 场景 / 相机 / 特效 / 音频 已移至 js/core.js（v3.4） */


/* ================= 玩家与飞机 ================= */


// 防空车血量（2026-10-06 用户上调 120 → 150：防空车面对飞机弱势，加血提升生存）
// ==== 防空车火箭炮（v3.1 新武器，1/2 键切换）====
// 每辆防空车固定 1 发；近炸引信：距最近敌机 ≤10m 起爆；主目标一击致命；爆炸波及主目标队友（按距离衰减）

/* IFF 标记池 + 敌我标记投影（updateMarkers）已移至 js/markers.js（v3.4.1） */
/* ================= 游戏状态 ================= */
// resetState() 由入口 main.js 调用（本模块不求值期初始化对局状态）
let firing = false;   // 开火（aimYaw/aimPitch/zoom 已迁 state.js —— 相机模块也要读）
let aiFireFidSeq = 0; // 托管 AI 补位弹丸广播序号（服务器裁判房主用）

/* ================= 弹夹（规则实现统一在 js/magazine.js，玩家 / AI 共用） =================
   主武器走弹夹：飞机 / 直升机 100 发、防空车 300 发、坦克 1 发（由装填驱动），
   直升机对决的 2 号武器「双管霰弹」6 发，防空车突袭的 2 号武器「机炮-高爆子弹」30 发。
   备弹恒为无限（HUD 显示 ∞）；火箭弹 / 航空炸弹是特殊弹，仍用各自的有限数量。
   打空自动换弹，换弹期间不能开火。

   ★ v3.38：规则只有一份（js/magazine.js）。这里只负责把玩家状态
     （state.js 的 magAmmo / magReload / magLoaded / magSwap）喂给它；
     AI 在 js/ai.js 里喂自己的状态对象 —— 两边执行的是同一段代码，不会再漏改。 */

/* magKeyNow = 玩家当前"选中"的弹仓（js/magazine.js 的 magWantNow）：
   它不等于 magLoaded —— magLoaded 是膛里实际装的弹种，magKeyNow 是打空后要装的。 */
function syncMagWeapon() {
  const k = magKeyNow();
  if (k === magLoaded) return;
  playerMagSelect(k);   // 同枪管只改"下一夹装什么"（换弹中切也排到下一夹）；不同枪管立刻换仓
}

function magGate(on) {
  if (!on) return true;
  return playerMagGate();
}
function consumeMag() { playerMagUse(); }
/* 左下角「可用 / 备弹」：坦克按装填状态给 1/0，特殊弹给 2/0、80/0。 */
function ammoInfo() {
  const tankGun = modeField('magSize', 0) === 1;
  if (meIsAAGun) {
    if (tankGun) {
      /* v3.35：坦克只有一根炮管 —— 装填计时是共用的 tankReload（不再分 AP/HEAT）。
         按 1/2 只改"下一发装什么"，炮膛里已经装好的那发不受影响。 */
      const t = (meAAGun ? meAAGun.tankReload : 0) || 0;
      return { cur: t > 0.05 ? 0 : 1, res: '∞' };
    }
    if (aagunWeapon === 'rocket') return { cur: rocketAmmo, res: 0 };
    return { cur: magAmmo, res: '∞' };
  }
  if (planeWeapon === 'rocket') return { cur: rocketAmmo, res: 0 };
  if (planeWeapon === 'he') return { cur: magAmmo, res: '∞' };   // v3.32.3：高爆子弹走弹夹，备弹 ∞
  if (planeWeapon === 'bomb') {
    const b = (me && me.bombs) ? ((me.bombs.left ? 1 : 0) + (me.bombs.right ? 1 : 0)) : 0;
    return { cur: b, res: 0 };
  }
  return { cur: magAmmo, res: '∞' };
}
// 供 combat.js 写（跨模块调用点：settleRound 中断开火）；ES module 循环依赖下函数级调用安全
export function setFiring(v) { firing = v; }

/* AI 避障探针（v3.11.4）：沿机头方向的「航路走廊」找最近的高楼/山体，返回它的顶面高度。
   ★ 不能用单射线：楼只有 30~60m 宽，420m 外差 5° 就漏检（实测 AI 擦着楼过去）。改成锥形走廊扫。 */
function botProbe(from, to) {
  if (!world || !world.colliders) return null;
  const dx = to.x - from.x, dz = to.z - from.z;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len, uz = dz / len;
  let best = null;
  for (const c of world.colliders) {
    if (c.s === 1 || c.s === 2) {
      /* s=1 楼体（顶面 c.h）；s=2 带上下界的平台甲板/井架（顶面 c.y1）——
         旧版只认 s=1，s=2 会掉进球体分支读 c.v.x → undefined 直接抛异常（AI 每帧崩）。 */
      const top = c.s === 2 ? c.y1 : c.h;
      const vx = c.x - from.x, vz = c.z - from.z;
      const along = vx * ux + vz * uz;
      if (along < 15 || along > len) continue;
      const lateral = Math.abs(vx * uz - vz * ux);
      if (lateral > c.hx + c.hz + 20) continue;     // 不在航路走廊里
      if (top < from.y + 18) continue;              // 已经在机腹以上，压不到
      if (!best || along < best.along) best = { along, top: top + 130, x: c.x, z: c.z };
    } else {
      const vx = c.v.x - from.x, vy = c.v.y - from.y, vz = c.v.z - from.z;
      const along = vx * ux + vz * uz;
      if (along < 15 || along > len) continue;
      const lateral = Math.abs(vx * uz - vz * ux);
      if (lateral > c.r + 20) continue;
      const top = c.v.y + c.r;
      if (top < from.y + 18) continue;
      if (!best || along < best.along) best = { along, top: top + 55, x: c.v.x, z: c.v.z };
    }
  }
  return best;
}


/* ================= 设置阵营状态（房主手动分配；3v3/5v5 与 aavs，空战 1v1 跳过） ================= */
                                // 键 "射手id:fid" 在两端都唯一（各自计数、跨玩家用复合键区分）
let accX = 0, accY = 0;
let locked = false;
/* ---- 指针锁失败兜底（v3.14.2）----
   Chrome/Edge 111+ 的 requestPointerLock() 返回 Promise，在"没有用户手势 / 窗口不在前台 /
   iframe 未授权 allow='pointer-lock'"时是异步 reject —— try/catch 抓不到。以前这里既不处理
   （顶部弹一条红色 error 条），后来改成 .catch(() => {}) 静默吞掉，结果是玩家**鼠标转不动、
   屏幕上却什么提示都没有**。现在分两级：
     ① 第一次失败 → 亮出「点击继续」遮罩（点击本身就是用户手势，点一下就能锁上）；
     ② 点过之后仍然失败（典型：iframe 没有 pointer-lock 权限）→ 降级「按住鼠标拖动转向」。
   pointerlockerror 与 Promise reject 会同时到达，用 400ms 去重，否则一次失败被记成两次、直接跳级。 */
let plFallback = false, plEverLocked = false, dragLook = false, plFailN = 0, plFailAt = 0;
const zoomTipEl = document.getElementById('zoomTip');
const zoomTipDefault = zoomTipEl ? zoomTipEl.innerHTML : '';   // 降级时被改写过，新一场要还原
function enablePLFallback() {
  if (plFallback || plEverLocked || locked) return;
  plFallback = true; dragLook = false;
  pauseEl.classList.add('hidden');
  if (zoomTipEl) zoomTipEl.innerHTML = '当前环境不支持鼠标锁定<br>按住鼠标拖动转向（左键同时开火）';
}
function plFail() {
  if (plEverLocked || locked) return;            // 锁上过又掉了：这是切窗口/按 Esc，交给 pointerlockchange
  const now = performance.now();
  if (now - plFailAt < 400) return;              // 同一次失败的两个信号只算一次
  plFailAt = now; plFailN++;
  if (plFailN >= 2) { enablePLFallback(); return; }
  if (STATE.started && !STATE.matchEnded) pauseEl.classList.remove('hidden');
}
document.addEventListener('pointerlockerror', plFail);
window.addEventListener('sd-pl-fail', plFail);
/* v3.14.7：每场开始（beginMatch / 再来一局）都把降级状态清零。
   旧版 plFallback 一旦置位就永久为真 —— 上一局在"没锁上"的情况下打完，下一局
   plFail() 第一行就 return，pause 遮罩永远不出现，玩家鼠标转不动也没有任何提示。
   清零后：新一场仍会先尝试锁定 → 失败第 1 次弹「点击继续」→ 再失败才重新降级。 */
window.addEventListener('sd-match-start', () => {
  plFallback = false; plEverLocked = false; plFailN = 0; plFailAt = 0; dragLook = false;
  if (zoomTipEl) zoomTipEl.innerHTML = zoomTipDefault;   // 降级文案也还原（新一场不能还写着"不支持鼠标锁定"）
});
let pingMs = -1;            // HUD 延迟显示（netev.js 的 pong 处理经 setPingMs 写入）
export function setPingMs(v) { pingMs = v; }
let stateT = 0, pingT = 0, fpsT = 0, fpsCnt = 0, beepT = 0, warnOn = false;
let dmgAcc = 0;
                                 // 与加入方对齐：双方都在「完成阵营分配 → 开战瞬间」才 rebuildWorld
                                 // （此前房主点图就换，选阵营 45s 期间背景已是所选地图，且
                                 //  菜单展示实体留在旧坐标会穿帮，如空战选海岛后"水上飘飞机"）
export const deathPos = new THREE.Vector3();   // combat.js 自毁爆炸点复用（跨模块只读共享）
const tmpA = new THREE.Vector3();
const _bwTmp = new THREE.Vector3();    // 子弹撞世界采样
const _rkCarrier = new THREE.Vector3();  // v3.46：AI 火箭的载具速度（弹轴修正用）
const _estV = new THREE.Vector3();      // v3.57：估算远端/人机飞机速度
const _splashPos = new THREE.Vector3(); // v3.57：水花落点
const _tgtVel = new THREE.Vector3();    // v3.59：目标速度（子弹相对速度伤害）

/* v3.57：在 pos 处的水面溅起水花（不是水面返回 false，由调用方按陆地处理） */
function splashAtWater(pos, size) {
  if (!world || typeof world.isWaterAt !== 'function' || !world.isWaterAt(pos.x, pos.z)) return false;
  const wy = (typeof world.waterYAt === 'function') ? world.waterYAt(pos.x, pos.z) : 0;
  _splashPos.set(pos.x, wy + 0.06, pos.z);
  effects.waterSplash(_splashPos, size || 'small');
  return true;
}

/* v3.57：残骸砸中单位的权威结算（房主 / 练习本地）。
   联机房主走 hostSettleHit（splash 通道按上报值结算 + 广播 hit）；练习/本地直接扣血。 */
function settleWreckHit(ownerId, victimId, dmg, pos) {
  if (STATE.roundOver || STATE.matchEnded) return;
  if (mode !== 'practice' && !iAmHost) return;
  /* 联机房主：一律走 hostSettleHit（哪怕受害者是房主自己）——
     它内部会 applyMeDamage / applyPeerDamage 并广播致命 hit，远端才能看到「被残骸砸中」。 */
  if (mode !== 'practice' && iAmHost) {
    hostSettleHit(ownerId || '', victimId, '残骸', true, dmg, [pos.x, pos.y, pos.z], 0, 1);
    return;
  }
  /* 练习模式：本地即权威（与 deathBlast 同一套直接扣血） */
  const by = ownerId || null;
  if (victimId === myPeerId) {
    setLastDmgFrom(by);
    STATE.lastHit = { by: ownerId || '', part: '残骸', splash: false, dmg, t: performance.now() };
    if (meIsAAGun) applyMeAAGunDamage(dmg); else applyMeDamage(dmg);
    setLastDmgFrom(null);
  } else {
    setLastDmgFrom(by);
    const t = planes[victimId] || aaguns[victimId];
    if (t && t.alive) {
      t.hp = Math.max(0, t.hp - dmg);
      if (t.hp <= 0) peerDie(victimId);
    }
    setLastDmgFrom(null);
  }
}
const wreckApi = {
  get authority() { return mode === 'practice' || iAmHost; },
  settleWreckHit,
};

/* v3.58：弹壳风场（纯本地视觉）—— 自己与场上所有存活飞机的尾流 / 直升机旋翼下洗气流。
   只为 effects._updateCasings 提供气源参数，不参与任何判定、不走网络。 */
const _casingWinds = [];
let _casingWindN = 0;
const _cwF = new THREE.Vector3();
function addCasingWind(x, y, z, type, dx, dy, dz, r, power) {
  let o = _casingWinds[_casingWindN];
  if (!o) { o = {}; _casingWinds[_casingWindN] = o; }
  o.x = x; o.y = y; o.z = z; o.type = type;
  o.dx = dx; o.dy = dy; o.dz = dz; o.r = r; o.power = power;
  _casingWindN++;
}
function updateCasingWinds() {
  _casingWindN = 0;
  if (STATE.started) {
    if (!meIsAAGun && me && me.alive && myPlane && myPlane.group) {
      const p = myPlane.group.position;
      const heli = me.kind === 'heli' || myPlane.propAxis === 'y';
      if (heli) {
        const sp = Math.abs(me.speed || 0);
        addCasingWind(p.x, p.y, p.z, 1, 0, -1, 0, 10, 46 + Math.min(50, sp * 0.1));
      } else {
        const sp = Math.max(0, me.speed || 0);
        _cwF.set(0, 0, -1).applyQuaternion(myPlane.group.quaternion);
        const dx = -_cwF.x, dy = -_cwF.y - 0.35, dz = -_cwF.z;
        const l = Math.hypot(dx, dy, dz) || 1;
        addCasingWind(p.x, p.y, p.z, 0, dx / l, dy / l, dz / l, 18, 42 + sp * 0.35);
      }
    }
    for (const id in planes) {
      const pl = planes[id];
      if (!pl || !pl.alive || !pl.plane || !pl.plane.group) continue;
      const p = pl.plane.group.position;
      const heli = pl.plane.propAxis === 'y';
      const sp = pl.estVel ? pl.estVel.length() : ((pl.bot && pl.bot.speed) || 0);
      if (heli) {
        addCasingWind(p.x, p.y, p.z, 1, 0, -1, 0, 10, 46 + Math.min(50, sp * 0.1));
      } else {
        _cwF.set(0, 0, -1).applyQuaternion(pl.plane.group.quaternion);
        const dx = -_cwF.x, dy = -_cwF.y - 0.35, dz = -_cwF.z;
        const l = Math.hypot(dx, dy, dz) || 1;
        addCasingWind(p.x, p.y, p.z, 0, dx / l, dy / l, dz / l, 18, 42 + sp * 0.35);
      }
    }
  }
  effects.casingWinds = _casingWinds;
  effects.casingWindN = _casingWindN;
}
const _gunDirTmp = new THREE.Vector3();  // v3.46：模式自定义机炮方向的临时向量
const _sndRight = new THREE.Vector3(); // 相机右向量（声音左右定位）
let whizT = 0;                         // "擦身而过"音效的全局节流（秒）
const _sndVel = new THREE.Vector3();   // v3.62：听者（相机）速度，供真实多普勒用
const _sndPrev = new THREE.Vector3();
const _sndTmp = new THREE.Vector3();
let _sndPrevOk = false;


/* DOM 引用 / 提示层 / 比分圆点已移至 js/hud.js（v3.4） */


/* 地图重建 / 菜单 3D 展示场景 / 轨道相机 已移至 js/scene3d.js（v3.4）
   → rebuildWorld / showMenuScene / updateMenuScene / clearMenuProps / menuSceneType / menuCamOrbitYaw / menuCamOrbitPitch / menuCamDist */

/* 战斗核心（子弹/火箭/命中/伤害/回合/台账）已移至 js/combat.js（v3.4） */
/* 单位创建/清理（spawnPos/aagunSpawnPos/clearUnits/makeAAGunUnit/buildAllUnits）已移至 js/units.js（v3.4.1） */
/* 回合/比赛生命周期（resetState/startPractice/nextRound/applyRematch/hasOpponent）已移至 js/match.js（v3.4.1） */
$('btnRematch').onclick = () => {
  // 对手已全部离开（先退出后重赛）：拒绝重赛，避免进入空地图
  if (mode !== 'practice' && !hasOpponent()) {
    matchTitle.textContent = '对局结束';
    matchTitle.style.color = '#ffd27a';
    matchSub.textContent = '对手已离开，无法继续对战';
    $('btnRematch').classList.add('hidden');
    return;
  }
  if (mode !== 'practice') { requestRematch(); return; }   // v3.61：房主广播+复位；客户端只请求、等房主 rematch 广播确认
  applyRematch();
};
$('btnBackMenu').onclick = () => { setFiring(false); backToMenu(); };   // v3.11.2：软重置，不再刷新页面
$('btnSbTxt').onclick = () => downloadScoreboard();

// 观战状态（spec）/ 目标选择 / 多人状态栏 已移至 js/spectate.js（v3.4）
//   → 该模块先于本文件求值，spec 天然在输入监听器绑定前完成初始化（TDZ 已消除）

/* ================= 键鼠输入（v3.25 起三端统一，不再有触屏分支） ================= */
window.addEventListener('contextmenu', (e) => e.preventDefault());

/* 触屏设备会把手指动作"合成"成 mouse 事件（sourceCapabilities.firesTouchEvents = true）。
   游戏只认键鼠：不拦这一层的话，用手指拖拽依旧会开火、转视角 —— 等于没拦。
   真鼠标 / 触控板的事件不带这个标记，照常放行。 */
function touchSynth(e) {
  return !!(e && e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents);
}
document.addEventListener('pointerlockchange', () => {
  locked = document.pointerLockElement === canvas;
  if (locked) { plEverLocked = true; plFallback = false; plFailN = 0; }   // 一旦锁定成功，回到正常路径
  if (!locked && STATE.started && !STATE.matchEnded && !plFallback) { pauseEl.classList.remove('hidden'); firing = false; setZoom(false); }
  else pauseEl.classList.add('hidden');
});
pauseEl.addEventListener('click', () => { if (STATE.started && !STATE.matchEnded) lockPointer(); });
document.addEventListener('mousemove', (e) => {
  if (touchSynth(e)) return;
  if (locked || (plFallback && dragLook)) { accX += e.movementX; accY += e.movementY; }
});
document.addEventListener('mousedown', (e) => {
  if (touchSynth(e)) return;
  if (locked) { if (e.button === 0) firing = true; if (e.button === 2) setZoom(true); return; }
  if (!plFallback) return;
  dragLook = true;
  if (e.button === 0) firing = true;
  if (e.button === 2) setZoom(true);
});
// 观战交互：左键切换目标 / 滚轮缩放距离
document.addEventListener('mousedown', (e) => { if (touchSynth(e)) return; if (typeof spec !== 'undefined' && spec.active && e.button === 0) specPick(true); });
document.addEventListener('wheel', (e) => {
  if (touchSynth(e)) return;
  if (typeof spec === 'undefined' || !spec.active) return;
  spec.dist = THREE.MathUtils.clamp(spec.dist * Math.exp(e.deltaY * 0.0012), 12, 130);
}, { passive: true });
document.addEventListener('mouseup', (e) => {
  if (touchSynth(e)) return;
  if (e.buttons === 0) dragLook = false;
  if (e.button === 0) firing = false;
  if (e.button === 2) setZoom(false);
});
window.addEventListener('blur', () => { dragLook = false; firing = false; setZoom(false); });

// 线段 a→b 到某点的最近距离（擦身判定用）
function segPointDist(a, b, p) {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
  const l2 = abx * abx + aby * aby + abz * abz || 1e-6;
  let t = (apx * abx + apy * aby + apz * abz) / l2;
  t = t < 0 ? 0 : (t > 1 ? 1 : t);
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
function bulletPointDist(b, p) { return segPointDist(b.prev, b.pos, p); }
/* 子弹撞世界（v3.14）：枪口初速 880 后，一帧位移能到 15~50m，原来的单点检测会直接"穿楼"。
   沿本帧线段按 ≤10m 采样；再用 world.maxTop 做一次快速剔除 —— 整段都在最高碰撞体之上的
   空中弹（绝大多数）连一次检测都不用做，避免每帧几千次碰撞遍历。 */
function bulletHitWorld(b) {
  if (!world) return false;
  const top = world.maxTop || 0;
  if (b.prev.y > top && b.pos.y > top) return false;
  const dx = b.pos.x - b.prev.x, dy = b.pos.y - b.prev.y, dz = b.pos.z - b.prev.z;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const n = Math.min(8, Math.max(2, Math.ceil(dist / 10)));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    _bwTmp.set(b.prev.x + dx * t, b.prev.y + dy * t, b.prev.z + dz * t);
    if (hitWorldAt(_bwTmp)) return true;
  }
  return false;
}

const keys = {};
/* 输入框里打字时一个键都不当操控键（v3.14.8）：
   建房/加入面板的「你的名字」是 <input>，旧版把 T/Y 当全局快捷键 ——
   名字里敲一个 T 就会申请麦克风、敲 Y 就切收音，在还没连上任何人的大厅里尤其莫名其妙。 */
function isTypingTarget(t) {
  if (!t) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable === true;
}
document.addEventListener('keydown', (e) => {
  if (isTypingTarget(e.target)) return;
  keys[e.code] = true;
  if (e.code === 'KeyM') audio.toggleMute();
  if (e.code === 'KeyF' && !e.repeat) toggleLiveStats();   // v3.22：实时战绩面板
  if (e.code === 'KeyT' && !e.repeat) toggleMicSend();
  if (e.code === 'KeyY' && !e.repeat) toggleVoiceRx();
  // 武器切换（v3.1/v3.2）：1 = 主武器（高射机枪 / 机炮），2 = 副武器（火箭炮 / 高爆子弹）
  if (e.code === 'Digit1' && !e.repeat) selectWeapon(1);
  if (e.code === 'Digit2' && !e.repeat) selectWeapon(2);
});
document.addEventListener('keyup', (e) => { keys[e.code] = false; });

/* v3.32.7：只保留一套控制方案 —— 键盘 + 鼠标。触屏/摇杆/虚拟按键的代码已全部删除
   （安卓版下线，网页在手机/平板上也需要外接键鼠）。菜单仍可用触摸点按。 */

/* 设置阵营系统（startPickPhase/returnToLobby/completePickAndDeal/setupPickUI/applyPickTeams/upsertRoster/sideLabelOf 等）已移至 js/pick.js（v3.4.1） */
/* 联机事件路由 + 网络发送层（onPeerState/onPeerEvent/onPeerOpen/onPeerClose/removePeerLocal/lostConnText/
   endMatchIfFoesGone/wasInGameCheck/wireNet/hostRelay/broadcastRoster/sendToAll/netBroadcast/netSendState/netSendEventTo）
   已移至 js/netev.js（v3.4.1） */
/* 语音通话已移至 js/voice.js（v3.4）
   → toggleMicSend / stopMicSend / toggleVoiceRx / syncVoiceBtn / setVoiceBtnsVisible / onVoiceMsg / voiceDropPeer
   → 本文件仅保留调用点：KeyT/KeyY、#btnMic/#btnRx 触屏按钮、onPeerEvent 的 voice 分发、removePeerLocal 的清理 */

// ===== 房主小世界架构：无 mesh 直连，所有玩家只与房主相连 =====

/* 选图大厅（hideAllPanels/showMenuBox/renderMapCards/renderSideCards/startMapLobby/blockedByAAGun）已移至 js/lobby.js（v3.4.1） */
/* 赛后战绩已移至 js/scores.js（v3.4） */

/* 主菜单按钮（setMenuGm/refreshPracticePanel/练习入口绑定）已移至 js/lobby.js（v3.4.1） */
/* 手动 SDP 交换 / 信令房间码 / 延迟门槛 / beginMatch 已移至 js/sdp.js（v3.4.1） */
/* ================= 主循环 ================= */
const clock = new THREE.Clock();

/* v3.31：部位伤害走当前模式文件夹里的 damage.js（air / aavs / heli / heli2 各自拥有倍率表）；
   坦克模式没有这个钩子，退回基础伤害（坦克炮弹走自己的装甲结算，不走这里）。 */
function partDmg(part, base, df) {
  const fn = modeField('partDamage', null);
  return fn ? fn(part, base, df) : Math.max(1, Math.round(base * df));
}

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.05);
  const now = performance.now();
  if (world) world.update(dt, now * 0.001);
  effects.update(dt);
  /* v3.45：抛壳需要地形高度（坦克乡村有起伏/弹坑，其它图就是海平面 0）。
     换图时注入一次即可，别每帧建闭包。 */
  if (effects._groundWorld !== world) {
    effects._groundWorld = world;
    const _w = world;
    effects.groundFn = (_w && _w.groundY) ? ((x, z) => _w.groundY(x, z)) : null;
    /* v3.58：弹壳落水判定（溅小水花 + 下沉，不再停在海平面上） */
    effects.waterAt = (_w && typeof _w.isWaterAt === 'function') ? ((x, z) => _w.isWaterAt(x, z)) : null;
    effects.waterYAt = (_w && typeof _w.waterYAt === 'function') ? ((x, z) => _w.waterYAt(x, z)) : null;
  }

  fpsCnt++;
  if (now - fpsT >= 500) { const f = Math.round(fpsCnt * 1000 / (now - fpsT)); fpsT = now; fpsCnt = 0; fpsValEl.textContent = f; }

  if (STATE.started) {
    specUpdateActive();   // 死亡观战状态机（复活/终局自动退出）
    syncMagWeapon();      // 换武器 → 换用该武器自己的弹夹（直升机对决：机炮 100 / 霰弹 6）
    if (whizT > 0) whizT -= dt;   // 擦身音效节流（v3.14）
    const ctlActive = locked || plFallback;   // 输入只来自键鼠（触屏已被 touchSynth 拦掉）
    const rawAccX = accX, rawAccY = accY;
    accX = 0; accY = 0;   // 每帧消费一次，避免松手后残留转向
    if (spec.active) {    // 观战：鼠标增量 → 环绕视角
      spec.yaw -= rawAccX * 0.0035;
      spec.pitch = THREE.MathUtils.clamp(spec.pitch + rawAccY * 0.0025, -0.05, 1.25);
    }
    if (meIsAAGun) {
      // === 防空车玩家控制（坦克式移动 + 炮塔） ===
      // 出海保险：防空车 y 固定 0（沿地面移动，不会坠海），改用水平距离检测——出岛（>430）即报废
      const _gb = modeField('groundBounds', 430);   // 坦克地图更大（乡村 780），防空车沿用 430
      if (meAAGun.alive && Math.hypot(myAAGun.group.position.x, myAAGun.group.position.z) > _gb) selfDestructAAGun();
      if (meAAGun.alive && !STATE.roundOver) {
        // 鼠标/触屏滑动 → 炮塔旋转（1:1无延迟），俯仰向上为主
        /* v3.31：炮塔卡死后停止旋转/俯仰（仍可朝当前方向开火） */
        if (!meAAGun.turretJammed) {
          meAAGun.turretYaw += (ctlActive ? -rawAccX * SENS : 0);
          /* 炮塔俯仰限位由模式给（防空车 -0.15~1.35 高射；坦克 -0.10~0.36 平射） */
          const _gp = modeField('groundPitch', null) || [-0.15, 1.35];
          meAAGun.turretPitch = THREE.MathUtils.clamp(meAAGun.turretPitch + (ctlActive ? -rawAccY * SENS : 0), _gp[0], _gp[1]);
        }
        // WASD 坦克式移动：W前进 S后退 A/D 转车体（速度/转向由模式给，缺省同防空车）
        const _gm = modeField('groundMove', null) || { fwd: 12, back: 6, turn: 1.05 };
        /* v3.30：坦克装甲损伤 —— 断一条履带 = 速度减半 + 不能朝断带一侧转；
           发动机损毁 / 两条履带全断 = 完全不能移动（immobilized）。其他模式没有这个钩子。 */
        const _mobFn = modeField('groundMobility', null);
        const _mob = _mobFn ? _mobFn(meAAGun) : null;
        let mv = 0;
        if (keys.KeyW) mv = _gm.fwd;
        else if (keys.KeyS) mv = -_gm.back;
        meAAGun.targetSpeed = meAAGun.immobilized ? 0 : mv * (_mob ? _mob.speedK : 1);
        meAAGun.speed += (meAAGun.targetSpeed - meAAGun.speed) * Math.min(1, dt * 2);
        if (!meAAGun.immobilized) {
          if (keys.KeyA && (!_mob || _mob.turnL)) meAAGun.bodyYaw += _gm.turn * dt;
          if (keys.KeyD && (!_mob || _mob.turnR)) meAAGun.bodyYaw -= _gm.turn * dt;
        }
        if (Math.abs(meAAGun.speed) > 0.1) {
          const prev = _agPos.copy(myAAGun.group.position);
          forwardOfBody(meAAGun, _agDir);
          myAAGun.group.position.addScaledVector(_agDir, meAAGun.speed * dt);
          // 建筑/围栏碰撞回退 + 护栏径向阻挡（围栏是圆形，径向检测最贴合，防开出岛）
          // + 防空车之间的碰撞体积（用户 2026-09-29 定：不扣血、只挡路）
          /* ★ 出界半径必须跟模式走：防空车地图是 430，坦克乡村地图是 780。
             旧版这里写死 393 —— 坦克的出生点在 z=330，往两侧开 60m 就被"回退"，
             780 的地图实际只能用到半径 393，一半战场进不去。 */
          const outR = Math.hypot(myAAGun.group.position.x, myAAGun.group.position.z);
          if (outR > modeField('groundBounds', 430) - 37 || collideTerrain({ group: myAAGun.group }) || blockedByAAGun()) myAAGun.group.position.copy(prev);
        }
        /* 地形高度（乡村图）：每帧把车贴到地面 —— 包括被炮弹炸出来的坑，
           所以坦克开进弹坑会真的往下沉一点。没有地形的地图保持 y=0 不变。 */
        if (world && world.groundY) {
          myAAGun.group.position.y = world.groundY(myAAGun.group.position.x, myAAGun.group.position.z);
        }
        applyAAGun(meAAGun);
        warnOn = false;
        setFireT(fireT - dt);
        const _mgGround = aagunWeapon === 'mg' && !modeField('fireGround', null);   // 只有高射机枪走弹夹（坦克炮由装填驱动）
        if (firing && fireT <= 0 && magGate(_mgGround)) {
          const _fg = modeField('fireGround', null);
          if (_fg) {
            /* 模式自定义地面武器（坦克：穿甲弹 / 燃烧弹，自己管装填与网络报文） */
            _fg(meAAGun, aagunWeapon, {
              dt, setFireT, audio, mode, iAmHost, myPeerId,
              myFireSeq, setMyFireSeq, netBroadcast, updateWeaponHud,
            });
          } else if (aagunWeapon === 'rocket') {
            // === 火箭炮（v3.1）：单发 · 近炸引信 · 一击致命 ===
            if (rocketAmmo > 0) {
              const shot = fireRocket(meAAGun, 'me', myPeerId);
              if (shot) {
                setRocketAmmo(rocketAmmo - 1); setFireT(1.1);
                audio.shoot();
                if (mode !== 'practice') {
                  setMyFireSeq(myFireSeq + 1); const fid = myFireSeq;
                  if (shot.rocket) { shot.rocket.fid = fid; shot.rocket.fFrom = myPeerId; }
                  if (iAmHost) netBroadcast({ t: 'rkt', o: shot.origin.toArray(), d: shot.dir.toArray(), from: myPeerId, fid, cv: shot.rocket.carrier.toArray() });
                  else netBroadcast({ t: 'fireRocket', o: shot.origin.toArray(), d: shot.dir.toArray(), fid, cv: shot.rocket.carrier.toArray() });
                }
                if (rocketAmmo <= 0) { setAagunWeapon('mg'); showPart('火箭弹已用尽'); }
                updateWeaponHud();
              }
            } else { setFireT(0.5); switchAAGunWeapon('mg'); showPart('火箭弹已用尽'); }
          } else {
            // 高射机枪
            /* v3.54.2：射速 12.5 发/秒 → 18 发/秒（用户反馈"防空车射速太慢"）。
               20mm 双管高炮的现实射速本就是 600~1200 发/分；这里取 1080 发/分。
               300 发弹夹仍能连续打 16.6 秒（旧版 24 秒），换弹 5 秒不变。 */
            setFireT(0.055);
            const shot = fireGunAAGun(meAAGun, 'me');
            audio.shoot();
            if (mode !== 'practice') {
              setMyFireSeq(myFireSeq + 1); const fid = myFireSeq;
              if (shot.bullet) { shot.bullet.fid = fid; shot.bullet.fFrom = myPeerId; }   // v3.0：归属标记（命中广播据此定位/销毁弹道）
              if (iAmHost) netBroadcast({ t: 'blt', o: shot.origin.toArray(), d: shot.dir.toArray(), from: myPeerId, fid, ...bulletNetParams(shot) });
              else netBroadcast({ t: 'fire', o: shot.origin.toArray(), d: shot.dir.toArray(), fid, ...bulletNetParams(shot) });
            }
            if (_mgGround) consumeMag();
          }
        }
      } else firing = false;
      warnEl.style.opacity = 0;
    } else if (me.alive && !STATE.roundOver) {
      const _aimFn = modeField('aim', null);
      if (_aimFn) {
        // 模式自管瞄准（直升机：鼠标转机枪炮塔，受转动限制）
        _aimFn(me, { dt, keys, rawAccX, rawAccY, ctlActive, setAim: (y, p) => { setAimYaw(y); setAimPitch(p); } });
      } else {
        // === 视角领先+飞机追赶操控（类似 Ace Combat / War Thunder） ===
        // 鼠标 → 累积到 aimYaw/aimPitch（视角偏移，1:1无延迟）
        // 飞机以 TURN_RATE 追赶视角方向 → 慢移时几乎同步，快甩时视角先转飞机再追
        /* v3.32.6：开镜时把转向速度压到 SCOPE_SENS 倍 —— 机炮是**固定前向**的，
           镜心必须始终等于弹道，所以不能让视角甩得比机头快。否则会出现
           "分划对着目标、子弹却飞向别处"。 */
        const _sens = zoom ? SENS * SCOPE_SENS : SENS;
        setAimYaw(THREE.MathUtils.clamp(aimYaw + (ctlActive ? -rawAccX * _sens : 0), -MAX_AIM, MAX_AIM));
        setAimPitch(THREE.MathUtils.clamp(aimPitch + (ctlActive ? -rawAccY * _sens : 0), -MAX_AIM, MAX_AIM));
        // 飞机追赶视角（aim 偏移驱动飞机转向，转向后 aim 减小 = 飞机追上了视角）
        const dyaw = aimYaw;
        const stepYaw = THREE.MathUtils.clamp(dyaw, -TURN_RATE * dt, TURN_RATE * dt);
        me.yaw += stepYaw; me.yawVel = stepYaw / Math.max(dt, 1e-4);
        setAimYaw(aimYaw - stepYaw);
        const dpitch = aimPitch;
        const stepPitch = THREE.MathUtils.clamp(dpitch, -PITCH_RATE * dt, PITCH_RATE * dt);
        me.pitch = THREE.MathUtils.clamp(me.pitch + stepPitch, -1.15, 1.15);
        setAimPitch(aimPitch - stepPitch);
      }

      const _fl = modeField('flight', null);
      if (!_fl) {
        // 油门：键盘 W/S
        if (keys.KeyW) me.targetSpeed = Math.min(SPEED_MAX, me.targetSpeed + 70 * dt);
        if (keys.KeyS) me.targetSpeed = Math.max(SPEED_MIN, me.targetSpeed - 70 * dt);
      }
      // 飞行物理：模式可提供自己的 flight(f, dt, ctx)（直升机：坦克式操控），否则用默认飞机物理
      /* 键鼠统一操控：直升机按 W/S/A/D/Q/E 飞 */
      if (_fl) _fl(me, dt, { keys, dt, isBot: false }); else applyFlight(me, dt);

      const _updFn = modeField('update', null);
      if (_updFn) _updFn(dt, { weapon: planeWeapon, roundOver: STATE.roundOver, zoom, firing });   // 模式每帧（直升机：炸弹落点投影 / 枪镜 HUD）
      const p = myPlane.group.position;
      const r = Math.hypot(p.x, p.z);
      warnOn = false;
      if (r > WORLD.BOUNDARY_WARN) { warnOn = true; warnEl.textContent = '警告：请返回战斗空域'; }
      if (p.y > WORLD.CEILING) { warnOn = true; warnEl.textContent = '警告：高度过高，立即下降'; }
      /* v3.53：越界惩罚 6/s → 30/s，并在 hurt 外 120m 处加**空气墙**（位置硬夹回）。
         旧版满血全速能一路飞到地图外（用户实测）；现在撞墙 + 掉血，几秒内必死。 */
      if (r > WORLD.BOUNDARY_HURT || p.y > WORLD.CEILING + 60) { dmgAcc += dt; if (dmgAcc > 0.5) { dmgAcc = 0; applyMeDamage(15); if (mode !== 'practice' && !iAmHost) netSendEventTo(hostPeerId, { t: 'envDmg', dmg: 15 }); } }
      {
        const _wallR = WORLD.BOUNDARY_HURT + 120;
        if (r > _wallR) { const _wk = _wallR / r; p.x *= _wk; p.z *= _wk; }
        const _ceilWall = WORLD.CEILING + 120;
        if (p.y > _ceilWall) p.y = _ceilWall;
      }
      if (warnOn) { beepT -= dt; if (beepT <= 0) { beepT = 0.7; audio.beep(); } }
      if (p.y < 3.5) {
        selfDestruct();
      }

      // 撞楼/撞山 = 瞬死（与撞地撞海同规则）；联机经 selfDestruct 内部上报房主权威判定
      if (collideTerrain(myPlane)) selfDestruct();

      setFireT(fireT - dt);
      /* 除火箭 / 航空炸弹这两类"有独立备弹"的特殊弹外，其余都是弹夹武器（机炮、高爆子弹、霰弹，
         以及直升机突袭历史遗留的 'mg'）—— 用白名单写法会把 'mg' 漏掉：枪照打、弹不掉。
         v3.32.3：高爆子弹从"每回合备弹"改成 30 发弹夹（备弹 ∞），所以这里不再排除 'he'。 */
      const _mgAir = !(planeWeapon === 'rocket' || planeWeapon === 'bomb');
      if (firing && fireT <= 0 && magGate(_mgAir)) {
        const _modeFire = modeField('fire', null);
        if (_modeFire) {
          /* 副武器：航空炸弹(bomb) 与双管霰弹(shot) 都走 secondary 分支；
             weapon 一并透传，模式内部再按具体武器细分。 */
          _modeFire((planeWeapon === 'bomb' || planeWeapon === 'shot') ? 'secondary' : 'primary', {
            dt, weapon: planeWeapon, mode, iAmHost, myPeerId, myFireSeq, setMyFireSeq, netBroadcast, audio, setFireT,
            roundOver: STATE.roundOver, bullets, bulletNetParams,
          });
        } else if (planeWeapon === 'rocket') {
          // ---- 空战 2 号武器：机载火箭炮（每回合 1 发，机制/参数与防空车火箭完全相同）----
          if (rocketAmmo > 0) {
            const shot = firePlaneRocket(me, 'me', myPeerId);
            if (shot) {
              setRocketAmmo(rocketAmmo - 1); setFireT(1.1);
              audio.shoot();
              if (mode !== 'practice') {
                setMyFireSeq(myFireSeq + 1); const fid = myFireSeq;
                if (shot.rocket) { shot.rocket.fid = fid; shot.rocket.fFrom = myPeerId; }
                if (iAmHost) netBroadcast({ t: 'rkt', o: shot.origin.toArray(), d: shot.dir.toArray(), from: myPeerId, fid, cv: shot.rocket.carrier.toArray() });
                else netBroadcast({ t: 'fireRocket', o: shot.origin.toArray(), d: shot.dir.toArray(), fid, cv: shot.rocket.carrier.toArray() });
              }
              if (rocketAmmo <= 0) { setPlaneWeapon('gun'); showPart('火箭弹已用尽'); }
              updateWeaponHud();
            }
          } else { setFireT(0.5); setPlaneWeapon('gun'); showPart('火箭弹已用尽'); updateWeaponHud(); }
        } else {
          // ---- 1 号武器：机炮 / 高爆子弹（配高爆子弹的模式：伤害翻倍 + 溅射 ×1.2）----
          /* v3.35：打出去的弹种由**弹夹里实际装的**决定（magLoaded），
             不是由 2 号键选中的下一夹决定 —— 弹链打到一半没法整条换成高爆。 */
          const he = magLoaded === 'he' && modeField('planeLoadout', 'rocket') === 'he';
          setFireT(he ? 0.12 : 0.09);
          const shot = fireGun(me, 'me', he ? { he: true } : null);
          audio.shoot();
          /* v3.32.3：高爆子弹改走弹夹（30 发 + 备弹 ∞），扣弹与换弹统一在 tick 末尾的
             consumeMag() 里 —— 这里不再维护"每回合备弹"，也不会再"用尽后强制切回机炮"。 */
          if (mode !== 'practice') {
            setMyFireSeq(myFireSeq + 1); const fid = myFireSeq;
            if (shot.bullet) { shot.bullet.fid = fid; shot.bullet.fFrom = myPeerId; }   // v3.0：归属标记（命中广播据此定位/销毁弹道）
            if (iAmHost) netBroadcast({ t: 'blt', o: shot.origin.toArray(), d: shot.dir.toArray(), from: myPeerId, fid, ...bulletNetParams(shot) });
            else netBroadcast({ t: 'fire', o: shot.origin.toArray(), d: shot.dir.toArray(), fid, ...bulletNetParams(shot) });
          }
        }
        /* 扣弹放在整个 if/else 之后：机炮走 else、直升机走模式 fire 钩子，
           两条路的“主武器”都要吃一发弹夹（v3.23 修正：原来只在 else 里扣，heli 永远不掉弹）。 */
        if (_mgAir) consumeMag();
      }
    } else firing = false;
    warnEl.style.opacity = warnOn ? 1 : 0;

    /* ---- 其他飞机更新 ---- */
    for (const id in planes) {
      const pl = planes[id];
      if (pl.isBot && pl.bot) {
        if (!pl.bot.probe) pl.bot.probe = botProbe;   // 避障探针（注入一次即可，内部实时读 world）
        if (isRefHost) pl.bot.aiLv = Object.assign({}, pl.bot.aiLv || {}, { noRocket: true });   // 托管 AI 补位只使用机炮（火箭/炸弹暂无网络同步与结算支持）
        /* v3.34：AI 的边界/升限跟当前地图走（以前写死 1500/540，AAVS 能飞出 hurt=980 还不掉血） */
        pl.bot.boundaryR = (WORLD && WORLD.BOUNDARY_WARN) || 1500;
        pl.bot.ceiling = (WORLD && WORLD.CEILING) || 540;
        if (pl.__rocketCd > 0) pl.__rocketCd -= dt;    // v3.32.9：AI 火箭两发之间的冷却
        if (pl.alive && !STATE.roundOver) {
          // AI 目标选择：最近的敌方单位（飞机 或 防空车）
          let target = null, bestDist = Infinity;
          const ppos = pl.plane.group.position;
          const _cands = [];
          const tryTarget = (t, tp) => {
            if (!t) return;
            const d = ppos.distanceTo(tp);
            _cands.push({ t, d });
            if (d < bestDist) { bestDist = d; target = t; }
          };
          if (meIsAAGun) {
            if (meAAGun.alive && myTeam !== pl.team) tryTarget({ plane: { group: myAAGun.group }, speed: 0, alive: true }, myAAGun.group.position);
          } else if (me && me.alive && myTeam !== pl.team) {
            tryTarget(me, myPlane.group.position);
          }
          for (const oid in planes) { const o = planes[oid]; if (o.team !== pl.team && o.alive) tryTarget(o, o.plane.group.position); }
          for (const oid in aaguns) { const o = aaguns[oid]; if (o.team !== pl.team && o.alive) tryTarget({ plane: { group: o.aagun.group }, speed: 0, alive: true }, o.aagun.group.position); }
          /* v3.46：按槽位错开目标。以前所有人（含 AI）都打"最近的那个"，
             于是 5 架敌机集火同一架僚机 —— 僚机两三秒就没了，玩家只能自己收尾。
             现在每架 AI 认自己的第 (slot+1) 近目标；目标太远（>1.8× 最近距离）才回退。 */
          if (_cands.length > 1) {
            _cands.sort((x, y) => x.d - y.d);
            /* 用 id 的哈希定"认第几个"——不能用 slot：玩家占本队 0 号位，友军 slot 从 1 起，
               按 slot 取会让友军永远盯着更远的目标（之前 3v3 友军 0 击杀就是这么来的）。 */
            let _h = 0; const _sid = String(id); for (let _k = 0; _k < _sid.length; _k++) _h = (_h * 31 + _sid.charCodeAt(_k)) & 1023;
            let _ix = Math.min(_cands.length - 1, _h % _cands.length);
            if (_cands[_ix].d > _cands[0].d * 1.8) _ix = 0;
            target = _cands[_ix].t; bestDist = _cands[_ix].d;
          }
          if (target) {
            /* v3.46：目标速度必须**每帧**估计。
               旧代码把这段放在"决定开火"的回调里 —— 两次采样可能隔好几秒，
               却除以单帧 dt，算出来永远是几千 m/s 被阈值丢掉 → __tgtVel 长期≈0，
               AI 的火箭提前量等于没有，400m 外必脱靶（用户反馈"打中了也不爆炸"）。
               放在这里：每帧一次，火箭/炸弹的提前量才真正成立。 */
            {
              const _tp = target.plane ? target.plane.group.position : null;
              if (_tp) {
                if (!pl.__tgtPrev) { pl.__tgtPrev = _tp.clone(); pl.__tgtVel = new THREE.Vector3(); }
                else {
                  _botAim.copy(_tp).sub(pl.__tgtPrev).divideScalar(Math.max(dt, 1e-4));
                  if (_botAim.lengthSq() < 40000) pl.__tgtVel.lerp(_botAim, 0.35);
                  pl.__tgtPrev.copy(_tp);
                }
              }
            }
            pl.bot.update(dt, target, (b) => {
              /* v3.54.2：比赛结束后 AI 一律停火。
                 死斗没有 roundOver（只有 matchEnded），所以旧版结算面板弹出后
                 AI 还在天上继续扫射（用户反馈"游戏结束了 AI 还在那打"）。 */
              if (STATE.matchEnded || STATE.roundOver) return;
              // v3.3：AI 飞机也会用 2 号武器（空战=机载火箭炮；防空车模式=高爆子弹）
              let shot = null;
              /* true = 本帧在等换弹，绝不回落到别的武器。
                 玩家按住 2 号键打空高爆弹时也只能等 5 秒，AI 不能靠"切机炮"白嫖。 */
              let committed = false;
              /* v3.52：模式可以指定"机炮弹道方向"（防空车 / 直升机：沿瞄点出枪）。
                 ★ 必须在这里统一算一次：高爆子弹走的是下面 planeLoadout==='he' 的分支，
                   旧版只有 1 号机炮分支读 botGunDir，于是 aavs 的 AI 仍然沿机头泼弹 ——
                   机头 15° 容差在 300m 外就是 78m 误差，整局一发不中。 */
              const _gdFn = modeField('botGunDir', null);
              const _gdir = _gdFn ? _gdFn(b, _gunDirTmp) : null;
              const tgtPos = target.plane ? target.plane.group.position : null;
              const dist = tgtPos ? pl.plane.group.position.distanceTo(tgtPos) : 1e9;
              if (tgtPos) {
                /* 目标速度：见上面的 per-frame 估计（v3.46 移出回调） */
                const bombMode = modeField('planeLoadout', 'rocket') === 'bomb';
                if (modeField('planeLoadout', 'rocket') === 'he') {
                  /* v3.34：高爆子弹与玩家同规则 —— heMag（30 发）弹夹 + 打空 5 秒换弹 + 备弹 ∞。
                     旧版 AI 有独立的 heAmmo 80 发/回合且不换弹，能连着喷 80 发高爆，
                     而玩家 30 发就必须停 5 秒 —— 这是最明显的一处双标。
                     v3.37：补上"同枪管"——普通子弹与高爆共用一个弹仓（对应玩家的 state.magLoaded）：
                     ① 开局弹夹里装的是 100 发普通子弹，打空之后才按选中的弹种装填；
                     ② 装填中不能换弹种。旧版 AI 是 he / gun 两套独立弹仓，目标一飞远就切机炮，
                        等于把高爆的 5 秒换弹直接打断 —— 玩家按 1/2 却被锁死，仍然双标。 */
                  /* v3.38：与玩家共用 js/magazine.js 的同一套规则。
                     b.magPick 就是玩家的 selectWeapon：同枪管只改"下一夹装什么"（换弹中切换排到下一夹）；
                     b.magGate / b.magSpend 就是玩家的 magGate / consumeMag。 */
                  if (!b.magPick(dist < 1000 ? 'he' : 'gun')) {
                    committed = true;                                   // 装填中不能改弹种
                  } else if (b.magGate()) {
                    b.magSpend();
                    /* ★ v3.53：src 必须是 'bot'，不能传 id —— 命中判定只认 b.src === 'bot'。
                       以前传的是 id（bot5/bot7…），于是除第一架（恰好叫 'bot'）以外，
                       所有 AI 飞机的子弹都只画轨迹、不结算伤害（用户反馈"只见子弹轨迹"）。 */
                    shot = fireGun(b, 'bot', { he: b.mag.loaded === 'he', dir: _gdir || undefined });
                    if (shot && shot.bullet) shot.bullet.owner = id;   // v3.44：命中归因到这台 AI
                  } else committed = true;                              // 装填中：等满 5 秒，不切别的武器
                } else if (!modeField('aiNoRocket', false) && !(pl.bot.aiLv && pl.bot.aiLv.noRocket) && aiRocketReady(pl) && dist >= (bombMode ? 150 : 200) && dist <= 800) {
                  /* ★ aiNoRocket：本模式的 AI 没有二号火箭弹（heli2 只有机炮 + 霰弹）。
                     没有这个开关时，planeLoadout='shot' 会掉进这条分支，AI 在 200~800m
                     就会发射机载火箭 —— 玩家看到的是"人机凭什么有火箭弹"。 */
                  /* v3.32.9：旧版是 __rocketUsed 布尔锁 —— 一局只打一发，练习模式（只有一局）
                     等于"AI 整场只放一次火箭"。现在和玩家同款备弹（2 发）+ 6s 冷却，
                     每回合由 match.js 的 nextRound 复位。 */
                  // ★ v3.11.3 直升机模式（planeLoadout='bomb'）：AI 这发对地武器不再开局秒人 ——
                  //   ① 开局 9s 内不投，给玩家反应窗口；② 落点带随机偏差：多数只吃溅射，小概率才准。
                  if (!bombMode || (pl.bot.age || 0) > 9) {
                    forwardOf(pl.bot, _fireDir);
                    if (bombMode) {
                      /* 航空炸弹走自由落体，仍旧用旧的粗提前量（直升机模式另有 predictImpact 精算） */
                      _botAim.copy(tgtPos).addScaledVector(pl.__tgtVel, (dist / ROCKET_AVG_SPEED) * 0.9);
                      if (dist > 450) _botAim.y += (dist - 450) * 0.02;
                      _botAim.sub(pl.plane.group.position).normalize();   // 绝对点 → 方向
                    } else {
                      /* v3.46：按火箭真实速度剖面 + 载具速度解提前量并补下坠（见 combat.js: aiRocketAim）。
                         旧版按 300m/s 算提前量、完全不补下坠，飞机前飞时火箭整整早到 30%，
                         从目标前方穿过去 —— 用户反馈的"AI 打中了也不爆炸"就是这个。
                         ★ 它返回的已经是**单位方向**，后面不能再减机身坐标。 */
                      _rkCarrier.copy(_fireDir).multiplyScalar(pl.bot.speed || 0);
                      aiRocketAim(_botAim, pl.plane.group.position, tgtPos, pl.__tgtVel, pl.bot.speed || 0, _rkCarrier);
                    }
                    let needDot = 0.98;
                    if (bombMode) {
                      // 18% 概率瞄得准（小概率一击致命），其余明显打偏 → 只有爆炸半径内的衰减伤害
                      const spread = Math.random() < 0.18 ? 0.012 : 0.055;
                      _botAim.x += (Math.random() - 0.5) * spread * 2;
                      _botAim.y += (Math.random() - 0.5) * spread;
                      _botAim.z += (Math.random() - 0.5) * spread * 2;
                      _botAim.normalize();
                      needDot = 0.85;  // 既然要打偏，就不要求机头精确对准（太低会让 AI 整局都不敢投）
                    }
                    // 机鼻大致对准即可；弹道用前置解方向
                    if (_fireDir.dot(_botAim) > needDot) {
                      const rk = firePlaneRocket(pl.bot, 'bot', id, _botAim);
                      if (rk) {
                        pl.__rocketAmmo = Math.max(0, (pl.__rocketAmmo || 1) - 1);
                        pl.__rocketCd = AI_ROCKET_CD;
                        const mp = meIsAAGun ? myAAGun.group.position : (myPlane ? myPlane.group.position : rk.origin);
                        audio.enemyLaunchAt(rk.origin, rk.dir);
                      } else {
                        pl.__rocketCd = 0.4;   // 弹池暂时没空位：过一会儿再试，别每帧重算
                      }
                      return;
                    }
                  }
                }
              }
              /* 模式专属 AI 副武器（heli2：双管霰弹；heli：航空炸弹）。
                 返回 { origin, dir } = 本帧已用副武器开火；
                 返回 false           = 副武器正在换弹，本帧别切武器、别开火；
                 返回 null            = 用不了，回落到机炮。 */
              if (!shot) {
                const _bf = modeField('botFire', null);
                if (_bf) {
                  const r = _bf(b, id, dist, target);
                  if (r === false) committed = true;
                  else if (r) shot = r;
                }
              }
              /* 1 号武器：机炮，同样吃弹夹（magSize 100 发 / 打空换弹）。
                 v3.38：走 js/magazine.js 的同一套规则（b.magPick / magGate / magSpend）。 */
              if (!shot && !committed) {
                if (b.magPick('gun') && b.magGate()) {
                  b.magSpend();
                  /* v3.46：机炮方向可由模式指定（直升机：沿瞄点而非机头，否则低头角不够、打不到地面） */
                  shot = _gdir ? fireGun(b, 'bot', { dir: _gdir }) : fireGun(b, 'bot');   // 同上：src 固定 'bot'
                  if (shot && shot.bullet) shot.bullet.owner = id;   // v3.44：同上
                }
              }
              if (!shot) return;   // 换弹中 / 没有可用武器：不出声、不出枪口火光
              // 服务器裁判房主：AI 补位打出的机炮同步给所有玩家（弹道视觉 + 命中特效）
              if (isRefHost && mode === 'net' && shot.origin && shot.dir) {
                const _fid = ++aiFireFidSeq;
                if (shot.bullet) { shot.bullet.fid = _fid; shot.bullet.fFrom = id; }
                netBroadcast({ t: 'blt', from: id, fid: _fid, o: shot.origin.toArray(), d: shot.dir.toArray(), ...bulletNetParams(shot) });
              }
              audio.enemyShootAt(shot.origin, shot.dir);
            });
          } else {
            // 目标全灭：巡航回中心
            const dummy = { plane: { group: { position: new THREE.Vector3(0, 300, 0) } }, speed: 0, alive: true };
            pl.bot.update(dt, dummy, () => {});
          }
          const _flb = modeField('flight', null);
          if (_flb) {
            // ★ 把 ai.js 算出的目标角交给模式飞行（直升机用 targetYaw/targetPitch 转向），
            //   否则 AI 直升机永远朝 0° 飞、既打不中也不会用火箭
            pl.bot.targetYaw = pl.bot.yaw;
            pl.bot.targetPitch = pl.bot.pitch;
            _flb(pl.bot, dt, { keys: {}, dt, isBot: true });
          } else {
            applyFlight(pl.bot, dt);
          }
          /* v3.34：玩家同款空域惩罚 —— 越界（hurt）或超高（CEILING+60）每 0.5s 扣 3 血。
             以前只有玩家吃这个伤害，AI 飞机可以在战斗空域外自由待着。 */
          {
            const _bp = pl.plane.group.position;
            const _br = Math.hypot(_bp.x, _bp.z);
            if (_br > WORLD.BOUNDARY_HURT || _bp.y > WORLD.CEILING + 60) {
              pl.__envT = (pl.__envT || 0) + dt;
              if (pl.__envT >= 0.5) {
                pl.__envT = 0;
                applyPeerDamage(id, 15);   // v3.53：与玩家同强度（6/s → 30/s）
              }
            } else pl.__envT = 0;
            /* v3.53：空气墙 —— 越界后位置硬夹回，别让 AI 飞出地图 */
            {
              const _bwall = WORLD.BOUNDARY_HURT + 120;
              if (_br > _bwall) { const _wk = _bwall / _br; _bp.x *= _wk; _bp.z *= _wk; }
              const _bceil = WORLD.CEILING + 120;
              if (_bp.y > _bceil) _bp.y = _bceil;
            }
          }
          // bot 撞楼/撞山 = 瞬死（与玩家同规则，房主/人机权威判定）
          if (collideTerrain(pl.plane)) {
            peerDie(id);
            setLastDmgFrom(null);
          }
          // 服务器裁判房主：把 AI 补位飞机的权威位姿写回同步基准，供 20Hz 快照下发给所有玩家
          if (iAmHost) {
            pl.tPos.copy(pl.plane.group.position);
            pl.tQuat.copy(pl.plane.group.quaternion);
          }
        }
      } else if (pl.alive) {
        const k = 1 - Math.exp(-12 * dt);
        pl.plane.group.position.lerp(pl.tPos, k);
        pl.plane.group.quaternion.slerp(pl.tQuat, k);
        // 远端飞机的旋翼/螺旋桨：按模型自带的轴与转速转（v3.14.7）
        //   螺旋桨（plane.js）绕 z，直升机主旋翼（heli.js）绕 y。旧版一律绕 z，直升机旋翼会翻滚。
        if (pl.plane.prop) {
          const axis = pl.plane.propAxis || 'z';
          pl.plane.prop.rotation[axis] += dt * (pl.plane.propSpeed !== undefined ? pl.plane.propSpeed : -40);
        }
        if (pl.plane.tail) pl.plane.tail.rotation.x += dt * (pl.plane.tailSpeed !== undefined ? pl.plane.tailSpeed : 62);
      }
    }

    /* v3.57：估算每架飞机的世界速度（残骸解体继承动量 / 落水惯性用；本地玩家不走这里） */
    for (const id in planes) {
      const pl = planes[id];
      if (!pl || !pl.plane) continue;
      const pp = pl.plane.group.position;
      if (!pl.__estP) { pl.__estP = pp.clone(); pl.estVel = new THREE.Vector3(); continue; }
      _estV.copy(pp).sub(pl.__estP).multiplyScalar(1 / Math.max(dt, 1e-3));
      if (_estV.lengthSq() < 360000) {   // > 600 m/s 视为传送 / 重生跳变，不采信
        if (!pl.estVel) pl.estVel = new THREE.Vector3();
        pl.estVel.lerp(_estV, 1 - Math.exp(-10 * dt));
      }
      pl.__estP.copy(pp);
    }

    /* ---- 防空车更新 ---- */
    for (const id in aaguns) {
      const ag = aaguns[id];
      // 出界报废（半径由模式给：防空车地图 430，坦克乡村 780）
      if (ag.alive && Math.hypot(ag.aagun.group.position.x, ag.aagun.group.position.z) > modeField('groundBounds', 430)) { peerDie(id); continue; }
      if (ag.isBot && ag.bot) {
        if (ag.__rocketCd > 0) ag.__rocketCd -= dt;   // v3.33：AI 火箭两发之间的冷却
        if (ag.alive && !STATE.roundOver) {
          // 防空车AI：跟踪最近的敌方飞机
          let target = null, bestDist = Infinity;
          const gpos = ag.aagun.group.position;
          const _gcands = [];
          const tryT = (t, tp) => {
            if (!t) return;
            const d = gpos.distanceTo(tp);
            _gcands.push({ t, d });
            if (d < bestDist) { bestDist = d; target = t; }
          };
          /* 玩家自己不在 planes/aaguns 字典里，必须单独喂给 AI —— 否则坦克对坦克时
             敌方 AI 完全看不见玩家（旧代码只处理了"玩家开飞机"的情况）。 */
          if (meIsAAGun && meAAGun && meAAGun.alive && myTeam !== ag.team) {
            tryT({ plane: { group: myAAGun.group }, speed: 0, alive: true }, myAAGun.group.position);
          } else if (!meIsAAGun && me && me.alive && myTeam !== ag.team) tryT(me, myPlane.group.position);
          for (const oid in planes) { const o = planes[oid]; if (o.team !== ag.team && o.alive) tryT(o, o.plane.group.position); }
          /* v3.44：3v3/5v5 练习里两边都有地面载具（坦克对决），敌方 AI 车以前完全看不见对手的 AI 车，
             只有玩家一个目标 —— 僚机 AI 更是直接"无目标巡逻"。这里把地面载具也纳入候选。 */
          for (const oid in aaguns) { const o = aaguns[oid]; if (o.team !== ag.team && o.alive) tryT({ plane: { group: o.aagun.group }, speed: 0, alive: true }, o.aagun.group.position); }
          /* v3.46：地面 AI 也按槽位错开目标 —— 3~5 辆防空车集火同一架直升机，
             直升机两秒就没了（这正是"直升机突袭里僚机根本活不住"的原因）。 */
          if (_gcands.length > 1) {
            _gcands.sort((x, y) => x.d - y.d);
            let _h = 0; const _sid = String(id); for (let _k = 0; _k < _sid.length; _k++) _h = (_h * 31 + _sid.charCodeAt(_k)) & 1023;
            let _ix = Math.min(_gcands.length - 1, _h % _gcands.length);
            if (_gcands[_ix].d > _gcands[0].d * 1.8) _ix = 0;
            target = _gcands[_ix].t; bestDist = _gcands[_ix].d;
          }
          const agPrev = _agPos.copy(ag.aagun.group.position);
          if (target) {
            /* v3.46：目标速度每帧估计（同飞机 AI 的注释）。 */
            {
              const _tp = target.plane ? target.plane.group.position : null;
              if (_tp) {
                if (!ag.__tgtPrev) { ag.__tgtPrev = _tp.clone(); ag.__tgtVel = new THREE.Vector3(); }
                else {
                  _botAim.copy(_tp).sub(ag.__tgtPrev).divideScalar(Math.max(dt, 1e-4));
                  if (_botAim.lengthSq() < 40000) ag.__tgtVel.lerp(_botAim, 0.35);
                  ag.__tgtPrev.copy(_tp);
                }
              }
            }
            /* v3.54.2：把目标速度交给防空车 AI —— 它要用真实飞行时间做横向提前量
               （旧版只沿视线把瞄点往外推，横穿目标必脱靶，队友只在开局拿人头）。 */
            ag.bot.tgtVel = ag.__tgtVel;
            ag.bot.update(dt, target, (aa) => {
              /* v3.54.2：比赛结束后 AI 停火（死斗只有 matchEnded，没有 roundOver） */
              if (STATE.matchEnded || STATE.roundOver) return;
              /* 模式自定义地面 AI 武器（坦克：装填好后打穿甲弹/燃烧弹）。
                 返回 true = 本帧已经开火，不再走下面的机炮/火箭分支。 */
              const _bgf = modeField('botFireGround', null);
              if (_bgf && _bgf(ag, target, aa)) return;
              // v3.2：防空车 AI 也会用火箭炮（每车每回合 1 发）——目标 60~800m 且炮塔对准度足够时发射。
              // ★ aiNoRocket：坦克模式没有火箭，不能掉进这条分支。
              // 火箭无制导（直线+重力），必须打提前量：用帧间位置差估算目标速度并平滑，按火箭飞行时间外推。
              /* v3.33：旧版是 __rocketUsed 布尔锁 —— 一整局只打一发（练习模式就是"整场一次"）。
                 现在和玩家同款备弹（ROCKETS_PER_AAGUN = 2）+ 6s 冷却，nextRound 每回合复位。 */
              if (!modeField('aiNoRocket', false) && !(ag.bot.aiLv && ag.bot.aiLv.noRocket) && aagunRocketReady(ag) && target && target.plane) {
                const tgtPos = target.plane.group.position;
                forwardOfTurret(ag.ent, _agDir);
                _botAim.copy(tgtPos).sub(ag.aagun.group.position);
                const d2 = _botAim.length();
                /* v3.46：同飞机 AI —— 同一个精确解（防空车车速低，主要修的是下坠补偿） */
                /* v3.49：这里原来写的是 combat.js 的私有临时向量 _agBody，没导入 → 5v5 防空车突袭一开打就
                   ReferenceError（整个 loop 中断，AI/火箭/同步全停）。直接用本文件自己的 _rkCarrier。 */
                forwardOfBody(ag.ent, _rkCarrier).multiplyScalar(ag.ent.speed || 0);
                aiRocketAim(_botAim, ag.aagun.group.position, tgtPos, ag.__tgtVel, Math.abs(ag.ent.speed || 0), _rkCarrier);
                // 炮塔大致朝向即可（限速转向永远差 1.6°~5°，长距离必脱靶）；
                // 弹道走"前置解"方向（fireRocket 的 aimDir 参数），火箭沿解算方向直飞 → 才能真正命中
                if (d2 >= 60 && d2 <= 800 && _agDir.dot(_botAim) > 0.9) {
                  const rk = fireRocket(ag.ent, 'bot', ag.id, _botAim);
                  if (rk) {
                    ag.__rocketAmmo = Math.max(0, (ag.__rocketAmmo || 1) - 1);
                    ag.__rocketCd = AI_ROCKET_CD;
                    const mp = meIsAAGun ? myAAGun.group.position : (myPlane ? myPlane.group.position : rk.origin);
                    audio.enemyLaunchAt(rk.origin, rk.dir);
                  } else {
                    ag.__rocketCd = 0.4;   // 弹池暂时没空位：过一会儿再试
                  }
                  return;   // 本帧改用火箭
                }
              }
              /* 高射机枪与玩家同规则 —— 300 发弹夹 + 打空换弹（规则在 js/magazine.js）。
                 火箭是独立武器（和玩家一样不占机枪弹夹），换弹期间照样可以打火箭。 */
              if (!ag.bot.magPick('mg') || !ag.bot.magGate()) return;
              ag.bot.magSpend();
              const shot = fireGunAAGun(aa, 'bot');
              if (shot && shot.bullet) shot.bullet.owner = ag.id;   // v3.44：多台 AI 各自归因
              audio.enemyShootAt(shot.origin, shot.dir);
            });
          }
          if (world && world.groundY) ag.aagun.group.position.y = world.groundY(ag.aagun.group.position.x, ag.aagun.group.position.z);
          applyAAGun(ag.ent);
          // AI 巡逻移动的碰撞回退（建筑/围栏）+ 护栏径向阻挡
          if (Math.hypot(ag.aagun.group.position.x, ag.aagun.group.position.z) > modeField('groundBounds', 430) - 37 || collideTerrain({ group: ag.aagun.group })) ag.aagun.group.position.copy(agPrev);
        }
      } else if (ag.alive) {
        const k = 1 - Math.exp(-12 * dt);
        ag.aagun.group.position.lerp(ag.tPos, k);
        let dy = ag.tTurretYaw - ag.ent.turretYaw;
        while (dy > Math.PI) dy -= Math.PI * 2;
        while (dy < -Math.PI) dy += Math.PI * 2;
        ag.ent.turretYaw += dy * k;
        ag.ent.turretPitch += (ag.tTurretPitch - ag.ent.turretPitch) * k;
        let dby = ag.tBodyYaw - ag.ent.bodyYaw;
        while (dby > Math.PI) dby -= Math.PI * 2;
        while (dby < -Math.PI) dby += Math.PI * 2;
        ag.ent.bodyYaw += dby * k;
        applyAAGun(ag.ent);
      }
    }

    /* ---- 空中相撞 ---- */
    if (crashCd > 0) setCrashCd(crashCd - dt);
    if (!meIsAAGun && me.alive && !STATE.roundOver) {
      for (const id in planes) {
        const pl = planes[id];
        if (!pl.alive) continue;
        if (myPlane.group.position.distanceTo(pl.plane.group.position) < 7) {
          if (crashCd > 0) break;
          // 房主小世界去重：房主端结算过的碰撞，对方上报的同一条碰撞不再重复结算
          if (iAmHost && mode !== 'practice' && !markCrashPair(myPeerId, id)) break;
          // 相撞一律同归于尽（2026-09-29 用户决定：友军与敌军同规则，不再区分队伍）。
          // 理由：碰撞本就是两端各自本地判定的，队友互撞也照瞬死，规则最简单；
          // 且与"飞机撞防空车一律同归于尽"保持一致，同时消除了"本地不致命 / 权威端致死"的不一致。
          setCrashCd(0.8);
          if (iAmHost || mode === 'practice') {
            setLastDmgFrom(myPeerId);
            /* v3.44：人机的 id 不再是恒定的 'bot'（3v3/5v5 有 bot2…），统一按实体 id 判死。 */
            if (pl.isBot) pl.hp = 0;
            peerDie(id);
            setLastDmgFrom(null);
            broadcastCrashHit(id, myPeerId);                // 远端受害者也要有「被撞击」+ 击杀镜头
            setLastDmgFrom(id);
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestruct();   // 自己同判 → 内部 checkRoundEnd：双方归零 → 立即平局
            setLastDmgFrom(null);
          } else {
            // 非房主：本地立即同判（与撞海/撞楼同一套语义，2026-09-29 用户定）。
            // 只上报的话，要等房主 20Hz 快照回来才知道自己死了——满速对撞实测要晚 0.3-0.8s，
            // 表现为"穿过对方之后再爆炸"。本地先判死后房主侧判死是幂等的（alive 检查 + 去重）。
            netBroadcast({ t: 'crash', target: id, fatal: true });   // 让房主把对方也判死（信任结算 + 1.5s 去重）
            setLastDmgFrom(id);      // 撞我的是他 → 击杀归因
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestruct();        // 内部会自动给房主补发 died，与撞楼路径完全一致
            setLastDmgFrom(null);
          }
          break;
        }
      }
    }

    /* ---- 飞机撞防空车：判定平局（双方同归于尽） ---- */
    const CRASH_R = 8.5;
    if (!meIsAAGun && me.alive && !STATE.roundOver) {
      // 玩家飞机撞防空车：同归于尽（平局）——死亡由权威裁决，非房主只上报
      for (const id in aaguns) {
        const ag = aaguns[id];
        if (!ag.alive) continue;
        if (myPlane.group.position.distanceTo(ag.aagun.group.position) < CRASH_R) {
          if (iAmHost && mode !== 'practice' && !markCrashPair(myPeerId, id)) break;
          // 同归于尽：人机/房主端双方都判死（bot 防空车也死）；非房主上报房主权威
          if (iAmHost || mode === 'practice') {
            setLastDmgFrom(myPeerId);
            if (ag.isBot) ag.hp = 0;
            peerDie(id);
            setLastDmgFrom(null);
            broadcastCrashHit(id, myPeerId);                // 远端受害者补「被撞击」
            setLastDmgFrom(id);
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestruct();   // 自己同判 → 双方归零 → 立即平局
            setLastDmgFrom(null);
          } else {
            // 非房主：本地立即同判（同上，与撞海/撞楼同语义）
            netBroadcast({ t: 'crash', target: id, fatal: true });   // 上报房主：权威同归于尽
            setLastDmgFrom(id);
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestruct();
            setLastDmgFrom(null);
          }
          break;
        }
      }
    }
    if (meIsAAGun && meAAGun.alive && !STATE.roundOver) {
      // 玩家防空车被飞机撞：同归于尽（平局）——死亡由权威裁决，非房主本地先判死再上报
      for (const id in planes) {
        const pl = planes[id];
        if (!pl.alive) continue;
        if (myAAGun.group.position.distanceTo(pl.plane.group.position) < CRASH_R) {
          if (iAmHost && mode !== 'practice' && !markCrashPair(myPeerId, id)) break;
          // 同归于尽：人机/房主端双方都判死（bot 飞机也死）；非房主上报房主权威
          if (iAmHost || mode === 'practice') {
            setLastDmgFrom(myPeerId);
            if (pl.isBot) pl.hp = 0;
            peerDie(id);
            setLastDmgFrom(null);
            broadcastCrashHit(id, myPeerId);                // 远端受害者补「被撞击」
            setLastDmgFrom(id);
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestructAAGun();  // 自己同判 → 双方归零 → 立即平局
            setLastDmgFrom(null);
          } else {
            // 非房主：本地立即同判（同上，与撞海/撞楼同语义）
            netBroadcast({ t: 'crash', target: id, fatal: true });   // 上报房主：权威同归于尽
            setLastDmgFrom(id);
            STATE.lastHit = { by: id, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
            selfDestructAAGun();
            setLastDmgFrom(null);
          }
          break;
        }
      }
    }
    // AI 飞机撞 AI/其他防空车（本地模拟）
    for (const id in planes) {
      const pl = planes[id];
      if (!pl.alive || !pl.isBot) continue;
      for (const oid in aaguns) {
        const ag = aaguns[oid];
        if (!ag.alive) continue;
        if (pl.plane.group.position.distanceTo(ag.aagun.group.position) < CRASH_R) {
          peerDie(id);
          peerDie(oid);
          break;
        }
      }
    }

    /* ---- 子弹（v3.0：命中判定权在开火者本地；其他端一律只是特效） ----
       ・b.src === 'me'：我开的火 → 由我做命中判定（打飞机/打防空车/溅射），
         房主本地即权威（直接结算 + 广播 hit）；非房主只上报 hitRep（不扣血，等房主广播）。
       ・b.src === 'foeVis'：别人（含房主）的子弹 → 纯特效，飞完自然消失；
         伤害/受击/死亡全部由房主 'hit' 广播驱动（presentHit），本端不做任何判定。
       ・b.src === 'bot'：练习模式 AI 子弹 → 本地判定（练习无网络，见下）。 */
    /* ===== 统一弹道积分（v3.18）=====
       每颗子弹只有 b.vel 一条速度矢量，v(0) = 枪口初速 + 载具速度（spawnBullet 里算好）。
       每帧三条公式，不按载具、不按发射角、不按前进/后退分支：
         pos += v·dt                         位置
         v   *= 1/(1 + c·|v|·dt)            真实二次阻力（作用于整条矢量）
         v.y -= g·dt                        重力
       前进下射、后退前射、侧飞爬升、任意组合都只是 v(0) 不同，积分完全相同。 */
    /* 模式专属的可破坏物（如钻井平台）：每帧取一次，别在几千颗子弹的循环里反复查表 */
    const _bHitFn = modeField('bulletHit', null);
    for (const b of bullets) {
      if (!b.active) continue;
      b.prev.copy(b.pos);
      /* v3.64 数值积分与弹速相关阻力：240Hz 子步半隐式欧拉（先速度后位置），结果与帧率无关；
         阻力系数 q(sp) 随马赫数变化（跨音速波阻峰，超音速回落），基准锚点为本发枪口初速。 */
      {
        const nSub = Math.max(1, Math.min(16, Math.ceil(dt * 240))), hSub = dt / nSub;
        for (let k = 0; k < nSub; k++) {
          const sp = b.vel.length();
          if (sp > 0.01) b.vel.multiplyScalar(1 / (1 + dragQAt(sp, BULLET_DRAG_Q, b.muzzle || BULLET_MUZZLE) * sp * hSub));
          b.vel.y -= BULLET_GRAVITY * hSub;
          b.pos.addScaledVector(b.vel, hSub);
        }
      }
      b.life -= dt; b.mesh.position.copy(b.pos);
      if (b.life <= 0) { b.active = false; b.mesh.visible = false; continue; }
      /* 溅射子弹不因落地消失（由落地爆炸逻辑处理）；普通子弹落地即消失。
         v3.52：**落地判定要把本帧线段先截到海平面交点**。
         子弹一帧走 15~50m，瞄地面载具的弹道终点几乎都在 y<0 —— 旧版在这里直接把子弹回收，
         后面的单位命中判定根本没机会跑，于是贴地的防空车/坦克几乎免疫机炮：
         防空车突袭里 AI 打一整局都打不掉血（用户反馈）。截断后先看这一小段有没有打到车，
         没打到才按落地处理。 */
      let _groundT = -1;
      if (b.pos.y < 0 && !b.splashR) {
        if (b.prev.y > 0) {
          _groundT = b.prev.y / (b.prev.y - b.pos.y);
          b.pos.lerpVectors(b.prev, b.pos, _groundT);
          b.mesh.position.copy(b.pos);
        } else { b.active = false; b.mesh.visible = false; continue; }
      }
      // 模式专属可破坏物（钻井平台）：先于通用世界碰撞判定，命中后由模式结算伤害
      if (_bHitFn && _bHitFn(b)) { b.active = false; b.mesh.visible = false; continue; }
      // 撞楼/撞山/撞海：火花即消失
      // ★ v3.14：初速提到 880 后一帧能走 15~50m，原来的单点检测会"穿楼" → 改沿线段采样
      if (bulletHitWorld(b)) { effects.sparks(b.pos, 0xcfd6dd); b.active = false; b.mesh.visible = false; continue; }

      // ---- 擦身而过（v3.14 / v3.62 强化 / v3.63 直击不响）：别人的弹道从机身附近掠过 → 嗖嗖声 ----
      // 只判一次（b._whiz）；"是否还在接近"用**上一帧位置**判断 ——
      // 子弹一帧飞 15m，若用 b.pos 判，恰好在这一帧越过最近点的近失弹会被判成"已远离"而漏响。
      // v3.63：先判这一帧是否**直击自己**（checkBulletHit / checkAAGunHit）——
      //   直击只留命中/爆炸反馈，不再叠嗖声；擦过（未命中）才响。
      if (b.src !== 'me' && !b._whiz && !spec.active) {
        const mp = meIsAAGun ? (myAAGun && myAAGun.group.position) : (myPlane && myPlane.group.position);
        if (mp) {
          const hitMeNow = meIsAAGun
            ? !!(meAAGun && meAAGun.alive && checkAAGunHit(b, meAAGun))
            : !!(me && me.alive && myPlane && checkBulletHit(b, myPlane));
          if (hitMeNow) {
            b._whiz = 1;                                   // 直击：标记已处理，后续帧不再响
          } else if (whizT <= 0) {
            const dBody = bulletPointDist(b, mp);
            if (dBody < WHIZ_R) {
              const toward = (mp.x - b.prev.x) * b.vel.x + (mp.y - b.prev.y) * b.vel.y + (mp.z - b.prev.z) * b.vel.z;
              if (toward > 0) {
                b._whiz = 1;
                whizT = 0.075;                             // 全局节流：连发弹幕保留"嗖嗖"的连续感
                audio.whizz(b.pos, b.vel, false, dBody);
              }
            }
          }
        }
      }

      if (b.src === 'me' && !STATE.roundOver) {
        const isPractice = mode === 'practice';
        /* v3.14.5：**删掉「子弹打爆飞行中的火箭/炸弹」机制**。
           它会让同一发弹在两台机器上各自"引爆"（射手看到近炸、被打方看到被子弹打爆），
           房主按「发送者+fid」去重根本拦不住 → 同一发弹结算两次、人头还可能算给打爆的一方。
           现在弹药只能由引信/撞地/超时起爆，谁发射的谁结算，冲突从根上不存在。 */
        /* v3.50：练习模式也允许子弹命中队友（用户反馈"子弹直接穿过去"）。
           v3.48 的"练习无友伤"只针对火箭/炸弹/殉爆这类爆炸物；子弹这条路径本来就是
           通用的「命中 → 扣血 → 误伤提示」，联机 3v3/5v5 一直是这个行为。
           现在练习模式与联机一致：打中队友会掉血、显示「误伤部位」+ 误伤警示。 */
        // ---- 打飞机 ----
        for (const id in planes) {
          const pl = planes[id];
          if (!pl.alive) continue;
          const wp = checkBulletHit(b, pl.plane);
          if (!wp) continue;
          b.active = false; b.mesh.visible = false;
          const isFriend = pl.team === myTeam;
          /* v3.30：部位只提供伤害倍率；血量归零统一直接爆炸。
             联机时本地不结算，交给房主 hostSettleHit 统一裁决。 */
          const _df = bulletDmgFactor(b);   // v3.59：相对目标速度
          const dmg = partDmg(wp.name, b.dmg, _df);
          const _fatal = pl.hp - dmg <= 0;
          effects.sparks(b.pos, 0xffe08a); audio.hitConfirm();
          showHitmark(_fatal);
          showPart((isFriend ? '误伤' : '命中') + wp.name);
          if (isFriend) showFriendlyFire();   // v3.5.1：打中队友 → 中下方「误伤队友」警示
          if (isPractice) {
            // 练习模式：本地即权威（含 bot 判死与播报）
            setLastDmgFrom(myPeerId);
            pl.hp = Math.max(0, pl.hp - dmg);
            if (pl.hp <= 0) peerDie(id);
            setLastDmgFrom(null);
          } else if (iAmHost) {
            // 房主：本地即权威 → 结算 + 广播 hit（所有端据此放特效/更新血量）
            const p = pl.plane.group.position;
            hostSettleHit(myPeerId, id, wp.name, false, 0, [p.x, p.y, p.z], b.fid, _df, b.dmg);
          } else {
            // 非房主：只上报"我打中了谁 / 部位 / 我看到的他当时的位置"（不做任何本地扣血）
            // ★ v3.42：必须带 wd（本发弹丸的基础伤害）。房主没有这颗子弹，缺 wd 就退回
            //   BASE_DMG(7) —— 高爆(14) 和 heli2 霰弹(18) 会被按 7 结算（少一半 / 只有 39%）。
            const p = pl.plane.group.position;
            if (b.fid) netSendEventTo(hostPeerId, { t: 'hitRep', fid: b.fid, id, part: wp.name, df: +_df.toFixed(3), wd: Math.round(b.dmg), p: [p.x, p.y, p.z] });
          }
          break;
        }
        // ---- 打防空车 ----
        let _heBoom = null;   // v3.32.4：高爆弹直接命中后，爆炸段还要波及旁边的车
        if (b.active) for (const id in aaguns) {
          const ag = aaguns[id];
          if (!ag.alive) continue;
          const wp = checkAAGunHit(b, ag);
          if (!wp) continue;
          b.active = false; b.mesh.visible = false;
          const isFriend = ag.team === myTeam;
          const _df = bulletDmgFactor(b);   // v3.59：相对目标速度
          const dmg = partDmg(wp.name, b.dmg, _df);
          /* v3.32.4 两段式：高爆子弹直接命中 = 动能段 + 爆炸段（命中点满额，不吃部位倍率、
             不随飞行距离衰减）。爆炸段随后还会波及 9.6m 内的其它车（_heBoom 分支）。 */
          const _exR = b.splashR || 0;
          const _ex = _exR > 0 ? splashDamageAt(ag, ag.aagun.group.position, _exR, b.dmg) : 0;
          const _fatal = ag.hp - (dmg + _ex) <= 0;
          effects.sparks(b.pos, 0xffe08a); audio.hitConfirm();   // v3.62：删掉命中目标时的震屏
          if (_ex > 0) {
            /* 爆炸段以**车体中心**为爆心：b.pos 是这一帧弹道的末端（可能已飞过车 40m），
               拿它当圆心会把旁边的车全判成 0 伤害。 */
            const _fx = ag.aagun.group.position.clone(); _fx.y += 1.2;
            effects.explosion(_fx, 0.45);
          }
          showHitmark(_fatal);
          /* v3.32.7：+爆炸 只给高爆弹头（b.explosive）。普通机炮在防空车突袭里也带 8m 溅射半径
             （那是给"近失/落地波及"用的），直接命中只是打穿装甲，写「+爆炸」会让人以为打的是炮弹。 */
          showPart((isFriend ? '误伤' : '命中') + wp.name + (b.explosive ? ' +爆炸' : ''));
          if (isFriend) showFriendlyFire();
          if (isPractice) {
            /* 练习模式：弹药箱只有（动能+爆炸）合计致命那一发才殉爆；平时按模式倍率掉血 */
            setLastDmgFrom(myPeerId);
            const _ammoBlow = _fatal && wp.name === '弹药箱';
            ag.hp = _ammoBlow ? 0 : Math.max(0, ag.hp - dmg - _ex);
            if (ag.ent) ag.ent.hp = ag.hp;
            if (ag.hp <= 0) peerDie(id);
            setLastDmgFrom(null);
            if (_ammoBlow) {
              const gp = ag.aagun.group.position;
              partBlast([gp.x, gp.y + 1.2, gp.z], myPeerId, id);
            }
          } else if (iAmHost) {
            const p = ag.aagun.group.position;
            hostSettleHit(myPeerId, id, wp.name, false, 0, [p.x, p.y, p.z], b.fid, _df, b.dmg, undefined, undefined, _ex);
          } else {
            const p = ag.aagun.group.position;
            // ★ v3.42：同上 —— 防空车这边是空战模式的"飞机打高爆"，缺 wd 房主只按 7 算
            if (b.fid) netSendEventTo(hostPeerId, { t: 'hitRep', fid: b.fid, id, part: wp.name, df: +_df.toFixed(3), wd: Math.round(b.dmg), p: [p.x, p.y, p.z], ex: _ex });
          }
          if (_exR > 0) _heBoom = { R: _exR, base: b.dmg, pos: ag.aagun.group.position, hitId: id };
          break;
        }
        /* 高爆弹的爆炸段：命中点 9.6m 内**其它**车按距离吃爆炸（被命中的那辆上面已吃满额）。 */
        if (_heBoom) {
          for (const id in aaguns) {
            if (id === _heBoom.hitId) continue;
            const ag = aaguns[id];
            if (!ag.alive) continue;
            const dmg = splashDamageAt(ag, _heBoom.pos, _heBoom.R, _heBoom.base);
            if (dmg <= 0) continue;
            if (ag.team === myTeam) showFriendlyFire();
            if (isPractice) { setLastDmgFrom(myPeerId); ag.hp -= dmg; if (ag.hp <= 0) peerDie(id); setLastDmgFrom(null); }
            else if (iAmHost) hostSettleHit(myPeerId, id, '溅射', true, dmg, [_heBoom.pos.x, _heBoom.pos.y, _heBoom.pos.z], b.fid);
            else if (b.fid) netSendEventTo(hostPeerId, { t: 'hitRep', fid: b.fid, id, part: '溅射', splash: 1, dmg, p: [_heBoom.pos.x, _heBoom.pos.y, _heBoom.pos.z] });
          }
        }
        // ---- 机炮溅射（防空车玩法）：近车爆炸 / 落地爆炸，同样由开火者判定后上报 ----
        if (b.active && b.splashR > 0) {
          for (const id in aaguns) {
            const ag = aaguns[id];
            if (!ag.alive) continue;
            const dmg = splashDamageAt(ag, b.pos, b.splashR, b.dmg);
            if (dmg <= 0) continue;
            b.active = false; b.mesh.visible = false;
            effects.explosion(b.pos, 0.5); audio.hitConfirm(); showPart('溅射 ' + dmg);
            if (ag.team === myTeam) showFriendlyFire();
            if (isPractice) { setLastDmgFrom(myPeerId); ag.hp -= dmg; if (ag.hp <= 0) peerDie(id); setLastDmgFrom(null); }
            else if (iAmHost) hostSettleHit(myPeerId, id, '溅射', true, dmg, [b.pos.x, b.pos.y, b.pos.z], b.fid);
            else if (b.fid) netSendEventTo(hostPeerId, { t: 'hitRep', fid: b.fid, id, part: '溅射', splash: 1, dmg, p: [b.pos.x, b.pos.y, b.pos.z] });
            break;
          }
          if (b.active && b.pos.y < 1.2) {
            // v3.57：落入水中只溅小水花、不爆炸；打到陆地才走爆炸溅射
            if (splashAtWater(b.pos, 'small')) {
              b.active = false; b.mesh.visible = false;
            } else {
            // 打到地面：爆炸溅射（对范围内每辆车各上报/结算一次；键含目标，互不压制）
            b.active = false; b.mesh.visible = false;
            const boom = tmpA.copy(b.pos); if (boom.y < 0.3) boom.y = 0.3;
            effects.sparks(boom, 0xffcf6b); effects.shake(0.04);   // v3.32.8：单发子弹打地只是"蹭一下"，旧版 0.12 连发会累加成持续抖动
            for (const id in aaguns) {
              const ag = aaguns[id];
              if (!ag.alive) continue;
              const dmg = splashDamageAt(ag, b.pos, b.splashR, b.dmg);
              if (dmg <= 0) continue;
              if (ag.team === myTeam) showFriendlyFire();
              if (isPractice) { setLastDmgFrom(myPeerId); ag.hp -= dmg; if (ag.hp <= 0) peerDie(id); setLastDmgFrom(null); }
              else if (iAmHost) hostSettleHit(myPeerId, id, '溅射', true, dmg, [b.pos.x, b.pos.y, b.pos.z], b.fid);
              else if (b.fid) netSendEventTo(hostPeerId, { t: 'hitRep', fid: b.fid, id, part: '溅射', splash: 1, dmg, p: [b.pos.x, b.pos.y, b.pos.z] });
            }
            }
          }
        }
      } else if (b.src === 'bot' && !STATE.roundOver) {
        /* AI 子弹：练习模式本地判定（只有一个玩家端，没人跟它抢权威）。
           v3.44：3v3/5v5 里有多台 AI，每台自己开火、子弹带 b.owner ——
             ① 先判玩家（玩家不在 planes/aaguns 字典里）；
             ② 再判场上其它单位（AI 之间也会互相开火，僚机会掉血）；
             ③ 队友也照打（v3.51 起练习模式与联机完全一致：任何一发子弹打到谁谁掉血，
                队友 AI 之间、队友 AI 打玩家都算，播报会走「误伤/误杀」）。
           击杀归因必须先把 lastDmgFrom 设成"开枪的那台机器"，否则播报会退成「你 坠毁」。 */
        const ownerId = b.owner || 'bot';
        const shooterEnt = b.owner ? (planes[b.owner] || aaguns[b.owner]) : null;
        const shooterTeam = shooterEnt ? shooterEnt.team : (1 - myTeam);

        /* v3.51：**不再按队伍放行** —— 队友 AI 的子弹也能打中玩家（练习 = 联机，谁打中谁掉血）。
           下面两块都是"打中即结算"，队友打中玩家时同样播「被击中…」，与联机一致。 */
        {
          if (meIsAAGun) {
            if (meAAGun.alive) {
              const wp = checkAAGunHit(b, meAAGun);
              if (wp) {
                b.active = false; b.mesh.visible = false;
                const _df = bulletDmgFactor(b);   // v3.59：相对目标速度
                const _dmg = partDmg(wp.name, b.dmg, _df);
                /* v3.32.4：AI 的高爆弹同样是两段式（动能 + 命中点满额爆炸）
                   ★ 溅射距离要用**车体模型**的位置：meAAGun 是实体（只有 .aagun），没有 .group。 */
                const _ex = b.splashR > 0 ? splashDamageAt(meAAGun, myAAGun.group.position, b.splashR, b.dmg) : 0;
                const _ammoBlow = wp.name === '弹药箱' && (meAAGun.hp - (_dmg + _ex) <= 0);
                effects.sparks(b.pos, 0xffb3a0);
                if (_ex > 0) { const _fx = myAAGun.group.position.clone(); _fx.y += 1.2; effects.explosion(_fx, 0.4); }
                showPart('被击中' + wp.name + (b.explosive ? ' +爆炸' : ''));
                setLastDmgFrom(ownerId);
                applyMeAAGunDamage(_ammoBlow ? 9999 : (_dmg + _ex));
                setLastDmgFrom(null);
                if (_ammoBlow) {
                  const gp = myAAGun.group.position;
                  partBlast([gp.x, gp.y + 1.2, gp.z], ownerId, myPeerId);
                }
              } else if (b.splashR > 0 && b.active) {
                // AI 机炮溅射打玩家防空车（按溅射半径与距离衰减）
                const dmg = splashDamageAt(meAAGun, b.pos, b.splashR, b.dmg);
                if (dmg > 0) {
                  b.active = false; b.mesh.visible = false;
                  effects.explosion(b.pos, 0.5); showPart('溅射 ' + dmg);
                  setLastDmgFrom(ownerId); applyMeAAGunDamage(dmg); setLastDmgFrom(null);
                }
              }
            }
          } else if (me.alive) {
            const wp = checkBulletHit(b, myPlane);
            if (wp) {
              b.active = false; b.mesh.visible = false;
              const _df = bulletDmgFactor(b);   // v3.59：相对目标速度
              const _dmg = partDmg(wp.name, b.dmg, _df);
              effects.sparks(b.pos, 0xffb3a0);
              showPart('被击中' + wp.name);
              setLastDmgFrom(ownerId); applyMeDamage(_dmg); setLastDmgFrom(null);
            }
          }
        }

        /* ② 服务器裁判房主：托管 AI 补位子弹的权威命中（打真人玩家或其它单位，走 hostSettleHit 统一裁决广播） */
        if (b.active && isRefHost && mode === 'net') {
          const _dfb = bulletDmgFactor(b);
          let _hit = false;
          for (const oid in planes) {
            if (_hit) break;
            const o = planes[oid];
            if (!o.alive || oid === ownerId) continue;
            const wp = checkBulletHit(b, o.plane);
            if (!wp) continue;
            b.active = false; b.mesh.visible = false;
            const p = o.plane.group.position;
            hostSettleHit(ownerId, oid, wp.name, false, 0, [p.x, p.y, p.z], b.fid || 0, +_dfb.toFixed(3), b.dmg);
            _hit = true;
          }
          if (!_hit) for (const oid in aaguns) {
            const o = aaguns[oid];
            if (!o.alive || oid === ownerId) continue;
            const wp = checkAAGunHit(b, o);
            if (!wp) continue;
            b.active = false; b.mesh.visible = false;
            const p = o.aagun.group.position;
            hostSettleHit(ownerId, oid, wp.name, false, 0, [p.x, p.y, p.z], b.fid || 0, +_dfb.toFixed(3), b.dmg);
            _hit = true; break;
          }
        }

        /* ② 场上的其它单位（练习 3v3/5v5）。命中即停 —— 一颗弹只打一个目标。 */
        if (b.active && mode === 'practice') {
          let _hit = false;
          for (const oid in planes) {
            if (_hit) break;
            const o = planes[oid];
            if (!o.alive || oid === b.owner) continue;   // v3.51：队友也照打
            const wp = checkBulletHit(b, o.plane);
            if (!wp) continue;
            b.active = false; b.mesh.visible = false;
            const _dmg = partDmg(wp.name, b.dmg, bulletDmgFactor(b));   // 空中目标不吃友军补偿（v3.54.3）；v3.59 相对速度
            effects.sparks(b.pos, 0xffe08a);
            setLastDmgFrom(ownerId);
            o.hp = Math.max(0, o.hp - _dmg);
            if (o.hp <= 0) peerDie(oid);
            setLastDmgFrom(null);
            _hit = true;
          }
          for (const oid in aaguns) {
            if (_hit) break;
            const o = aaguns[oid];
            if (!o.alive || oid === b.owner) continue;   // v3.51：队友也照打
            const wp = checkAAGunHit(b, o);
            if (!wp) continue;
            b.active = false; b.mesh.visible = false;
            /* v3.54.4：友军伤害系数已全部删除 —— 同一把枪打任何人都是同一份伤害 */
            const _dmg = Math.round(partDmg(wp.name, b.dmg, bulletDmgFactor(b)));
            effects.sparks(b.pos, 0xffe08a);
            setLastDmgFrom(ownerId);
            o.hp = Math.max(0, o.hp - _dmg);
            if (o.ent) o.ent.hp = o.hp;      // 练习模式引擎权威是 aaguns[id].hp，实体血条同步
            if (o.hp <= 0) peerDie(oid);
            setLastDmgFrom(null);
            _hit = true;
          }
        }
      }
      /* v3.52：这一帧的线段已经截到海平面，单位判定跑完还没打中任何东西 → 按落地回收
         v3.57：落在水面上溅小水花（落在陆地则只有火花/静默消失，与旧版一致） */
      if (b.active && _groundT >= 0) {
        if (world && typeof world.isWaterAt === 'function' && world.isWaterAt(b.pos.x, b.pos.z)) splashAtWater(b.pos, 'small');
        b.active = false; b.mesh.visible = false;
      }
    }

    /* ---- 防空车火箭弹（v3.1）：飞行 + 近炸引信 ---- */
    for (const r of rockets) {
      if (!r.active) continue;
      r.prev.copy(r.pos);
      /* 火箭推进三状态（v3.19）：点火加速 → 巡航维持 → 无动力减速下坠。
         · 点火（burnT < IGNITE_T）：推力沿弹轴，速度 0 → V_MAX，同时受重力（弹道略微下弯）
         · 巡航（燃料还在烧）：推力矢量配平阻力与重力 → 速度大小、方向都不变（弹道笔直）
         · 无动力（燃料耗尽）：二次阻力减速 + 重力下坠，越飞越慢、越飞越低
         这样"一出膛就往下掉"的观感就没了：下坠从整段的十几米收敛到点火段那几米，
         真正看得出的抛物线出现在燃料烧完之后。 */
      /* v3.64：弹体积分改为 120Hz 子步半隐式欧拉（帧率无关），阻力系数随弹速马赫数变化。
         三状态语义保持不变：燃料段（点火加速 / 巡航）阻力与重力按原逻辑，仅无动力段吃空气阻力。 */
      {
        const nSub = Math.max(1, Math.min(16, Math.ceil(dt * 120))), hSub = dt / nSub;
        for (let k = 0; k < nSub; k++) {
          if (r.fuelT > 0) {
            r.fuelT -= hSub;
            r.burnT = (r.burnT || 0) + hSub;
            if (r.burnT < ROCKET_IGNITE_T) {
              r.vel.addScaledVector(r.axis || _rkDir.copy(r.vel).normalize(), ROCKET_BOOST_ACCEL * hSub);
              r.vel.y -= (r.grav !== undefined ? r.grav : ROCKET_GRAVITY) * hSub;
            } else if (!r.cruise) {
              r.cruise = true;
              r.vel.copy(r.axis).multiplyScalar(ROCKET_V_MAX).add(r.carrier);
            }
          } else {
            const rq = r.dragQ !== undefined ? r.dragQ : ROCKET_DRAG_Q;
            const rs = r.vel.length();
            const qEff = dragQAt(rs, rq, r.isBomb ? 120 : ROCKET_V_MAX);
            if (qEff > 0 && rs > 0.01) r.vel.multiplyScalar(1 / (1 + qEff * rs * hSub));
            r.vel.y -= (r.grav !== undefined ? r.grav : ROCKET_GRAVITY) * hSub;
          }
          r.pos.addScaledVector(r.vel, hSub);
        }
        if (r.fuelT <= 0 && r.mesh.userData.flame) r.mesh.userData.flame.visible = false;   // 燃料耗尽 → 尾焰消失
      }
      r.life -= dt;
      r.traveled = (r.traveled || 0) + r.pos.distanceTo(r.prev);   // v3.46：累计射程（最大射程自毁用）
      r.mesh.position.copy(r.pos);
      if (r.vel.lengthSq() > 1e-4) r.mesh.quaternion.setFromUnitVectors(ROCKET_NOSE_AXIS, _rkDir.copy(r.vel).normalize());
      // 撞楼/撞障碍（v3.5.1）：与城市楼群、基地建筑、山体等世界碰撞体接触即起爆。
      // 此前只判海平面 y<0.6，火箭会直接穿过楼宇；改用 prev→pos 线段检测，避免高速穿模。
      // 出膛首帧（frame 0）跳过：仅防枪口/机翼**贴着脸**的自家几何在原地自爆（不是距离豁免）。
      // v3.10.6：**无论飞了多远，碰到障碍物一律起爆**（用户要求；删掉 v3.10.2/v3.10.5 的距离豁免——
      // 旧豁免曾让空战都市图火箭全程穿楼）。
      if (r.frame++ > 0) {
        const hitW = rayHitWorld(r.prev, r.pos);
        if (hitW) {
          if (r.src === 'me' || r.src === 'bot') detonateRocket(r, null, hitW.pos);
          else { effects.explosion(hitW.pos, 1.6); audio.explosionAt(hitW.pos); r.active = false; r.mesh.visible = false; }
          continue;
        }
      }
      /* v3.49：**取消射程自毁**（v3.46 加的 920m 上限会在半空凭空炸开，用户反馈"怎么变自爆了"）。
         恢复到物理行为：燃料烧完（约 2.17s）后推力消失 → 靠阻力和重力自然下坠 → 撞到物体才炸。
         只剩 9s 寿命兜底（旧版就有），那时弹早就落到地面或飞出海图了。 */
      if (r.pos.y < 0.6) {
        /* v3.57：火箭弹 / 航空炸弹入水 = 中水花、不爆炸（无伤害也无爆炸特效）；
           落在陆地上仍按旧规则起爆结算。 */
        if (world && typeof world.isWaterAt === 'function' && world.isWaterAt(r.pos.x, r.pos.z)) {
          splashAtWater(r.pos, 'medium');
          r.active = false; r.mesh.visible = false;
          continue;
        }
        // 触地：v3.3 打地板也会爆炸结算（发射者判定；观察者端只放爆炸特效保持视觉一致）
        if (r.src === 'me' || r.src === 'bot') detonateRocket(r, null, r.pos);
        else { effects.explosion(r.pos, 1.6); audio.explosionAt(r.pos); r.active = false; r.mesh.visible = false; }
        continue;
      }
      /* v3.53：**火箭取消寿命上限** —— 只要没撞到东西就一直飞（用户要求）。
         数值积分（见 .workbuddy/preview/rocket-range.js）给出的极限射程：
           780m 高、25° 发射 ≈ **3556m**，飞行 30.5s，最高点 1423m；
           水平发射（780m 高）≈ 2885m / 17.1s；低空 50m 平射 ≈ 1296m / 5.4s。
         空战地图 hurt 边界只有 2100m —— 所以"飞出地图就静默回收"，
         既不会半空爆炸（v3.52 的反馈），也不会让弹体在地图外空转占资源。
         航空炸弹没有推力、只会掉，保留寿命兜底。 */
      if (r.isBomb && r.life <= 0) { r.active = false; r.mesh.visible = false; continue; }
      {
        /* ★ 只判**水平**出界：重力保证任何火箭最终都会掉进海里，所以不需要高度上限
           （旧版加了 CEILING+400，结果"往上打"的火箭在 1180m 就被掐掉，又会看到半空消失）。
           hurt 边界 +200m 之外静默回收 —— 那是玩家视距外，也是"别让弹体跑到地图外空转"的兜底。 */
        const _rr = Math.hypot(r.pos.x, r.pos.z);
        if (_rr > (WORLD.BOUNDARY_HURT || 2100) + 200) {
          r.active = false; r.mesh.visible = false; continue;
        }
      }
      // ---- 火箭弹掠过（v3.14 / v3.63 直击不响）：判定半径更大、声音更低沉 ----
      if (r.src !== 'me' && !r._whiz && !spec.active) {
        const mp = meIsAAGun ? (myAAGun && myAAGun.group.position) : (myPlane && myPlane.group.position);
        if (mp) {
          const dBody = segPointDist(r.prev, r.pos, mp);
          const directHit = dBody < Math.max(ROCKET_HIT_R, BOMB_HIT_R);
          if (directHit) r._whiz = 1;                       // 直击：只留爆炸，不响嗖声
          else if (whizT <= 0 && dBody < WHIZ_R_ROCKET) {
            const toward = (mp.x - r.pos.x) * r.vel.x + (mp.y - r.pos.y) * r.vel.y + (mp.z - r.pos.z) * r.vel.z;
            if (toward > 0) { r._whiz = 1; whizT = 0.16; audio.whizz(r.pos, r.vel, true, dBody); }
          }
        }
      }
      /* ---- 引信规则（v3.13，用户明确规定）----
         · 航空炸弹：**完全没有近炸引信** —— 只认"实碰"（BOMB_HIT_R），敌我都不分（队友接住也炸）；
         · 火箭弹：对**敌方**保留 ROCKET_PROX_R 近炸（一击致命）；对**队友**必须实碰（ROCKET_HIT_R）。
         只有发射/投弹者那台机器判定（其他端是 foeVis 纯特效）；发射者自身永远排除。 */
      if ((r.src === 'me' || r.src === 'bot') && !STATE.roundOver) {
        const segDist = (pPos) => {
          const ax = r.prev.x, ay = r.prev.y, az = r.prev.z;
          const bx = r.pos.x - ax, by = r.pos.y - ay, bz = r.pos.z - az;
          const px = pPos.x - ax, py = pPos.y - ay, pz = pPos.z - az;
          const len2 = bx * bx + by * by + bz * bz || 1e-6;
          let t = (px * bx + py * by + pz * bz) / len2;
          t = t < 0 ? 0 : (t > 1 ? 1 : t);
          const dx = px - bx * t, dy = py - by * t, dz = pz - bz * t;
          return Math.sqrt(dx * dx + dy * dy + dz * dz);
        };
        /* v3.14.5：**删掉「火箭弹撞航空炸弹 / 火箭撞火箭」的对撞机制**（与"子弹打爆弹药"同一类问题：
           由非归属者的机器去引爆别人的弹，会造成同一发弹两处结算）。弹药之间不再互相拦截。 */
        // 发射方阵营：本机发射 = myTeam；AI 发射 = 该 AI 实体所在阵营（练习模式可被测试改成同队）
        let shooterTeam = myTeam;
        if (r.src === 'bot') {
          const be = planes[r.owner] || aaguns[r.owner];
          shooterTeam = be ? be.team : (1 - myTeam);
        }
        // 选"主目标"：决定在哪起爆、谁吃满伤害。
        //   炸弹：只有实碰（BOMB_HIT_R），敌我不分。
        //   火箭：**先找敌方**（近炸 ROCKET_PROX_R，照常生效）；敌方都没触发，才找队友（实碰 ROCKET_HIT_R）。
        //   ★ 必须两轮筛选：队友只是"自己不吃近炸"，不能因为队友站在旁边就把敌人的近炸吞掉
        //     —— 否则会出现"我瞄着敌人、结果炸了旁边的队友"这种误解。
        const pickTarget = () => {
          let t = null, bd = Infinity;
          const visit = (obj, pPos, team, radiusOf) => {
            const R = radiusOf(team);
            if (R <= 0) return;
            const d = segDist(pPos);
            if (d <= R && d < bd) { bd = d; t = obj; }
          };
          const scan = (radiusOf) => {
            for (const id in planes) {
              if (id === r.owner) continue;
              const pl = planes[id];
              if (!pl.alive) continue;
              visit(pl, pl.plane.group.position, pl.team, radiusOf);
            }
            for (const id in aaguns) {
              if (id === r.owner) continue;
              const ag = aaguns[id];
              if (!ag.alive) continue;
              visit(ag, ag.aagun.group.position, ag.team, radiusOf);
            }
            // ★ 本机玩家不在 planes/aaguns 字典里：AI 弹药必须单独把它算进来
            //   （v3.9.0 修过"练习对手的火箭从玩家身边飞过永远不引爆"）。自己的弹药不会炸自己。
            if (r.src === 'bot') {
              const selfAlive = meIsAAGun ? !!(meAAGun && meAAGun.alive) : !!(me && me.alive);
              const selfPos = meIsAAGun ? (myAAGun ? myAAGun.group.position : null) : (myPlane ? myPlane.group.position : null);
              if (selfAlive && selfPos) visit({ id: myPeerId, alive: true, plane: { group: { position: selfPos } } }, selfPos, myTeam, radiusOf);
            }
          };
          /* v3.51：练习模式与联机一致 —— 队友身上照样能引爆（近炸/实碰都算）。
             v3.48 曾在这里给练习模式把队友半径置 0（"火箭从友机旁边穿过去"），已撤销。 */
          if (r.isBomb) scan(() => BOMB_HIT_R);
          else {
            scan((team) => (team === shooterTeam ? 0 : ROCKET_PROX_R));            // ① 敌方近炸优先
            if (!t) scan((team) => (team === shooterTeam ? ROCKET_HIT_R : 0));     // ② 队友实碰
          }
          return t;
        };
        const tgt = pickTarget();
        if (tgt) detonateRocket(r, tgt, r.pos);
      }
    }

    /* ---- 队伍淘汰宽限期 ---- */
    if (STATE.teamElimTimer > 0) {
      STATE.teamElimTimer -= dt;
      if (STATE.teamElimTimer <= 0) {
        if (mode === 'practice' || iAmHost) settleRound(isRefHost ? (STATE.eliminatedTeam === 0 ? 1 : 0) : (STATE.eliminatedTeam === myTeam ? 'foe' : 'me'));
        else STATE.teamElimTimer = 0;   // 非房主端回合结算由房主 rEnd/sync 权威驱动
      }
    }

    /* ---- 状态同步（20Hz）：房主小世界 ---- */
    if (mode !== 'practice' && Object.keys(nets).length > 0) {
      stateT += dt;
      if (stateT >= 0.05) {
        stateT = 0;
        processNetReconcile();   // 网络簿记：清理已结算命中表（v3.0 无预判回溯，仅防表无限增长）
        if (iAmHost) {
          pushWorldSync();   // 房主：小世界权威快照推送给所有人
        } else {
          // 非房主：上报自己的位置/朝向/速度（房主小世界据此裁决）
          if (meIsAAGun) {
            netSendState({ t: 'upd', p: myAAGun.group.position.toArray(), ty: meAAGun.turretYaw, tp: meAAGun.turretPitch, by: meAAGun.bodyYaw, sp: Math.round(meAAGun.speed) });
          } else {
            const q = myPlane.group.quaternion;
            netSendState({ t: 'upd', p: myPlane.group.position.toArray(), q: [q.x, q.y, q.z, q.w], sp: Math.round(me.speed) });
          }
        }
      }
      pingT += dt;
      // 延迟测量（ping-pong）：两端 performance.now() 时钟基准不同，不能拿发送方的 ts 直接相减。
      // 非房主发 ping(本地ts) → 房主原样回 pong → 非房主用本地时钟算 RTT
      if (pingT >= 2) { pingT = 0; if (!iAmHost && hostPeerId) netSendEventTo(hostPeerId, { t: 'ping', ts: performance.now() }); }
    }

    /* ---- HUD ---- */
    // 自机血条：按血量百分比连续变色（100%→绿 hsl130，50%→黄绿，0%→红 hsl0），渐变过渡无跳变
    const hpHue = (pct) => Math.round(THREE.MathUtils.clamp(pct, 0, 100) * 1.3);
    const hpBarColor = (pct) => 'linear-gradient(90deg,hsl(' + Math.max(0, hpHue(pct) - 22) + ',78%,44%),hsl(' + hpHue(pct) + ',84%,54%))';
    if (meIsAAGun) {
      hpLabel.textContent = modeField('groundHpLabel', '车体装甲');
      const hpPct = Math.max(0, meAAGun.hp / modeField('groundHp', AAGUN_HP) * 100);   // 按模式上限归一化
      hpFill.style.width = hpPct + '%';
      hpFill.style.background = hpBarColor(hpPct);
      speedVal.textContent = Math.round(meAAGun.speed * 3.6);
      altVal.textContent = '—';
      updateWeaponHud();   // 武器/火箭弹余量（v3.1）
    } else {
      hpLabel.textContent = '机体结构';
      const hpPct = Math.max(0, me.hp);
      hpFill.style.width = hpPct + '%';
      hpFill.style.background = hpBarColor(hpPct);
      speedVal.textContent = Math.round(me.speed * 3.6);
      altVal.textContent = Math.round(myPlane.group.position.y);
      updateWeaponHud();   // 武器/弹药（v3.2 飞机：机炮 / 火箭炮 / 高爆子弹）
    }
    /* 弹夹：换弹读条（规则在 js/magazine.js，与 AI 跑同一份实现）
       v3.50：每帧都推进 —— 分仓里没选中的枪管也要在后台读条（后台换弹）。 */
    playerMagTick(dt);
    {
      const _am = ammoInfo();
      const _av = $('ammoVal');
      if (_av) {
        _av.textContent = _am.cur + ' / ' + _am.res;
        _av.style.color = magReload > 0 ? '#ffd27a' : '#9fd8ff';
      }
    }
    pingValTextEl.textContent = (mode !== 'practice' && pingMs >= 0) ? ('延迟 ' + pingMs + ' ms') : '';
    audio.setEngine(meIsAAGun ? 0 : THREE.MathUtils.clamp((me.speed - SPEED_MIN) / (SPEED_MAX - SPEED_MIN), 0, 1), !meIsAAGun && me.alive && !STATE.roundOver);

    // 大准星：飞机玩家 = 飞机朝向偏移；防空车玩家 = 炮塔对准指示（不偏移）
    if (meIsAAGun) {
      planeReticle.style.transform = 'translate(-50%,-50%)';
      planeReticle.style.opacity = '0.5';
    } else {
      const retScale = Math.min(window.innerWidth, window.innerHeight) * 0.22;
      planeReticle.style.transform = 'translate(-50%,-50%) translate(' + (aimYaw * retScale) + 'px,' + (aimPitch * retScale) + 'px)';
      planeReticle.style.opacity = (Math.abs(aimYaw) + Math.abs(aimPitch)) > 0.01 ? '0.8' : '0.3';
    }

    /* ---- 右键瞄准镜（v3.32.6）：飞机 / 防空车 ----
       镜本身写在各自的载具文件里（plane.js 的机炮瞄准镜 / aagun.js 的高炮指挥镜）——
       和直升机枪镜（heli.js）、坦克观察窗（模式包）同一归属。
       坦克（自带 groundCamera）与直升机（自带 camera）由各自模式维护，这里跳过，
       否则会同时叠两套分划。开镜时给 body 挂 .aimScope，普通准星 / 左下角面板 /
       武器条 / 战术地图由 hud.js 的皮肤 CSS 统一收起。 */
    {
      const _scKind = meIsAAGun
        ? (modeField('groundCamera', null) ? null : 'aa')
        : ((me && me.kind === 'heli') ? null : 'plane');
      if (_scKind) {
        const _am = ammoInfo();
        const _on = !!(zoom && !STATE.roundOver &&
          (meIsAAGun ? !!(meAAGun && meAAGun.alive) : !!(me && me.alive)));
        const _si = {
          weapon: '', ammo: _am.cur, res: _am.res,
          reload: magReload > 0 ? 1 - magReload / Math.max(0.001, magReloadTime()) : -1,
        };
        if (_scKind === 'aa') {
          const _mh = modeField('hud', null);
          _si.weapon = (_mh && _mh({ weapon: aagunWeapon })) || (aagunWeapon === 'rocket' ? '火箭炮' : '高射机枪');
          if (meAAGun) { _si.elev = meAAGun.turretPitch * 180 / Math.PI; _si.az = meAAGun.turretYaw * 180 / Math.PI; }
          updateAAGunScope(_on, _si);
        } else {
          /* v3.35：机炮镜读数显示**弹夹里实际装的弹种**（aavs 普通/高爆同枪管）。 */
          const _sw = (modeField('planeLoadout', 'rocket') === 'he')
            ? (magLoaded === 'he' ? 'he' : 'gun')
            : planeWeapon;
          _si.weapon = planeWeaponLabel(_sw);
          if (me) _si.spd = me.speed * 3.6;
          if (myPlane) _si.alt = myPlane.group.position.y;
          updatePlaneScope(_on, _si);
        }
      }
      /* 坦克 / 直升机不在这里管：它们的镜由各自模式（tank/index.js、heli.js）驱动，
         而且只在玩家开那台载具时才会显示 —— 这里再插手只会把别人的 body 类抢掉。 */
    }

    tickHudTimers(dt);   // 横幅/命中提示淡出（js/hud.js）
    updateLiveHud(dt);   // 左上战术地图 + F 实时战绩（js/live.js，v3.22）
    updateKillcam();     // 死斗击杀镜头：倒计时 + 兜底收回（重生报文到达时由 combat 清掉）
    dmgFlashEl.style.opacity = Math.max(0, parseFloat(dmgFlashEl.style.opacity || 0) - dt * 2.2);

    /* 模式全局每帧钩子：与玩家开什么载具无关，且放在物理更新之后（模型与弹道同帧）。
       直升机模式的炸弹视觉同步挂在这里 —— 原来挂在 updateHeli（只在玩家开直升机时跑），
       房主开防空车时别人的炸弹会停在投弹点悬浮。 */
    const _tickFn = modeField('tick', null);
    if (_tickFn) _tickFn(dt);
    updateWreckSystem(dt, wreckApi);   // v3.57：残骸物理 / 水面溅落 / 残骸砸伤（全局，每帧）
    updateMarkers();
    updateRoster();
    killValEl.textContent = killCount;
  } else {
    if (!isRefHost) updateMenuScene(dt);   // 菜单展示（纯裁判房主无菜单展示）
  }

  updateCasingWinds();   // v3.58：弹壳风场（纯本地；只影响抛壳视觉）
  updateCamera(dt);
  /* 声音（v3.14）：听者跟随相机；把"声波已经到达"的世界音效排出去。
     必须放在 updateCamera 之后 —— 这一帧相机的位置/朝向才是听者的准确位姿。 */
  /* v3.62：听者速度（相机帧间位移，低通平滑 + 限幅 260m/s 防传送/切镜头尖峰）→ 真实多普勒相对速度 */
  if (!_sndPrevOk) { _sndPrev.copy(camera.position); _sndPrevOk = true; _sndVel.set(0, 0, 0); }
  else {
    const _iv = 1 / Math.max(0.001, Math.min(0.1, dt || 0.016));
    _sndTmp.copy(camera.position).sub(_sndPrev).multiplyScalar(_iv);
    _sndPrev.copy(camera.position);
    if (_sndTmp.lengthSq() < 260 * 260) _sndVel.lerp(_sndTmp, 0.35);
    else _sndVel.multiplyScalar(0.8);
  }
  audio.setListener(camera.position, _sndRight.set(1, 0, 0).applyQuaternion(camera.quaternion), _sndVel);
  audio.update();
  if (!isRefHost) post.render(scene, camera);   // 服务器纯裁判房主只做物理与仲裁，不做像素渲染
}
/* ================= AI 二号武器备弹（v3.32.9）=================
   旧版飞机 AI 用 `__rocketUsed` 布尔锁，整局只能打一发 —— 练习模式只有一局，
   观感就是"人机只会放一次火箭"。现在按玩家同款备弹（ROCKETS_PER_AAGUN = 2）、
   两发之间 6 秒冷却，nextRound 每回合复位（match.js）。 */
const AI_ROCKET_CD = 6;
function aiRocketReady(pl) {
  if (pl.__rocketAmmo === undefined) pl.__rocketAmmo = ROCKETS_PER_AAGUN;
  return pl.__rocketAmmo > 0 && (pl.__rocketCd || 0) <= 0;
}
/* 防空车 AI 同一套规则（备弹 2 + 6s 冷却）—— 玩家开的防空车也是 2 发，双方对等 */
function aagunRocketReady(ag) {
  if (ag.__rocketAmmo === undefined) ag.__rocketAmmo = ROCKETS_PER_AAGUN;
  return ag.__rocketAmmo > 0 && (ag.__rocketCd || 0) <= 0;
}

/* v3.32.7：安卓版下线后，手机/平板没有键鼠就完全没法操控 —— 进页面在底部挂一条提示（9 秒后自动消失，不挡点击）。
   不用 menuToast：它固定在屏幕上方 16%，正好压在玩法药丸上，浅色底看不清。 */
if (isTouch) setTimeout(() => {
  const d = document.createElement('div');
  d.textContent = '本游戏需要鼠标 + 键盘：手机 / 平板请外接键鼠（或蓝牙键鼠）';
  d.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:200;'
    + 'padding:10px 18px;border-radius:12px;background:rgba(10,22,38,.88);color:#ffe6b0;'
    + 'font:600 13px/1.5 "Noto Sans SC","PingFang SC",sans-serif;box-shadow:0 8px 26px rgba(0,0,0,.35);'
    + 'pointer-events:none;max-width:86vw;text-align:center;opacity:0;transition:opacity .3s';
  document.body.appendChild(d);
  setTimeout(() => { d.style.opacity = '1'; }, 40);
  setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 400); }, 9000);
}, 1200);

tick();
/* ================= 调试钩子（仅 ?debug=1 时暴露；供端到端自动化测试，正常游玩无副作用） =================
   headless 环境下 pointer-lock 无法获得（开火需要 locked），因此提供最小状态读写接口，
   让测试脚本能驱动开火并读取各实体血量/存活，从而覆盖 v3.0「客户端判定 → 房主校验 → 广播」全链路。 */
if (/[?&]debug=1/.test(location.search)) {
  window.__sd = {
    fire: (v) => { firing = !!v; },
    zoom: (v) => { setZoom(!!v); },
    weapon: (w) => {   // 'mg'/'gun' → 1 号武器；'rocket'/'he' → 2 号武器
      if (meIsAAGun) switchAAGunWeapon(w === 'rocket' ? 'rocket' : 'mg');
      else selectWeapon((w === 'rocket' || w === 'he') ? 2 : 1);
    },
    rocketsActive: () => rockets.filter((r) => r.active).length,
    wrecks: () => wreckDebug(),
    lastSplash: () => effects.lastSplash,
    splashCount: () => effects.splashCount,
    rocketPos: () => { const r = rockets.find((x) => x.active); return r ? r.pos.toArray().map((n) => Math.round(n)) : null; },
    rocketBlastPos: () => lastRocketBlast.toArray().map((n) => Math.round(n)),   // 最近一次火箭起爆点
    // 世界碰撞体清单（测试用）：楼房=AABB(s=1, x/z/hx/hz/h)，山体/障碍=球(s=0, x/y/z/r)
    worldColliders: () => (world && world.colliders) ? world.colliders.map((c) => c.s === 1
      ? { s: 1, x: Math.round(c.x), z: Math.round(c.z), hx: Math.round(c.hx), hz: Math.round(c.hz), h: Math.round(c.h) }
      : { s: 0, x: Math.round(c.v.x), y: Math.round(c.v.y), z: Math.round(c.v.z), r: Math.round(c.r) }) : [],
    state: () => {
      const meHp = meIsAAGun ? (meAAGun ? meAAGun.hp : -1) : (me ? me.hp : -1);
      const meAlive = meIsAAGun ? !!(meAAGun && meAAGun.alive) : !!(me && me.alive);
      const units = {};
      for (const id in planes) units[id] = { hp: planes[id].hp, alive: planes[id].alive, team: planes[id].team, pos: planes[id].plane.group.position.toArray().map((n) => Math.round(n)) };
      for (const id in aaguns) units[id] = { hp: aaguns[id].hp, alive: aaguns[id].alive, team: aaguns[id].team, pos: aaguns[id].aagun.group.position.toArray().map((n) => Math.round(n)) };
      return {
        iAmHost, mode, started: STATE.started, roundOver: STATE.roundOver, matchEnded: STATE.matchEnded, matchDraw: STATE.matchDraw, lastHit: STATE.lastHit ? { by: STATE.lastHit.by, part: STATE.lastHit.part, dmg: STATE.lastHit.dmg } : null, myTeam, myPeerId, hostPeerId,
        meIsAAGun, meHp, meAlive, aagunWeapon, rocketAmmo, planeWeapon, heAmmo, gamemode, killCount,
        matchType: STATE.matchType || 'elim', killTarget: STATE.killTarget | 0,
        teamKills: [STATE.s0 | 0, STATE.s1 | 0],
        killcam: STATE.killcam ? { by: STATE.killcam.by, weapon: STATE.killcam.weapon, name: STATE.killcam.name } : null,
        myPos: meIsAAGun ? (myAAGun ? myAAGun.group.position.toArray().map((n) => Math.round(n)) : null)
                         : (myPlane ? myPlane.group.position.toArray().map((n) => Math.round(n)) : null),
        myYaw: me ? me.yaw : null,
        meParts: meIsAAGun
          ? (meAAGun ? { immobilized: meAAGun.immobilized || null, trackL: !!meAAGun.trackL, trackR: !!meAAGun.trackR, engOut: !!meAAGun.engOut, turretJammed: !!meAAGun.turretJammed } : null)
          : null,
        activeBullets: bullets.filter((b) => b.active).length,
        killFeed: [...document.querySelectorAll('#killFeed .kfItem')].map((e) => e.textContent),
        units,
      };
    },
    // 瞄准辅助（测试用）：飞机=对准机头；防空车=对准炮塔（火箭/机枪都按炮塔朝向发射）
    aimAt: (x, y, z) => {
      if (meIsAAGun) {
        if (!meAAGun || !myAAGun) return;
        const p = myAAGun.group.position;
        const dx = x - p.x, dz = z - p.z;
        meAAGun.turretYaw = Math.atan2(-dx, -dz);           // turretYaw 为世界角（同 forwardOfTurret 约定）
        const _gpd = modeField('groundPitch', null) || [-0.15, 1.35];
        meAAGun.turretPitch = THREE.MathUtils.clamp(Math.atan2(y - p.y, Math.hypot(dx, dz)), _gpd[0], _gpd[1]);
        return;
      }
      if (!me || !myPlane) return;
      const p = myPlane.group.position;
      const dx = x - p.x, dz = z - p.z;
      me.yaw = Math.atan2(-dx, -dz);
      const flat = Math.hypot(dx, dz);
      me.pitch = Math.atan2(y - p.y, flat);
      me.roll = 0; me.yawVel = 0;
    },
  };
}

