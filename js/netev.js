// js/netev.js — 联机事件路由 + 网络发送层（v3.4.1 从 main.js 抽出）
// 星型「房主小世界」：所有消息直达房主（或房主直达所有人）；state 通道 20Hz 快照、event 通道可靠有序。
// 房主权威结算（血量/死亡/回合/比分）也在这两个路由里完成。
import * as THREE from 'three';
import { modeDefaultMap, modeField, modeMeta } from './mode.js?v=1630';   // 「游戏内」模式模块（默认地图 / 模式钩子）
import {
  STATE, planes, aaguns, nets, roster, mode, gamemode, iAmHost, myPeerId, myTeam, mySlot,
  me, myPlane, myAAGun, meAAGun, meIsAAGun, hostPeerId, hitSettled, pingProbe,
  lastEventSeq, lastUpdSeq, lastSyncSeq, pickSelections, pickPhase, pickRound, pickDealPending,
  mapLobbyTimerId, sbRows, setSbRows, setKillCount, setLastDmgFrom, setHostPeerId, setRoster,
  setNetSize, setGamemode, setPickPhase, setPickRound, setMyPickSide, setMapLobbyTimerId,
  setMyTeam, setMySlot, netSize, myName, hostNameHint, crashPairs, killLedger, world,
  isRefHost } from './state.js?v=1630';
import { BASE_DMG, HIT_TOLERANCE, PING_SAMPLES, BULLET_MUZZLE, ROCKET_AVG_SPEED, ROCKET_CARRIER_MAX, DM_KILL_TARGET_MIN as DM_KT_MIN, DM_KILL_TARGET_MAX as DM_KT_MAX, MATCH_END_HOLD_MS } from './config.js?v=1630';
import { cleanName } from './net.js?v=1630';
import { scheduleBackToMenu } from './netclose.js?v=1630';   // 加入方名字清洗（hello 自带名字，防止只靠 SDP 名字时丢失）
import { effects, audio, scene } from './core.js?v=1630';
import { $, banner, subBanner, menuToast, showPart, matchPanel, matchTitle, matchSub, updateScore, addKillFeed } from './hud.js?v=1630';
import {
  checkRoundEnd, syncScoreFromWorld, spawnBullet, spawnRocketFx, presentHit, tmpHitPos, hostSettleHit,
  applyPeerDamage, applyMatchEnd, markCrashPair, applyMeAAGunDamage, applyMeDamage,
  selfDestruct, selfDestructAAGun, peerDie, applyRespawnLocal, teamOf, broadcastCrashHit, clearMatchEndHold, clearDmDrawTimer,
  clearRoundAdvance, flushMatchEndHold,
} from './combat.js?v=1630';
import { hideAllPanels, showMenuBox, startMapLobby, showMpSub, showMpPreparing } from './lobby.js?v=1630';
import { ledgerOf } from './combat.js?v=1630';
import { sideLabelOf, upsertRoster, setupPickUI, returnToLobby, resetPickCounts } from './pick.js?v=1630';
import { onVoiceMsg, voiceDropPeer } from './voice.js?v=1630';
import { clearKillcam } from './killcam.js?v=1630';
import { renderScoreboard } from './scores.js?v=1630';
import { rebuildWorld } from './scene3d.js?v=1630';
import { onAircraftDeath, onGroundDeath, aircraftVelocity, isWaterEntryAt } from './wreck.js?v=1630';
// ---- 本模块私有状态（原 main.js 顶部声明） ----
let stateSeq = 0, eventSeq = 0;   // 广播消息序号（接收方去重）
let lastREndShown = -1;           // 非房主：已提示过回合结果的局号（防 rEnd 重放导致重复横幅）
let rnMismatchT = 0;              // 非房主：房主快照回合序号持续落后本端的起始时刻（看门狗自愈用）
let rematchWait = false, rematchWaitT = null;   // v3.61：客户端已发出重赛请求、等待房主确认
function clearRematchWait() {
  rematchWait = false;
  if (rematchWaitT) { clearTimeout(rematchWaitT); rematchWaitT = null; }
}
/* v3.61：重赛入口（loop.js 的按钮调用）——改为「客户端只请求、房主广播确认后全员复位」：
   旧版客户端先本地 applyRematch 再广播请求；如果同一时刻对手掉线、房主判定无对手拒绝重赛，
   客户端已经独自进入新局（面板收起、局号清零），房主留在结算态 → 客户端卡在无房主的新局里。
   现在客户端点按钮只发 {t:'rematch'} 并等待；房主同意会广播 rematch（同时驱动其余客户端），
   不同意会回 rematchReject。 */
export function requestRematch() {
  if (mode === 'practice') { applyRematch(); return; }
  if (mode !== 'net') return;
  if (iAmHost) {
    if (!STATE.matchEnded) return;
    netBroadcast({ t: 'rematch' });
    applyRematch();
    return;
  }
  if (!STATE.matchEnded || rematchWait) return;
  const b = $('btnRematch');
  if (b) b.disabled = true;
  rematchWait = true;
  netSendEventTo(hostPeerId, { t: 'rematch' });
  menuToast('已请求重赛，等待房主确认…', '#dff1ff', 1.6);
  rematchWaitT = setTimeout(() => {
    rematchWaitT = null; rematchWait = false;
    const bb = $('btnRematch');
    if (bb) bb.disabled = false;
    if (STATE.matchEnded && !iAmHost) menuToast('房主未响应，请再点一次重赛', '#ffd76b', 2.4);
  }, 3000);
}
/* v3.61：重赛/退回大厅时复位回合提示簿记（否则上一场已提示过的局号会压掉新一场的回合横幅/音效） */
export function resetRoundBannerState() { lastREndShown = -1; rnMismatchT = 0; }

/* v3.12：加入方「等房主开战」兜底定时器。
   事件通道本身是可靠有序的（SCTP 重传，等价 TCP），消息不会丢；
   真正会卡死的是「处理函数抛异常」——例如 go 分支里 rebuildWorld/buildAllUnits 抛错，
   beginMatch 就没执行，而事件通道还活着、onPeerClose 永远不触发 → 本端永久停在无提示界面。
   所以这里补一条时间轴兜底：到点还没开局就提示并回菜单（不再需要刷新页面）。 */
function armGoWatchdog(ms, text) {
  clearTimeout(mapLobbyTimerId);
  setMapLobbyTimerId(setTimeout(() => {
    if (STATE.started) return;
    menuToast(text || '等待房主开战超时，请重新加入房间', '#ff7a6b', 4);
    scheduleBackToMenu(1800, () => backToMenu());
  }, ms));
}
function clearGoWatchdog() { clearTimeout(mapLobbyTimerId); setMapLobbyTimerId(null); }

// main.js（循环依赖：仅运行时函数调用 / 只读共享）
import { deathPos, setFiring, setPingMs } from './loop.js?v=1630';
import { nextRound, applyRematch, hasOpponent } from './match.js?v=1630';
import { beginMatch, updateHostStatus, hostPingCheck, isKickedPeer, resetSdpState, resetPeerPingGate } from './sdp.js?v=1630';
import { backToMenu } from './reset.js?v=1630';   // 软重置（回菜单不刷新）

/* ================= 联机事件路由 ================= */
/* 远程火箭 / 炸弹重建（房主转发与客户端接收共用）：
   炸弹（d.bomb）交给当前模式包的 spawnRemoteBomb —— 它的物理与本机投弹一致（继承速度/重力/半径）；
   模式包没提供时退化为普通火箭特效，至少不会消失。 */
function spawnRemoteProjectile(d, src) {
  if (d.bomb) {
    const spawnBomb = modeField('spawnRemoteBomb', null);
    if (spawnBomb) return spawnBomb(d.o, d.d, d.v, d.g, d.br, d.lr, d.life, d.dq);
  }
  /* cv = 发射瞬间载具的完整速度（可选）。弹在管内跟着载具走，出管后独立 ——
     不带 cv 时按静止发射处理（旧版报文 / 防改包时最多慢 170 m/s，纯视觉差异）。 */
  const cv = Array.isArray(d.cv) && d.cv.length === 3 && d.cv.every((n) => typeof n === 'number' && isFinite(n))
    ? new THREE.Vector3(d.cv[0], d.cv[1], d.cv[2])
    : null;
  if (cv) { const len = cv.length(); if (len > ROCKET_CARRIER_MAX) cv.multiplyScalar(ROCKET_CARRIER_MAX / len); }
  return spawnRocketFx(new THREE.Vector3().fromArray(d.o), new THREE.Vector3().fromArray(d.d).normalize(), src, null, cv);
}

export function onPeerState(peerId, d) {
  if (!d || typeof d !== 'object') return;
  /* v3.43：与 onPeerEvent 同规则 —— 房主只信连接身份，不信报文里的 sender。
     旧版这里能伪造 sender：发一条 {t:'upd', sender:'受害者', p:[0,0,0]}
     就能把别人的实体拖到地面触发"撞地判死"（远程击杀）。 */
  const rid = iAmHost ? peerId : (d.sender || peerId);
  if (d.t === 'voice') { onVoiceMsg(rid, d); return; }   // 语音包独立分发（房主转发+本地播放）
  if (d.t === 'upd') {
    // 非房主 → 房主：位置/朝向上报，房主小世界权威更新与死亡判定
    if (!iAmHost) return;
    if (!isVec3(d.p)) return;                 // v3.43：缺字段/伪造向量直接丢（旧版 fromArray 会抛）
    if (d.seq !== undefined) { if (d.seq <= (lastUpdSeq[rid] || 0)) return; lastUpdSeq[rid] = d.seq; }
    const now = performance.now();
    const pl = planes[rid];
    if (pl) {
      pl.tPos.fromArray(d.p);
      if (isQuat(d.q)) pl.tQuat.set(d.q[0], d.q[1], d.q[2], d.q[3]);
      pl.lastState = now;
      // 撞地检测：房主权威判定非房主飞机坠毁
      // ★ v3.12：必须走 peerDie 统一死亡出口。旧版直接置 alive=false + checkRoundEnd，
      //   绕过了 recordAuthKill —— 等对方的 'died' 到达时，peerDie 因 alive 已是 false 直接 return，
      //   于是这条死亡不进台账（阵亡少算）、也不广播「X 坠毁」。
      if (pl.alive && !STATE.roundOver && d.p[1] <= 0.9) {
        /* v3.57：判断是不是落水（房主端 pl.plane.group 是插值后的位置，可能还悬在水面上方，
           所以用上报的权威位置 d.p 预判，让残骸/水花走「整机入水下沉」而不是空中爆炸） */
        pl.__waterEntry = !!(world && typeof world.isWaterAt === 'function' && world.isWaterAt(d.p[0], d.p[2]));
        setLastDmgFrom(null);   // 环境死亡：无击杀者
        peerDie(rid);
        pl.__waterEntry = false;
        setLastDmgFrom(null);
      }
      return;
    }
    const ag = aaguns[rid];
    if (ag) {
      ag.tPos.fromArray(d.p);
      if (Number.isFinite(d.ty)) { ag.tTurretYaw = d.ty; ag.tTurretPitch = Number.isFinite(d.tp) ? d.tp : 0; }
      if (Number.isFinite(d.by)) ag.tBodyYaw = d.by;
      ag.lastState = now;
      // 防空车出海（>430）房主权威判死（同上：走 peerDie 才能记账/播报）
      /* v3.44：出界半径必须跟模式走 —— 坦克乡村地图是 780，写死 430 会让房主
         把 430m 外的坦克玩家直接判死（玩家侧自己的判定用的是 modeField('groundBounds')）。 */
      if (ag.alive && !STATE.roundOver && Math.hypot(d.p[0], d.p[2]) > (modeField('groundBounds', 430))) {
        setLastDmgFrom(null);
        peerDie(rid);
        setLastDmgFrom(null);
      }
    }
    return;
  }
  if (d.t === 'sync') {
    // 房主 → 所有人：小世界权威快照（位置/血量/存活/比分/局号）
    if (iAmHost) return;
    // 注意：sync 走 state 通道（stateSeq 计数），必须用独立 lastSyncSeq 去重。
    // 若与 event 通道的 lastEventSeq 混用，无序快照先到会把后续 event（blt/go/hitRep 等）全部压掉。
    if (d.seq !== undefined) { if (d.seq <= (lastSyncSeq[rid] || 0)) return; lastSyncSeq[rid] = d.seq; }
    const lst = d.lst || [];
    const nowSync = performance.now();
    for (const it of lst) {
      if (it.id === myPeerId) {
        /* 死斗重生宽限（v3.15）：重生那一刻，state 通道里可能还有"死亡瞬间"的旧快照在途
           （state 通道不可靠、不保序）。旧版会据此立刻再判我一次死亡 → 刚复活就原地爆炸。
           重生后 1.2 秒内整条跳过（位置本来就是我们刚设的，血量下一帧就会被新快照拉满）。 */
        if (nowSync - (STATE.respawnAt || 0) < 1200) continue;
        // 自己的血量/存活/位置以房主小世界为准（v3.0：直接采用权威值，客户端不做本地预判，
        // 血量另有 'hit' 事件即时下发，sync 只做丢包兜底）
        if (meIsAAGun) {
          if (meAAGun) {
            meAAGun.hp = it.hp;
            if (!it.al && meAAGun.alive && !STATE.roundOver) {
              meAAGun.alive = false; deathPos.copy(myAAGun.group.position); deathPos.y += 2;
              effects.explosion(deathPos, 1.6); audio.explosionAt(deathPos);
              onGroundDeath(myPeerId, { group: myAAGun.group, pos: myAAGun.group.position, isTank: !!modeField('groundBoth', false) });
              myAAGun.group.visible = false;
            }
          }
        } else if (me) {
          me.hp = it.hp;
          if (!it.al && me.alive && !STATE.roundOver) {
            me.alive = false;
            if (Array.isArray(it.p)) deathPos.fromArray(it.p); else deathPos.copy(myPlane.group.position);
            const _we = isWaterEntryAt(deathPos, me);
            if (!_we) { effects.explosion(deathPos, 1.4); audio.explosionAt(deathPos); }
            onAircraftDeath(myPeerId, {
              model: myPlane, group: myPlane.group, pos: deathPos, quat: myPlane.group.quaternion,
              vel: aircraftVelocity(me, myPlane), waterEntry: _we, ent: me,
            });
            myPlane.group.visible = false;
          }
        }
      } else {
        const pl = planes[it.id];
        if (pl) {
          if (nowSync - (pl.respawnAt || 0) < 1200) continue;   // 死斗重生宽限（同上，远端实体版本）
          pl.tPos.fromArray(it.p);
          if (it.q) pl.tQuat.set(it.q[0], it.q[1], it.q[2], it.q[3]);
          pl.hp = it.hp;   // v3.0：权威血量直接覆盖（无预判挂账）
          if (!it.al && pl.alive && !STATE.roundOver) {
            pl.alive = false;
            /* 用刚收到的权威快照位置/朝向（本地 group 可能还在插值滞后，低空落水会误判） */
            const p = Array.isArray(it.p) ? new THREE.Vector3().fromArray(it.p) : pl.plane.group.position.clone();
            const _we = isWaterEntryAt(p, pl);
            if (!_we) { effects.explosion(p, 1.4); audio.explosionAt(p); }
            onAircraftDeath(it.id, {
              model: pl.plane, group: pl.plane.group, pos: p, quat: pl.tQuat.clone(),
              vel: aircraftVelocity(pl, pl.plane), waterEntry: _we, ent: pl,
            });
            pl.plane.group.visible = false;
          }
          continue;
        }
        const ag = aaguns[it.id];
        if (ag) {
          if (nowSync - (ag.respawnAt || 0) < 1200) continue;   // 死斗重生宽限（地面单位版本）
          ag.tPos.fromArray(it.p);
          if (typeof it.ty === 'number') { ag.tTurretYaw = it.ty; ag.tTurretPitch = it.tp || 0; }
          if (typeof it.by === 'number') ag.tBodyYaw = it.by;
          ag.hp = it.hp;   // v3.0：同上
          if (!it.al && ag.alive && !STATE.roundOver) {
            ag.alive = false;
            const p = ag.aagun.group.position;
            effects.explosion(p, 1.6); audio.explosionAt(p);
            onGroundDeath(it.id, { group: ag.aagun.group, pos: p, isTank: !!modeField('groundBoth', false) });
            ag.aagun.group.visible = false;
          }
        }
      }
    }
    // 比分/局号/结束标志：state 通道乱序，旧回合的迟到大快照不得回退新状态。
    // （bug 推演：回合 R→R+1 刚重置后，在途旧 sync{rn:R, over:true, 旧比分} 落地 →
    //  roundNum 回退 + roundOver 翻回 true + 比分闪回；紧接着新 sync{rn:R+1} 因 rn 超前
    //  又二次触发 nextRound → 开局瞬间实体回出生点/子弹清空。故 rn 落后时整段跳过）
    const staleSnap = d.rn !== undefined && d.rn < STATE.roundNum;
    // 局号看门狗（自愈）：本端回合序号若真的超前房主，sync 会被上面这条 staleSnap 判定成"陈旧快照"
    // 而整段跳过（血量照常更新、比分/回合状态全冻结）。正常情况下陈旧快照只存在于"在途乱序"的一瞬间
    // （<1s），因此只要这种不一致**持续 1.5s 以上**，就一定是本端超前 → 以房主为准重新对齐，避免必须
    // 等到房主下一次推进回合才恢复。
    if (staleSnap) {
      const nowMs = performance.now();
      if (!rnMismatchT) rnMismatchT = nowMs;
      else if (nowMs - rnMismatchT > 1500) {
        rnMismatchT = 0;
        STATE.matchEnded = false;
        STATE.matchDraw = false;
        lastREndShown = -1;   // v3.61：自愈回退局号后同样要复位回合提示
        matchPanel.classList.add('hidden');
        STATE.myScore = 0; STATE.foeScore = 0;
        if (d.s0 !== undefined) { STATE.s0 = d.s0; STATE.s1 = d.s1; }
        nextRound(d.rn);
        return;
      }
    } else { rnMismatchT = 0; }
    if (!staleSnap) {
      if (d.s0 !== undefined) { STATE.s0 = d.s0; STATE.s1 = d.s1; }
      // 局号推进兜底：'round' 走 event 通道（可靠）一般先到；若丢包/晚到，sync 的 rn 超前同样触发回合重置（幂等）
      // 注意：只前进不回退（rn 相等时本地已是权威值，无需赋值）
      if (d.rn !== undefined && d.rn > STATE.roundNum) nextRound(d.rn);
      if (d.over !== undefined && d.over !== STATE.roundOver) { STATE.roundOver = d.over; if (d.over) setFiring(false); }
      syncScoreFromWorld();
    }
    return;
  }
}
/* 载具速度（v3.18 统一模型）：报文里是可选的 iv=[x,y,z]，即发射瞬间载具的**完整**世界速度。
   接收端 v(0) = dir·s + iv，与射手端逐帧一致；静止发射时为 0 → 报文不带这个字段。
   非法值一律当 0 处理；范围夹紧在 spawnBullet 里（BULLET_INHERIT_MAX=200）。 */
const _ivTmp = new THREE.Vector3();
function inheritVec(d) {
  const a = d && d.iv;
  if (!a || a.length < 3) return null;
  const x = +a[0], y = +a[1], z = +a[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  if (x === 0 && y === 0 && z === 0) return null;
  return _ivTmp.set(x, y, z);
}
/* ================= 报文校验（v3.43） =================
   客户端能伪造报文里的**任何字段**，房主只应相信传输层给出的连接身份。
   ★ rid：房主侧一律用连接 key（peerId），不看 d.sender —— 那个字段是发送方自己填的，
     伪造它就能把命中/碰撞算到别人头上（栽赃），或者顶掉别人的 seq 去重。
     非房主侧保留 d.sender：房主转发时要靠它认出原始发送者。 */
function isVec3(a) {
  return Array.isArray(a) && a.length >= 3 &&
    Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]);
}
function isQuat(a) {
  return Array.isArray(a) && a.length >= 4 &&
    Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]) && Number.isFinite(a[3]);
}
function num(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
}
/* 拒绝一名加入者：先发 kick（客户端提示后回菜单），稍后关连接。 */
function rejectPeer(key, payload) {
  const n = nets[key];
  if (n && n.connected) { try { n.sendEvent(Object.assign({ sender: myPeerId }, payload)); } catch (e) { /* 已断 */ } }
  setTimeout(() => { try { if (n && n.pc) n.pc.close(); } catch (e) { /* 已关 */ } }, 600);
}
/* 房主小世界里某玩家当前的载具位置（用于碰撞/距离类校验）。取不到返回 null。 */
function peerPosOf(id) {
  if (id === myPeerId) return meIsAAGun ? (myAAGun && myAAGun.group ? myAAGun.group.position : null)
    : (myPlane && myPlane.group ? myPlane.group.position : null);
  const pl = planes[id];
  if (pl && pl.plane && pl.plane.group) return pl.plane.group.position;
  const ag = aaguns[id];
  if (ag && ag.aagun && ag.aagun.group) return ag.aagun.group.position;
  return null;
}

/* ================= 房主端限流（v3.44）=================
   星型拓扑下房主是所有消息的必经之路：一条 `fire` 会被放大成 N-1 条 `blt`。
   正常玩家永远打不到下面这些上限（机炮最快 24 发/秒 = 直升机霰弹），所以限流只掐"改包刷屏"：
   没有它，一个客户端每秒发 1000 条 fire 就能让房主给全场转发 8000 条 —— 房子直接被自己人打死。
   令牌桶用「计数 + 窗口」两段，实现简单、误差可接受。 */
const _rl = Object.create(null);
function allow(rid, key, max, winMs) {
  const k = rid + '|' + key;
  const now = performance.now();
  let r = _rl[k];
  if (!r) { r = _rl[k] = { t: now, n: 0 }; }
  if (now - r.t > (winMs || 1000)) { r.t = now; r.n = 0; }
  r.n++;
  return r.n <= max;
}

/* ================= 子弹转发批处理（v3.44）=================
   旧版：每发子弹一条 `blt`。5v5 全员开火时房主要发 ~700 条/秒（每条上百字节 + 帧头开销）。
   现在房主把这一帧的 `blt` 收进队列，跟 20Hz 快照同拍发一条 `blts`（数组）：
     · 消息条数 ≈ 原来的 1/5 ~ 1/10，JSON 序列化与 DataChannel.send 的调用次数同步下降；
     · 代价是别人的曳光弹最多晚 50ms 出现 —— 与 20Hz 插值本身同量级，肉眼没有区别；
     · 开火者自己的弹道是本地实体，完全不受影响。
   队列一旦过长（改包刷屏 / 全场同时扫射）立刻单独发出去，避免无限堆积。 */
const _bltQ = [];
const BLT_BATCH_MAX = 48;
function enqueueBlt(o) {
  _bltQ.push({ o: o.o, d: o.d, from: o.from, fid: o.fid, s: o.s, dm: o.dm, sl: o.sl, iv: o.iv, ck: o.ck });
  if (_bltQ.length > BLT_BATCH_MAX * 2) flushBlt();
}
export function flushBlt() {
  if (!_bltQ.length) return;
  const list = _bltQ.splice(0, BLT_BATCH_MAX);
  sendToAll({ t: 'blts', list }, false);
  if (_bltQ.length) setTimeout(flushBlt, 0);   // 还有剩余：下一拍继续（不要在一次 send 里塞几百条）
}

/* 一条"别人的子弹"在本地的重建（`blt` 与批量的 `blts` 共用）：
   只做特效与音效，伤害/死亡由房主的 hit 广播驱动。 */
function applyRemoteBullet(d) {
  if (!isVec3(d.o) || !isVec3(d.d)) return;
  const sp = num(d.s, 1, 6000, BULLET_MUZZLE);
  const o = new THREE.Vector3().fromArray(d.o);
  const dir = new THREE.Vector3().fromArray(d.d);
  if (dir.lengthSq() < 1e-8) return;
  dir.normalize();
  const cv = inheritVec(d);
  const b = spawnBullet(o, dir, sp, 'foeVis', num(d.dm, 1, 40, BASE_DMG), num(d.sl, 0, 40, 0), cv);
  if (b) { b.fid = d.fid || 0; b.fFrom = d.from || null; }
  effects.muzzle(o);
  /* v3.45：别人的机枪也要抛壳 —— 弹壳种类跟着子弹报文走（ck：1=高爆红壳 / 2=不抛）。
     弹壳是纯视觉，不带任何判定，所以不需要单独报文，也不增加上行流量。 */
  {
    const ck = d.ck | 0;
    if (ck !== 2) effects.casing(o, dir, ck === 1 ? 'he' : 'mg', cv);
  }
  // 敌方开火（v3.14）：传世界坐标 + 弹丸合速度矢量 → 按声速延迟 + 多普勒音高
  audio.enemyShootAt(o, { x: dir.x * sp + (cv ? cv.x : 0), y: dir.y * sp + (cv ? cv.y : 0), z: dir.z * sp + (cv ? cv.z : 0) });
}

export function onPeerEvent(peerId, d) {
  if (!d || typeof d !== 'object') return;
  const rid = iAmHost ? peerId : (d.sender || peerId);
  // 广播类消息（带 seq）去重：直连+转发双通道可能重复到达
  if (d.seq !== undefined) {
    if (d.seq <= (lastEventSeq[rid] || 0)) return;
    lastEventSeq[rid] = d.seq;
  }
  switch (d.t) {
    /* ---- 房主：非房主开火 → 重建子弹特效并广播（v3.0：子弹只是特效，房主不判定伤害） ---- */
    case 'fire': {
      if (!iAmHost || STATE.roundOver) break;   // 回合已结束：不再生成子弹特效
      /* v3.44：房主要给每一条 fire 放大成 N-1 条 blt，必须限流 —— 否则一个客户端
         刷 1000 条/秒就等于让房主向全场转发 8000 条/秒。上限 60/s 已高于最快的武器
         （直升机霰弹 8 颗 × 3 发/秒 ≈ 24 颗/秒）。 */
      if (!allow(rid, 'fire', 60, 1000)) break;
      /* v3.43：向量/标量全部校验。旧版直接 fromArray(d.o) —— 发一条缺字段的
         {t:'fire'} 就能让这里抛 TypeError（畸形报文 = 免费干扰房主）。 */
      if (!isVec3(d.o) || !isVec3(d.d)) break;
      const sp = num(d.s, 1, 6000, BULLET_MUZZLE);
      const dm = num(d.dm, 1, 40, BASE_DMG);
      const sl = num(d.sl, 0, 40, 0);
      const o = new THREE.Vector3().fromArray(d.o);
      const dir = new THREE.Vector3().fromArray(d.d);
      if (dir.lengthSq() < 1e-8) break;
      dir.normalize();
      const cv = inheritVec(d);
      /* v3.45：本地重建走与客户端完全相同的 applyRemoteBullet —— 顺带把弹壳也抛出来
         （以前房主这段是复制粘贴的另一份，加特效就得改两处）。 */
      applyRemoteBullet({ o: d.o, d: d.d, s: sp, dm, sl, iv: d.iv, fid: d.fid, from: rid, ck: d.ck });
      netBroadcast({ t: 'blt', o: d.o, d: d.d, from: rid, fid: d.fid, s: sp, dm, sl, iv: d.iv, ck: d.ck });
      // 他方开火声（v3.14.1）：用合速度算多普勒，与真实弹道一致
      audio.enemyShootAt(o, { x: dir.x * sp + (cv ? cv.x : 0), y: dir.y * sp + (cv ? cv.y : 0), z: dir.z * sp + (cv ? cv.z : 0) });
      break;
    }
    case 'fireRocket': {
      // 房主：非房主发射火箭/投弹 → 重建弹道特效并广播（命中由发射者判定，房主只做位置校验）
      if (!iAmHost || STATE.roundOver) break;
      if (!allow(rid, 'rkt', 12, 1000)) break;   // v3.44：火箭/炸弹限流（真实上限约 3 枚/秒）
      if (!isVec3(d.o) || !isVec3(d.d)) break;   // v3.43：缺字段直接丢（旧版会抛异常）
      const r = spawnRemoteProjectile(d, 'foeVis');
      if (r) { r.fid = d.fid || 0; r.fFrom = rid; }
      netBroadcast(d.bomb
        ? { t: 'rkt', o: d.o, d: d.d, from: rid, fid: d.fid, bomb: 1, v: d.v, g: num(d.g, 1, 60, 0), br: num(d.br, 1, 40, 0), lr: num(d.lr, 0, 40, 0), life: num(d.life, 1, 60, 0) }
        : { t: 'rkt', o: d.o, d: d.d, from: rid, fid: d.fid, cv: d.cv });
      if (!d.bomb) {
        const o0 = new THREE.Vector3().fromArray(d.o);
        const d0 = new THREE.Vector3().fromArray(d.d);
        if (d0.lengthSq() < 1e-8) break;
        d0.normalize();
        effects.muzzle(o0);
        audio.enemyLaunchAt(o0, { x: d0.x * ROCKET_AVG_SPEED, y: d0.y * ROCKET_AVG_SPEED, z: d0.z * ROCKET_AVG_SPEED });
      }
      break;
    }
    case 'rkt': {
      // 房主广播的火箭/炸弹（含房主自己的）：本地只显示弹道特效；发射者本人已有本地实体，跳过
      if (iAmHost || d.from === myPeerId) break;
      if (!isVec3(d.o) || !isVec3(d.d)) break;
      const r = spawnRemoteProjectile(d, 'foeVis');
      if (r) { r.fid = d.fid || 0; r.fFrom = d.from || null; }
      if (!d.bomb) {
        const o0 = new THREE.Vector3().fromArray(d.o);
        const d0 = new THREE.Vector3().fromArray(d.d);
        if (d0.lengthSq() < 1e-8) break;
        d0.normalize();
        effects.muzzle(o0);
        audio.enemyLaunchAt(o0, { x: d0.x * ROCKET_AVG_SPEED, y: d0.y * ROCKET_AVG_SPEED, z: d0.z * ROCKET_AVG_SPEED });
      }
      break;
    }
    case 'blt': {
      // 房主广播的子弹（含房主自己的）：本地只做特效显示（v3.0 不判定伤害）；开火者本人已有本地子弹，跳过
      if (iAmHost || d.from === myPeerId) break;
      applyRemoteBullet(d);
      break;
    }
    case 'blts': {
      /* v3.44：房主 20Hz 合批下发的子弹数组（见 netev.js 顶部的 flushBlt）。
         逐条走与单发 `blt` 完全相同的处理，只是省掉了消息条数。 */
      if (iAmHost) break;
      const arr = Array.isArray(d.list) ? d.list : [];
      for (let i = 0; i < arr.length && i < 64; i++) {
        const it = arr[i];
        if (!it || it.from === myPeerId) continue;
        applyRemoteBullet(it);
      }
      break;
    }
    case 'hitReject': {
      // 房主拒绝本次上报。分开说：对局/回合已结束（over）/ 目标已被击毁（同时抢人头输了）/ 位置校验不通过。
      if (iAmHost) break;
      if (d.over) {
        const ended = !!(d.end || STATE.matchEnded);
        const txt = ended ? '对局已结束 · 未造成伤害' : '回合已结束 · 未造成伤害';
        // 整局结束时结算面板（.overlay，z-index 30）会盖住 HUD 里的 partHit（z-index 10）
        // → 用 body 级浮层提示（menuToast，z-index 120），保证射手能看到这一枪的回执
        if (ended) menuToast(txt, '#ffd76b', 2.2);
        else showPart(txt);
        break;
      }
      showPart(d.dead ? '目标已被击毁 · 未造成伤害' : '位置校验未通过 · 未造成伤害');
      break;
    }
    case 'hit': {
      // 房主权威命中：所有端据此放命中/受击特效、更新血量、处理死亡（含被打者的受击扣血）
      if (iAmHost) break;   // 房主本地结算时已自行处理（射手/目标/旁观三种角色都在 hostSettleHit 内覆盖）
      presentHit(d);
      break;
    }
    case 'kick': {
      // 被房主移出房间（v3.0 延迟门槛；v3.43 增加满员/身份冲突两种）
      if (iAmHost) break;
      let why, tail = '，请检查网络后重新加入';
      if (d.msg && typeof d.msg === 'string') { why = d.msg.slice(0, 60); tail = ''; }
      else if (d.reason === 'roomclose') { why = '服务器托管房间已结束'; tail = '，可重新匹配'; }
      if (d.reason === 'ping') why = '网络延迟过高（' + (d.ms | 0) + ' ms），已被移出房间';
      else if (d.reason === 'noresp') why = '连接无响应（延迟探测超时），已被移出房间';
      else if (d.reason === 'full') { why = '房间已满，无法加入'; tail = '，请稍后再试'; }
      else if (d.reason === 'badid') why = '身份校验失败，已被移出房间';
      else why = '已被移出房间';
      menuToast(why + tail, '#ff7a6b', 5);
      STATE.matchEnded = true;   // 冻结对局逻辑，避免继续上报
      scheduleBackToMenu(2600, () => backToMenu());   // v3.11.2：软重置回菜单（不再刷新页面）
      break;
    }
    case 'modeMismatch': {
      // 房主拒绝：两端玩法不一致（房主模式 ≠ 加入方模式），不允许进入对局
      if (iAmHost) break;
      const nm = (id) => { const m = modeMeta(id); return m ? m.name : (id || '未知玩法'); };
      menuToast('玩法不一致：房主开的是「' + nm(d.host) + '」，你选的是「' + nm(d.mine) + '」，无法进入房间', '#ff7a6b', 7);
      STATE.matchEnded = true;   // 冻结对局逻辑，避免继续上报
      scheduleBackToMenu(3200, () => backToMenu());   // v3.11.2：软重置回菜单
      break;
    }
    case 'hitRep': {
      // v3.0 客户端判定：开火者上报"我打中了谁 / 部位 / 目标当时的位置"。
      // 房主只做位置合理性校验（HIT_TOLERANCE 内即采信）→ 权威扣血 → 广播 hit。
      if (!iAmHost || mode === 'practice') break;
      if (!d.fid || !d.id) break;
      /* v3.44：命中上报限流。正常速度上限 ≈ 24 发/秒（直升机霰弹 8 颗全中）+ 少量溅射条目，
         80/s 留足余量；再快的只可能是"一个 fid 接一个 fid 地刷伤害"的外挂。 */
      if (!allow(rid, 'hit', 80, 1000)) break;
      /* v3.60 兜底：回合/整局已结束（含对手掉线直接判胜终局）时不再结算，但必须回执 hitReject(over)——
         旧版这里直接 break，射手在途的这一枪永远等不到 hit / hitReject（尤其 A 掉线直接终局时）。 */
      if (STATE.roundOver || STATE.matchEnded) {
        netSendEventTo(rid, { t: 'hitReject', fid: d.fid, over: 1, end: STATE.matchEnded ? 1 : 0 });
        break;
      }
      const fkey = rid + ':' + d.fid + ':' + d.id;   // 复合键：fid 各玩家独立计数；尾缀目标 → 溅射可命中多辆车
      if (hitSettled.has(fkey)) break;  // 同一发子弹对同一目标只结算一次（防重复上报/重发）
      // 目标权威位置（房主小世界）；目标已死/不存在 → 拒绝
      let tgtPos = null;
      if (d.id === myPeerId) {
        if (meIsAAGun) { if (meAAGun && meAAGun.alive) tgtPos = myAAGun.group.position; }
        else if (me && me.alive) tgtPos = myPlane.group.position;
      } else if (planes[d.id] && planes[d.id].alive) tgtPos = planes[d.id].plane.group.position;
      else if (aaguns[d.id] && aaguns[d.id].alive) tgtPos = aaguns[d.id].aagun.group.position;
      if (!tgtPos) { netSendEventTo(rid, { t: 'hitReject', fid: d.fid, dead: 1 }); break; }   // 目标已被别人打死：不是位置问题
      const pRep = isVec3(d.p) ? tmpHitPos.fromArray(d.p) : tmpHitPos.set(0, 0, 0);
      if (tgtPos.distanceTo(pRep) > HIT_TOLERANCE) {   // 位置严重不符（错目标/瞬移/改包）→ 拒绝本次命中
        netSendEventTo(rid, { t: 'hitReject', fid: d.fid, far: 1 });
        break;
      }
      /* v3.44：射手与目标必须真的在同一个战场里。弹药的最大有效射程：机炮 3.4s × ~1000m/s
         ≈ 3.4km，火箭燃料段 500m + 无动力滑翔 ≈ 1.5km —— 3.2km 足以放过所有合法弹道，
         只拦"隔着整张地图点名"这种根本打不到的命中。 */
      const _sp = peerPosOf(rid);
      if (_sp && _sp.distanceTo(tgtPos) > 3200) { netSendEventTo(rid, { t: 'hitReject', fid: d.fid, far: 1 }); break; }
      /* v3.44：溅射伤害上限。旧版 splash 直接吃 dmgRaw（夹在 2~300），于是一发机炮的
         "溅射"可以被上报成 300 点。火箭/炸弹的爆心本来就是 150~300，其余（机炮溅射）最高
         只有 40（30mm 高爆在 9.6m 内的理论上限远低于此）。 */
      let _dmg = d.dmg;
      if (d.splash) {
        const _p = d.part || '';
        const _rocket = (_p === '火箭弹' || _p === '航空炸弹' || _p === '殉爆' || _p === '平台爆炸' || _p === '爆炸');
        const _cap = _rocket ? 300 : 40;
        _dmg = Math.max(0, Math.min(_cap, Number(_dmg) || 0));
      }
      hitSettled.set(fkey, performance.now());
      hostSettleHit(rid, d.id, d.part, !!d.splash, _dmg, d.p, d.fid, d.df, d.wd, d.dis, d.pen, d.ex);
      break;
    }
    /* ---- 模式专属可破坏物（钻井平台）：客户端累计伤害上报 → 房主权威扣血并广播 ---- */
    case 'rigHit': {
      if (!iAmHost || mode === 'practice' || STATE.roundOver || STATE.matchEnded) break;
      if (!allow(rid, 'rig', 60, 1000)) break;   // v3.44：限流
      const fn = modeField('rigDamage', null);
      if (fn && d.id) fn(d.id, Math.max(0, Math.min(600, d.dmg | 0)));
      break;
    }
    case 'rig': {
      /* v3.43：rig 是**房主 → 全员**的状态广播，房主自己不该应用客户端的 rig。
         旧版没有守卫：任意客户端发 {t:'rig', dead:1} 就能在房主小世界里把平台炸掉
         （rigSync 只允许降血/置毁，不能回血，所以是纯破坏）。 */
      if (iAmHost) break;
      const fn = modeField('rigSync', null);
      if (fn) fn(d);
      break;
    }
    /* ---- 模式自定义事件（坦克对决：炮击特效 / 建筑破坏 / 弹坑 / 燃烧） ----
       星型拓扑：非房主先发给房主（relay=1），房主本地应用后转发给其余人。
       每条事件带 eid，转发回发送者时会被 eid 去重，不会二次应用。 */
    case 'modeEvt': {
      const fn = modeField('netEvent', null);
      if (!fn) break;
      /* v3.63：回合/整局已结束后不再接受/转发客户端的模式事件（炮击、建筑破坏、殉爆特效等） */
      if (iAmHost && (STATE.roundOver || STATE.matchEnded)) break;
      /* v3.44：模式事件（建筑破坏/弹坑/燃烧）会被房主二次转发，必须限流。 */
      if (iAmHost && !allow(rid, 'mev', 80, 1000)) break;
      fn(d, rid);
      if (iAmHost && d.relay) {
        const out = Object.assign({}, d);
        delete out.relay;
        /* v3.43：转发时**强制**用连接身份覆盖 from（旧版只在缺失时才填）。
           否则客户端可以填 from=别人，让其余端把破坏/炮击特效算到对方头上。 */
        out.from = rid;
        netBroadcast(out);
      }
      break;
    }
    case 'envDmg': {
      // 非房主环境伤害上报（撞地/出界），房主权威扣血（sync 确认后本地预判生效）
      if (!iAmHost || mode === 'practice') break;
      /* v3.61：结束态（回合定格 / 终局定格 / 已结算）不再扣血 ——
         旧版会继续 applyPeerDamage 把 hp 扣到 0，但 peerDie 在 roundOver 下不执行 → 出现「0 血存活」的 sync。 */
      if (STATE.roundOver || STATE.matchEnded) break;
      if (!allow(rid, 'env', 6, 1000)) break;   // v3.44：合法节奏是 2 次/秒（每 0.5s 一次）
      const dm = Math.max(1, Math.min(20, d.dmg | 0));
      if (rid && rid !== myPeerId) { setLastDmgFrom(null); applyPeerDamage(rid, dm); }   // 环境伤害：无击杀者
      break;
    }
    case 'rEnd': {
      // 房主权威回合结果：比分/局号对齐（防止本地判定差异）
      if (iAmHost) break;
      if (d.rn !== undefined && d.rn >= STATE.roundNum) {
        STATE.roundNum = d.rn;
        if (d.s0 !== undefined) { STATE.s0 = d.s0; STATE.s1 = d.s1; }
        syncScoreFromWorld();
        // 回合结果提示：此前仅房主有横幅/音效，非房主静默无反馈（视觉缺口）
        // v3.57：决胜回合（final=1）不亮回合横幅 —— 紧随其后的 matchEnd 统一亮「最终胜利/惜败」并定格
        if (d.w !== undefined && lastREndShown !== d.rn) {
          lastREndShown = d.rn;
          if (!d.final) {
            if (d.w === -1) { banner('双方同归于尽', '#ffe08a', 3); subBanner('平局 · 双方均不计分', 3); }
            else if (d.w === myTeam) { banner('回合胜利', '#7CFC98', 3); audio.roundWin(); }
            else { banner('回合失败', '#ff7a6b', 3); audio.roundLose(); }
          }
        }
      }
      break;
    }
    case 'matchEnd': {
      // 房主权威胜利判定。win 是"房主视角"的胜负，不能直接使用：
      // 用房主推送的队伍比分 s0/s1 按本地阵营换算（比分缺失时兜底取反）
      if (iAmHost || STATE.matchEnded) break;
      let iWon;
      if (d.s0 !== undefined) {
        STATE.s0 = d.s0; STATE.s1 = d.s1;
        syncScoreFromWorld();
        iWon = (myTeam === 0 ? STATE.s0 > STATE.s1 : STATE.s1 > STATE.s0);
      } else {
        iWon = !d.win;
      }
      // v3.57：歼灭 / 死斗统一终局节奏 —— 先定格 MATCH_END_HOLD_MS 亮最终横幅，到点再弹结算面板
      applyMatchEnd(iWon, MATCH_END_HOLD_MS, !!d.draw);
      break;
    }
    case 'round': {
      // 房主权威回合推进：非房主重置实体/血量/存活/位置进入下一回合
      // event 通道可靠且保序，因此这里可以安全地"双向对齐"：
      //   rn 更大 → 正常进入下一回合；
      //   rn 更小 → 房主开了新的一场（重赛）或本端局号曾超前 → 清掉上一场残留后按房主局号重来。
      // 旧实现只接受"更大的局号"，一旦本端超前就再也不会被纠正（永久卡死）。
      if (iAmHost || mode === 'practice') break;
      if (d.rn === undefined) break;
      if (d.rn < STATE.roundNum) {
        STATE.matchEnded = false;
        STATE.matchDraw = false;
        lastREndShown = -1;   // v3.61：重赛/局号回退后复位回合提示簿记（新一场第 1 回合要能正常亮横幅）
        STATE.myScore = 0; STATE.foeScore = 0; STATE.s0 = 0; STATE.s1 = 0;
        matchPanel.classList.add('hidden');
        if (d.s0 !== undefined) { STATE.s0 = d.s0; STATE.s1 = d.s1; }
        updateScore();
      }
      if (d.rn !== STATE.roundNum) nextRound(d.rn);
      break;
    }
    /* ---- 设置阵营（房主手动分配；玩家端只等待） ---- */
    case 'pickStart': {
      if (iAmHost || STATE.started) break;
      setPickRound(d.round || 0);
      setMyPickSide(-1);
      resetPickCounts();                // 玩家端计数清零（原 curPickC0/1 复位，计数已迁 pick.js）
      // 进入设置阵营：大厅那条「主机未响应」兜底作废（房主端另有 45s 主动取消），
      // 但必须重新挂一条更长的兜底 —— 旧版只 clear 不重挂，房主此时冻住/掉线就永久卡在等待页。
      armGoWatchdog(60000, '房主长时间未开战，请重新加入房间');
      setupPickUI();                    // 玩家端只显示"等待房主设置阵营…"
      showMpSub('mapLobbyPanel');
      $('pickPanel').classList.remove('hidden');
      break;
    }
    case 'pickList': {
      // 房主定向分配结果：对"我"的视角 —— 谁是队友、谁是对手（玩家端不持有完整名单）
      if (iAmHost || STATE.started) break;
      if (d.round !== undefined && d.round !== pickRound) break;   // 旧编号：丢弃
      setPickRound(d.round !== undefined ? d.round : pickRound);
      setMyTeam(d.team === 1 ? 1 : 0);
      setMyPickSide(myTeam);
      setMySlot(d.slot || 0);
      upsertRoster(myPeerId, myTeam, mySlot);
      // v3.43：d.m / d.f 必须是数组（旧版对非数组直接 for...of → TypeError）
      for (const m of (Array.isArray(d.m) ? d.m : [])) if (m && m[0]) upsertRoster(m[0], myTeam, m[1] | 0);
      for (const f of (Array.isArray(d.f) ? d.f : [])) if (f && f[0]) upsertRoster(f[0], 1 - myTeam, f[1] | 0);
      showMpPreparing('你的阵营：' + sideLabelOf(myTeam), '阵营已确定，即将开始游戏…');   // 留在全屏页内，2.5s 等待期不裸露主大厅
      /* ★ v3.12 延迟与渲染分离的唯一渲染点：
         走到这里说明房主已经「人齐 + 全员延迟达标」（房主要先 startMapLobby 才能进选阵营），
         所以此刻建世界不会污染任何人的延迟采样。
         3v3/5v5 凑人途中连上的人只测延迟、不建世界；最后一人没过延迟测试就永远走不到这里。 */
      rebuildWorld(modeDefaultMap('base'));   // 本模式默认地图（来自模式模块）
      armGoWatchdog(15000, '开战超时，请重新加入房间');   // 房主 2.5s 后发 go；15s 还没开局就兜底回菜单
      break;
    }
    case 'pickCancel': {
      // 房主放弃本轮设置（有人掉线 / 45s 未完成）：提示后全员回大厅
      if (iAmHost || STATE.started) break;
      setPickPhase(false); for (const k in pickSelections) delete pickSelections[k]; setMyPickSide(-1);
      menuToast(d.msg || '有人掉线，全员回大厅', '#ffd76b', 3.2);   // 菜单阶段 HUD 隐藏，banner 看不见
      showMpSub('mapLobbyPanel');
      $('mapLobbyTitle').textContent = '等待主机选择地图';
      $('lobbyMapChoice').style.display = 'none';
      $('lobbyRePickRow').classList.add('hidden');
      $('mapLobbyStatus').textContent = (d.msg || '有人掉线') + ' · 可重新选图重来';
      // 回大厅后同样要兜底：主机若一直不动作，提示重连（否则玩家永久停在等待页）
      armGoWatchdog(60000, '主机长时间未响应，请重新加入');
      break;
    }
    case 'go': {
      if (iAmHost || STATE.started) break;
      /* v3.12：整段包 try/catch。
         事件通道是可靠有序的（不会丢包），但处理函数抛异常一样会让逻辑停在半路：
         旧版 rebuildWorld 找不到地图（模式包没加载完 / 两端版本不一致）就直接抛出，
         beginMatch 不执行 → 本端永久停在无提示界面，而房主那边已经开局（1v0 空房间）。
         现在：抛错就提示并软重置回菜单（顺带断开连接，房主看到掉落会正常结束这局）。 */
      try {
        clearGoWatchdog();
        if (d.map) rebuildWorld(d.map);
        beginMatch();
      } catch (e) {
        console.error('[net] 开战失败：', e);
        menuToast('开战失败：' + (e && e.message ? e.message : e) + '，已返回菜单', '#ff7a6b', 5);
        scheduleBackToMenu(1600, () => backToMenu());
      }
      break;
    }
    case 'died': {
      /* 自毁/环境死上报：无击杀者。
         ★ v3.44 安全修复：旧版只检查 d.id !== 房主自己 —— 任意客户端发一条
           {t:'died', id:'别人的id'} 就能把那个人直接判死（远程处决外挂）。
           现在只接受「上报者自己的连接身份」：rid 在房主侧就是连接 key（hello 后已迁移为真实 peerId），
           客户端无法伪造（d.sender 在房主侧被忽略）。 */
      if (!iAmHost) break;
      /* v3.63：终局/回合定格后迟到的「自毁/死亡」上报一律忽略（peerDie 内部也有 roundOver 守卫） */
      if (STATE.roundOver || STATE.matchEnded) break;
      if (typeof d.id !== 'string' || !d.id || d.id === myPeerId) break;
      if (d.id !== rid) break;
      setLastDmgFrom(null);
      peerDie(d.id);
      break;
    }
    case 'kill':
      // 房主权威击杀播报（右上角白字）：谁击毁了谁（名字由房主解析好直接带上）
      if (iAmHost || mode === 'practice') break;
      addKillFeed(d.k || null, d.v, d.kn, d.vn, !!d.ff, !!d.sk);   // v3.54.4：同阵营一律「误伤」，常规一律「击毁」（文案在 hud.addKillFeed 里统一）
      /* 死斗比分（v3.15）：房主在 recordAuthKill 里已经加过分，这里同步跟上做即时反馈；
         下一次 sync 会用权威 s0/s1 覆盖，所以丢包/重复都不会把比分带偏。 */
      if (STATE.matchType === 'dm' && d.k && !d.ff && !d.sk) {
        const kt = teamOf(d.k);
        if (kt === 0) STATE.s0++; else if (kt === 1) STATE.s1++;
        syncScoreFromWorld();
      }
      break;
    case 'feed':
      // 房主广播的系统播报（v3.14.3：xxx 离开了房间）——复用击杀播报区，房主本地已播过
      if (iAmHost || mode === 'practice') break;
      if (d.kind === 'left') addKillFeed(null, null, undefined, d.name || '一名玩家', false, false, '离开了房间');
      break;
    case 'kstat':
      // 房主权威击杀台账（3s 定向下发）：覆盖本地预判计数——预判 +1 只做即时反馈，最终以台账为准
      // （本地子弹被 dmgReject 否决时，击杀数在 ≤3s 内自动纠正，不再只增不减）
      if (iAmHost || mode === 'practice') break;
      if (typeof d.k === 'number') setKillCount(Math.max(0, d.k | 0));
      break;
    case 'ks': {
      /* v3.22：房主 3s 广播一次「全员台账」，供 F 实时战绩面板显示每个人的击杀/阵亡。
         原来只定向发自己的 kstat，客户端看不到对手战绩，面板只能显示自己一行。
         覆盖式写入：本地 killLedger 只作为 UI 数据源，权威值永远来自房主。 */
      if (iAmHost || mode === 'practice') break;
      const rows = Array.isArray(d.rows) ? d.rows : [];
      for (const k in killLedger) delete killLedger[k];
      for (const r of rows) {
        if (!r || !r.id) continue;
        killLedger[r.id] = { k: r.k | 0, d: r.d | 0 };
      }
      if (killLedger[myPeerId]) setKillCount(Math.max(0, killLedger[myPeerId].k | 0));
      break;
    }
    case 'hello': {
      // 加入方上报真实 ID：主机把本地连接 key 迁移为真实 peerId 并分配阵营
      if (!iAmHost) break;
      const key = peerId;                 // 主机侧连接 key（如 'foe_0'）
      const realId = d.id;                // 加入方真实 peerId
      // ★ 玩法一致性（v3.11.0）：air / aavs / heli 是三个独立模式包（实体、钩子、地图、弱点全不同），
      //   两端不一致时继续进房会出现实体对不上/钩子缺失的诡异错误 —— 直接拒绝，不进 roster。
      if (d.gm && d.gm !== gamemode) {
        const n = nets[key];
        if (n && n.connected) n.sendEvent({ t: 'modeMismatch', host: gamemode, mine: d.gm, sender: myPeerId });
        const nm = (id) => { const m = modeMeta(id); return m ? m.name : (id || '未知玩法'); };
        menuToast('已拒绝一名玩家：他玩的是「' + nm(d.gm) + '」，本房间是「' + nm(gamemode) + '」', '#ffd76b', 4);
        setTimeout(() => { try { if (n && n.pc) n.pc.close(); } catch (e) {} }, 600);
        break;
      }
      const entry = roster.find(p => p.peerId === key);
      if (entry && entry.team < 0) {
        /* v3.43：身份校验 —— 旧版直接采信 hello 里的 id，第二个客户端可以把 id 填成
           别人的 peerId 顶替身份（冒名进 roster、抢阵营位）。这里要求：
             · id 是非空字符串（真实 peerId 是 10 位 base36）
             · 不等于房主自己，也不能已经在名单里 */
        if (typeof realId !== 'string' || !realId || realId.length > 32 ||
            realId === myPeerId || roster.some(p => p.peerId === realId)) {
          rejectPeer(key, { t: 'kick', reason: 'badid' });
          menuToast('已拒绝一名玩家：身份标识冲突', '#ffd76b', 4);
          break;
        }
        const ts = netSize / 2;
        const c0 = roster.filter(p => p.team === 0 && p.peerId !== key).length;
        const c1 = roster.filter(p => p.team === 1 && p.peerId !== key).length;
        const can0 = c0 < ts, can1 = c1 < ts;
        /* v3.43：两边都满必须拒绝。旧版 `team = can0 ? 0 : 1` 在 can0/can1 都为 false 时
           仍会把第 (2*ts+1) 个人塞进 1 队 —— 超出 netSize，出生点/结算全乱。 */
        if (!can0 && !can1) {
          rejectPeer(key, { t: 'kick', reason: 'full' });
          menuToast('已拒绝一名玩家：房间已满', '#ffd76b', 4);
          break;
        }
        const team = (can0 && can1) ? (Math.random() < 0.5 ? 0 : 1) : (can0 ? 0 : 1);
        const slot = roster.filter(p => p.team === team).length;
        entry.peerId = realId; entry.team = team; entry.slot = slot;
        /* 加入方名字（v3.14.3）：三条来源依次兜底 ——
           ① hello 报文里自带的 name（最可靠：信令/手动交换任何一条链路出问题都不影响）；
           ② 应答码里解出的 remoteName（旧版代码只有这条）；
           ③ 空串（后续 roster 广播会把它显示成「未知玩家」）。
           此前只靠 ②：公共 MQTT 的 join 报文是 QoS0，首发丢包后 signal.js 的重发
           用的是空名字 → 房主只收到空名 → 全场都显示「未知玩家」。 */
        entry.name = cleanName(d.name) || (nets[key] && nets[key].remoteName) || '';
        // nets 字典 key 从 'foe_N' 迁移为真实 ID，回调也同步
        if (nets[key] && key !== realId) { nets[realId] = nets[key]; nets[realId].peerKey = realId; delete nets[key]; }
        /* v3.61：同一 peerId 重新加入时清掉上一轮的延迟门槛标记（旧 pingPass 会让他跳过采样；
           旧 kickedPeers 会让他的掉线被当成「主动踢出」不缩编、不提示）。 */
        resetPeerPingGate(realId);
        netSendEventTo(realId, { t: 'team', team, slot, hostTeam: isRefHost ? -1 : myTeam, hostSlot: mySlot, myId: myPeerId, gamemode, hn: myName || '', mt: STATE.matchType, kt: STATE.killTarget, ref: isRefHost ? 1 : 0 });
        broadcastRoster();
        updateHostStatus();
        hostPingCheck(realId);   // v3.0 延迟门槛：连接建立后立刻采样 RTT，超限直接移出房间
      }
      break;
    }
    case 'team': {
      /* v3.43：team 是**房主 → 加入方**的分配报文。房主侧收到它一律丢弃 ——
         旧版没有守卫，任意客户端发一条 {t:'team', myId:'x'} 就能改写房主自己的
         阵营 / hostPeerId / roster，甚至触发 startMapLobby。 */
      if (iAmHost) break;
      // 主机分配阵营：设置自己的 team/slot，并记录主机(房主)的真实 ID 与阵营
      setMyTeam(d.team === 1 ? 1 : 0); setMySlot(Math.max(0, Math.min(15, d.slot | 0)));
      // 对局规则（v3.15）：歼灭 / 死斗 + 死斗击杀目标，以房主为准
      if (d.mt) STATE.matchType = d.mt === 'dm' ? 'dm' : 'elim';
      if (d.kt) STATE.killTarget = Math.max(DM_KT_MIN, Math.min(DM_KT_MAX, d.kt | 0));
      // 同步主机的玩法（加入方可能以不同玩法的界面加入，一律以房主为准）
      if (d.gamemode) {
        setGamemode(d.gamemode);
        // 已进 lobby 面板时修正文案（防空车 ↔ 空战双向）
        if (STATE.mapFinalized && !STATE.started && !iAmHost) {
          // ★ v3.12 延迟与渲染分离：这里**不再 rebuildWorld**。
          //   房主紧接着就会对本端做延迟采样（hostPingCheck 紧跟 team 发出），
          //   而 rebuildWorld 单次实测阻塞主线程 120~230ms（手机更久）→ pong 被卡住 → RTT 虚高 → 被误踢。
          //   世界统一推迟到「全员延迟达标」之后的第一帧（pickList）再建，见下面 pickList 分支。
          $('mapLobbyTitle').textContent = '等待主机选择地图';
          $('mapLobbyStatus').textContent = '正在等待主机选择地图…';
          $('lobbyMapChoice').style.display = 'none';
        }
      }
      let self = roster.find(p => p.peerId === myPeerId);
      if (!self) { roster.push({ peerId: myPeerId, team: d.team, slot: d.slot, name: myName || '' }); }
      else { self.team = d.team; self.slot = d.slot; self.name = myName || self.name || ''; }
      const hostId = d.myId || rid;
      setHostPeerId(hostId);   // 记录房主真实 ID（mesh 建连与定向路由需要）
      let host = roster.find(p => p.peerId === hostId);
      // 房主名字（v3.14.3）：team 报文里的 hn 最可靠；其次信令信标带回的 hostNameHint；
      // 最后退回连接层从邀请码里解出的 remoteName —— 三条都没有才是空名。
      const hostNm = (d.hn && String(d.hn)) || hostNameHint || (nets[myPeerId] && nets[myPeerId].remoteName) || '';
      if (!d.ref) {
        if (!host) { roster.push({ peerId: hostId, team: d.hostTeam, slot: d.hostSlot || 0, name: hostNm }); }
        else { host.team = d.hostTeam; host.slot = d.hostSlot || 0; if (!host.name) host.name = hostNm; }
      }
      // 迁移直连 nets key：从自己的 myPeerId 改为房主真实 ID（定向消息才能路由）
      if (nets[myPeerId] && hostId && hostId !== myPeerId) {
        nets[hostId] = nets[myPeerId];
        nets[hostId].peerKey = hostId;
        delete nets[myPeerId];
      }
      // ★ v3.12 延迟与渲染分离：这里原来会 rebuildWorld(默认地图) 当大厅背景。
      //   但这条消息紧跟着就是房主的延迟采样（team → hostPingCheck 同帧发出），
      //   在世界里建几百个网格会把 pong 卡住几百毫秒 → RTT 采样虚高 → 好友被误判「延迟过高」踢掉。
      //   大厅背景本来就有（进页面时 showMenuScene 已建好世界），完全不需要在这里重建。
      if (!STATE.started) startMapLobby();
      break;
    }
    case 'cfg': {
      // 房主改对局规则 / 开局前再对齐一次（v3.15）：team 报文丢包时靠这条兜底
      if (iAmHost) break;
      STATE.matchType = d.mt === 'dm' ? 'dm' : 'elim';
      if (d.kt) STATE.killTarget = Math.max(DM_KT_MIN, Math.min(DM_KT_MAX, d.kt | 0));
      break;
    }
    case 'respawn': {
      // 死斗：房主调度重生（重生点已由房主按"远离敌人"选好）→ 复原自己或远端副本
      if (iAmHost) break;
      if (!d.id || !d.p) break;
      applyRespawnLocal(d.id, d.p, typeof d.y === 'number' ? d.y : 0);
      break;
    }
    case 'roster':
      /* v3.43：名单是房主权威下发的。旧版没有守卫 —— 客户端发一条 {t:'roster'}
         就能把房主本地的 roster 整个替换掉（阵营/槽位/名单全乱）。 */
      if (iAmHost) break;
      if (!Array.isArray(d.roster)) break;
      setRoster(d.roster.filter(p => p && typeof p.peerId === 'string'));
      /* v3.12：房间规模以房主为权威（d.ns），不要用 roster.length 反推。
         掉线后房主会 setNetSize(roster.length) 并重发名单，加入方必须拿到同一个数，
         否则 nextRound 里 spawnPos(team, slot, netSize/2) 两端算出的出生点不一致（开局位置跳变）。 */
      setNetSize(typeof d.ns === 'number' ? d.ns : roster.length);
      break;
    case 'ping':
      // 收到探测（房主发起测延迟 / 非房主周期测延迟）→ 原样回 pong（对端用自己时钟算 RTT）
      if (d.ts) netSendEventTo(rid, { t: 'pong', ts: d.ts });
      break;
    case 'pong':
      if (d.ts) {
        const rtt = Math.max(0, Math.round(performance.now() - d.ts));
        if (iAmHost) {                       // 房主：延迟门槛探测采样（连接建立后 3 次，取最小值）
          const pr = pingProbe[rid];
          if (pr && pr.samples.length < PING_SAMPLES) pr.samples.push(rtt);
        } else setPingMs(rtt);               // 非房主：HUD 延迟显示
      }
      break;
    case 'rematch':
      /* v3.43：只在对局已结束时才接受重赛。
         v3.61：区分方向 ——
         · 房主收到的是客户端的「重赛请求」：同意则先广播 rematch（驱动所有客户端复位）再本地复位；
           无对手可重赛则本地收起面板并回 rematchReject（客户端不再独自本地复位）。
         · 非房主收到的是房主广播的「重赛确认」：清掉等待状态并本地复位。
         （旧版两端都直接 applyRematch：客户端先本地复位，房主拒绝时客户端卡在无主新局。） */
      if (!STATE.matchEnded) break;
      clearRematchWait();
      if (iAmHost) {
        if (hasOpponent()) {
          netBroadcast({ t: 'rematch' });
          applyRematch();
        } else {
          applyRematch();   // 内部 hasOpponent 检查失败 → 隐藏按钮并返回 false
          netSendEventTo(rid, { t: 'rematchReject' });
        }
      } else {
        const b = $('btnRematch'); if (b) b.disabled = false;
        applyRematch();
      }
      break;
    case 'rematchReject':
      // v3.61：房主拒绝重赛（房主侧已无对手）
      if (iAmHost) break;
      clearRematchWait();
      {
        const b = $('btnRematch'); if (b) { b.disabled = false; b.classList.add('hidden'); }
      }
      menuToast('对手已离开，无法重赛', '#ffd76b', 3);
      break;
    case 'scoreboard':
      // 房主权威战绩表（比赛结束广播）：全队同表，按净击杀排名
      if (iAmHost) break;
      setSbRows(d.rows || []);
      renderScoreboard(sbRows);
      break;
    case 'crash': {
      /* 碰撞权威结算（房主小世界）：非房主检测到碰撞后上报，房主裁决。
         fatal=同归于尽（现在是唯一路径：飞机互撞不分敌我 / 撞防空车）。
         ★ v3.43：不再无条件采信。旧版直接用报文里的 d.sender / d.target：
           任何人都能发 {t:'crash', target:'某人', fatal:1} 把对方直接判死。
           现在要求：发送者取自连接（rid）、目标必须是活着的实体、
           两台载具在房主世界里的距离 < 80m（碰撞只可能发生在近距离）。
           阈值 80m = HIT_TOLERANCE(40) 的两倍，覆盖 20Hz 插值 + 高速对撞的误差。 */
      if (!iAmHost || STATE.roundOver) break;
      if (!allow(rid, 'crash', 6, 1000)) break;   // v3.44：限流（真实碰撞几秒一次）
      if (typeof d.target !== 'string' || !d.target || d.target === rid) break;
      const _cpA = peerPosOf(rid), _cpB = peerPosOf(d.target);
      if (!_cpA || !_cpB || _cpA.distanceTo(_cpB) > 80) break;
      if (!markCrashPair(rid, d.target)) break;   // 双方各自检测并各自上报，只结算一次
      if (d.dmg) {
        // 轻撞互扣：击杀归因为对方（碰撞致死同样计入台账）
        const dmg = num(d.dmg, 1, 200, 1);
        if (rid !== myPeerId) { setLastDmgFrom(d.target); applyPeerDamage(rid, dmg); setLastDmgFrom(null); }
        if (d.target === myPeerId) { setLastDmgFrom(rid); if (meIsAAGun) applyMeAAGunDamage(dmg); else applyMeDamage(dmg); setLastDmgFrom(null); }
        else { setLastDmgFrom(rid); applyPeerDamage(d.target, dmg); setLastDmgFrom(null); }
      } else if (d.fatal) {
        if (d.target === myPeerId) {
          setLastDmgFrom(rid);   // 是对方撞的我
          STATE.lastHit = { by: rid, part: '撞击', splash: false, dmg: 9999, t: performance.now() };
          if (meIsAAGun) { if (meAAGun && meAAGun.alive) selfDestructAAGun(); }
          else if (me && me.alive) selfDestruct();
          setLastDmgFrom(null);
          if (rid !== myPeerId) { setLastDmgFrom(myPeerId); peerDie(rid); setLastDmgFrom(null); }   // 同归于尽：我也撞死了对方
        } else {
          setLastDmgFrom(rid); peerDie(d.target); setLastDmgFrom(null);          // 上报者撞死了 target
          broadcastCrashHit(d.target, rid);   // 远端被撞者也要收到「被撞击」与击杀镜头
          if (rid !== myPeerId) { setLastDmgFrom(d.target); peerDie(rid); setLastDmgFrom(null); }   // target 撞死了上报者
        }
      }
      break;
    }
    case 'peerGone':
      /* v3.43：掉线通知是**房主 → 全员**。旧版没有守卫 —— 客户端发一条
         {t:'peerGone', id:'受害者的id'} 就能让房主把小世界里那个玩家整个删掉
         （实体消失、名单除名、回合结算当成阵亡）。 */
      if (iAmHost) break;
      if (typeof d.id !== 'string' || !d.id) break;
      // 房主通知某玩家掉线：同步清理本地实体与 roster（避免幽灵实体）
      removePeerLocal(d.id);
      // 非房主对称感知：对手全掉线时房主端会就地结束比赛但不会广播 matchEnd，
      // 非房主须自行判定，否则只能干瞪空地图（roundOver 后无任何结算面板）
      if (wasInGameCheck()) endMatchIfFoesGone();
      break;
  }
}
export function onPeerOpen() {
  // 星型架构：非房主只与房主直连，无 mesh 握手
}
// 对手断线：清理其实体与 roster，比赛进行中则视为阵亡（触发回合结算），避免对局卡死
export function removePeerLocal(peerId) {
  if (planes[peerId]) { scene.remove(planes[peerId].plane.group); delete planes[peerId]; }
  else if (aaguns[peerId]) { scene.remove(aaguns[peerId].aagun.group); delete aaguns[peerId]; }
  const idx = roster.findIndex(p => p.peerId === peerId);
  if (idx >= 0) roster.splice(idx, 1);
  if (nets[peerId]) { delete nets[peerId]; }
  // 关键：必须同时清掉分配记录 —— 否则发名单时他仍被算进队伍（applyPickTeams 会把他重新
  // 塞回 roster），在所有人眼里变成占位不动的幽灵单位：占出生位，且 teamAliveCount 永远把他
  // 算作存活，回合将永远无法靠"全灭"结束。
  if (pickSelections[peerId] !== undefined) delete pickSelections[peerId];
  voiceDropPeer(peerId);     // 清理该玩家的语音抖动缓冲 + HUD 讲话指示（voice.js）
}
// 断线文案：WebRTC onClose 是双向触发的（自己断网和对端离线都会触发），本端无法百分百归因。
// 唯一可靠判据：navigator.onLine / offline 事件（系统级断网时浏览器自己知道）。
// onLine=true 时也不能断定是对端的问题（路由波动等），文案必须中性提示两种可能，避免误导玩家怪罪对方。
export function lostConnText(peer) {
  if (navigator.onLine === false) return '你的网络连接已断开';
  return peer === 'host'
    ? '与房主的连接已断开（可能是房主离线，也可能是你的网络波动）'
    : '与所有玩家的连接均已断开（可能是你的网络波动，也可能是所有玩家离线）';
}
// 系统级断网即时提示（offline 事件比 WebRTC onClose 更早更准）
window.addEventListener('offline', () => {
  if (mode === 'net') banner('你的网络连接已断开', '#ff7a6b', 3);
});
export function onPeerClose(peerId) {
  const wasInGame = STATE.started && !STATE.matchEnded;
  // 离开播报要在 removePeerLocal 之前取名字 —— 它会把该玩家从 roster 里删掉
  const leftEntry = roster.find(p => p.peerId === peerId);
  const leftName = (leftEntry && leftEntry.name) || '';
  // 房主掉线：star 拓扑的根断了，所有人无法再同步 → 直接结束比赛（判房主队伍负）
  if (!iAmHost && peerId === hostPeerId) {    const hostEntry = roster.find(p => p.peerId === hostPeerId);
    const hostTeam = hostEntry ? hostEntry.team : -1;
    clearRematchWait();   // v3.61：取消「等待房主确认重赛」的计时与禁用态
    { const _rb = $('btnRematch'); if (_rb) _rb.disabled = false; }
    removePeerLocal(peerId);
    if (wasInGame) {
      const iWon = hostTeam < 0 ? true : myTeam !== hostTeam;
      STATE.matchEnded = true; STATE.roundOver = true; setFiring(false);
      clearMatchEndHold();   // v3.55：若正处在死斗终局定格，撤掉待弹出的结算定时器（改由本分支直接出面板）
      clearDmDrawTimer();    // v3.56：死斗平局观察窗同样取消
      clearRoundAdvance();   // v3.57：取消歼灭未执行的下一回合定时器
      STATE.matchDraw = false;
      matchTitle.textContent = iWon ? '最终胜利' : '惜败';
      matchTitle.style.color = iWon ? '#7CFC98' : '#ff7a6b';
      // 中性归因：无法区分房主离线还是自己断网（详见 lostConnText 注释）
      matchSub.textContent = lostConnText('host') + ' · 比赛提前结束（' + STATE.myScore + ' : ' + STATE.foeScore + '）';
      clearKillcam();   // 死斗：击杀镜头卡片不能压在结算面板上
      $('btnRematch').classList.add('hidden');   // 房主离线无法重赛
      matchPanel.classList.remove('hidden');
      if (document.pointerLockElement) document.exitPointerLock();
    } else if (STATE.matchEnded) {
      /* ★ v3.22 用户反馈：一局打完正在看战绩，房主退出 → 连接中断把玩家踢回主菜单（观感像刷新），
         战绩当场没了。这里区分「对局中掉线」与「已结算后掉线」：
         已结算（matchEnded）时保留结算面板与战绩表，只把重赛按钮收掉并说明原因。
         v3.61：若此时还在 3.2s 终局定格（面板尚未弹出），先把定格立即落定成最终结果面板 ——
         旧版直接显示 matchPanel（复用上一局的旧标题）且定格定时器仍在走，到点后 applyMatchEnd
         会重写副标题并重新亮出重赛按钮，把「房主已离线」提示盖掉。 */
      flushMatchEndHold();
      $('btnRematch').classList.add('hidden');
      const tip = '房主已离线，战绩保留（无法重赛）';
      if (matchSub && matchSub.textContent.indexOf(tip) < 0) {
        matchSub.textContent = (matchSub.textContent ? matchSub.textContent + ' · ' : '') + tip;
      }
      matchPanel.classList.remove('hidden');
      if (document.pointerLockElement) document.exitPointerLock();
      banner('房主已离线 · 战绩保留', '#ffb347', 3);
    } else {
      // 凑人阶段连接断开：中性归因提示并返回菜单
      banner('连接已断开，即将返回菜单', '#ff7a6b', 3);
      subBanner(lostConnText('host'), 3);
      scheduleBackToMenu(2000, () => backToMenu());
    }
    return;
  }
  // 凑人阶段（非房主只与房主有一条直连，星型拓扑）：任何连接断开都等于房主掉线
  // （覆盖 corner case：team 消息未到、hostPeerId 尚未赋值时房主就掉线，否则非房主会永远卡在大厅）
  if (!iAmHost && !STATE.started) {
    banner('连接已断开，即将返回菜单', '#ff7a6b', 3);
    subBanner(lostConnText('host'), 3);
    scheduleBackToMenu(2000, () => backToMenu());
    return;
  }
  removePeerLocal(peerId);
  if (iAmHost && mode !== 'practice') {
    // 房主广播掉线通知，让其他非房主玩家同步清理（避免幽灵实体）；
    // 同步重算 netSize 并重发 roster（否则选阵营容量/ready 阈值仍按掉线前人数算，会卡死）
    // ★ v3.11.1：主动踢出（延迟不达标）不算掉线 —— 不缩编，房主仍按原定规模等替补；
    //   否则 3v3 少一个人会被压成 2v2 并立刻开局（玩家视角就是「我明明开的 3v3」）
    if (!isKickedPeer(peerId) && !isRefHost) setNetSize(Math.max(2, roster.length));
    if (!STATE.started) updateHostStatus();   // 凑人阶段刷新"已连接 x/y"提示
    broadcastRoster();
    netBroadcast({ t: 'peerGone', id: peerId });
    /* v3.14.3：对局中「非房主玩家」掉线 → 击杀播报里播一条「xxx 离开了房间」，并广播给所有人。
       · 房主掉线不走这里（下面 / 上面的非房主分支保持原样）；
       · 主动踢出（延迟不达标）不播 —— 那是房主请人走，sdp.js 已有专属提示；
       · 只在比赛进行中播（大厅里 killFeed 不可见，赛后播报也没有意义）。 */
    if (wasInGame && !isKickedPeer(peerId)) {
      const nm = leftName || '一名玩家';
      addKillFeed(null, null, undefined, nm, false, false, '离开了房间');
      netBroadcast({ t: 'feed', kind: 'left', name: nm });
    }
    // 设置阵营期间有人掉线：本作无重连机制，硬撑下去只会卡住 → 直接提示后全员回大厅重来
    if (pickPhase) {
      // 主动踢出（延迟不达标）不推翻流程：他还没进选人表，移除即可
      if (isKickedPeer(peerId)) { menuToast('一名玩家延迟不达标，已被移出房间', '#ff7a6b', 4); return; }
      if (isRefHost ? roster.length === 0 : roster.length <= 1) {   // 只剩房主一人（或裁判房主下玩家全走光）
        menuToast('所有玩家已离开，返回主菜单', '#ff7a6b', 3);
        scheduleBackToMenu(2000, () => backToMenu());
        return;
      }
      returnToLobby('有人掉线，全员回大厅');
    } else if (pickDealPending && !STATE.started) {
      // 名单已发、开战倒计时（1.2s）内掉线：不推翻已定名单，只提示人数不足
      banner('有人掉线，本局人数不足，仍照常开始', '#ffd76b', 3);
    } else if (!STATE.started && (isRefHost ? roster.length === 0 : roster.length <= 1) && !isKickedPeer(peerId)) {
      // 凑人/选图大厅阶段人全走光：不拦住的话房主一点地图就开出 1v0 空局（实测踩过）
      // ★ 主动踢出例外：房主踢掉唯一的测试玩家后应留在「继续邀请」界面，而不是被踢回主菜单
      menuToast('所有玩家已离开，返回主菜单', '#ff7a6b', 3);
      scheduleBackToMenu(2000, () => backToMenu());
      return;
    }
  }
  if (wasInGame) {
    if (endMatchIfFoesGone()) return;
    banner('对手已断线', '#ff7a6b', 3);
    checkRoundEnd();   // 断线方部分减员 → 正常回合结算
  } else if (iAmHost) {
    updateHostStatus();   // 凑人阶段刷新连接状态
  }
}
// 对局中某端掉线后：若对手队伍已无人（全部掉线）→ 直接结束整场比赛（双方各自独立判定，无需广播）
// 返回 true 表示已结束（调用方应停止后续处理）
export function endMatchIfFoesGone() {
  if (!STATE.started || STATE.matchEnded) return false;
  if (mode === 'practice' || isRefHost) return false;
  const foeTeam = myTeam === 0 ? 1 : 0;
  /* v3.61：统一按**名单**判「对手是否全掉线」（旧版歼灭用 teamAliveCount 存活数）。
     旧判据的后果：3v3/5v5 里一名对手掉线的瞬间，若其余对手刚好在本回合阵亡（roundOver 定格/回合衔接期），
     房主就会立刻判整场结束（且不广播 matchEnd），而另一方客户端按同样判据看到"对手名单里还有人"→ 不结束，
     于是房主停在结算面板、客户端继续等下一回合，整局卡死；即便两端同时结束，把仍在线（下回合会复活）的对手
     直接判负也不对。名单里还有对手 = 没全掉线，减员交给正常回合结算（checkRoundEnd）。 */
  const foesLeft = roster.filter((p) => p.team === foeTeam && p.peerId !== myPeerId).length;
  if (foesLeft > 0) return false;
  STATE.matchEnded = true; STATE.roundOver = true; setFiring(false);
  clearMatchEndHold();   // v3.55：取消可能还在走的死斗终局定格定时器
  clearDmDrawTimer();    // v3.56：取消死斗平局观察窗
  clearRoundAdvance();   // v3.57：取消歼灭未执行的下一回合定时器
  STATE.matchDraw = false;
  STATE.teamElimTimer = 0;
  matchTitle.textContent = '最终胜利';
  matchTitle.style.color = '#7CFC98';
  // 房主视角：若所有连接同时消失，无法区分"全员离线"与"自己断网" → 文案中性归因；
  // 非房主（经 peerGone 进入此处）与房主的连接仍健在，可断定是"对手已全部掉线"
  const allConnsLost = (mode !== 'practice' && iAmHost && Object.keys(nets).length === 0);
  matchSub.textContent = (allConnsLost ? lostConnText('all') : '对手已全部掉线') + ' · 比赛结束（' + STATE.myScore + ' : ' + STATE.foeScore + '）';
  clearKillcam();   // 死斗：结算面板不能被击杀镜头小卡压住
  $('btnRematch').classList.remove('hidden');
  matchPanel.classList.remove('hidden');
  if (document.pointerLockElement) document.exitPointerLock();
  return true;
}
// 是否处于"对局进行中"（peerGone 处理用，避免依赖 onClose 的局部变量）
export function wasInGameCheck() { return STATE.started && !STATE.matchEnded; }

export function wireNet(n, peerKey) {
  n.peerKey = peerKey;
  // 使用 n.peerKey 而非闭包变量：主机收到 hello 后会迁移 key（'foe_N' → 真实ID）
  n.onState = (d) => {
    onPeerState(n.peerKey, d);
    hostRelay(n.peerKey, d);
  };
  n.onEvent = (d) => {
    onPeerEvent(n.peerKey, d);
    hostRelay(n.peerKey, d);
  };
  n.onOpen = () => {
    // 加入 nets 字典和 roster
    if (!nets[peerKey]) {
      nets[peerKey] = n;
      if (iAmHost) {
        // 主机：先占位，等加入方的 hello 消息（含真实 ID）后分配阵营
        roster.push({ peerId: peerKey, team: -1, slot: 0 });
      } else {
        // 加入方：先占位，通知主机自己的真实 peerId
        roster.push({ peerId: myPeerId, team: -1, slot: 0 });
        // 注意：此时 roster 只有自己，netBroadcast(sendToAll) 遍历 roster 会发不出去，
        // 必须直接遍历 nets（当前唯一连接就是房主）发送 hello
        // name：加入方名字（房主据此写 roster）。以前只靠应答码里的名字，
        // 信令链路一旦丢包（MQTT 是 QoS0）房主就只能拿到空名 → 全场显示「未知玩家」。
        const helloMsg = { t: 'hello', id: myPeerId, gm: gamemode, name: myName || '' };   // gm：让房主校验玩法是否一致
        for (const id in nets) if (nets[id].connected) nets[id].sendEvent(helloMsg);
      }
    }
    // 主机：检查是否人齐（hello 处理后再调用 updateHostStatus，这里不重复触发选图）
    // 加入方：进选图大厅等主机选图
    if (!iAmHost && !STATE.started) startMapLobby();
  };
  n.onClose = () => { delete nets[n.peerKey]; onPeerClose(n.peerKey); };
}
// ===== 网络发送层：mesh 直连为主 + 房主转发兜底（自适应） =====
// 所有消息带 sender 标识真实来源 + seq 序号（接收方去重）
function sendToAll(o, isState) {
  if (mode === 'practice') return;
  const msg = Object.assign({ sender: myPeerId, seq: isState ? ++stateSeq : ++eventSeq }, o);
  // 星型架构：所有消息直达房主（或房主直达所有玩家），无 mesh 直连
  for (const id in nets) {
    const n = nets[id];
    if (n && n.connected) { if (isState) n.sendState(msg); else n.sendEvent(msg); }
  }
}
// 导出给 combat.js 等子模块使用（ES module 循环依赖，函数声明提升 → 加载期即可用）
export function netBroadcast(o) {
  /* v3.44：房主端的子弹转发合批（见文件顶部 flushBlt）。只拦 blt ——
     客户端发的是 fire / fireRocket，仍走即时转发（火箭稀少，且晚到会明显穿帮）。 */
  if (iAmHost && mode === 'net' && o && o.t === 'blt') { enqueueBlt(o); return; }
  sendToAll(o, false);
}
export function netSendState(o) { sendToAll(o, true); }
// 定向消息（选阵营核对等）：直达目标（所有人只连房主，非房主经房主转发）
export function netSendEventTo(peerId, o) {
  if (mode === 'practice') return;
  const msg = Object.assign({ sender: myPeerId }, o);
  if (nets[peerId] && nets[peerId].connected) { nets[peerId].sendEvent(msg); return; }
  msg.target = peerId;
  if (hostPeerId && nets[hostPeerId] && nets[hostPeerId].connected) nets[hostPeerId].sendEvent(msg);
  else for (const id in nets) if (nets[id] && nets[id].connected) nets[id].sendEvent(msg);
}
// 房主路由：星型架构下所有定向消息均直连可达（非房主只连房主），无消息需要转发。
// 校验转发链（checkReq/checkOk/checkBad）已随"定向分配阵营"删除——阵营由房主统一分配，无需玩家间核对。
export function hostRelay(fromPeer, d) {
  /* v3.61：空实现（保留导出，wireNet 调用点不变）。
     星型拓扑下所有定向消息都是「房主 → 客户端」由 netSendEventTo 的 nets[peerId] 分支直达，
     不存在需要房主中转的客户端→客户端消息。旧版按报文里的 target 原样转发任意事件，
     等于允许任意客户端伪造 hit / matchEnd / kick / round / respawn 等定向打给其他玩家
     （报文里的 sender 还能随意填写），是一条现成的远程处决/强制结算通道。 */
}


// 主机广播完整 roster（让所有玩家知道所有人的阵营与槽位）
// ns = 房间规模（netSize）随名单一起下发：加入方不能再用 roster.length 反推（掉线后会算错出生点）
export function broadcastRoster() {
  if (mode !== 'practice') {
    netBroadcast({ t: 'roster', ns: netSize, roster: roster.map(p => ({ peerId: p.peerId, team: p.team, slot: p.slot, name: p.name || '' })) });
  }
}

/* v3.12：软重置时清联机簿记。
   · lastEventSeq/lastUpdSeq/lastSyncSeq/crashPairs/hitSettled 都是按 peerId 做键的临时表，
     跨房间不清会一直涨，还可能命中上一轮同 id 的旧记录；
   · 序号计数器 stateSeq/eventSeq **故意不归零**：它们单调递增，对端按「发送者+序号」去重，
     归零反而可能与对端残留的 lastEventSeq 撞车（自己的消息被对端当旧包丢掉）。 */
export function resetNetState() {
  for (const k in lastEventSeq) delete lastEventSeq[k];
  for (const k in lastUpdSeq) delete lastUpdSeq[k];
  for (const k in lastSyncSeq) delete lastSyncSeq[k];
  for (const k in _rl) delete _rl[k];
  _bltQ.length = 0;
  crashPairs.clear();
  hitSettled.clear();
  lastREndShown = -1;
  rnMismatchT = 0;
  clearRematchWait();   // v3.61：清掉跨房间的重赛等待计时
  clearGoWatchdog();
  resetSdpState();     // 延迟探测 / 已通过 / 已踢出 标记（房主端）
}

let lastKstatPush = 0;   // 击杀台账推送节流（同步层，随 pushWorldSync 留在主文件）


// 房主端：20Hz 推送小世界权威快照（所有玩家位置/血量/存活 + 队伍比分 + 局号）
/* v3.44：数值压缩。
   旧版直接 toArray() → JSON 里是 123.45678901234567 这种 17 位小数，一条 5v5 快照
   能到 1.4KB，20Hz × 5 个客户端 ≈ 140KB/s，全压在一个房主的上行上。
   位置 2 位小数（1cm）、四元数 3 位小数（≈0.1°）在这个尺度上完全看不出差别，
   单条体积能砍掉一半左右。另外顺带把子弹转发队列冲出去（见 flushBlt）。 */
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const _pv3 = [0, 0, 0];
function packPos(v) { _pv3[0] = r2(v.x); _pv3[1] = r2(v.y); _pv3[2] = r2(v.z); return _pv3.slice(); }
function packQuat(q) { return [r3(q.x), r3(q.y), r3(q.z), r3(q.w)]; }

export function pushWorldSync() {
  flushBlt();   // 本帧的子弹转发与快照同拍发出（host 唯一出口）
  if (mode === 'practice' || Object.keys(nets).length === 0) return;
  const lst = [];
  if (!isRefHost) {
    if (meIsAAGun) lst.push({ id: myPeerId, p: packPos(myAAGun.group.position), hp: Math.max(0, Math.round(meAAGun.hp)), al: meAAGun.alive, ty: r3(meAAGun.turretYaw), tp: r3(meAAGun.turretPitch), by: r3(meAAGun.bodyYaw) });
    else lst.push({ id: myPeerId, p: packPos(myPlane.group.position), q: packQuat(myPlane.group.quaternion), hp: Math.max(0, Math.round(me.hp)), al: me.alive });
  }
  for (const id in planes) {
    const pl = planes[id];
    const o = { id, p: packPos(pl.tPos), q: packQuat(pl.tQuat), hp: Math.max(0, Math.round(pl.hp)), al: pl.alive };
    lst.push(o);
  }
  for (const id in aaguns) {
    const ag = aaguns[id];
    const o = { id, p: packPos(ag.tPos), hp: Math.max(0, Math.round(ag.hp)), al: ag.alive, ty: r3(ag.tTurretYaw), tp: r3(ag.tTurretPitch), by: r3(ag.tBodyYaw) };
    lst.push(o);
  }
  netSendState({ t: 'sync', lst, s0: STATE.s0, s1: STATE.s1, rn: STATE.roundNum, over: STATE.roundOver });
  // 击杀台账定向下发（3s 一次）：每人只收到自己的权威 {击杀 k, 阵亡 d}；房主自己的显示同样以台账为准
  const nowK = performance.now();
  if (nowK - lastKstatPush > 3000) {
    lastKstatPush = nowK;
    setKillCount(ledgerOf(myPeerId).k);
    for (const p of roster) {
      if (p.peerId === myPeerId || !nets[p.peerId] || !nets[p.peerId].connected) continue;
      const ke = ledgerOf(p.peerId);
      netSendEventTo(p.peerId, { t: 'kstat', k: ke.k, d: ke.d });
    }
    /* v3.22：实时战绩面板需要全员战绩 —— 同一节流里再广播一张全表（几十字节），
       客户端用它填充 F 面板的击杀/阵亡列。 */
    netBroadcast({ t: 'ks', rows: roster.map((p) => { const e = ledgerOf(p.peerId); return { id: p.peerId, k: e.k | 0, d: e.d | 0 }; }) });
  }
}
