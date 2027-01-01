// js/units.js — 单位（飞机/防空车）创建与清理（v3.4.1 从 main.js 抽出）
// 出生点计算、实体工厂、按 roster 批量构建、整场清理。纯工厂逻辑，不反向依赖 main.js。
import * as THREE from 'three';
import {
  STATE, planes, aaguns, myPlane, myAAGun, myPeerId, myTeam, mySlot, roster, gamemode, netSize, world, isRefHost,
  me, meAAGun, meIsAAGun,
  setMyPlane, setMe, setMyAAGun, setMeAAGun, setBot, setMyTeam, setMySlot, setMeIsAAGun,
} from './state.js?v=1630';
import { AAGUN_HP, SPAWN_Z } from './config.js?v=1630';
import { modeField } from './mode.js?v=1630';   // 「游戏内」模式模块（出生点/阵营载具由模式描述符决定）
import { scene } from './core.js?v=1630';
import { buildPlane, makeFighter } from './plane.js?v=1630';
import { buildAAGun, makeAAGun } from './aagun.js?v=1630';
import { clearWrecks, wreckNear } from './wreck.js?v=1630';   // v3.57：统一残骸（清理 / 重生避让）

export function spawnPos(team, slot, teamSize) {
  const x = (slot - (teamSize - 1) / 2) * 140;
  const sp = modeField('spawn', null) || { airY: 280, airZ: SPAWN_Z };   // 出生几何来自模式模块
  return new THREE.Vector3(x, sp.airY, team === 0 ? sp.airZ : -sp.airZ);
}
/* ================= v3.59：防空车全岛随机复活（不再有固定炮位） =================
   旧版防空车固定在基地图的 7 个炮位（aaSpawns）出生 / 重生。v3.59 起防空车残骸也带实心
   碰撞盒，固定炮位一旦被残骸占住就没地方站了。用户口径：地图不设固定复活点，全岛都可复活，
   复活时只检查该点有没有残骸、有没有其他队友（另外避开建筑 / 障碍物 / 水面 / 出界）。
   · 坦克乡村图（aaSpawns 点位带 team 字段）仍走原来的固定车位 + freeGroundSpawn；
   · 基地岛（点位不带 team）走本段的随机采点：
       - aagunSpawnPos（开局 / 新回合）：确定性种子（地图+队伍+槽位+局号）→ 各端算出一致的位置；
       - safeAAGunSpawn（死斗重生）：现场随机采 24 个空位，再挑离敌人最远的一个。 */
const GS_MARGIN = 6;     // 与建筑 / 障碍物 / 岛边的安全边距（m）
const GS_WRECK = 10;     // 与残骸中心的最小距离（m）
const GS_TRIES = 90;     // 单点采样尝试次数
function isFixedSpawnMap(aaSpawns) {
  return !!(aaSpawns && aaSpawns.length && aaSpawns.some((s) => s && s.team !== undefined));
}
function groundSpawnY(x, z) {
  if (world && typeof world.groundAt === 'function') return world.groundAt(x, z);
  if (world && typeof world.groundY === 'function') return world.groundY(x, z);
  return 0;
}
function groundRadiusMax() {
  return Math.max(120, modeField('groundBounds', 430) - 45);   // 430-45=385：在可行驶半径（393）之内
}
/* 该点是否不压建筑 / 障碍物 / 水面 */
function groundClearOfWorld(x, z, margin) {
  if (!world) return true;
  if (typeof world.isWaterAt === 'function' && world.isWaterAt(x, z)) return false;
  const cols = world.colliders;
  if (cols) {
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i];
      if (c.s === 1 || c.s === 2) {
        if (Math.abs(x - c.x) < c.hx + margin && Math.abs(z - c.z) < c.hz + margin) return false;
      } else if (c.s === 0) {
        const dx = x - c.v.x, dz = z - c.v.z, rr = c.r + margin;
        if (dx * dx + dz * dz < rr * rr) return false;
      }
    }
  }
  return true;
}
/* 全岛均匀采点（离岛心 70m ~ 可行驶半径）；slot 叠黄金角，避免同队多车挤在同一个方向 */
function islandRandPoint(rand, slot) {
  const R = groundRadiusMax();
  const rMin = Math.min(70, R * 0.3);
  const u = rand();
  const r = Math.sqrt(u * (R * R - rMin * rMin) + rMin * rMin);
  const a = rand() * Math.PI * 2 + (slot || 0) * 2.399963;
  return { x: Math.cos(a) * r, z: Math.sin(a) * r };
}
function spawnSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function spawnRng(seed) {
  let a = (seed >>> 0) || 1;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/* 地面载具出生点。
   · 基地岛（aaSpawns 不带 team）：全岛随机（确定性种子，各端一致）；
   · 坦克对决这种点位带 team 的地图：按队伍过滤后取模（旧行为不变）。 */
export function aagunSpawnPos(slot, aaSpawns, team) {
  if (!isFixedSpawnMap(aaSpawns)) {
    const mapId = (world && world.map && world.map.id) || 'base';
    const rng = spawnRng(spawnSeed(mapId + '|' + (team | 0) + '|' + (slot | 0) + '|' + ((STATE && STATE.roundNum) | 0)));
    for (let i = 0; i < GS_TRIES; i++) {
      const q = islandRandPoint(rng, slot);
      if (!groundClearOfWorld(q.x, q.z, GS_MARGIN)) continue;
      if (wreckNear(q.x, q.z, GS_WRECK)) continue;
      return new THREE.Vector3(q.x, groundSpawnY(q.x, q.z), q.z);
    }
    /* 极端兜底：退回旧固定点（或岛心） */
    const fb = (aaSpawns && aaSpawns.length) ? aaSpawns[slot % aaSpawns.length] : { x: 0, z: 0 };
    return new THREE.Vector3(fb.x, groundSpawnY(fb.x, fb.z), fb.z);
  }
  let list = (aaSpawns && aaSpawns.length) ? aaSpawns : [{ x: 0, z: 0 }];
  if (team !== undefined && team !== null && list.some((s) => s && s.team !== undefined)) {
    const f = list.filter((s) => s && s.team === team);
    if (f.length) list = f;
  }
  const s = list[slot % list.length] || { x: 0, z: 0 };
  return new THREE.Vector3(s.x, groundSpawnY(s.x, s.z), s.z);
}
/* 地面载具血量上限：坦克对决 100（一击必杀靠穿甲弹规则，不靠血厚），其它模式沿用 150 */
function groundHpOf() { return modeField('groundHp', AAGUN_HP); }

/* ================= 死斗重生点（v3.15）：不能在敌人旁边复活 =================
   蹲出生点是最容易被利用的规则漏洞：固定点复活 = 一睁眼就和对面对撞。
   做法是在一组候选点里挑「离最近敌人最远」的那个（水平距离，垂直差不算——同高度才算贴脸）。
   敌人位置的来源必须包含**本地玩家**：房主/客户端自己的实体不在 planes/aaguns 字典里。
   找不到敌人时天然返回第一个候选点（pickFarthest 的 bestD 初值 -Infinity）。 */
function enemyGroundPositions(team) {
  const out = [];
  if (myTeam !== team) {
    if (meIsAAGun) { if (myAAGun && meAAGun && meAAGun.alive) out.push(myAAGun.group.position); }
    else if (myPlane && me && me.alive) out.push(myPlane.group.position);
  }
  for (const id in planes) if (planes[id].alive && planes[id].team !== team) out.push(planes[id].plane.group.position);
  for (const id in aaguns) if (aaguns[id].alive && aaguns[id].team !== team) out.push(aaguns[id].aagun.group.position);
  return out;
}
/* 同队存活单位位置（v3.55）：死斗多人同时复活时不能选到同一个点。
   旧版 safeAAGunSpawn 的候选表与 slot 无关、也不看队友位置 —— 同一队几辆防空车
   同时复活时每个人都挑中"离敌人最远"的同一个炮位，车体直接重叠穿模。
   ground=true 只看地面载具（aaguns），false 只看空中单位（planes）；本地玩家实体
   不在字典里，要按当前阵营单独补进去。 */
function allyPositions(team, ground) {
  const out = [];
  if (myTeam === team) {
    if (ground) { if (meIsAAGun && myAAGun && meAAGun && meAAGun.alive) out.push(myAAGun.group.position); }
    else if (!meIsAAGun && myPlane && me && me.alive) out.push(myPlane.group.position);
  }
  if (ground) {
    for (const id in aaguns) if (aaguns[id].alive && aaguns[id].team === team) out.push(aaguns[id].aagun.group.position);
  } else {
    for (const id in planes) if (planes[id].alive && planes[id].team === team) out.push(planes[id].plane.group.position);
  }
  return out;
}
/* 与存活队友的最小间距（米）：地面车体半长 2.65×2≈5.3m，留足余量；空中相撞判定 7m */
const SPAWN_CLEAR = { ground: 14, air: 26 };
function distTo(c, list, horiz) {
  let d = Infinity;
  for (const f of list) {
    const dd = horiz ? Math.hypot(c.x - f.x, c.z - f.z) : c.distanceTo(f);
    if (dd < d) d = dd;
  }
  return d;
}
function pickFarthestFrom(cands, foes) {
  let best = cands[0], bestD = -Infinity;
  for (const c of cands) {
    const d = distTo(c, foes, true);   // 与旧版一致：离敌人按水平距离算
    if (d > bestD) { bestD = d; best = c; }
  }
  return best;
}
function pickFarthest(cands, team, ground) {
  const foes = enemyGroundPositions(team);
  const mates = allyPositions(team, !!ground);
  if (mates.length) {
    const clr = ground ? SPAWN_CLEAR.ground : SPAWN_CLEAR.air;
    // 先排除被存活队友占住（或贴得太近）的候选点
    const free = cands.filter((c) => distTo(c, mates, !!ground) > clr);
    if (free.length) return pickFarthestFrom(free, foes);
    // 极端情况（候选点全被队友占着）：先保证离队友最远，再比离敌人，避免完全重叠
    let best = cands[0], bestM = -Infinity, bestE = -Infinity;
    for (const c of cands) {
      const m = distTo(c, mates, !!ground);
      const e = distTo(c, foes, true);
      if (m > bestM + 1e-6 || (Math.abs(m - bestM) <= 1e-6 && e > bestE)) { best = c; bestM = m; bestE = e; }
    }
    return best;
  }
  return pickFarthestFrom(cands, foes);
}
// 空中单位（飞机 / 直升机）：在己方空域前后各拉开一档 + 左右错开，尽量远离所有敌人
export function safeSpawnPos(team, slot, teamSize) {
  const sp = modeField('spawn', null) || { airY: 280, airZ: SPAWN_Z };
  const baseZ = team === 0 ? sp.airZ : -sp.airZ;
  const cands = [];
  for (const f of [1, 0.85, 1.15]) {
    for (let k = -2; k <= 2; k++) {
      const x = (slot - (teamSize - 1) / 2) * 140 + k * 150;
      cands.push(new THREE.Vector3(x, sp.airY, baseZ * f));
    }
  }
  return pickFarthest(cands, team, false);
}
// 地面单位（防空车）死斗重生点：在预设炮位 / 全岛空位里挑离敌人最远、且没被残骸与存活队友占住的点
export function safeAAGunSpawn(team, slot, aaSpawns) {
  if (!isFixedSpawnMap(aaSpawns)) {
    /* v3.59：全岛随机复活 —— 采一批「不压建筑 / 不在水面 / 10m 内没有残骸 / 14m 内没有队友」
       的空位，再交给 pickFarthest 挑离敌人最远的那个（防止被蹲点，同时不会和队友重叠）。 */
    const mates = allyPositions(team, true);
    const cands = [];
    for (let i = 0; i < 320 && cands.length < 24; i++) {
      const q = islandRandPoint(Math.random, slot);
      if (!groundClearOfWorld(q.x, q.z, GS_MARGIN)) continue;
      if (wreckNear(q.x, q.z, GS_WRECK)) continue;
      if (mates.length) {
        let nearMate = false;
        for (let k = 0; k < mates.length; k++) {
          if (Math.hypot(q.x - mates[k].x, q.z - mates[k].z) <= SPAWN_CLEAR.ground) { nearMate = true; break; }
        }
        if (nearMate) continue;
      }
      cands.push(new THREE.Vector3(q.x, groundSpawnY(q.x, q.z), q.z));
    }
    if (cands.length) return pickFarthest(cands, team, true);
    /* 极端兜底（岛几乎被占满）：放宽残骸 / 队友间距，只保证不压建筑、不在水里 */
    for (let i = 0; i < 200; i++) {
      const q = islandRandPoint(Math.random, slot);
      if (!groundClearOfWorld(q.x, q.z, GS_MARGIN)) continue;
      return new THREE.Vector3(q.x, groundSpawnY(q.x, q.z), q.z);
    }
    /* 没有碰撞信息时退回固定点表 */
  }
  let list = (aaSpawns && aaSpawns.length) ? aaSpawns : [{ x: 0, z: 0 }];
  /* 点位带 team 的地图（坦克对决）：先按队伍过滤，死斗重生不会落到对面出生区 */
  if (list.some((s) => s && s.team !== undefined)) {
    const f = list.filter((s) => s && s.team === team);
    if (f.length) list = f;
  }
  const cands = list.map((s) => new THREE.Vector3(s.x, groundSpawnY(s.x, s.z), s.z));
  /* 优先避开残骸 9m 内，全被占才退回原候选 */
  const clear = cands.filter((c) => !wreckNear(c.x, c.z, 9));
  return pickFarthest(clear.length ? clear : cands, team, true);
}

export function clearUnits() {
  clearWrecks();   // v3.57：残骸与实体一起清（换局 / 回菜单 / 换图）
  if (myPlane) { scene.remove(myPlane.group); setMyPlane(null); setMe(null); }
  if (myAAGun) { scene.remove(myAAGun.group); setMyAAGun(null); setMeAAGun(null); }
  for (const id in planes) scene.remove(planes[id].plane.group);
  for (const k in planes) delete planes[k];
  for (const id in aaguns) scene.remove(aaguns[id].aagun.group);
  for (const k in aaguns) delete aaguns[k];
  setBot(null);
}

// 防空车实体工厂
export function makeAAGunUnit(peerId, team, slot, color) {
  const buildG = modeField('buildGround', null) || buildAAGun;
  const makeG = modeField('makeGround', null) || makeAAGun;
  const ag = buildG(color); scene.add(ag.group);
  const ent = makeG(ag);
  aaguns[peerId] = {
    id: peerId, aagun: ag, ent, team, slot,
    alive: true, hp: groundHpOf(),
    tPos: new THREE.Vector3(), tTurretYaw: 0, tTurretPitch: 0, tBodyYaw: 0,
    lastState: 0, isBot: false
  };
  return aaguns[peerId];
}

// 联机：按 roster 构建飞机（team0=空战双方 / aavs 的飞机阵营）与防空车（aavs 的 team1）
export function buildAllUnits() {
  clearUnits();
  const ts = netSize / 2;
  const aaSpawns = (world && world.aaSpawns) ? world.aaSpawns : null;

  // 玩家实体
  const myR = roster.find(p => p.peerId === myPeerId) || { peerId: myPeerId, team: myTeam, slot: mySlot };
  setMyTeam(myR.team); setMySlot(myR.slot);
  const _buildAir = modeField('buildAir', null) || buildPlane;   // 空中单位模型交给模式（直升机）
  const _makeAir = modeField('makeAir', null) || makeFighter;
  /* 地面载具模型/实体也交给模式：坦克对决用 buildTank，其它模式留空 = 防空车。
     groundBoth = 两队都开地面载具（坦克对决）；否则按 groundTeam 单边判定（防空车/直升机突袭）。 */
  const _buildGround = modeField('buildGround', null) || buildAAGun;
  const _makeGround = modeField('makeGround', null) || makeAAGun;
  const _groundBoth = !!modeField('groundBoth', false);
  if (_groundBoth || modeField('groundTeam', null) === myR.team) {   // 本模式里「开地面载具」的阵营
    // 玩家是地面载具阵营
    setMeIsAAGun(true);
    setMyAAGun(_buildGround(0x3fa7ff)); scene.add(myAAGun.group);
    setMeAAGun(_makeGround(myAAGun));
    myAAGun.group.position.copy(aagunSpawnPos(myR.slot, aaSpawns, myR.team));
  } else {
    setMeIsAAGun(false);
    setMyPlane(_buildAir(0x3fa7ff)); scene.add(myPlane.group);
    setMe(_makeAir(myPlane));
  }

  if (isRefHost) {
    // 纯裁判房主：本地假人模型移出场景且保持死亡状态（不占队伍存活数、不被 AI 瞄准、不被同步广播）
    if (myPlane) { try { scene.remove(myPlane.group); } catch (e) {} }
    if (myAAGun) { try { scene.remove(myAAGun.group); } catch (e) {} }
    if (me) { me.alive = false; me.hp = 0; }
    if (meAAGun) { meAAGun.alive = false; meAAGun.hp = 0; }
  }

  // 其他玩家单位（裁判房主时 roster 内全部是真实远端玩家，全部建入 planes/aaguns）
  for (const p of roster) {
    if (p.peerId === myPeerId) continue;
    if (p.team < 0) continue;   // 尚未分配阵营的占位，跳过
    const isFoe = p.team !== myTeam;
    const color = isFoe ? 0xff5340 : 0x3fa7ff;
    // 服务器裁判房主 + 托管 AI 补位：由模式模块在房主本机生成受 AI 控制的单位（玩家端则按普通远端单位渲染）
    if (isRefHost && p.ai) {
      const _spawnAi = modeField('spawnAiUnit', null);
      if (_spawnAi) {
        try {
          const u = _spawnAi({ scene, buildAir: _buildAir, buildGround: _buildGround, makeAir: _makeAir, makeGround: _makeGround, color, groundHp: modeField('groundHp', 100) }, { id: p.peerId, team: p.team, slot: p.slot, name: p.name || '' });
          if (u) { u.ai = true; u.aiName = p.name || ''; }
          continue;
        } catch (e) { console.warn('[units] 托管 AI 补位创建失败：', e); }
      }
    }
    if (_groundBoth || modeField('groundTeam', null) === p.team) {
      const unit = makeAAGunUnit(p.peerId, p.team, p.slot, color);
      unit.aagun.group.position.copy(aagunSpawnPos(p.slot, aaSpawns, p.team));
    } else {
      const pl = _buildAir(color); scene.add(pl.group);
      planes[p.peerId] = {
        id: p.peerId, plane: pl, team: p.team, slot: p.slot,
        alive: true, hp: 100, tPos: new THREE.Vector3(), tQuat: new THREE.Quaternion(),
        lastState: 0, isBot: false
      };
    }
  }
}
