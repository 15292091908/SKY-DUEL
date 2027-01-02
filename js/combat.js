// js/combat.js — 战斗核心（v3.4 从 main.js 抽出）：子弹/火箭、命中判定、伤害与死亡、
// 回合与比赛结算、房主权威校验与击杀台账。所有跨模块依赖通过 import 显式声明。
import * as THREE from 'three';
import { modeField, modeDef } from './mode.js?v=1631';   // 「游戏内」模式模块（武器/参数由模式描述符决定）
import { isRefHost } from './state.js?v=1631';
import {
  planes, aaguns, STATE, hitSettled, me, myPlane, myAAGun, meAAGun, meIsAAGun, mode, gamemode,
  myTeam, mySlot, myPeerId, roster, iAmHost, hostPeerId, killLedger, lastDmgFrom, killCount, nets, netSize, practiceSize,
  sbRows, setSbRows, setLastDmgFrom, setKillCount, world, crashPairs,
  aagunWeapon, setAagunWeapon, planeWeapon, setPlaneWeapon, heAmmo, rocketAmmo, setHeAmmo, setRocketAmmo,
  magAmmo, magReload, magLoaded, setMagAmmo, setMagReload, setMagLoaded, clearMagSwap,
  setAimYaw, setAimPitch, setZoom,
} from './state.js?v=1631';
import { playerMagSelect, magReset } from './magazine.js?v=1631';
import {
  AAGUN_HP, AAGUN_DMG, BASE_DMG, HE_AMMO, HE_DMG_MULT, HE_SPLASH_MULT, HIT_TOLERANCE, KILL_FEED_TTL,
  ROCKET_BLAST_R, ROCKET_FUEL_T, ROCKET_DMG, ROCKET_GRAVITY, ROCKET_LIFE,
  ROCKET_PROX_R, ROCKET_SPEED, ROCKET_TUBE_LEN, SPLASH_DMG, SPLASH_R, WIN_ROUNDS, FUSE_R, BULLET_MUZZLE,
  ROCKET_V_MAX, ROCKET_IGNITE_T, ROCKET_BOOST_ACCEL, ROCKET_CARRIER_MAX,
  ROCKETS_PER_AAGUN, DM_RESPAWN_MS, DM_KILL_TARGET, DM_KILL_TARGET_MIN, DM_KILL_TARGET_MAX,
  BULLET_INHERIT_MAX, BULLET_DMG_MIN, BULLET_DMG_MAX, MATCH_END_HOLD_MS, DM_DRAW_WINDOW_MS,
} from './config.js?v=1631';
import { effects, audio, scene } from './core.js?v=1631';
import { $, banner, subBanner, dmgFlashEl, showPart, showHitmark, showFriendlyFire, addKillFeed, clearKillFeed, nameOfPlayer, matchPanel, matchTitle, matchSub, updateScore } from './hud.js?v=1631';
import { buildScoreRows, buildPracticeScoreRows, renderScoreboard } from './scores.js?v=1631';
import { forwardOf } from './plane.js?v=1631';
import { forwardOfTurret, forwardOfBody, updateWeakAAGun, applyAAGun } from './aagun.js?v=1631';
import { safeSpawnPos, safeAAGunSpawn } from './units.js?v=1631';
import { showKillcam, clearKillcam } from './killcam.js?v=1631';
import { netBroadcast, netSendEventTo } from './netev.js?v=1631';
import { nextRound } from './match.js?v=1631';
import { onAircraftDeath, onGroundDeath, aircraftVelocity, isWaterEntryAt } from './wreck.js?v=1631';
// 坠机点 / 开火状态（loop.js 持有）
import { deathPos, setFiring } from './loop.js?v=1631';

/* ================= 子弹 ================= */
export const bulletGeo = new THREE.CylinderGeometry(0.07, 0.07, 4.5, 5);
bulletGeo.rotateX(Math.PI / 2);
export const tracerMatMe = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false });
export const tracerMatFoe = new THREE.MeshBasicMaterial({ color: 0xff8a7a, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false });
export const bullets = [];
// 弹池容量：按 5v5 全员持续扫射估算（10 人 × 3.4s 寿命 ÷ 0.09s 射速 ≈ 380 发），留余量取 480。
// 打光时 spawnBullet 返回 null → 子弹不可见且无法模拟/上报，多人局会"打不出子弹"
for (let i = 0; i < 480; i++) {
  const m = new THREE.Mesh(bulletGeo, tracerMatMe);
  m.visible = false; scene.add(m);
  bullets.push({ mesh: m, pos: new THREE.Vector3(), prev: new THREE.Vector3(), vel: new THREE.Vector3(), iv: new THREE.Vector3(), v0: BULLET_MUZZLE, life: 0, active: false, src: 'me', dmg: BASE_DMG, splashR: 0 });
}
export const Z_AXIS = new THREE.Vector3(0, 0, 1);

/* 子弹的伤害系数（v3.64）：按命中瞬间弹丸相对空气的速度（|v_air|）与枪口初速之比的平方（动能 ∝ v²）。
   ★ 分母是这门武器自己的枪口初速（b.v0）；分子是相对速度：
     · 射手越快，子弹绝对速度越高 → 相对速度越高、伤害越高（悬停 880 → 1.00×、巡航 975 → 1.23×）；
     · 目标同向逃跑（A 低速咬尾 B 高速）：相对速度 = 880 + v_A − v_B 明显变小 → 伤害降低；
     · 迎头对飞：相对速度 = 880 + v_A + v_B → 伤害提高；
     · 远距离仍按阻力掉速衰减（悬停 600m 剩 65%，巡航 600m 约 80%）。
   这个值由**射手端**用自己看到的弹速与目标速度算好，通过 hitRep 的 df 字段交给房主复算
   （房主没有这颗子弹的弹道，不传就只能按满伤害结算；夹紧在 0.2~BULLET_DMG_MAX，改包也拿不到超额伤害）。 */
/* 火箭弹飞到 dist 需要多久（v3.46）——AI 打提前量用它，取代旧的 dist/ROCKET_AVG_SPEED。
   旧的"燃料段平均速度 230m/s"对近距离明显偏快：前 150m 是从 0 匀加速（点火 1s），
   300m 实际要 1.5s，按 230 算只有 1.3s → 提前量永远少 15~20%，AI 的火箭基本打不中。
   这里按真实剖面解：点火段 s = ½at²，之后匀速 V_MAX（忽略无动力段的二次阻力，900m 内误差 <5%）。 */
export function rocketFlightTime(dist) {
  const d = Math.max(1, dist || 0);
  const s0 = ROCKET_V_MAX * ROCKET_IGNITE_T * 0.5;          // 点火段行程（=150m）
  if (d <= s0) return Math.sqrt((2 * d) / Math.max(1, ROCKET_BOOST_ACCEL));
  return ROCKET_IGNITE_T + (d - s0) / ROCKET_V_MAX;
}

/* 火箭飞到 dist 需要多久（含载具速度 c）—— v3.46 的精确解。
   速度剖面：点火段匀加速 a（地速 = c + a·t），之后匀速 V_MAX（地速 = c + V_MAX）。
   比"平均速度"近似准得多，AI 的提前量才有意义。 */
export function rocketTimeFor(dist, carrierSpeed) {
  const c = Math.max(0, Math.min(ROCKET_CARRIER_MAX, carrierSpeed || 0));
  const I = ROCKET_IGNITE_T, V = ROCKET_V_MAX;
  const d = Math.max(1, dist || 0);
  /* 弹轴经 aiRocketAim 修正后，巡航段的地速**恒为 V_MAX**（载具速度已经被弹轴"吃掉"），
     只有点火那 1 秒是从载具地速匀速爬到 V_MAX → 平均 (c+V)/2。 */
  const sI = (c + V) * 0.5 * I;
  if (d <= sI) return I * Math.sqrt(d / sI);
  return I + (d - sI) / V;
}

const _aiAim = new THREE.Vector3();
const _aiDir = new THREE.Vector3();
/* AI 的火箭瞄准解（v3.46）：迭代两次求提前量，再补重力下坠。
   ★ 为什么必须算载具速度：火箭出管时**继承载具速度**（物理如此），
     所以地速 = 载具 + 300·弹轴。旧版只按 300m/s 算提前量，飞机 95m/s 前飞时
     会整整早到 30%，火箭从目标前方穿过去 —— 这就是"AI 打中了也不炸"的根因。
   ★ 下坠不是 ½gt²：点火 1s 后进入"巡航"，那一段速度被重置成弹轴方向（重力归零），
     真正持续下坠的只有燃料烧完（2.17s）之后 —— 旧版按 ½gt² 补会高出一大截。 */
export function aiRocketAim(out, from, tgtPos, tgtVel, carrierSpeed, carrierVec) {
  const c = Math.max(0, Math.min(ROCKET_CARRIER_MAX, carrierSpeed || 0));
  _aiAim.copy(tgtPos);
  let T = 1.5;
  /* 迭代 4 次：提前量与"飞行时间"互相依赖（打得越远、目标跑得越远），
     两次迭代在横向机动下会差 6~10m，四次能收到 3~4m。 */
  for (let k = 0; k < 4; k++) {
    T = rocketTimeFor(_aiAim.distanceTo(from), c);
    _aiAim.copy(tgtPos).addScaledVector(tgtVel, T * 0.98);
  }
  T = rocketTimeFor(_aiAim.distanceTo(from), c);
  let drop = 0.5 * 9.8 * ROCKET_IGNITE_T * ROCKET_IGNITE_T;              // 点火段
  if (T > ROCKET_FUEL_T) { const t2 = T - ROCKET_FUEL_T; drop += 0.5 * 9.8 * t2 * t2; }   // 无动力段
  _aiAim.y += drop;

  /* ★ 弹轴修正（v3.46 关键）：火箭出管时**继承载具速度**，实际地速 = 载具速度 + V_MAX·弹轴。
     直接按几何方向当弹轴，载具 130m/s 会把弹道带偏 —— 机头允许偏 11°（needDot 0.98），
     800m 处就偏出 150m，"看着打中了却从旁边飞过去"。
     反过来解：要让地速落在 u 方向上，弹轴 = (s·u − carrier)/V_MAX，
     s 由 |s·u − carrier| = V_MAX 解出（二次方程）。 */
  _aiDir.copy(_aiAim).sub(from);
  const dist = _aiDir.length();
  if (dist > 1e-3) {
    _aiDir.divideScalar(dist);
    if (carrierVec && carrierVec.lengthSq && carrierVec.lengthSq() > 4) {
      const cd = _aiDir.dot(carrierVec);
      const cc = carrierVec.lengthSq();
      const disc = ROCKET_V_MAX * ROCKET_V_MAX + cd * cd - cc;
      if (disc > 0) {
        const sc = cd + Math.sqrt(disc);
        return out.copy(_aiDir).multiplyScalar(sc).sub(carrierVec).divideScalar(ROCKET_V_MAX).normalize();
      }
    }
    return out.copy(_aiDir);
  }
  return out.set(0, 0, -1);
}

/* 单位当前的世界速度（调试/备查保留）。
   优先级：实体自带的 vel（直升机 / 本地实体）→ loop 每帧估算的 estVel（远端与 bot 飞机）
   → 地面载具（车体朝向 × 速度）→ 兜底用模型朝向 × speed。 */
export function unitVelocity(ent, model, out) {
  out = out || new THREE.Vector3();
  if (!ent) return out.set(0, 0, 0);
  if (ent.vel && ent.vel.isVector3) return out.copy(ent.vel);
  if (ent.estVel && ent.estVel.isVector3) return out.copy(ent.estVel);
  if (ent.aagun || ent.bodyYaw !== undefined) {
    const sp = Number(ent.speed) || 0;
    if (Math.abs(sp) < 0.05) return out.set(0, 0, 0);
    return forwardOfBody(ent, out).multiplyScalar(sp);
  }
  const sp = Number(ent.speed) || 0;
  if (model && model.group) return out.set(0, 0, -1).applyQuaternion(model.group.quaternion).multiplyScalar(sp);
  return out.set(0, 0, 0);
}

/* 伤害系数（v3.64）：(|v_air| / v0)²，夹在 BULLET_DMG_MIN ~ BULLET_DMG_MAX。
   弹丸动能 = ½m·|v_air|²（相对空气速度），目标相对运动只改变弹着角与动量交换，不改变弹丸自带动能。 */
export function bulletDmgFactor(b) {
  if (!b || !b.v0) return 1;
  /* 侵彻动能由弹丸相对空气的速度决定（½m|v_air|²），不随目标自身逃跑/迎头而人为增减 */
  const r = b.vel.length() / b.v0;
  return Math.max(BULLET_DMG_MIN, Math.min(BULLET_DMG_MAX, r * r));
}

// 子弹网络参数（弹道一致性）：fire/blt 必须携带实际速度/伤害/溅射标志。
// 否则房主与各接收端按默认参数重建弹道 → 与开火者本地弹道偏离（速度差 ~9%，300m 外偏差可达 20m+），
// 房主权威判定大量误判 miss → dmgReject 误回溯；AAGun 弹伤害还会被按 BASE_DMG 结算（2.5 倍）
export function bulletNetParams(shot) {
  const b = shot.bullet;
  if (!b) return { s: BULLET_MUZZLE, dm: BASE_DMG, sl: 0, fid: 0 };
  // fid：本发子弹的编号（v3.0 命中广播靠「射手+fid」定位并销毁各端弹道特效）
  // s = 纯枪口初速标量（不含载具速度），iv = 发射瞬间的载具速度矢量。
  // 接收端用 v(0) = dir·s + iv 重建出与射手端逐帧一致的唯一速度矢量。
  const p = { s: Math.round(b.muzzle || BULLET_MUZZLE), dm: Math.max(1, Math.round(b.dmg)), sl: Math.round(b.splashR || 0), fid: b.fid || 0 };
  /* v3.45：抛壳种类只在"不是普通机枪壳"时才占位（省 6 字节/发）：
       1 = 高爆红壳（飞机 aavs 的 2 号弹）、2 = 这一发不抛壳（直升机霰弹的 8 颗弹丸）。 */
  if (b.casing) p.ck = b.casing;
  /* 载具速度（v3.18）：静止发射时为 0 → 报文不带这个字段。
     注意 b.iv 是**发射瞬间快照**，不随弹道衰减；衰减发生在 b.vel 上，两端各算各的但公式相同。 */
  if (b.iv && b.iv.lengthSq() > 0.04) p.iv = [Math.round(b.iv.x * 10) / 10, Math.round(b.iv.y * 10) / 10, Math.round(b.iv.z * 10) / 10];
  return p;
}

// 机炮对地溅射：近失/落地爆炸对防空车造成范围伤害（解决高速俯冲难命中）
// 2026-10-06 用户反馈"溅射伤害与范围过大"：半径 16→8、基础伤害 6→4（伤害下限 1）
// 飞机 2 号武器·高爆子弹（仅防空车模式）：伤害翻倍的普通子弹，溅射范围 ×1.2
// 武器状态（每回合重置）：防空车 1=高射机枪 / 2=火箭炮；飞机 1=机炮 / 2=火箭炮(空战) 或 高爆子弹(aavs)

/* ================= v3.0 客户端判定 / 房主校验（架构参数） =================
   命中判定权在开火者本地（用自己看到的画面判定），房主只做「位置合理性校验」后权威扣血并广播。
   客户端一律不做本地扣血预判（血量只认房主下发的值），因此不再需要预判回溯对账。 */
                            // 推导：80ms 延迟门槛下，目标在开火者画面里的滞后 ≈ (RTTa+RTTb)/2 ≤ 80ms，
                            // 按最大 170m/s 飞行 → 位置偏差 ≤ 14m；再加接收端插值平滑滞后(~50-80ms) ≈ 24m，
                            // 取 40m 留抖动余量；远超此值即为明显异常（错目标/瞬移/改包）。

/* ================= 统一弹道模型（v3.18）=================
   不再按「沿弹道 / 垂直弹道」拆两段、也不为前进/后退/侧飞/爬升分别写分支。
   只有一条速度矢量、三条公式，覆盖所有发射角与所有载具运动状态：

     v(0) = dir · 枪口初速 + 载具世界速度         （伽利略速度叠加）
     dv/dt = -c·|v|·v - g·ŷ                     （真实二次阻力 + 重力）
     伤害系数 = (|v_hit| / 枪口初速)²              （动能 ∝ 相对空气速度²）

   前进时向下射：载具的前进速度自然进入 v(0)，弹道斜向前下；
   后退时前射：载具速度反向，v(0) 变小 → 弹速下降、伤害也下降（子弹真的更慢）；
   侧飞/升降/任意组合：都只是同一个矢量加法，不需要任何特判。
   联机只传「枪口初速标量 s」+「载具速度矢量 iv」，接收端按同一公式重建。 */
export function spawnBullet(origin, dir, speed, src, dmg, splashR, carrier) {
  const b = bullets.find((x) => !x.active);
  if (!b) return null;
  // splashR：本发子弹的溅射半径（0 = 无溅射）；不同武器（普通机炮 / 高爆）各自的溅射范围不同
  b.active = true; b.src = src; b.life = 3.4; b.dmg = dmg || BASE_DMG; b.splashR = splashR || 0;
  // 复用防残留：弹池对象跨发复用，上一发的归属/编号/擦身标记必须清零（否则命中广播会销毁错误的弹道）
  b.fid = 0; b.fFrom = null; b._whiz = 0;
  b.casing = 0;                               // v3.45：抛壳种类（0=普通机枪壳 / 1=高爆红壳 / 2=不抛）
  /* v3.32.8：`explosive` 也必须在这里清 —— 它是"这一发是不是高爆弹头"的命中提示标记
     （loop.js 据此决定要不要写「+爆炸」）。旧版只在 fireGun 里给高爆弹置 true、从不复位，
     于是打过一发高爆之后，这个池对象再被普通机炮复用时仍然是 true
     → 普通弹药也显示「命中 +爆炸」（飞机那边看着修好了，换个模式又冒出来就是这个）。 */
  b.explosive = false;
  b.muzzle = speed;                           // 纯枪口初速（报文 s 用，接收端靠它重建）
  b.iv.set(0, 0, 0);                          // 发射瞬间的载具速度快照（报文 iv / 调试用，不参与逐帧积分）
  if (carrier) {
    b.iv.copy(carrier);
    if (b.iv.lengthSq() > BULLET_INHERIT_MAX * BULLET_INHERIT_MAX) b.iv.setLength(BULLET_INHERIT_MAX);
  }
  b.pos.copy(origin); b.prev.copy(origin);
  b.vel.copy(dir).multiplyScalar(speed).add(b.iv);   // ★ 唯一的速度矢量：枪口 + 载具
  /* v3.32.4：伤害基准 = **纯枪口初速**（不含载机）——
     载机速度只抬高命中瞬间的绝对速度，不加分母，于是"飞得越快、子弹越疼"。 */
  b.v0 = speed > 0 ? speed : b.vel.length();
  b.mesh.visible = true;
  b.mesh.material = (src === 'me') ? tracerMatMe : tracerMatFoe;
  b.mesh.position.copy(origin);
  b.mesh.quaternion.setFromUnitVectors(Z_AXIS, _bulletDir.copy(b.vel).normalize());
  return b;
}
const _bulletDir = new THREE.Vector3();

export const _gunPos = new THREE.Vector3();
export const _fireDir = new THREE.Vector3();
export const _noseV = new THREE.Vector3();       // 机头方向（弹道被模式改写时也要用它算载具速度）
export const _carrierV = new THREE.Vector3();    // 载具的**完整**世界速度矢量
/* 统一模型：只返回载具此刻的速度，不投影、不分解、不按载具类型分支。
   直升机由 flightHeli 算出 vel = 前进/后退 + 横移 + 升降；飞机与防空车沿运动方向 × speed。
   前进向下射、后退前射、侧飞爬升 —— 都是同一个矢量加法，交给 spawnBullet 处理。 */
const _rotVel = new THREE.Vector3();
/* 载具在枪口处的世界速度（v3.64 补齐刚体旋转分量 v_point = v + ω × r）：
   固定翼偏航角速度 fighter.yawVel（绕世界 +Y）使偏置在 r = 枪口 − 机身中心 处的炮口产生切向线速度。
   量级仅数 m/s（r≈3~5m × ω≤2.4 rad/s），不改变主要弹道手感，但使边转边打的出射方向符合刚体运动学。 */
function carrierVelocity(fighter, noseDir, muzzleWorld) {
  const base = (fighter.vel && fighter.vel.isVector3) ? fighter.vel : _rotVel.copy(noseDir).multiplyScalar(fighter.speed || 0);
  const out = _carrierV.copy(base);
  const w = Number(fighter.yawVel) || 0;
  if (muzzleWorld && w !== 0 && fighter.plane && fighter.plane.group) {
    const c = fighter.plane.group.position;
    const rx = muzzleWorld.x - c.x, rz = muzzleWorld.z - c.z;
    out.x += w * rz;         // (0, w, 0) × (rx, ry, rz) = (w·rz, 0, -w·rx)
    out.z -= w * rx;
  }
  return out;
}
/* ================= 左右交替侧序（v3.40 修正） =================
   侧序字段 gunSide / rocketSide 的含义统一为「**下一发**用哪一侧」：
     gunSide = false → guns[0] / gunMuzzles[0]（左管，x 为负）
     gunSide = true  → guns[1] / gunMuzzles[1]（右管，x 为正）
     rocketSide = 0  → rocketMuzzles[0]（左挂架）
   ★ v3.39 的写法是「先翻转 gunSide、再按翻转后的值取枪口」，于是复位成 false 之后
     第一枪取到的反而是 [1]（右管）—— 用户反馈的"每回合第一枪从右边出"就是这么来的。
     v3.40 改为「先取本发用哪一侧、再推进到下一侧」，复位 false = 第一枪固定左管。
   这两个是**载具的射击状态**，必须跟回合 / 重生一起复位。
   传进来的必须是"开火时那个对象"：
     飞机   = 玩家 me / AI pl.bot
     防空车 = makeAAGun 实体（玩家 meAAGun / AI ag.ent） */
export function resetMuzzleSide(e) {
  if (!e) return;
  e.gunSide = false;     // 下一发 = 左管
  e.rocketSide = 0;      // 下一发 = 左挂架
}

export function fireGun(fighter, src, opts) {
  // ★先取侧序，再推进：复位后的第一发取 [0]（左管），第二发才轮到 [1]（右管）
  const side = fighter.gunSide ? 1 : 0;
  fighter.gunSide = !fighter.gunSide;     // 推进：下一发换另一根枪管
  const off = fighter.plane.guns[side] || fighter.plane.guns[0];   // 单炮口载具（直升机吊舱）兜底
  // 关键：枪口/弱点坐标是相对 mesh（机翼随 roll 滚转），必须用 mesh.matrixWorld（含 roll），
  // 不能用 group.matrixWorld（group 只有 yaw/pitch，无 roll）——否则转弯时机身倾斜而子弹从水平位置射出
  fighter.plane.group.updateMatrixWorld(true);
  if (opts && opts.muzzle) _gunPos.copy(opts.muzzle);                       // 模式自定义炮口（直升机炮塔）
  else _gunPos.copy(off).applyMatrix4(fighter.plane.mesh.matrixWorld);
  forwardOf(fighter, _noseV);
  if (opts && opts.dir) _fireDir.copy(opts.dir).normalize();                // 模式自定义弹道方向
  else _fireDir.copy(_noseV);
  // 高爆子弹（v3.2 飞机 2 号武器，仅防空车模式）：伤害翻倍 + 溅射范围 ×1.2
  const he = !!(opts && opts.he);
  const dmg = he ? BASE_DMG * HE_DMG_MULT : undefined;
  // 溅射半径：本模式飞机若配高爆子弹（planeLoadout='he'）则带溅射（高爆时 ×倍率）
  const splR = (modeField('planeLoadout', 'rocket') === 'he') ? (he ? SPLASH_R * HE_SPLASH_MULT : SPLASH_R) : modeField('gunSplash', 0);
  const b = spawnBullet(_gunPos, _fireDir, BULLET_MUZZLE, src, dmg, splR,
    carrierVelocity(fighter, _noseV, _gunPos));
  /* v3.32.7：命中提示用 —— 只有高爆弹头才写「+爆炸」，普通机炮虽然也有对地溅射半径，
     但那是「近失/落地波及」用的，直接命中只是打穿蒙皮，不该显示成爆炸。
     v3.32.8：两个方向都要写（spawnBullet 已经清成 false），避免池复用留下上一发的值。 */
  b.explosive = !!he;
  effects.muzzle(_gunPos, (opts && opts.muzzleScale) || 1);
  /* v3.45：抛壳。高爆弹用同一颗弹壳、只是偏红（b.casing=1 也随报文发给远端）。
     载具速度一起传进去，弹壳才会被气流带出弧线。 */
  b.casing = he ? 1 : 0;
  effects.casing(_gunPos, _fireDir, he ? 'he' : 'mg', b.iv);
  /* v3.62：开火小幅视角抖动（只转镜头、不改弹道/瞄准；火箭与航空炸弹不走这里，不抖）
     v3.63：0.022 注入后 shakeAmp 只有 0.016（≈0.04°）根本看不见 → 提到 0.075（连发累积约 1°） */
  if (src === 'me') effects.shake(0.075);
  return { origin: _gunPos.clone(), dir: _fireDir.clone(), bullet: b, he };
}
// 机载火箭（v3.2 空战模式飞机 2 号武器）：机制/参数与防空车火箭完全相同，从机翼挂架发射
export function firePlaneRocket(fighter, src, ownerId, aimDir) {
  fighter.plane.group.updateMatrixWorld(true);
  // v3.17.1：翼下左右各 1 个发射巢，两发按 左→右 交替（旧版固定 [0] = 永远左翼）；旧实体无 rocketMuzzles 时兜底机炮口
  const muzzles = fighter.plane.rocketMuzzles || fighter.plane.guns;
  const side = (fighter.rocketSide | 0) % muzzles.length;
  fighter.rocketSide = (side + 1) % muzzles.length;
  _gunPos.copy(muzzles[side]).applyMatrix4(fighter.plane.mesh.matrixWorld);
  forwardOf(fighter, _noseV);                     // 机头 = 飞机速度方向（不受 aimDir 影响）
  forwardOf(fighter, _fireDir);
  if (aimDir) _fireDir.copy(aimDir).normalize();  // AI：弹道用"前置解"方向
  /* 载具速度：直升机取 fighter.vel（前进/后退 + 横移 + 升降），飞机取机头 × speed。
     弹在管内跟着机体走，出管后独立 —— 否则飞机 170 m/s 前进时，弹会"先往后掉"。 */
  const carrier = carrierVelocity(fighter, _noseV, _gunPos);
  effects.muzzle(_gunPos);
  _gunPos.addScaledVector(_fireDir, -ROCKET_TUBE_LEN);   // 从管内起步
  const r = spawnRocketFx(_gunPos, _fireDir, src, ownerId, carrier);
  if (!r) return null;
  return { origin: _gunPos.clone(), dir: _fireDir.clone(), rocket: r };
}

// 溅射伤害计算（距离衰减）：只算伤害返回给调用方，结算统一走 v3.0 的"开火者判定 → 房主校验"链路
// R = 本发子弹的溅射半径（普通机炮 SPLASH_R / 高爆 ×1.2）；baseDmg 用于伤害倍率换算（高爆 ×2）
export function splashDamageAt(ag, pos, R, baseDmg) {
  const dist = ag.aagun.group.position.distanceTo(pos);
  if (dist > R) return 0;
  const scale = (baseDmg || BASE_DMG) / BASE_DMG;
  return Math.max(1, Math.round(SPLASH_DMG * scale * (1 - dist / R)));
}

/* ================= 防空车火箭炮（v3.1 新武器，1/2 键切换） =================
   发射：从炮塔管口沿炮塔朝向出发；速度随动能衰减（RPG 风格，耗尽后坠海）
   近炸引信：每帧检测最近的敌方飞机，≤ ROCKET_PROX_R 起爆
   爆炸：主目标 ROCKET_DMG（飞机 HP 100 → 一击致命）；主目标的队友在 ROCKET_BLAST_R 内按距离衰减受伤
   联机：发射"只广播特效"（fireRocket → 房主重建 → rkt 广播）；命中由发射者判定后复用
         hitRep/hit 链路（房主按位置校验）——与机枪完全同一套 v3.0 判定架构 */
export const rockets = [];
// v3.10.5 火箭弹精细建模（机头朝 -Z，全长 ≈2.4m 与旧弹体一致）：
// 弹头锥 + 弹体 + 识别环带 + 4 片尾翼 + 尾喷口 + 尾焰
export const rocketBodyGeo = new THREE.CylinderGeometry(0.16, 0.17, 1.7, 10);
rocketBodyGeo.rotateX(Math.PI / 2);
export const rocketNoseGeo = new THREE.CylinderGeometry(0.02, 0.16, 0.62, 10);
rocketNoseGeo.rotateX(-Math.PI / 2);          // 锥尖朝 -Z
export const rocketNozzleGeo = new THREE.CylinderGeometry(0.145, 0.12, 0.22, 10);
rocketNozzleGeo.rotateX(Math.PI / 2);
export const rocketFinGeo = new THREE.BoxGeometry(0.035, 0.46, 0.4);
export const rocketBandGeo = new THREE.CylinderGeometry(0.172, 0.172, 0.14, 10);
rocketBandGeo.rotateX(Math.PI / 2);
export const rocketBodyMat = new THREE.MeshStandardMaterial({ color: 0xb8bfc4, metalness: 0.55, roughness: 0.42 });
export const rocketNoseMat = new THREE.MeshStandardMaterial({ color: 0x4a4f55, metalness: 0.6, roughness: 0.35 });
export const rocketBandMat = new THREE.MeshStandardMaterial({ color: 0xd8a33a, metalness: 0.4, roughness: 0.5 });
export const rocketFinMat = new THREE.MeshStandardMaterial({ color: 0x6b7278, metalness: 0.5, roughness: 0.45 });
export const flameGeo = new THREE.SphereGeometry(0.55, 6, 5);
export const rocketFlameMat = new THREE.MeshBasicMaterial({ color: 0xffa24a, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false });
export function makeRocketMesh() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(rocketBodyGeo, rocketBodyMat); body.position.z = 0.15; g.add(body);
  const nose = new THREE.Mesh(rocketNoseGeo, rocketNoseMat); nose.position.z = -1.0; g.add(nose);
  const band = new THREE.Mesh(rocketBandGeo, rocketBandMat); band.position.z = -0.35; g.add(band);
  const nozzle = new THREE.Mesh(rocketNozzleGeo, rocketNoseMat); nozzle.position.z = 1.06; g.add(nozzle);
  for (let i = 0; i < 4; i++) {                       // 尾翼 ×4（+X/-X/+Y/-Y）
    const fin = new THREE.Mesh(rocketFinGeo, rocketFinMat);
    const a = (i * Math.PI) / 2;
    fin.position.set(Math.sin(a) * 0.24, Math.cos(a) * 0.24, 0.92);
    fin.rotation.z = -a;
    g.add(fin);
  }
  const flame = new THREE.Mesh(flameGeo, rocketFlameMat);
  flame.position.z = 1.5;   // 尾部尾焰
  g.add(flame);
  g.userData.flame = flame;   // v3.17：助推段结束要把它关掉（燃料烧完 = 没有火焰）
  g.visible = false;
  scene.add(g);
  return g;
}
for (let i = 0; i < 20; i++) {   // 池：5v5 最多 10 辆车 × 1 发，留余量
  rockets.push({ active: false, mesh: makeRocketMesh(), pos: new THREE.Vector3(), prev: new THREE.Vector3(), vel: new THREE.Vector3(), axis: new THREE.Vector3(0, 0, -1), carrier: new THREE.Vector3(), life: 0, fid: 0, fFrom: null, src: 'me', owner: null, traveled: 0, frame: 0, burnT: 0, cruise: false });
}
export const _rkDir = new THREE.Vector3();
/* 模型弹头朝向：nose 在 z=-1.0、尾喷口在 z=+1.06、尾焰在 z=+1.5（见 makeRocketMesh）。
   所以把「-Z」映射到弹道方向才是正着飞 —— 用 +Z 映射会让弹头朝自己。 */
export const ROCKET_NOSE_AXIS = new THREE.Vector3(0, 0, -1);
const _rkZero = new THREE.Vector3();
// 创建一枚飞行中的火箭（本地发射 / 收到广播特效，共用）
/* carrier：发射瞬间载具的**完整**世界速度。弹丸在管内是跟着载具走的，
   出管后才独立 —— 所以绝对速度从 carrier 起步、推力在它之上累加。
   不传（旧调用/远端旧报文）就当静止发射。 */
export function spawnRocketFx(origin, dir, src, ownerId, carrier) {
  const r = rockets.find((x) => !x.active);
  if (!r) return null;
  r.active = true; r.src = src; r.life = ROCKET_LIFE; r.fid = 0; r.fFrom = null; r._whiz = 0; r.owner = ownerId || null; r.traveled = 0; r.frame = 0;
  // ★ 池化复用必须把「上一发」的个性字段清干净（v3.14.4）：
  //   炸弹用过的槽位若被火箭复用，isBomb/blastR/lethalR/grav 残留会让火箭变成"无近炸的炸弹"。
  r.isBomb = false; r.blastR = 0; r.lethalR = 0; r.grav = undefined; r.dragQ = undefined;
  r.releaseY = undefined;
  r.carrier.copy(carrier || _rkZero);
  r.fuelT = ROCKET_FUEL_T;      // v3.19：燃料总时长 = 点火段(IGNITE_T) + 巡航段
  r.burnT = 0;                  // 已燃烧时间（用来切「点火 → 巡航」两个子状态）
  r.cruise = false;             // 是否已进入巡航（进入瞬间把速度精确拉到 V_MAX）
  r.axis.copy(dir);             // 弹轴 / 发射方向（点火段推力沿它；速度为 0 时用它设初始朝向）
  if (r.mesh.userData.flame) r.mesh.userData.flame.visible = true;
  r.pos.copy(origin); r.prev.copy(origin);
  /* 离架初速 = 载具速度（弹在管内跟着载具走），相对弹轴的增量从 0 开始累加。
     这样飞机/直升机发射时火箭不会"先往后掉"，而是从管口直接向前窜。 */
  r.vel.copy(r.carrier).addScaledVector(dir, ROCKET_SPEED);   // 相对弹轴增量从 ROCKET_SPEED(=0) 起
  r.mesh.visible = true;
  r.mesh.position.copy(origin);
  // 弹头朝 -Z → 要把它映射到 dir（用 +Z 会让弹头朝自己）
  r.mesh.quaternion.setFromUnitVectors(ROCKET_NOSE_AXIS, dir);
  return r;
}
export function fireRocket(ag, src, ownerId, aimDir) {
  ag.aagun.group.updateMatrixWorld(true);
  /* v3.17.1：左右各 1 个发射巢，两发备弹按 左→右 交替出膛
     （旧版固定取 [0]，两发都从同一侧飞出来，看着别扭）。 */
  const muzzles = ag.aagun.rocketMuzzles || ag.aagun.gunMuzzles;
  const side = (ag.rocketSide | 0) % muzzles.length;
  ag.rocketSide = (side + 1) % muzzles.length;
  const mz = muzzles[side];
  _agMuzzle.copy(mz).applyMatrix4(ag.aagun.guns.matrixWorld);
  forwardOfTurret(ag, _agDir);
  if (aimDir) _agDir.copy(aimDir).normalize();   // AI：弹道用"前置解"方向（炮塔限速追不上，会导致长距离必脱靶）
  /* 车体速度（同机枪的统一模型）：整台车的速度就是弹丸在管内跟着走的速度。
     倒车发射会得到负的载具速度，弹会先被"带着后退"再被推力拉回来 —— 物理正确。 */
  _agCarrier.set(0, 0, 0);
  if (ag.speed && Math.abs(ag.speed) > 0.05) _agCarrier.copy(forwardOfBody(ag, _agBody).multiplyScalar(ag.speed));
  effects.muzzle(_agMuzzle);     // 枪口闪光打在管口
  // 发射点沿弹轴回缩到管内：前 ~0.07s 是"在管里点火滑出"，不是凭空出现在巢口
  _agMuzzle.addScaledVector(_agDir, -ROCKET_TUBE_LEN);
  const r = spawnRocketFx(_agMuzzle, _agDir, src, ownerId, _agCarrier);
  if (!r) return null;
  r.slot = side;                 // 联机：接收端也按同一挂架出膛（视觉一致）
  return { origin: _agMuzzle.clone(), dir: _agDir.clone(), rocket: r };
}
// 起爆结算：主目标一击致命 + 主目标队友按距离衰减（练习本地结算 / 房主权威 / 非房主上报）
// v3.3 全面友伤：爆炸点 ROCKET_BLAST_R 内的**所有存活单位**（飞机 + 防空车，敌我不分，
// 含发射者自己）都按距离衰减受伤；主目标（近炸直接命中的那架/那辆）固定满伤害（一击致命）。
// mainPl 为 null 即"打地板"：无主目标，只结算波及伤害（防空车火箭也能炸地面/炸队友/炸自己）。
export const lastRocketBlast = new THREE.Vector3();   // 最近一次火箭起爆点（调试/自动化测试用）
export function detonateRocket(r, mainPl, blastPos) {
  r.active = false; r.mesh.visible = false;
  const partName = r.isBomb ? '航空炸弹' : '火箭弹';
  const pos = blastPos || r.pos;
  lastRocketBlast.copy(pos);
  effects.explosion(pos, 2.4); audio.explosionAt(pos);   // v3.62：震屏由 explosion → shakeAt 按冲击波延迟
  /* v3.44：练习 3v3/5v5 有多台 AI，火箭的归属从 r.owner 取（旧版一律记成 'bot'，
     播报里就分不清是哪架敌机打的）。 */
  const killer = (r.src === 'bot') ? (r.owner || 'bot') : (r.src === 'me' ? myPeerId : (r.fFrom || null));
  const victims = [];
  const seen = {};
  // 本发爆炸参数：航空炸弹可自定义半径与致死区（r.blastR / r.lethalR）
  const BR = r.blastR || ROCKET_BLAST_R;
  const LR = r.lethalR || 0;
  const dmgAt = (d) => ((LR > 0 && d <= LR) ? 999 : Math.max(2, Math.round(ROCKET_DMG * (1 - d / BR))));
  if (mainPl && mainPl.alive) {
    // 主目标可能是防空车（近炸引信敌我不分）：按实体形态判别，否则练习结算会去 planes 找
    // 防空车 → undefined → 一击致死的 999 伤害静默丢失（v3.10.4 修复：炸弹/火箭炸不死防空车）
    const mainIsAg = !!mainPl.aagun;
    victims.push({ id: mainPl.id, dmg: LR > 0 ? 999 : ROCKET_DMG, isAAGun: mainIsAg, self: false });
    seen[mainPl.id] = 1;
  }
  // 波及：所有飞机（含队友、含发射者自己）
  for (const id in planes) {
    if (seen[id]) continue;
    const o = planes[id];
    if (!o.alive) continue;
    const d = pos.distanceTo(o.plane.group.position);
    if (d >= BR) continue;
    victims.push({ id, dmg: dmgAt(d), isAAGun: false, self: false });
    seen[id] = 1;
  }
  // 波及：所有防空车（含队友、含发射者自己）
  for (const id in aaguns) {
    if (seen[id]) continue;
    const o = aaguns[id];
    if (!o.alive) continue;
    const d = pos.distanceTo(o.aagun.group.position);
    if (d >= BR) continue;
    victims.push({ id, dmg: dmgAt(d), isAAGun: true, self: false });
    seen[id] = 1;
  }
  // 发射者自身（自己在 planes/aaguns 字典之外，单独判定"自伤"）
  // v3.14.6：弹药只有归属者会起爆（不再能被子弹打爆、也不会被爆炸连锁），
  //   所以这里永远不会重复结算 —— 一条弹在这一台机器上只走一次。
  //   发射者自己也在爆炸半径里时照常吃伤害（自炸「X 误伤 X」）。
  const selfAlive = meIsAAGun ? !!(meAAGun && meAAGun.alive) : !!(me && me.alive);
  const selfPos = meIsAAGun ? (myAAGun ? myAAGun.group.position : null) : (myPlane ? myPlane.group.position : null);
  if (selfAlive && selfPos && pos.distanceTo(selfPos) < BR) {
    victims.push({ id: myPeerId, dmg: dmgAt(pos.distanceTo(selfPos)), isAAGun: meIsAAGun, self: true });
  }
  /* v3.51：**练习模式与联机一致 —— 爆炸照样伤队友**。
     （v3.48 曾在这里按队伍过滤 victims，等于练习模式火箭/炸弹对队友无效；用户明确要求
      "所有能造成伤害的东西既能打对方也能打队友"，所以过滤已删除。自伤一直保留。） */
  // 友伤提示（v3.5.1）：我发射的火箭波及到队友 → 屏幕中下方弹「误伤队友」（自伤不算）
  if (r.src === 'me' && victims.some((v) => !v.self && teamOf(v.id) === myTeam)) showFriendlyFire();
  for (const v of victims) {
    if (mode === 'practice') {
      // 练习模式：本地即权威
      if (v.self) {
        setLastDmgFrom(killer);
        if (meIsAAGun) applyMeAAGunDamage(v.dmg); else applyMeDamage(v.dmg);
        setLastDmgFrom(null);
      } else {
        const o = v.isAAGun ? aaguns[v.id] : planes[v.id];
        if (!o) continue;
        setLastDmgFrom(killer);
        o.hp -= v.dmg;   // v3.54.4：不再有友军伤害系数（见 allyDmgK 的删除说明）
        if (o.hp <= 0) peerDie(v.id);
        setLastDmgFrom(null);
      }
    } else if (iAmHost) {
      // 房主权威结算（target 可为房主自己，hostSettleHit 内部已处理自伤分支）
      hostSettleHit(killer, v.id, partName, true, v.dmg, [pos.x, pos.y, pos.z], r.fid);
    } else if (r.fid) {
      netSendEventTo(hostPeerId, { t: 'hitRep', fid: r.fid, id: v.id, part: partName, splash: 1, dmg: v.dmg, p: [pos.x, pos.y, pos.z] });
    }
  }
  /* v3.14.6：**删掉连锁引爆**。爆炸不再点着范围内的其他火箭/炸弹 ——
     连同 v3.14.5 删掉的空中拦截，弹药现在只有"归属者自己的引信/撞地/超时"一个起爆来源，
     不会再出现"非归属者去引爆别人的弹"导致的重复结算。 */
  return victims;
}

/* 切换武器的提示色：用 HUD 的浅蓝（不再是暖橙），与整体界面统一 */
const SW_COLOR = '#cfe8ff';

// 武器切换（键盘 1/2）+ HUD 显示
export function switchAAGunWeapon(w) {
  if (!meIsAAGun || !meAAGun || !meAAGun.alive) return;
  if (w === 'rocket' && rocketAmmo <= 0) { showPart('火箭弹已用尽'); return; }
  if (aagunWeapon === w) return;
  /* v3.62：坦克换弹中也能按 1/2 切弹种 —— 正在装的这一夹按开火时锁定的 tankReloadKind 装完，
     切到的弹种排到下一个弹夹（tankNext 等装完后再同步成 aagunWeapon）。 */
  const _tankReloading = !!(meAAGun.tankLoaded && meAAGun.tankReload > 0);
  setAagunWeapon(w);
  updateWeaponHud();
  /* 文案交给模式：防空车是"高射机枪/火箭炮（剩 N 发）"，
     坦克是"穿甲弹/燃烧弹（备弹无限）"——旧版写死，坦克模式会弹出"切换：火箭炮（剩 2 发）"。 */
  const _wt = modeField('weaponSwitchText', null);
  if (_tankReloading) showPart('切换：主炮-' + (w === 'rocket' ? '燃烧弹' : '穿甲弹') + '（下一夹装填）', SW_COLOR);
  else if (_wt) showPart(_wt(w), SW_COLOR);
  else showPart(w === 'rocket' ? '切换：火箭炮' : '切换：高射机枪', SW_COLOR);
}
/* 飞机武器显示名（v3.32.3）：模式可以覆盖 —— 防空车突袭的两门机炮有型号文案
   （机炮-普通子弹 / 机炮-高爆子弹）。图标由调用方按武器类型补，这里只给名字。
   v3.32.6 起对外导出：瞄准镜读数（plane.js 的机炮镜）也要用同一套名字。 */
export function planeWeaponLabel(w) {
  const fn = modeField('planeWeaponName', null);
  if (fn) { const s = fn(w); if (s) return s; }
  if (w === 'he') return '高爆子弹';
  if (w === 'rocket') return '火箭炮';
  if (w === 'bomb') return '航空炸弹';
  if (w === 'shot') return '双管霰弹';
  return '机炮';
}
// 统一武器选择入口（键盘 1/2）：n = 1 主武器 / 2 副武器
export function selectWeapon(n) {
  if (meIsAAGun) { switchAAGunWeapon(n === 2 ? 'rocket' : 'mg'); return; }
  if (!me || !me.alive || STATE.roundOver) return;
  if (n === 1) {
    if (planeWeapon !== 'gun') {
      /* v3.48：**火箭 / 炸弹是另一根发射管**，机炮就算正在装填也能随时切回来。
         旧版一律走 playerMagSelect('gun')，而它在"机炮装填中"时返回 false ——
         于是"打空了机炮 → 切成火箭 → 想切回机炮"会被判成"装填中无法切换"，卡在火箭上。
         同枪管换弹种（aavs 普通↔高爆、heli2 霰弹）仍然要等装填完，那条规则不动。 */
      const _onMag = (planeWeapon === 'he' || planeWeapon === 'shot');   // 这两把在弹夹体系里
      /* 只有同枪管（aavs 普通↔高爆）换弹中切换才排到下一夹；heli2 霰弹↔机炮是两根枪管，立即换仓 */
      const _reloading = _onMag && planeWeapon === 'he' && magReload > 0;
      if (_onMag && !playerMagSelect('gun')) {
        showPart('装填中 · 无法切换弹种', '#ffd27a');
        return;
      }
      setPlaneWeapon('gun');
      updateWeaponHud();
      /* v3.35：同枪管（aavs 普通↔高爆）只换"下一夹装什么"，弹夹里现存的高爆还得打完；
         v3.62：换弹中切换 → 本夹按已锁定的 loadKind 装完，新弹种排到下一夹。 */
      const _hint = _reloading ? '（下一夹装填）'
        : ((modeField('planeLoadout', 'rocket') === 'he' && magLoaded === 'he') ? '（打空后装填）' : '');
      showPart('切换：' + planeWeaponLabel('gun') + _hint, SW_COLOR);
    }
    return;
  }
  // 2 号武器由「游戏内」模式模块指定：'rocket' → 机载火箭炮；'he' → 高爆子弹；'bomb' → 航空炸弹；'shot' → 双管霰弹
  if (modeField('planeLoadout', 'rocket') === 'shot') {
    if (planeWeapon === 'shot') return;
    if (!playerMagSelect('shot')) { showPart('装填中 · 无法切换弹种', '#ffd27a'); return; }
    setPlaneWeapon('shot');
    showPart('切换：双管霰弹', SW_COLOR);
    updateWeaponHud();
    return;
  }
  if (modeField('planeLoadout', 'rocket') === 'bomb') {
    if (planeWeapon === 'bomb') return;
    const _bn = me.bombs ? (me.bombs.left ? 1 : 0) + (me.bombs.right ? 1 : 0) : 0;
    if (_bn <= 0) { showPart('航空炸弹已投完'); return; }
    setPlaneWeapon('bomb');
    showPart('切换：航空炸弹', SW_COLOR);
    updateWeaponHud();
    return;
  }
  if (modeField('planeLoadout', 'rocket') === 'he') {
    // v3.32.3：高爆子弹是弹夹武器（30 发 + 备弹 ∞），打空只会换弹，不会"用尽"
    if (planeWeapon === 'he') return;
    /* v3.62：换弹中也能切高爆 —— 本夹按锁定的 loadKind 装完，高爆排到下一夹（规则在 magazine.js）。 */
    const _reloading = magReload > 0;
    if (!playerMagSelect('he')) {
      showPart('装填中 · 无法切换弹种', '#ffd27a');
      return;
    }
    setPlaneWeapon('he');
    /* v3.35：当前弹夹不是高爆 → 这一夹打完才装高爆；提示里说清楚，否则玩家会以为子弹没换。 */
    const _hint = _reloading ? '（下一夹装填）' : (magLoaded === 'he' ? '' : '（打空后装填）');
    showPart('切换：' + planeWeaponLabel('he') + _hint, SW_COLOR);
  } else {
    if (rocketAmmo <= 0) { showPart('火箭弹已用尽'); return; }
    if (planeWeapon === 'rocket') return;
    setPlaneWeapon('rocket');
    showPart('切换：' + planeWeaponLabel('rocket'), SW_COLOR);
  }
  updateWeaponHud();
}
export let weaponHudEl = null;
export function updateWeaponHud() {
  if (!weaponHudEl) {
    weaponHudEl = document.createElement('div');
    weaponHudEl.id = 'weaponHud';
    weaponHudEl.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:60;'
      + 'font:600 13px/1.5 "Noto Sans SC","PingFang SC",sans-serif;color:#dff1ff;'
      + 'background:rgba(10,25,45,.55);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);'
      + 'border:1px solid rgba(140,200,255,.35);border-radius:999px;padding:6px 16px;display:none;pointer-events:none;white-space:nowrap';
    document.body.appendChild(weaponHudEl);
  }
  if (!STATE.started || STATE.roundOver) {
    weaponHudEl.style.display = 'none';
    return;
  }
  weaponHudEl.style.display = 'block';
  let txt;
  if (meIsAAGun) {
    /* v3.35：坦克炮膛里可能还装着"上一发"的弹种 —— 武器条显示实际装着的（tankLoaded），
       而不是玩家刚按 1/2 选的下一发。 */
    const _lw = (meAAGun && meAAGun.tankLoaded) ? meAAGun.tankLoaded : aagunWeapon;
    txt = (modeField('hud', null) && modeField('hud')({ weapon: _lw }))
      || (_lw === 'rocket' ? '🚀 火箭炮' : '🔫 高射机枪');
    if (meAAGun && meAAGun.tankLoaded) {
      const _sel = aagunWeapon === 'rocket' ? 'rocket' : 'mg';
      /* v3.62：换弹中切弹种 → 新弹种排到下一夹（本夹仍装已锁定的弹种） */
      if (_sel !== _lw) txt += (meAAGun.tankReload > 0 ? '　下一夹：' : '　下一发：') + (_sel === 'rocket' ? '燃烧弹' : '穿甲弹');
    }
  }
  else if (modeField('hud', null)) txt = modeField('hud')({ weapon: planeWeapon }) || '';   // 模式自定义武器文案（直升机）
  else if (modeField('planeLoadout', 'rocket') === 'he') {
    /* v3.35：显示弹夹里实际装的弹种；玩家选的下一夹与它不同时，补一句"下一夹"。 */
    const _lw = magLoaded === 'he' ? 'he' : 'gun';
    txt = (_lw === 'he' ? '💥 ' : '🔫 ') + planeWeaponLabel(_lw);
    if (planeWeapon !== _lw) txt += '　下一夹：' + planeWeaponLabel(planeWeapon);
  }
  else txt = planeWeapon === 'rocket' ? '🚀 ' + planeWeaponLabel('rocket') : '🔫 ' + planeWeaponLabel('gun');
  weaponHudEl.textContent = txt + '　[1 / 2 切换]';
  /* 观察窗这类"自带 HUD"的视角：切武器会调用本函数把 display 改回 block，
     造成底下多出一条武器条（一帧闪）。模式说隐藏就隐藏。 */
  const _hw = modeField('hideWeaponHud', null);
  if (typeof _hw === 'function' ? _hw() : !!_hw) weaponHudEl.style.display = 'none';
  /* v3.32.7：安卓版下线，触屏按钮（武器/油门/开镜）随 #touchUI 一起移除 —— 操作统一为键鼠。 */
}

// 防空车高射机枪（低伤害高射速 + 散布）
/* v3.54.2：散布锥角（每个轴的抖动幅度，弧度）。0.016 → 0.011 ≈ 收紧 30%。 */
const AAGUN_SPREAD = 0.011;
export const _agMuzzle = new THREE.Vector3();
export const _agDir = new THREE.Vector3();
export const _agPos = new THREE.Vector3();
export const _agBody = new THREE.Vector3();       // 车体朝向（移动方向）
export const _agCarrier = new THREE.Vector3();    // 车体速度里垂直于炮口方向的分量
export const _botAim = new THREE.Vector3();   // v3.2：防空车 AI 火箭瞄准用
export function fireGunAAGun(ag, src) {
  /* v3.40：与 fireGun 同规则 —— 先取本发用哪一侧、再推进。
     gunMuzzles[0] = 左管（x=-0.3），复位后的第一发固定左管。 */
  const side = ag.gunSide ? 1 : 0;
  ag.gunSide = !ag.gunSide;
  ag.aagun.group.updateMatrixWorld(true);
  const mz = ag.aagun.gunMuzzles[side] || ag.aagun.gunMuzzles[0];
  _agMuzzle.copy(mz).applyMatrix4(ag.aagun.guns.matrixWorld);
  forwardOfTurret(ag, _agDir);
  /* 机枪散布（v3.54.2）：±0.008 rad → ±0.0055 rad。
     用户反馈"防空车散布太大"—— 0.016 的抖动在 500m 处就是左右各 ±4m，
     横穿目标时几乎全靠运气；收紧 30% 后仍不是激光（20mm 连发本来就该有锥形散布）。 */
  _agDir.x += (Math.random() - 0.5) * AAGUN_SPREAD;
  _agDir.y += (Math.random() - 0.5) * AAGUN_SPREAD;
  _agDir.z += (Math.random() - 0.5) * AAGUN_SPREAD;
  _agDir.normalize();
  /* 车体速度（v3.18 统一模型）：不再投影、不再减掉沿炮口方向的分量。
     整台车的速度原样进入 v(0)，边跑边侧射、边倒车边开火、爬坡时升降，全部由同一条公式给出。 */
  _agCarrier.set(0, 0, 0);
  if (ag.speed && Math.abs(ag.speed) > 0.05) {
    forwardOfBody(ag, _agBody).multiplyScalar(ag.speed);
    _agCarrier.copy(_agBody);
  }
  // 高射机枪与机炮同属「子弹」：v3.14 一起提到枪口初速 880（原先 520）
  const b = spawnBullet(_agMuzzle, _agDir, BULLET_MUZZLE, src, AAGUN_DMG, 0, _agCarrier);
  effects.muzzle(_agMuzzle);
  /* v3.45：防空车与飞机共用同一种机枪弹壳 */
  if (b) effects.casing(_agMuzzle, _agDir, 'mg', _agCarrier);
  if (src === 'me') effects.shake(0.075);   // v3.62 开火抖动 / v3.63 加大到可感知（不影响弹道）
  return { origin: _agMuzzle.clone(), dir: _agDir.clone(), bullet: b };
}

/* ================= 命中判定 ================= */
export const _seg = new THREE.Vector3(), _toC = new THREE.Vector3(), _cp = new THREE.Vector3();
export function segSphere(p0, p1, c, r) {
  _seg.copy(p1).sub(p0); const l2 = _seg.lengthSq(); let t = 0;
  if (l2 > 0) t = THREE.MathUtils.clamp(_toC.copy(c).sub(p0).dot(_seg) / l2, 0, 1);
  _cp.copy(p0).addScaledVector(_seg, t);
  return _cp.distanceToSquared(c) <= r * r;
}
export function updateWeakWorld(plane) {
  plane.group.updateMatrixWorld(true);
  // 弱点坐标相对 mesh（含 roll 滚转），与枪口同理
  for (const wp of plane.weakPoints) wp._w.copy(wp.offset).applyMatrix4(plane.mesh.matrixWorld);
}
/* 线段 vs 球：返回参数 t（0~1），无命中 -1（与坦克模式同一套公式） */
function segSphereT(p0, p1, cx, cy, cz, r) {
  const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
  const fx = p0.x - cx, fy = p0.y - cy, fz = p0.z - cz;
  const a = dx * dx + dy * dy + dz * dz;
  if (a < 1e-9) return fx * fx + fy * fy + fz * fz <= r * r ? 0 : -1;
  const b = 2 * (fx * dx + fy * dy + fz * dz);
  const c = fx * fx + fy * fy + fz * fz - r * r;
  let disc = b * b - 4 * a * c;
  if (disc < 0) return -1;
  disc = Math.sqrt(disc);
  const t1 = (-b - disc) / (2 * a), t2 = (-b + disc) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return t1;
  if (t2 >= 0 && t2 <= 1) return t2;
  return -1;
}
/* 部位判定取"弹道上最先命中"的球（v3.26）：
   旧版按数组顺序返回第一个相交的球 —— 会穿过前面的部位、判到后面的要害上。 */
function nearestWeak(p0, p1, wps) {
  let best = null, bt = Infinity;
  let fb = null, ft = Infinity;
  for (const wp of wps) {
    const t = segSphereT(p0, p1, wp._w.x, wp._w.y, wp._w.z, wp.r);
    if (t < 0) continue;
    /* fallback（机身 / 车体）是"整个外壳"：不参与"最近命中"竞争，
       否则它会包住驾驶舱、弹药箱这类要害球，让要害永远判不到。 */
    if (wp.fallback) { if (t < ft) { ft = t; fb = wp; } continue; }
    if (t < bt) { bt = t; best = wp; }
  }
  return best || fb;
}
export function checkBulletHit(b, plane) {
  updateWeakWorld(plane);
  return nearestWeak(b.prev, b.pos, plane.weakPoints);
}
export function checkAAGunHit(b, ag) {
  updateWeakAAGun(ag);
  return nearestWeak(b.prev, b.pos, ag.aagun.weakPoints);
}

/* ================= 地图碰撞 ================= */
const _tmpA = new THREE.Vector3();   // 本地临时向量（原 main.js 的 tmpA 拆分后自带）
export function collideTerrain(plane) {
  if (!world) return null;
  const p = plane.group.position;
  for (const c of world.colliders) {
    if (c.s === 0) {
      _tmpA.set(p.x - c.v.x, p.y - c.v.y, p.z - c.v.z);
      if (_tmpA.lengthSq() <= (c.r + FUSE_R) * (c.r + FUSE_R)) {
        _tmpA.normalize();
        return { normal: _tmpA.clone(), pos: c.v.clone().addScaledVector(_tmpA, c.r + FUSE_R) };
      }
    } else if (c.s === 1) {
      if (p.y - FUSE_R < c.h && Math.abs(p.x - c.x) - c.hx < FUSE_R && Math.abs(p.z - c.z) - c.hz < FUSE_R) {
        const dx = p.x - c.x, dz = p.z - c.z;
        let nx = 0, nz = 0;
        if (Math.abs(dx) * c.hz >= Math.abs(dz) * c.hx) nx = Math.sign(dx); else nz = Math.sign(dz);
        _tmpA.set(nx, 0, nz).normalize();
        const ox = (nx !== 0 ? c.hx + FUSE_R : 0), oz = (nz !== 0 ? c.hz + FUSE_R : 0);
        return { normal: _tmpA.clone(), pos: new THREE.Vector3(c.x + nx * ox, Math.min(p.y, c.h), c.z + nz * oz) };
      }
    } else if (c.s === 2) {
      /* 带上下界的盒体（海上平台）：可从甲板下方穿行，撞到就死。
         法线取穿透最浅的那个面（贴甲板上方 → 向上；从侧面撞 → 水平）。 */
      const ex = Math.abs(p.x - c.x) - c.hx;
      const ez = Math.abs(p.z - c.z) - c.hz;
      const eyDown = c.y0 - p.y;      // 在甲板下方时的穿透
      const eyUp = p.y - c.y1;        // 在甲板上方时的穿透
      if (ex < FUSE_R && ez < FUSE_R && eyUp < FUSE_R && eyDown < FUSE_R) {
        const best = Math.max(ex, ez, eyUp, eyDown);
        if (best === eyUp) return { normal: new THREE.Vector3(0, 1, 0), pos: new THREE.Vector3(p.x, c.y1 + FUSE_R, p.z) };
        if (best === eyDown) return { normal: new THREE.Vector3(0, -1, 0), pos: new THREE.Vector3(p.x, c.y0 - FUSE_R, p.z) };
        const nx = ex >= ez ? Math.sign(p.x - c.x) : 0;
        const nz = nx === 0 ? Math.sign(p.z - c.z) : 0;
        return { normal: new THREE.Vector3(nx, 0, nz), pos: new THREE.Vector3(c.x + nx * (c.hx + FUSE_R), p.y, c.z + nz * (c.hz + FUSE_R)) };
      }
    }
  }
  return null;
}

/* ================= 队伍 / 回合 ================= */
// 子弹撞楼/撞山检测（点是否在任一碰撞体内；楼房=AABB，山/物体=球）
export function hitWorldAt(p) {
  if (!world) return false;
  for (const c of world.colliders) {
    if (c.s === 1) {
      if (p.y < c.h && Math.abs(p.x - c.x) < c.hx && Math.abs(p.z - c.z) < c.hz) return true;
    } else if (c.s === 2) {
      /* s=2：带上下界的盒体（v3.20，海上平台甲板/塔架）——
         s=1 的楼体是"从地心长到 c.h"，平台甲板却是悬在空中的板，必须能下穿。 */
      if (p.y > c.y0 && p.y < c.y1 && Math.abs(p.x - c.x) < c.hx && Math.abs(p.z - c.z) < c.hz) return true;
    } else {
      const dx = p.x - c.v.x, dy = p.y - c.v.y, dz = p.z - c.v.z;
      if (dx * dx + dy * dy + dz * dz < c.r2) return true;
    }
  }
  return false;
}

/* ================= 线段 vs 世界碰撞体（v3.5.1） =================
   用途：火箭这类高速物体一帧可飞 ~4.3m（260 m/s @60fps），逐帧点检测会直接"穿过"楼宇与山体，
   表现为"火箭穿楼而过、不爆炸"。这里对「上一帧位置 → 这一帧位置」的线段做精确相交测试：
   · 楼房等 AABB（c.s === 1）：y 从 -∞ 到 c.h（底面无限深，与 hitWorldAt 一致）
   · 山体/障碍球（c.s === 0）：中心 c.v、半径平方 c.r2
   起点已在体内时视为 t=0 命中（贴着几何体发射时立刻起爆，不会漏判）。
   返回 { t, pos }（pos 为命中点）；无命中返回 null。 */
export function rayHitWorld(p0, p1) {
  if (!world) return null;
  const dx = p1.x - p0.x, dy = p1.y - p0.y, dz = p1.z - p0.z;
  const span = dx * dx + dy * dy + dz * dz;
  let bestT = 1, hit = false;
  for (const c of world.colliders) {
    if (c.s === 1 || c.s === 2) {
      // —— AABB：逐轴收缩参数区间 [tmin, tmax] ——
      // s=1（楼）：y 从 -1e6 到 c.h；s=2（平台甲板/塔架）：y 在 [y0, y1] 之间
      const yLo = c.s === 2 ? c.y0 : -1e6;
      const yHi = c.s === 2 ? c.y1 : c.h;
      let tmin = 0, tmax = 1, ok = true;
      if (Math.abs(dx) < 1e-9) { if (p0.x < c.x - c.hx || p0.x > c.x + c.hx) ok = false; }
      else {
        let a = (c.x - c.hx - p0.x) / dx, b = (c.x + c.hx - p0.x) / dx;
        if (a > b) { const t = a; a = b; b = t; }
        if (a > tmin) tmin = a;
        if (b < tmax) tmax = b;
        if (tmin > tmax) ok = false;
      }
      if (ok) {
        if (Math.abs(dz) < 1e-9) { if (p0.z < c.z - c.hz || p0.z > c.z + c.hz) ok = false; }
        else {
          let a = (c.z - c.hz - p0.z) / dz, b = (c.z + c.hz - p0.z) / dz;
          if (a > b) { const t = a; a = b; b = t; }
          if (a > tmin) tmin = a;
          if (b < tmax) tmax = b;
          if (tmin > tmax) ok = false;
        }
      }
      if (ok) {   // y 轴：s=1 下界取 -1e6（地表以下）/ 上界 c.h；s=2 取 [y0, y1]
        if (Math.abs(dy) < 1e-9) { if (p0.y > yHi || p0.y < yLo) ok = false; }
        else {
          let a = (yLo - p0.y) / dy, b = (yHi - p0.y) / dy;
          if (a > b) { const t = a; a = b; b = t; }
          if (a > tmin) tmin = a;
          if (b < tmax) tmax = b;
          if (tmin > tmax) ok = false;
        }
      }
      if (ok && tmin < bestT) { bestT = tmin; hit = true; }
    } else {
      // —— 球：解 |p0 + t·d − c|² = r² ——
      const ox = p0.x - c.v.x, oy = p0.y - c.v.y, oz = p0.z - c.v.z;
      const cc = ox * ox + oy * oy + oz * oz - c.r2;
      if (cc <= 0) { if (0 < bestT) { bestT = 0; hit = true; } continue; }   // 起点已在球内
      if (span < 1e-12) continue;
      const bq = 2 * (ox * dx + oy * dy + oz * dz);
      const disc = bq * bq - 4 * span * cc;
      if (disc < 0) continue;                       // 无交点
      const t = (-bq - Math.sqrt(disc)) / (2 * span);   // 取最近的正根
      if (t < 0 || t > 1) continue;
      if (t < bestT) { bestT = t; hit = true; }
    }
  }
  if (!hit) return null;
  return { t: bestT, pos: new THREE.Vector3(p0.x + dx * bestT, p0.y + dy * bestT, p0.z + dz * bestT) };
}

export function teamAliveCount(team) {
  let n = 0;
  if (!isRefHost) {
    if (meIsAAGun) { if (meAAGun && meAAGun.alive && myTeam === team) n++; }
    else { if (me && me.alive && myTeam === team) n++; }
  }
  for (const id in planes) if (planes[id].team === team && planes[id].alive) n++;
  for (const id in aaguns) if (aaguns[id].team === team && aaguns[id].alive) n++;
  return n;
}
export function checkRoundEnd() {
  if (STATE.roundOver) return;
  // 死斗（v3.15）：没有回合概念 —— 少一个人只是等 3 秒重生，绝不能触发"全队阵亡"结算
  if (STATE.matchType === 'dm') return;
  // 联机模式下回合结算由房主权威：非房主只跟随房主的 rEnd / sync.over / round，
  // 绝不能本地自推进 —— 否则局号会跑到房主前面，之后房主的 round 推送因"局号不够大"被全部忽略，
  // 表现为：手机端飞机永久冻结（roundOver 卡死 + 实体不复位），但血量仍随 sync 更新。
  if (mode !== 'practice' && !iAmHost) return;
  const a0 = teamAliveCount(0), a1 = teamAliveCount(1);
  if (a0 === 0 && a1 === 0) { settleRound('draw'); return; }
  if (a0 === 0 && STATE.eliminatedTeam !== 0) { STATE.eliminatedTeam = 0; STATE.teamElimTimer = 0.8; }
  else if (a1 === 0 && STATE.eliminatedTeam !== 1) { STATE.eliminatedTeam = 1; STATE.teamElimTimer = 0.8; }
}
export function syncScoreFromWorld() {
  // 队伍比分 → 本地视角比分（双方用同一份 s0/s1，保证一致）
  STATE.myScore = (myTeam === 0 ? STATE.s0 : STATE.s1);
  STATE.foeScore = (myTeam === 0 ? STATE.s1 : STATE.s0);
  updateScore();
}
/* v3.57：死斗与歼灭统一终局流程 ——
   一旦整场分出胜负（歼灭某队先到 3 胜 / 死斗先到击杀目标或平局），都立刻走 matchOver：
     · 冻结战场 + 亮「最终胜利 / 惜败 / 平局」横幅 MATCH_END_HOLD_MS（3.2s）
     · 到点再弹结算面板（战绩表 / 下载 / 重赛）
   歼灭的非决胜回合仍然亮「回合胜利/失败」横幅 3s 后开下一回合（与终局区分开）。
   这样两种规则在游戏结束时的状态迁移、横幅、定格时长、结算时机完全一致。 */
let roundAdvanceTimer = null;
export function clearRoundAdvance() {
  if (roundAdvanceTimer) { clearTimeout(roundAdvanceTimer); roundAdvanceTimer = null; }
}
export function settleRound(winner) {
  if (STATE.roundOver) return;
  // 双保险：联机的"回合结算"只有房主有裁决权 —— 任一支被非房主执行
  // 都会让本端局号脱离房主的标尺（历史 bug：手机端局号超前 → 飞机永久冻结）。
  if (mode !== 'practice' && !iAmHost) { STATE.roundOver = true; setFiring(false); return; }
  STATE.roundOver = true; setFiring(false); STATE.teamElimTimer = 0;
  clearRoundAdvance();
  let winTeam = -1;
  if (winner === 0 || winner === 1) winTeam = winner;
  else if (winner === 'me') winTeam = myTeam;
  else if (winner === 'foe') winTeam = 1 - myTeam;
  if (winTeam === 0) STATE.s0++;
  else if (winTeam === 1) STATE.s1++;
  syncScoreFromWorld();
  const decided = STATE.s0 >= WIN_ROUNDS || STATE.s1 >= WIN_ROUNDS;
  if (decided) {
    /* 决胜回合：不再先亮回合横幅 —— 直接进入与死斗相同的终局定格 → 结算面板流程。
       rEnd 带 final:1，非房主据此跳过回合横幅（紧接着的 matchEnd 会亮最终横幅）。 */
    if (mode !== 'practice' && iAmHost) {
      netBroadcast({ t: 'rEnd', rn: STATE.roundNum, s0: STATE.s0, s1: STATE.s1, w: winTeam, final: 1 });
    }
    matchOver(winTeam === myTeam, false);
    return;
  }
  if (winner === 'me') { banner('回合胜利', '#7CFC98', 3); audio.roundWin(); }
  else if (winner === 'foe') { banner('回合失败', '#ff7a6b', 3); audio.roundLose(); }
  else { banner('双方同归于尽', '#ffe08a', 3); subBanner('平局 · 双方均不计分', 3); }
  // 房主小世界：房主权威推送回合结果（w=胜方队伍，-1 平局；非房主据此显示回合横幅/音效）
  if (mode !== 'practice' && iAmHost) netBroadcast({ t: 'rEnd', rn: STATE.roundNum, s0: STATE.s0, s1: STATE.s1, w: winTeam, final: 0 });
  // 3.2s 回合衔接：未分胜负 → 下一回合。非房主不执行本段，只跟随房主的 round 推送。
  roundAdvanceTimer = setTimeout(() => {
    roundAdvanceTimer = null;
    if (mode !== 'practice' && !iAmHost) return;
    if (STATE.matchEnded) return;
    nextRound();
  }, 3200);
}

// 本端扣血（v3.0）。调用方仅限：房主结算自己被打 / 练习模式 / 环境伤害（撞地出界，本地物理）。
// 联机下"被别人打中"不再走这里——血量由房主 'hit' 广播直接赋值（客户端不做任何本地预判扣血）
export function applyMeDamage(dmg) {
  if (meIsAAGun) { applyMeAAGunDamage(dmg); return; }
  if (!me.alive || STATE.roundOver) return;
  me.hp = Math.max(0, me.hp - dmg);
  audio.damageTaken(); dmgFlashEl.style.opacity = 0.9; effects.shake(0.4);
  if (me.hp <= 0) selfDestruct();
}
export function applyMeAAGunDamage(dmg) {
  if (!meAAGun.alive || STATE.roundOver) return;
  meAAGun.hp = Math.max(0, meAAGun.hp - dmg);
  audio.damageTaken(); dmgFlashEl.style.opacity = 0.9; effects.shake(0.4);
  if (meAAGun.hp <= 0) selfDestructAAGun();
}
export function selfDestruct() {
  if (!me.alive || STATE.roundOver) return;
  me.alive = false;
  setFiring(false);                      // 死亡瞬间松开扳机（否则死前按住左键，重生后一落地就在扫射）
  setAimYaw(0); setAimPitch(0);          // 死亡瞬间两准星归中（否则大准星会追着残留的小准星狂转）
  if (me.viewYaw !== undefined) {        // 直升机：视角归位到机头
    me.viewYaw = me.yaw; me.viewPitch = 0; me.mgYaw = 0; me.mgPitch = 0;
    if (me.plane && me.plane.mgPod) me.plane.mgPod.rotation.set(0, 0, 0);
  }
  deathPos.copy(myPlane.group.position);
  /* ★ 击杀归因必须在 deathBlast 之前取：爆炸结算内部会临时改写 lastDmgFrom，
     晚一步取就会把「被谁击落」变成「坠毁」（人头与播报双丢）。 */
  const _by = lastDmgFrom || null;
  const _killer = dmKillerId();   // 同上：也要在 deathBlast 之前取（它会改写 lastDmgFrom）
  /* v3.57：低空落水 = 不爆炸、整机入水下沉；正常击毁/撞地 = 爆炸 + 解体残骸 */
  const _waterEntry = isWaterEntryAt(deathPos);
  if (!_waterEntry) {
    effects.explosion(deathPos, 1.4); audio.explosionAt(deathPos);
    deathBlast([deathPos.x, deathPos.y, deathPos.z], myPeerId);   // v3.32：阵亡爆炸波及周围
  }
  onAircraftDeath(myPeerId, {
    model: myPlane, group: myPlane.group, pos: deathPos, quat: myPlane.group.quaternion,
    vel: aircraftVelocity(me, myPlane), waterEntry: _waterEntry,
  });
  // 练习模式：我被击落/坠毁也播报（无台账，纯本地）。lastDmgFrom === 我 = 自炸 → 播报「我 误伤 我」（sk 标记）
  if (mode === 'practice') {
    const sk = _by === myPeerId;
    /* v3.54.4：这里原来把 ff 硬编码成 false —— 于是"被自家 AI 打死"在播报里显示成「击败」，
       完全没有误伤标记（用户反馈，坦克模式尤其明显：被打爆的是自己队友打的）。 */
    const ff = !sk && isFriendlyFire(_by, myPeerId);
    if (_by && !sk && !ff) ledgerOf(_by).k++;   // 谁撞死/打死我的那台 AI 也要加人头（误伤不计）
    ledgerOf(myPeerId).d++;   // v3.46：练习模式也记阵亡（F 面板要显示）
    addKillFeed(sk ? myPeerId : _by, myPeerId, undefined, undefined, ff, sk);
    /* v3.54：练习死斗 —— 对手的击杀同样要计分（这条分支不走 recordAuthKill，得单独算） */
    practiceDmScore(_by, myPeerId, ff, sk);
  }
  else if (iAmHost) { recordAuthKill(_by, myPeerId); setLastDmgFrom(null); netBroadcast({ t: 'died', id: myPeerId }); }
  myPlane.group.visible = false;
  // 非房主本地死亡也必须上报：若本地 hp 因"未确认预判+环境伤害"混合提前归零而房主随后否决射击，
  // 权威 hp 永远 >0、sync 永不下发 al:false → 永久幽灵分歧（本地死亡/房主认为存活）。上报后房主权威对齐。
  if (mode !== 'practice' && !iAmHost && hostPeerId) netSendEventTo(hostPeerId, { t: 'died', id: myPeerId });
  /* 死斗：本端起击杀镜头 + 安排重生。
     v3.54：练习模式也走同一条路 —— 击杀镜头卡（spectate 的 killcam 分支）+ DM_RESPAWN_MS 后本地重生，
     与联机完全一致（用户要求"练习模式的死斗和联机一样"）。 */
  if (STATE.matchType === 'dm') { startKillcam(_killer); scheduleRespawn(myPeerId); }
  // 房主小世界：死亡由房主权威判定与结算；非房主端回合/比分等房主 sync/rEnd 推送
  if (mode === 'practice' || iAmHost) checkRoundEnd();
}

export function selfDestructAAGun() {
  if (!meAAGun.alive || STATE.roundOver) return;
  meAAGun.alive = false;
  setFiring(false);
  setAimYaw(0); setAimPitch(0);
  deathPos.copy(myAAGun.group.position); deathPos.y += 2;
  const _by = lastDmgFrom || null;   // 同 selfDestruct：先取归因，deathBlast 会改写 lastDmgFrom
  const _killer = dmKillerId();
  effects.explosion(deathPos, 1.6); audio.explosionAt(deathPos);
  deathBlast([deathPos.x, deathPos.y, deathPos.z], myPeerId);   // v3.32：阵亡爆炸波及周围
  onGroundDeath(myPeerId, {
    group: myAAGun.group, pos: myAAGun.group.position, isTank: !!modeField('groundBoth', false),
  });
  myAAGun.group.visible = false;
  if (mode === 'practice') {
    const sk = _by === myPeerId;
    /* v3.54.4：同上 —— 坦克 / 防空车被队友打爆时也要标「误伤」（原来硬编码 ff=false） */
    const ff = !sk && isFriendlyFire(_by, myPeerId);
    if (_by && !sk && !ff) ledgerOf(_by).k++;   // 同上（误伤不计人头）
    ledgerOf(myPeerId).d++;   // v3.46：同上
    addKillFeed(sk ? myPeerId : _by, myPeerId, undefined, undefined, ff, sk);
    practiceDmScore(_by, myPeerId, ff, sk);   // v3.54：练习死斗计分
  }   // 同上：自炸 → 「我 误伤 我」
  else if (iAmHost) { recordAuthKill(_by, myPeerId); setLastDmgFrom(null); netBroadcast({ t: 'died', id: myPeerId }); }
  if (mode !== 'practice' && !iAmHost && hostPeerId) netSendEventTo(hostPeerId, { t: 'died', id: myPeerId });
  if (STATE.matchType === 'dm') { startKillcam(_killer); scheduleRespawn(myPeerId); }   // v3.54：练习死斗同样
  // 同上：房主权威结算
  if (mode === 'practice' || iAmHost) checkRoundEnd();
}
// 房主端：非房主死亡判定（房主小世界权威），结算由房主统一推送
export function peerDie(id) {
  const pl = planes[id];
  if (pl && pl.alive && !STATE.roundOver) {
    pl.alive = false;
    const p = pl.plane.group.position;
    const by = lastDmgFrom || null;   // ★ 先取归因（deathBlast 会临时改写 lastDmgFrom）
    /* v3.57：低空落水不爆炸（整机入水下沉）；正常被击毁 = 爆炸 + 解体残骸 */
    const waterEntry = isWaterEntryAt(p, pl);
    if (!waterEntry) {
      effects.explosion(p, 1.4); audio.explosionAt(p);
      deathBlast([p.x, p.y, p.z], id);   // v3.32：阵亡爆炸波及周围
    }
    onAircraftDeath(id, {
      model: pl.plane, group: pl.plane.group, pos: p, quat: pl.plane.group.quaternion,
      vel: aircraftVelocity(pl, pl.plane), waterEntry, ent: pl,
    });
    pl.plane.group.visible = false;
    // 回合结束检查：房主权威 + 人机模式（practice 下 iAmHost=false，漏了会"击杀 bot 不判胜利"）
    if (iAmHost || mode === 'practice') {
      recordAuthKill(by, id); setLastDmgFrom(null); checkRoundEnd(); scheduleRespawn(id);
    }
    return;
  }
  const ag = aaguns[id];
  if (ag && ag.alive && !STATE.roundOver) {
    ag.alive = false;
    const p = ag.aagun.group.position;
    const by = lastDmgFrom || null;   // ★ 先取归因（deathBlast 会临时改写 lastDmgFrom）
    effects.explosion(p, 1.6); audio.explosionAt(p);
    deathBlast([p.x, p.y + 1.5, p.z], id);   // v3.32：阵亡爆炸波及周围
    onGroundDeath(id, {
      group: ag.aagun.group, pos: p, isTank: !!modeField('groundBoth', false),
    });
    ag.aagun.group.visible = false;
    if (iAmHost || mode === 'practice') { recordAuthKill(by, id); setLastDmgFrom(null); checkRoundEnd(); scheduleRespawn(id); }
  }
}
// 房主端：对非房主实体权威扣血（房主小世界结算）
export function applyPeerDamage(id, dmg) {
  const pl = planes[id];
  if (pl && pl.alive) { pl.hp = Math.max(0, pl.hp - dmg); if (pl.hp <= 0) peerDie(id); return; }
  const ag = aaguns[id];
  if (ag && ag.alive) { ag.hp = Math.max(0, ag.hp - dmg); if (ag.hp <= 0) peerDie(id); }
}

/* ================= 死斗：击杀镜头 + 重生（v3.15） =================
   权威划分：alive 状态仍由房主决定（peerDie 是唯一死亡出口），重生也由房主调度并广播；
   加入方只做两件事 —— 本地立刻起击杀镜头、等 respawn 报文后复原实体。
   为什么不让客户端自己复活：重生点要避开所有敌人，只有房主同时握有全场的权威位置。 */
const respawnTimers = new Map();     // 房主：id -> setTimeout
const practiceRespawnTimers = new Map();   // v3.54：练习模式死斗的本地重生定时器（id -> setTimeout）
const tmpRespawn = new THREE.Vector3();
/* v3.54：练习模式的死斗与联机同规则 —— dmActive 不再只认 mode==='net'。
   权威划分不同：联机由房主调度重生（scheduleRespawn 里的 iAmHost 判断），
   练习模式本地即权威（自己的车与全部 AI 都由本端复位，见 respawnPractice）。 */
function dmActive() { return STATE.matchType === 'dm' && !STATE.matchEnded; }
// 击杀者：优先本次致命命中报文里的射手；其次是 lastDmgFrom（房主/近距离路径）
function dmKillerId() {
  const hit = STATE.lastHit;
  if (hit && performance.now() - hit.t < 2600 && hit.by) return hit.by;
  return lastDmgFrom || '';
}
export function startKillcam(killer) {
  if (!dmActive()) return;
  if (killer === myPeerId) { showKillcam({ by: '', weapon: '误伤自己（爆炸 / 撞击）' }); return; }
  const hit = STATE.lastHit;
  const fresh = !!hit && performance.now() - hit.t < 2600 && (!killer || hit.by === killer);
  /* v3.32.2：死斗卡片只保留「谁 + 阵营」。武器名经常与真实弹种不符（坦克曾显示高射机枪），
     干脆不显示；只有撞击与环境死亡保留死因，否则玩家不知道是怎么死的。 */
  let weapon = '';
  if (!killer) weapon = '坠毁 / 出界';
  else if (fresh && hit.part === '撞击') weapon = '撞击';
  else if (fresh && hit.part === '残骸') weapon = '残骸';
  const team = killer ? teamOf(killer) : null;
  const label = modeField('sideLabel', null) || ((t) => (t === 1 ? '蓝队' : '红队'));
  showKillcam({
    by: killer || '',
    name: killer ? nameOfPlayer(killer) : '',
    teamLabel: (team === 0 || team === 1) ? label(team) : '',
    weapon,
    /* 动词（v3.54.3）：**统一「击毁」**（用户要求：被击杀时一律用「击毁」，
       不再按"飞机/地面"或"歼灭/死斗"分岔）。模式的 killVerb 保留给别的文案用，
       击杀卡本身只认这一个词。 */
    verb: '击毁',
    /* 没有击杀者时的标题用词（撞海/撞楼 → 坠毁；地面载具 → 阵亡） */
    crashWord: meIsAAGun ? '阵亡' : '坠毁',
  });
}
// 房主：阵亡后安排重生（同一人只排一次；比赛结束/离开对局则不再执行）
export function scheduleRespawn(id) {
  if (!dmActive() || !id) return;
  /* v3.54：练习模式没有房主（iAmHost 恒为 false），但本地就是权威 ——
     自己的坦克/飞机与每一台 AI 的位置都在本端，直接本地调度即可。 */
  if (mode === 'practice') { schedulePracticeRespawn(id); return; }
  if (!iAmHost) return;
  if (respawnTimers.has(id)) return;
  respawnTimers.set(id, setTimeout(() => {
    respawnTimers.delete(id);
    respawnHost(id);
  }, DM_RESPAWN_MS));
}
export function clearRespawnTimers() {
  for (const [, t] of respawnTimers) clearTimeout(t);
  respawnTimers.clear();
  for (const [, t] of practiceRespawnTimers) clearTimeout(t);
  practiceRespawnTimers.clear();
}
/* ===== 练习模式死斗：本地重生（v3.54）=====
   与联机的 respawnHost 一一对应，但：
     · 没有 roster（AI 的队伍/槽位直接从 planes/aaguns 上读）；
     · 自己的槽位用 mySlot，AI 用登记时记下的 slot —— 重生点仍按原槽位算，
       再交给 safeSpawnPos / safeAAGunSpawn 挑"离敌人最远"的那个候选（与联机同一套）。 */
function schedulePracticeRespawn(id) {
  if (mode !== 'practice' || !dmActive()) return;
  if (practiceRespawnTimers.has(id)) return;
  practiceRespawnTimers.set(id, setTimeout(() => {
    practiceRespawnTimers.delete(id);
    respawnPractice(id);
  }, DM_RESPAWN_MS));
}
function respawnPractice(id) {
  if (mode !== 'practice' || !dmActive()) return;
  const isMe = id === myPeerId;
  let team, slot, isAg;
  if (isMe) { team = myTeam; slot = mySlot; isAg = meIsAAGun; }
  else {
    const pl = planes[id], ag = aaguns[id];
    if (pl) { team = pl.team; slot = pl.slot || 0; isAg = false; }
    else if (ag) { team = ag.team; slot = ag.slot || 0; isAg = true; }
    else return;
  }
  const ts = Math.max(2, practiceSize) / 2;
  const aa = (world && world.aaSpawns) ? world.aaSpawns : null;
  let pos = isAg ? safeAAGunSpawn(team, slot, aa) : safeSpawnPos(team, slot, ts);
  /* 坦克残骸是实心碰撞盒 —— 重生在里面会卡住，必须让模式给一个空位（与联机 respawnHost 一致） */
  if (isAg) {
    const _spawnFn = modeField('groundRespawnPos', null);
    if (_spawnFn) { const q = _spawnFn(pos, team, slot); if (q) pos = q; }
  }
  applyRespawnLocal(id, pos.toArray(), team === 0 ? 0 : Math.PI);
}
// 房主：选中远离敌人的重生点 → 本地应用 → 广播给所有人（含本人）
function respawnHost(id) {
  if (!dmActive()) return;
  let team, slot, isAg;
  if (id === myPeerId) { team = myTeam; slot = mySlot; isAg = meIsAAGun; }
  else {
    const p = roster.find((x) => x.peerId === id);
    if (!p || p.team < 0) return;
    team = p.team; slot = p.slot || 0; isAg = !!aaguns[id];
  }
  const ts = Math.max(2, netSize) / 2;
  const aa = (world && world.aaSpawns) ? world.aaSpawns : null;
  let pos = isAg ? safeAAGunSpawn(team, slot, aa) : safeSpawnPos(team, slot, ts);
  /* v3.32.1：地面载具可以换一个没被残骸/活车占住的出生点。
     坦克残骸是实心碰撞盒，重生在残骸里会"穿模 + 开不动"，必须在房主选定坐标时避开。 */
  if (isAg) {
    const _spawnFn = modeField('groundRespawnPos', null);
    if (_spawnFn) { const q = _spawnFn(pos, team, slot); if (q) pos = q; }
  }
  const yaw = team === 0 ? 0 : Math.PI;
  applyRespawnLocal(id, pos.toArray(), yaw);
  netBroadcast({ t: 'respawn', id, p: pos.toArray(), y: yaw });
}
/* 把某个实体复原到出生状态（房主本地 / 加入方收到报文后都走这里）。
   注意：重生没有无敌时间（用户明确要求），所以这里只是把 hp 拉满、位置拉开、弹药补满。 */
export function applyRespawnLocal(id, posArr, yaw) {
  const p = tmpRespawn.fromArray(posArr || [0, 0, 0]);
  const now = performance.now();
  if (id === myPeerId) {
    STATE.respawnAt = now;   // sync 里在途的旧快照（al:false）要据此忽略，否则刚复活又被判死
    if (meIsAAGun) {
      if (!meAAGun || !myAAGun) return;
      meAAGun.hp = modeField('groundHp', AAGUN_HP); meAAGun.alive = true;
      meAAGun.turretYaw = yaw; meAAGun.turretPitch = modeField('groundPitchRest', 0.35);
      meAAGun.bodyYaw = yaw; meAAGun.speed = 0; meAAGun.targetSpeed = 0;
      resetMuzzleSide(meAAGun);   // v3.39：机炮左右枪管 + 火箭左右挂架一起归零（以前只复位了挂架，且下一条会覆盖）
      meAAGun.immobilized = null;   // 坦克死斗重生：履带/发动机恢复
      myAAGun.group.position.copy(p);
      myAAGun.group.visible = true;
      resetPartState(meAAGun);  // v3.31：履带/发动机/炮塔卡死随重生一起清掉
      applyAAGun(meAAGun);
      /* v3.54.2：**地面载具重生也要复位武器**。旧版这条分支只补血/位置/部位，
         于是"死的时候正在换弹、弹匣只剩半夹"会被原样带进新命（用户反馈）。
         与 nextRound 同一口径：满夹 + 取消换弹 + 清分仓 + 机炮/火箭口回到 1 号武器。 */
      setMagLoaded('mg'); clearMagSwap();
      setMagAmmo(modeField('magSize', 300)); setMagReload(0);
      setAagunWeapon('mg'); setRocketAmmo(ROCKETS_PER_AAGUN);
      const _rsp = modeField('respawnReset', null);
      if (_rsp) _rsp(myPeerId);   // v3.32.2：坦克身上的燃烧火随本命重生清掉
    } else {
      if (!me || !myPlane) return;
      me.hp = 100; me.alive = true;
      me.speed = me.targetSpeed = modeField('spawnSpeed', 95);
      me.pitch = 0; me.roll = 0; me.yawVel = 0; me.yaw = yaw;
      // 视角必须跟着重生朝向一起复位（否则上一命的视角会让机头绕大圈追赶）
      me.viewYaw = yaw; me.viewPitch = 0; me.mgYaw = 0; me.mgPitch = 0;
      if (me.vel && me.vel.set) me.vel.set(0, 0, 0);
      if (me.plane && me.plane.mgPod) me.plane.mgPod.rotation.set(0, 0, 0);
      myPlane.group.position.copy(p);
      myPlane.group.visible = true;
      myPlane.group.quaternion.setFromEuler(new THREE.Euler(0, yaw, 0, 'YXZ'));
      if (myPlane.mesh) myPlane.mesh.rotation.set(0, 0, 0);   // 坠毁时的侧翻不能带进新一命
      setAimYaw(0); setAimPitch(0);
      resetMuzzleSide(me);   // v3.39：重生后机炮从左管、火箭从左挂架重新开始
      setPlaneWeapon('gun'); setHeAmmo(modeField('heAmmo', HE_AMMO)); setRocketAmmo(ROCKETS_PER_AAGUN);
      setMagLoaded('gun');   // v3.35：重生从"普通子弹满夹"开始（与 nextRound 一致）
      clearMagSwap();                                                          // v3.24：重生清空分仓
      resetPartState(me); resetPartState(meAAGun);                              // v3.28：重生修复所有部位
      setMagAmmo(modeField('magSize', meIsAAGun ? 300 : 100)); setMagReload(0);   // v3.23 弹夹：重生满夹
      /* v3.32.2：单命重置优先用 respawnReset（只补本命的东西），没有再退回 roundReset。
         heli2 的 roundReset 会重置整张地图的钻井平台 —— 死斗里每次复活都把已炸的平台/火恢复，用户反馈。 */
      const _rp = modeDef() && modeDef().respawnReset;
      if (typeof _rp === 'function') _rp();
      else { const rr = modeDef() && modeDef().roundReset; if (typeof rr === 'function') rr(); }
      updateWeaponHud();
    }
    clearKillcam();
    banner('重新出击', '#7CFC98', 1.4);
    return;
  }
  const pl = planes[id];
  if (pl) {
    pl.hp = 100; pl.alive = true; pl.respawnAt = now;
    resetMuzzleSide(pl.bot);   // v3.39：AI 飞机的侧序在 bot 上（pl.rocketSide 从来没人读）
    pl.plane.group.position.copy(p);
    pl.plane.group.visible = true;
    pl.plane.group.quaternion.setFromEuler(new THREE.Euler(0, yaw, 0, 'YXZ'));
    if (pl.plane.mesh) pl.plane.mesh.rotation.set(0, 0, 0);
    pl.tPos.copy(p); pl.tQuat.copy(pl.plane.group.quaternion);
    /* v3.28.4：远端实体是**房主视角**的权威副本 —— 不在这里清部位状态，房主会一直
       记着"这架飞机的飞行员已经死了"，等它降到低空就再判一次死（死斗重生后必现）。 */
    resetPartState(pl);
    /* v3.54.2：AI 飞机的武器状态也随重生复位。
       ★ 死斗没有回合，nextRound 的"每回合 2 发火箭"永远不会到来 ——
         旧版 AI 打完开局那 2 发火箭，整场再也不放（用户反馈"防空车 AI 只会开局用一下火箭弹"）。
         弹夹同理：打空/换弹中阵亡，活过来还是半夹。 */
    delete pl.__rocketUsed; delete pl.__rocketAmmo; pl.__rocketCd = 0;
    if (pl.isBot && pl.bot) {
      if (pl.bot.mag) magReset(pl.bot.mag, 'gun', false);
      /* 直升机 AI 的挂弹也随重生补满（与玩家 respawnReset 的口径一致） */
      if (pl.bot.bombs) { pl.bot.bombs.left = true; pl.bot.bombs.right = true; }
      const _rack = pl.plane && pl.plane.bombRack;
      if (_rack) { _rack.left.visible = true; _rack.right.visible = true; }
    }
    return;
  }
  const ag = aaguns[id];
  if (ag) {
    ag.hp = modeField('groundHp', AAGUN_HP); ag.alive = true; ag.respawnAt = now;
    resetMuzzleSide(ag.ent);   // v3.39：防空车的侧序在实体上（fireGunAAGun / fireRocket 都收 ent）
    ag.aagun.group.position.copy(p);
    ag.aagun.group.visible = true;
    ag.ent.turretYaw = yaw; ag.ent.turretPitch = modeField('groundPitchRest', 0.35); ag.ent.bodyYaw = yaw;
    ag.ent.speed = 0; ag.ent.targetSpeed = 0;
    ag.ent.immobilized = null;                 // 死斗重生：履带/发动机必须修好
    resetPartState(ag);
    ag.tPos.copy(p); ag.tTurretYaw = yaw; ag.tBodyYaw = yaw;
    applyAAGun(ag.ent);
    /* v3.54.2：AI 地面车重生 —— 弹夹/换弹与火箭备弹一起复位（同飞机那条分支的原因：
       死斗没有回合，nextRound 的复位永远不会来）。 */
    if (ag.isBot && ag.bot && ag.bot.mag) magReset(ag.bot.mag, 'mg', true);
    delete ag.__rocketUsed; delete ag.__rocketAmmo; ag.__rocketCd = 0;
    const _rsp = modeField('respawnReset', null);
    if (_rsp) _rsp(id);   // v3.32.2：远端坦克复活也要清掉身上的火
  }
}
// 碰撞去重：同一对实体（双方各自检测/上报）只允许权威结算一次（1.5s 窗口）
export function markCrashPair(a, b) {
  if (!a || !b) return false;
  const key = a < b ? a + '|' + b : b + '|' + a;
  const now = performance.now();
  if (crashPairs.has(key) && now - crashPairs.get(key) < 1500) return false;
  crashPairs.set(key, now);
  return true;
}
/* ===== v3.0：客户端判定命中的「房主校验 + 全端广播」 =====
   开火者本地判定命中 → 上报 {fid, id(目标), part(部位名), splash, dmg, p(目标位置)}；
   房主只做位置合理性校验（HIT_TOLERANCE 内即采信）→ 权威扣血 → 广播 hit（所有人据此放特效/更新血量，
   被打者据此扣血并放受击特效）。客户端一律不做本地扣血预判，血量只认房主下发的值。 */
export const tmpHitPos = new THREE.Vector3();
// 命中呈现（所有端共用；房主本地结算后也会自己调一次用于旁观视角）
export function presentHit(d) {
  const pos = tmpHitPos.fromArray(d.pos || [0, 0, 0]);
  const isMe = d.v === myPeerId;
  const isShooterMe = d.s === myPeerId;
  const part = d.part || '';
  const isRocket = part === '火箭弹' || part === '航空炸弹';
  /* v3.31：弹药箱只有**致命那一发/殉爆**才是大火球；平时打弹药箱只按模式倍率掉血（防空车 2×）。 */
  const isAmmoBlow = (part === '弹药箱' && !!d.fatal) || part === '殉爆';
  // 击杀数即时反馈（非房主）：房主已确认这次致命命中 → +1；3s 内 kstat 会用台账值覆盖校正
  // v3.5.1：误杀队友不计人头（房主台账同样不计，kstat 校正后也不会涨）
  if (isShooterMe && d.fatal && !isFriendlyFire(d.s, d.v)) setKillCount(killCount + 1);
  const isSplash = !!d.splash;   // 溅射/爆炸类命中：所有端都要看到爆炸效果（用户反馈"防空车端看不到溅射"）
  if (isMe) {
    // 我是被打者：受击反馈（火箭=大爆炸，溅射=小爆炸，直击=火花）；v3.0 不预判，这里是权威到账的第一时间
    if (isAmmoBlow) { effects.explosion(pos, 4.2); audio.explosionAt(pos); dmgFlashEl.style.opacity = 1; }
    else if (isRocket) { effects.explosion(pos, 2.4); audio.explosionAt(pos); effects.shakeAt(pos, 0.2); dmgFlashEl.style.opacity = 1; }
    else if (part === '撞击') { effects.sparks(pos, 0xffb3a0); audio.damageTaken(); effects.shake(0.6); dmgFlashEl.style.opacity = 0.9; }
    else if (part === '残骸') { effects.sparks(pos, 0xffcf6b); audio.damageTaken(); effects.shake(0.55); dmgFlashEl.style.opacity = 0.9; }
    else if (isSplash) { effects.explosion(pos, 0.7); effects.sparks(pos, 0xffb3a0); audio.damageTaken(); effects.shakeAt(pos, 0.35); dmgFlashEl.style.opacity = 0.9; }
    else { effects.sparks(pos, 0xffb3a0); audio.damageTaken(); effects.shake(0.4); dmgFlashEl.style.opacity = 0.9; }
    /* v3.30：空中载具不再有特殊死亡；只有坦克的履带/发动机/炮塔瘫痪会带 dis。 */
    if (d.dis === 'trackL' || d.dis === 'trackR' || d.dis === 'engine' || d.dis === 'turretJam') {
      const _gd = modeField('groundDisable', null);
      if (_gd) _gd(meAAGun || null, d.dis);
      const t = partText(d.dis);
      if (t) showPart(t);
    } else if (part === '撞击') {
      showPart('被撞击');
    } else if (part === '残骸') {
      showPart('被残骸砸中');
    } else if (isRocket || isAmmoBlow || part === '溅射' || part === '爆炸' || part === '殉爆') {
      showPart('受到爆炸伤害');
    } else {
      showPart('被击中 ' + (part || '机身'));
    }
  } else if (!isShooterMe) {
    // 旁观者：命中特效与音效都要正确呈现（开火者本地判定时已放过，不重复）
    if (isAmmoBlow) { effects.explosion(pos, 4.2); audio.explosionAt(pos); }
    else if (isRocket) { effects.explosion(pos, 2.4); audio.explosionAt(pos); }
    else if (isSplash) { effects.explosion(pos, 0.7); effects.sparks(pos, 0xffcf6b); audio.explosionAt(pos); }
    else { effects.sparks(pos, 0xffcf6b); audio.hitConfirm(); }
  }
  // 血量：直接采用房主权威值（v3.0 无预判，无需对账）
  if (isMe) {
    if (meIsAAGun) meAAGun.hp = d.hp; else me.hp = d.hp;
    /* 死斗击杀镜头要用「致命那一发的武器」：把本次命中记在 STATE.lastHit。
       必须在下面的 fatal 分支之前记 —— presentHit 会同步调用 selfDestruct，
       那里读的就是这条记录（晚一步就被清成空，镜头只能显示"坠毁"）。 */
    STATE.lastHit = { by: d.s || '', part: d.part || '', splash: !!d.splash, dmg: d.dmg | 0, t: performance.now() };
  }
  else {
    const pl = planes[d.v], ag = aaguns[d.v];
    if (pl) pl.hp = d.hp;
    if (ag) ag.hp = d.hp;
    /* v3.30：旁观者同步坦克的履带/发动机/炮塔损伤状态（HUD 只对受害者本机显示）。 */
    if (d.dis === 'trackL' || d.dis === 'trackR' || d.dis === 'engine' || d.dis === 'turretJam') {
      const _gd = modeField('groundDisable', null);
      if (_gd && ag) _gd(ag.ent || ag, d.dis);
    }
  }
  // 死亡表现：立即（不等 20Hz sync）
  if (d.fatal) {
    if (isMe) { if (meIsAAGun) selfDestructAAGun(); else selfDestruct(); }   // 内部上报 died（房主侧幂等）
    else {
      const pl = planes[d.v], ag = aaguns[d.v];
      if (pl && pl.alive) {
        pl.alive = false;
        const p = pl.plane.group.position;
        const waterEntry = isWaterEntryAt(p, pl);
        if (!waterEntry) { effects.explosion(p, 1.4); audio.explosionAt(p); }
        onAircraftDeath(d.v, {
          model: pl.plane, group: pl.plane.group, pos: p, quat: pl.plane.group.quaternion,
          vel: aircraftVelocity(pl, pl.plane), waterEntry, ent: pl,
        });
        pl.plane.group.visible = false;
      }
      if (ag && ag.alive) {
        ag.alive = false;
        const p = ag.aagun.group.position;
        effects.explosion(p, 1.6); audio.explosionAt(p);
        onGroundDeath(d.v, { group: ag.aagun.group, pos: p, isTank: !!modeField('groundBoth', false) });
        ag.aagun.group.visible = false;
      }
    }
  }
  killBulletFx(d.s, d.fid);   // 该发子弹已消耗：所有端移除对应弹道特效
}
// 按「射手 + fid」移除本地弹道特效（各端都能定位到自己场景里的同一发子弹/火箭）
export function killBulletFx(shooterId, fid) {
  if (!fid) return;
  for (const b of bullets) if (b.active && b.fid === fid && b.fFrom === shooterId) { b.active = false; b.mesh.visible = false; }
  for (const r of rockets) if (r.active && r.fid === fid && r.fFrom === shooterId) { r.active = false; r.mesh.visible = false; }
}
/* ================= 部位伤害（v3.30） =================
   部位只影响伤害倍率，具体数值由各模式文件夹的 damage.js 决定
   （原始值：飞机驾驶舱 3× / 发动机 2.5× / 机翼 2×；防空车弹药箱 2× / 炮塔 1.3×；
   直升机驾驶舱 3× / 发动机 2× / 尾梁 1.5×）。
   任何命中都只是掉血；血量归零统一直接爆炸。
   唯一例外是弹药箱：只有**这一发会清空血量**时才殉爆（16m 范围伤害）。
   坦克的履带 / 发动机走自己的装甲系统（js/tank.js + js/modes/tank），不在本文件。 */

export const PART_TEXT = {
  trackL: '左履带断裂 · 无法左转',
  trackR: '右履带断裂 · 无法右转',
  track: '履带断裂 · 无法移动',
  engine: '发动机损毁 · 无法移动',
  turretJam: '炮塔卡死 · 无法旋转',
  ammo: '弹药箱殉爆',
};
export function partText(code) { return PART_TEXT[code] || ''; }

/* 对单位本体与它的 ent 同时生效（防空车/坦克是 wrapper + ent 两层结构） */
function eachUnit(u, fn) { if (!u) return; fn(u); if (u.ent) fn(u.ent); }

/* 回合结束 / 重生：清掉坦克的履带、发动机损伤（一炮瘫痪，本回合内不恢复）。 */
export function resetPartState(u) {
  eachUnit(u, (x) => {
    x.trackL = false; x.trackR = false; x.engOut = false; x.turretJammed = false;
    x.immobilized = null; x.__lockYaw = undefined;
  });
}

/* v3.31：部位伤害由当前模式的 damage.js 决定（前四个模式各自拥有倍率表）；
   坦克模式没有 partDamage 钩子，走自己的固定伤害表 / 上报值。 */

/* 弹药箱殉爆（v3.28）：通用版，四个空中/地面模式共用。
   v3.32：**空中目标单独用更大的半径**。殉爆的火球/烟柱是向上翻的（视觉 scale 3.6，
   冲击波外圈上百米），而直升机在突袭模式里通常在 20~40m 高度盘旋 ——
   旧版统一 16m 的球半径只够碰到贴地的车，直升机明明被火球吞了却一点伤害都没有（用户反馈）。
   地面单位保持 16m（不改变原来的平衡），空中单位按 50m 判定；中心 55 / 边缘 5 不变。 */
export function partBlast(posArr, shooterId, excludeId) {
  /* 用独立向量，不借 tmpHitPos：结算里会调 hostSettleHit → presentHit，
     而 presentHit 会改写 tmpHitPos（共用会让后续距离判定全部错位）。 */
  const c = new THREE.Vector3().fromArray(posArr || [0, 0, 0]);
  effects.explosion(c, 3.6); effects.explosion(c, 2.0);
  audio.explosionAt(c);   // v3.62：震屏由 explosion → shakeAt 按冲击波延迟
  const R_GROUND = 16, R_AIR = 50;
  const hits = [];
  if (meIsAAGun) { if (meAAGun && meAAGun.alive && myPeerId !== excludeId) hits.push({ id: myPeerId, pos: myAAGun.group.position, me: true, air: false }); }
  else if (me && me.alive && myPlane && myPeerId !== excludeId) hits.push({ id: myPeerId, pos: myPlane.group.position, me: true, air: true });
  for (const id in planes) { const pl = planes[id]; if (pl.alive && id !== excludeId) hits.push({ id, pos: pl.plane.group.position, me: false, air: true }); }
  for (const id in aaguns) { const ag = aaguns[id]; if (ag.alive && id !== excludeId) hits.push({ id, pos: ag.aagun.group.position, me: false, air: false }); }
  for (const h of hits) {
    /* v3.51：练习模式不再按队伍过滤 —— 殉爆同样会伤队友（与联机一致） */
    const R = h.air ? R_AIR : R_GROUND;
    const d = h.pos.distanceTo(c);
    if (d > R) continue;
    const dmg = Math.max(5, Math.round(55 * Math.pow(1 - d / R, 1.3)));
    if (mode === 'practice') {
      setLastDmgFrom(shooterId || null);
      if (h.me) { if (meIsAAGun) applyMeAAGunDamage(dmg); else applyMeDamage(dmg); }
      else { const t = planes[h.id] || aaguns[h.id]; if (t) { t.hp = Math.max(0, t.hp - dmg); if (t.hp <= 0) peerDie(h.id); } }
      setLastDmgFrom(null);
    } else if (iAmHost) {
      hostSettleHit(shooterId || '', h.id, '殉爆', true, dmg, [h.pos.x, h.pos.y + 1.2, h.pos.z], 0, 1);
    }
  }
}

/* ===== 普通阵亡爆炸的范围伤害（v3.32） =====
   血量归零的那声爆炸也会烧伤周围单位（飞机 / 直升机 / 防空车 / 坦克），
   但比火箭弹弱得多：半径 14m（火箭 40m）、中心 22（火箭 150）→ 边缘 2。
   只在权威端结算：练习模式本地、联机房主；其他端等 hit 报文（part='爆炸'）。
   击杀归因为**阵亡者本人**（v3.32.2）：对手的坦克炸死你 = 对手的人头，死斗照常计数；
   只有队友被炸才是误杀。旧版写空字符串 → 播报「坠毁」、死斗不加人头，还会被误判成误伤。 */
const DEATH_BLAST_R = 14;
const DEATH_BLAST_DMG = 22;
function deathBlast(posArr, deadId) {
  if (STATE.roundOver) return;
  if (mode !== 'practice' && !iAmHost) return;
  const c = new THREE.Vector3().fromArray(posArr || [0, 0, 0]);   // 独立向量，理由同 partBlast
  const killer = deadId || '';
  const hits = [];
  if (meIsAAGun) { if (meAAGun && meAAGun.alive && myPeerId !== deadId) hits.push({ id: myPeerId, pos: myAAGun.group.position, me: true }); }
  else if (me && me.alive && myPlane && myPeerId !== deadId) hits.push({ id: myPeerId, pos: myPlane.group.position, me: true });
  for (const id in planes) { const pl = planes[id]; if (pl.alive && id !== deadId) hits.push({ id, pos: pl.plane.group.position, me: false }); }
  for (const id in aaguns) { const ag = aaguns[id]; if (ag.alive && id !== deadId) hits.push({ id, pos: ag.aagun.group.position, me: false }); }
  for (const h of hits) {
    /* v3.51：同上 —— 阵亡爆炸也不分敌我（练习 = 联机） */
    const d = h.pos.distanceTo(c);
    if (d > DEATH_BLAST_R) continue;
    const dmg = Math.max(2, Math.round(DEATH_BLAST_DMG * (1 - d / DEATH_BLAST_R)));
    if (mode === 'practice') {
      setLastDmgFrom(killer);
      if (h.me) { if (meIsAAGun) applyMeAAGunDamage(dmg); else applyMeDamage(dmg); }
      else { const t = planes[h.id] || aaguns[h.id]; if (t) { t.hp = Math.max(0, t.hp - dmg); if (t.hp <= 0) peerDie(h.id); } }
      setLastDmgFrom(null);
    } else {
      hostSettleHit(killer, h.id, '爆炸', true, dmg, [h.pos.x, h.pos.y + 0.8, h.pos.z], 0, 1);
    }
  }
}

/* 撞击致死：房主已经用 peerDie 结算了被撞的一方，但远端只会从 20Hz sync 里看到 al:false ——
   没有致命命中报文 → 没有「被撞击」提示、没有击杀镜头（房主自己走 selfDestruct 所以有）。
   这里补一条纯呈现用的致命 hit（伤害已在 peerDie 里结算，客户端 presentHit 对已死目标只做表现）。 */
export function broadcastCrashHit(targetId, killerId) {
  if (mode === 'practice' || !iAmHost) return;
  const pl = planes[targetId], ag = aaguns[targetId];
  const p = pl ? pl.plane.group.position : (ag ? ag.aagun.group.position : null);
  if (!p) return;
  netBroadcast({ t: 'hit', s: killerId || '', v: targetId, part: '撞击', pos: [p.x, p.y, p.z], dmg: 9999, hp: 0, fatal: 1, fid: 0, splash: 0, dis: '' });
}

// 房主：一次命中的权威结算（含伤害计算 + 广播）。伤害不信任上报值：
// 直击 = 开火者武器基础伤害 × 房主按目标弱点表复核的部位倍率；溅射 = 上报伤害（夹紧 2~40）
export function hostSettleHit(shooterId, targetId, part, splash, dmgRaw, posArr, fid, dfRaw, baseDmg, dis, penRaw, exRaw) {
  if (!iAmHost || STATE.roundOver) return;
  const tgtIsMe = targetId === myPeerId;
  const ent = tgtIsMe ? null : (planes[targetId] || aaguns[targetId]);
  if (!tgtIsMe && (!ent || !ent.alive)) return;            // 目标已死/不存在 → 忽略
  const tgtAg = tgtIsMe ? meIsAAGun : !!aaguns[targetId];
  const tgtHp = tgtIsMe
    ? (tgtAg ? (meAAGun ? meAAGun.hp : 0) : (me ? me.hp : 0))
    : ent.hp;
  let dmg;
  let wpEffect = '';
  if (splash) dmg = Math.max(2, Math.min(300, dmgRaw | 0));   // 夹紧：机炮溅射≤6、火箭主目标 150 都需在此范围内
  else {
    const shooterIsAAGun = shooterId === myPeerId ? meIsAAGun : !!aaguns[shooterId];
    /* 武器基础伤害：默认按载具类型取（机炮 7 / 高射机枪 4）。
       双管霰弹这类"同载具不同武器"的弹丸由射手端上报 wd（单颗弹丸基础伤害），
       房主夹在 1~40 —— 改包最多也只能把一颗弹丸打到 40 点，拿不到超额收益。 */
    const wd = Number(baseDmg);
    const base = Number.isFinite(wd) && wd > 0 ? Math.max(1, Math.min(40, Math.round(wd)))
      : (shooterIsAAGun ? AAGUN_DMG : BASE_DMG);
    /* 伤害系数（v3.17 / v3.32.4 / v3.59）：射手端按自己的弹道与目标速度算好相对弹速比，随 hitRep 一起送来。
       房主端没有这颗子弹，只能信这个系数 —— 所以夹在 0.2~BULLET_DMG_MAX（1.6：
       迎头 / 满速贴脸约 1.5~1.7×），改包最多也只能拿 1.6 倍，不可能无限叠。
       缺省（旧客户端）按 1 处理。 */
    let df = Number(dfRaw);
    if (!Number.isFinite(df)) df = 1;
    df = Math.max(0.2, Math.min(BULLET_DMG_MAX, df));
    /* v3.32.9 起五个模式都走同一个钩子：伤害 = 射手上报的基础伤害 base × 模式倍率表
       （js/damage.js；坦克也是这张表 —— 车体 0.70 / 炮塔 0.32 / 炮盾 0.60…，
       炮盾 0.60 → 24 点，不再是 v3.31 那个"炮盾固定 90"的专用表）。
       ★ 坦克的 base 里已经含"距离 / 穿墙"的残余动能比，倍率仍由房主这边乘。
       下面的 partFixedDmg 分支是 v3.31 及以前的遗留兼容口，现在没有模式再挂它。 */
    const wps = tgtIsMe
      ? (tgtAg ? (myAAGun && myAAGun.weakPoints) : (myPlane && myPlane.weakPoints))
      : (ent ? (tgtAg ? (ent.aagun && ent.aagun.weakPoints) : (ent.plane && ent.plane.weakPoints)) : null);
    const wp = (wps && part) ? wps.find((w) => w.name === part) : null;
    /* v3.43：部位名必须能在目标弱点表里查到，查不到就退回该载具的 fallback 部位。
       否则倍率表按未知名取不到值，makePartDamage 会按 1.0× 结算 —— 坦克车体本来是
       0.70，改报一个乱写的部位反而多打 43%（28 → 40），是最省事的伤害外挂。
       （注：房主这边没有远端实体的弱点世界坐标，所以只做"名字合法性"校验，
        不做"弹着点是否真在那个部位"的几何校验 —— 那需要服务端弹道，超出本作架构。） */
    const fb = (wps && wps.find((w) => w.fallback)) || null;
    const partName = wp ? part : (fb ? fb.name : part);
    wpEffect = (wp && wp.effect) || '';
    const pd = modeField('partDamage', null);
    const fixed = modeField('partFixedDmg', null);
    if (pd) dmg = pd(partName, base, df);
    else if (fixed && fixed[partName]) dmg = fixed[partName];
    else dmg = Math.max(1, Math.round(base * df));
  }
  /* 高爆子弹的两段式（v3.32.4）：动能段（走部位倍率与弹速系数）算完后，
     再把**爆炸段**加在同一发命中里 —— 爆炸段是固定值（命中点满额 8），不吃部位倍率、
     也不因飞行距离衰减。射手端算好随 hitRep 送来，房主夹在 0~60 防改包。 */
  const ex = splash ? 0 : Math.max(0, Math.min(60, Math.round(Number(exRaw) || 0)));
  /* 弹药箱：只有**这一发（动能 + 爆炸合计）会把血量清空**时才殉爆；平时打弹药箱只是弱点倍率伤害。
     坦克走 ammoBlow 专用钩子（22m 范围伤害），防空车走通用 partBlast（16m）。 */
  const ammoFatal = !splash && tgtAg && part === '弹药箱' && (tgtHp - (dmg + ex) <= 0);
  if (ammoFatal) dmg = 9999;
  else dmg += ex;
  /* 坦克的履带 / 发动机 / 炮塔：一炮击穿就瘫痪，本回合不恢复。
     只有这四个码会下发；客户端上报的 dis 一律忽略，以房主查表结果为准。 */
  const tankDis = (wpEffect === 'trackL' || wpEffect === 'trackR' || wpEffect === 'engine' || wpEffect === 'turretJam');
  dis = ammoFatal ? 'ammo' : (tankDis ? wpEffect : '');
  setLastDmgFrom(shooterId);                                  // 击杀归因 = 开火者
  // 房主自己是受害者时不会走 presentHit（下面单独补特效），这里同步补一条命中记录给击杀镜头用
  if (tgtIsMe) STATE.lastHit = { by: shooterId || '', part: part || '', splash: !!splash, dmg, t: performance.now() };
  if (tgtIsMe) { if (meIsAAGun) applyMeAAGunDamage(dmg); else applyMeDamage(dmg); }
  else applyPeerDamage(targetId, dmg);                      // 内部含 hp<=0 → peerDie（记台账 + 广播 kill）
  setLastDmgFrom(null);
  let hpAfter, aliveAfter;
  if (tgtIsMe) { hpAfter = meIsAAGun ? meAAGun.hp : me.hp; aliveAfter = meIsAAGun ? meAAGun.alive : me.alive; }
  else { hpAfter = Math.max(0, ent.hp); aliveAfter = ent.alive; }
  const msg = { t: 'hit', s: shooterId, v: targetId, part: part || '', pos: posArr, dmg, hp: Math.max(0, Math.round(hpAfter)), fatal: aliveAfter ? 0 : 1, fid, splash: splash ? 1 : 0, dis: dis || '' };
  /* v3.44：非致命命中只发给「射手 + 被击者」，不再全员广播。
     星型拓扑里一次命中原来要占房主 N-1 条上行 + N-1 条下行；5v5 的高射速武器下这是
     最大的一股消息量。旁观者需要的信息（谁掉了多少血、谁死了）20Hz 快照里本来就全有，
     真正只对当事双方有意义的只有"命中提示 / 受击反馈"。致命命中仍然广播 ——
     那一发的爆炸、尸体消失与击杀播报必须即时且所有人一致。 */
  if (msg.fatal) netBroadcast(msg);
  else {
    if (shooterId && shooterId !== myPeerId && nets[shooterId]) netSendEventTo(shooterId, msg);
    if (targetId && targetId !== myPeerId && targetId !== shooterId && nets[targetId]) netSendEventTo(targetId, msg);
  }
  /* v3.30：坦克的履带 / 发动机损伤在房主小世界同样立刻生效（AI 车、房主自己的车）。
     客户端收到 hit 后按 dis 自行应用；致命那一发不再挂损伤（车已经炸了）。 */
  if (tankDis && aliveAfter) {
    const fn = modeField('groundDisable', null);
    const tgtUnit = tgtIsMe ? meAAGun : (ent && (ent.ent || ent));
    if (fn) fn(tgtUnit, wpEffect);
    if (tgtIsMe) { const t = partText(wpEffect); if (t) showPart(t); }
  }
  /* 致命弹药箱：目标已经判死，再由模式结算周围单位的范围伤害 */
  if (ammoFatal) {
    if (modeField('ammoBlow', false)) {
      const fn = modeField('ammoBlast', null); if (fn) fn(posArr, shooterId || '', targetId);
    } else {
      partBlast(posArr, shooterId, targetId);
    }
  }
  // 房主既非射手也非目标（旁观）时，本地补一次特效——广播不会回传给自己
  if (shooterId !== myPeerId && targetId !== myPeerId) presentHit(msg);
  /* v3.14.7：**房主自己是受害者时补上命中/爆炸特效**。
     非房主受害者会收到 `hit` → presentHit 的 isMe 分支（火箭有大爆炸）；
     房主走的是 applyMeDamage，只有受击闷响 + 震动，**连火箭爆炸都没有** ——
     这就是"被打的一方看不到火箭弹爆炸"的根因（房主那一端）。 */
  if (tgtIsMe && !tankDis) {
    const hp = tmpHitPos.fromArray(posArr || [0, 0, 0]);
    const isRocket = part === '火箭弹' || part === '航空炸弹';
    if (isRocket) { effects.explosion(hp, 2.4); audio.explosionAt(hp); showPart('受到爆炸伤害'); }
    else if (splash) { effects.explosion(hp, 0.7); effects.sparks(hp, 0xffb3a0); showPart('受到爆炸伤害'); }
    else { effects.sparks(hp, 0xffb3a0); showPart('被击中 ' + (part || '机身')); }
  }
}
// 网络簿记（每 50ms）：清理已结算命中表 / 过期的延迟探测记录
export function processNetReconcile() {
  const now = performance.now();
  for (const [k, t] of hitSettled) if (now - t > 5000) hitSettled.delete(k);
}

/* ================= 房主权威击杀台账（kstat） =================
   所有死亡裁决都在房主小世界完成：peerDie / selfDestruct 触发时按 lastDmgFrom 记"谁击杀了谁"，
   每 3s 把每人的 {击杀 k, 阵亡 d} 定向发给对应玩家。v3.0 客户端不再本地预判击杀，
   killCount 完全以 kstat 为权威（练习模式除外：本地即权威，命中致死本地直接 +1）。 */
export function ledgerOf(id) { if (!killLedger[id]) killLedger[id] = { k: 0, d: 0 }; return killLedger[id]; }
/* 击杀播报已移至 js/hud.js（v3.4） */


/* ===== 友伤判定（v3.5.1） =====
   击杀者与受害者同阵营 = 误杀。阵营来源：自己取 myTeam，其他玩家取 roster，
   人机/本地实体兜底取 planes/aaguns 字典（练习模式 roster 为空，必须走这条）。 */
export function teamOf(id) {
  if (!id) return null;
  if (id === myPeerId) return myTeam;
  const p = roster.find(x => x.peerId === id);
  if (p && p.team >= 0) return p.team;
  if (planes[id]) return planes[id].team;
  if (aaguns[id]) return aaguns[id].team;
  return null;
}
/* v3.54.4：**友军伤害补偿已全部删除**（原 ALLY_DMG_K = 2.3）。
   用户原则："游戏内的武器对所有玩家的伤害必须一致" —— 任何"AI 打 AI 换个系数"的写法都算参数不一致，
   所以这条（v3.46 为救僚机加的）也一并拉平：现在全游戏没有任何按阵营/按是否 AI 改伤害的分支，
   武器数值只有一个来源（config.js / damage.js）。僚机的强弱改为只靠**行为**补偿
   （aidiff.applyAllyBias：手抖、反应、射速节奏）。 */

export function isFriendlyFire(killer, victim) {
  if (!killer || !victim || killer === victim) return false;
  const a = teamOf(killer), b = teamOf(victim);
  return a !== null && b !== null && a === b;
}
/* ===== 死斗平局（v3.56）=====
   以前某队一达到目标击杀就立刻 matchOver → 先被结算的一方获胜，另一发的击杀被丢弃。
   现在达标后先开一小段观察窗（DM_DRAW_WINDOW_MS）：
     · 窗口内对方也达标（互射同归于尽 / 撞机 / 同帧双方都打满）→ 平局；
     · 窗口结束仍只有先达标的一队 → 判该队获胜。
   窗口期间不冻结战场（matchEnded / roundOver 都还是 false），联机对方在途的 hitRep、
   练习 AI 的致命子弹都还能结算；窗口只是给"同时"留出反应/网络传输的余量。 */
let dmDrawTimer = null;
export function clearDmDrawTimer() {
  if (dmDrawTimer) { clearTimeout(dmDrawTimer); dmDrawTimer = null; }
}
function dmScoreCheck() {
  if (STATE.matchType !== 'dm' || STATE.matchEnded) return;
  const target = Math.max(DM_KILL_TARGET_MIN, Math.min(DM_KILL_TARGET_MAX, STATE.killTarget || DM_KILL_TARGET));
  const t0 = STATE.s0 >= target, t1 = STATE.s1 >= target;
  if (!t0 && !t1) return;
  if (t0 && t1) {                    // 双方都达标（同一帧 / 窗口内追平）→ 平局
    clearDmDrawTimer();
    matchOver(false, true);
    return;
  }
  if (dmDrawTimer) return;           // 先达标的一方已经在等观察窗
  dmDrawTimer = setTimeout(() => {
    dmDrawTimer = null;
    if (STATE.matchEnded) return;
    const a0 = STATE.s0 >= target, a1 = STATE.s1 >= target;
    if (a0 && a1) { matchOver(false, true); return; }
    const winTeam = a0 ? 0 : 1;
    matchOver(winTeam === myTeam, false);
  }, DM_DRAW_WINDOW_MS);
}
/* 练习模式死斗计分（v3.54）
   ★ 与联机 recordAuthKill 尾部的 dm 分支同一口径：只有"有效击杀"才给队伍加分
     （自炸、误杀队友都不算），比分复用 STATE.s0/s1（死斗时它们就是两队总击杀），
     达到目标后交给 dmScoreCheck 判定胜负或平局。练习模式没有房主，本地即权威。 */
function practiceDmScore(killer, victim, ff, sk) {
  if (STATE.matchType !== 'dm' || STATE.matchEnded) return;
  if (!killer || ff || sk) return;
  const kt = teamOf(killer);
  if (kt !== 0 && kt !== 1) return;
  if (kt === 0) STATE.s0++; else STATE.s1++;
  syncScoreFromWorld();
  dmScoreCheck();
}
export function recordAuthKill(killer, victim) {
  if (STATE.matchEnded) return;   // 死斗达到目标后仍在飞的那几发不该再计分
  // 自炸（自己发射的火箭/溅射波及自己炸死自己）：killer === victim。
  // 语义：**不是击杀**（不计人头）→ 但也**不是环境坠毁**（播报用「X 误伤 X」），**阵亡照记**（自毁代价要算）。
  const sk = !!killer && killer === victim;
  const ff = !sk && isFriendlyFire(killer, victim);   // v3.5.1 误杀队友：不计人头，播报改「误杀」（自炸不走这条）
  if (mode === 'practice') {
    /* 练习模式：本地即权威。
       v3.46：**同时写 killLedger** —— F 实时战绩面板读的就是这份台账，
       以前练习模式完全没有台账，表格里击杀/阵亡/净击杀全是 0。
       （killCount 仍然单独维护，它是右上角「击杀 N」的口径。） */
    if (killer === myPeerId && !ff && !sk) setKillCount(killCount + 1);
    if (killer && !ff && !sk) ledgerOf(killer).k++;
    if (!ff) ledgerOf(victim).d++;
    addKillFeed(killer, victim, undefined, undefined, ff, sk);
    practiceDmScore(killer, victim, ff, sk);   // v3.54：练习死斗比分（歼灭模式下面这个函数直接返回）
    return;
  }
  if (killer && !ff && !sk) ledgerOf(killer).k++;  // killer 为空 = 环境/自毁，只记阵亡；误杀与自炸都不加人头
  if (killer === myPeerId && !ff && !sk) setKillCount(killCount + 1);   // 房主端即时反馈（kstat 周期覆盖校正，不会重复计数）
  // v3.5.2 被队友误杀不计阵亡：误杀是意外，不该惩罚被误杀的那个队友（净击杀 = 击杀 − 阵亡 因此也不掉）
  // （自炸的 ff 恒为 false → 阵亡照记）
  if (!ff) ledgerOf(victim).d++;
  addKillFeed(killer, victim, killer ? nameOfPlayer(killer) : undefined, nameOfPlayer(victim), ff, sk);   // 房主端本地播报
  netBroadcast({ t: 'kill', k: killer || '', v: victim, kn: nameOfPlayer(killer), vn: nameOfPlayer(victim), ff: ff ? 1 : 0, sk: sk ? 1 : 0 });   // 权威击杀 → 全员播报（直接带名字）
  /* 死斗计分（v3.15）：只有「有效击杀」才给队伍加分（自炸、误杀队友都不算）。
     比分复用 STATE.s0/s1 —— 死斗时它们就是两队总击杀；sync 每帧带这两个值，
     所以即便某条 kill 事件丢了，下一次 sync 也会把比分校正回来。
     达到目标立刻判胜（房主权威），matchOver 内部负责广播与战绩表。 */
  if (STATE.matchType === 'dm' && killer && !ff && !sk) {
    const kt = teamOf(killer);
    if (kt === 0 || kt === 1) {
      if (kt === 0) STATE.s0++; else STATE.s1++;
      syncScoreFromWorld();
      dmScoreCheck();   // v3.56：达标后等一小段观察窗再判胜/平局
    }
  }
}
export function resetKillLedger() { for (const k in killLedger) delete killLedger[k]; setLastDmgFrom(null); }


/* v3.55：死斗终局定格定时器。
   死斗的 matchOver 由"最后一个人头"当场触发（不像歼灭那样先在 roundOver 下停 3.2s）——
   旧版直接弹结算面板，战场瞬间被遮罩盖住，没有歼灭那种"先定格、亮胜负、再结算"的节奏。
   现在死斗终局先冻住战场 MATCH_END_HOLD_MS，到点再走 applyMatchEnd 的结算面板流程。 */
let endHoldTimer = null;
let endHoldPending = null;   // v3.61：定格中待结算的结果（房主掉线等打断时需要立刻落定面板）
export function clearMatchEndHold() {
  if (endHoldTimer) { clearTimeout(endHoldTimer); endHoldTimer = null; }
  endHoldPending = null;
}
/* v3.61：把正在定格的终局立刻结算成面板（跳过剩余定格时间）。
   用于「终局定格 3.2s 期间房主掉线」：旧版 onPeerClose 只收掉面板按钮，但定格定时器还在走，
   3.2s 后 applyMatchEnd 又会重写副标题并重新亮出重赛按钮，把「房主已离线」提示覆盖掉。 */
export function flushMatchEndHold() {
  if (!endHoldPending) return false;
  const p = endHoldPending;
  clearMatchEndHold();
  applyMatchEnd(p.iWon, 0, p.draw);
  return true;
}
export function matchOver(iWon, isDraw) {
  if (STATE.matchEnded) return;   // 已结算（含终局定格中 / 掉线判负）不再重复结算
  clearDmDrawTimer();              // 任何结算入口都取消等待中的死斗平局观察窗
  clearRoundAdvance();             // 歼灭：取消未执行的下一回合计时器
  clearRespawnTimers();            // 终局定格期间不再重生
  const draw = !!isDraw;
  STATE.matchEnded = true;
  STATE.matchDraw = draw;
  // 房主小世界：房主权威推送胜利判定，非房主端由 matchEnd 消息应用
  if (mode !== 'practice' && iAmHost) {
    netBroadcast({ t: 'matchEnd', win: !!iWon, s0: STATE.s0, s1: STATE.s1, draw: draw ? 1 : 0 });
    setSbRows(buildScoreRows());                                        // 房主权威台账 → 排名
    netBroadcast({ t: 'scoreboard', rows: sbRows });                  // 全员同表（先 matchEnd 后 scoreboard，事件通道有序）
  } else if (mode === 'practice') {
    /* v3.55：练习模式没有 roster / 房主广播 —— 直接用本地台账构造与联机同款的战绩表，
       结算面板显示 击杀 / 阵亡 / 净击杀，并支持「下载战绩」 */
    setSbRows(buildPracticeScoreRows());
  }
  /* v3.57：死斗 / 歼灭统一 —— 任何整场结束都先定格 3.2s 亮最终横幅，再到点弹结算面板 */
  applyMatchEnd(iWon, MATCH_END_HOLD_MS, draw);
}
/* 应用整场结束（房主本地 / 非房主收到 matchEnd / 重赛）。
   v3.57：歼灭与死斗统一走同一套 —— 先定格（只冻结战场 + 亮「最终胜利/惜败/平局」横幅，不弹面板）
   MATCH_END_HOLD_MS，到点再递归调用自己完成结算面板。
   isDraw = 死斗双方同时达标 → 标题/横幅「平局」（黄），不按胜负着色。 */
export function applyMatchEnd(iWon, holdMs, isDraw) {
  STATE.matchEnded = true;
  const draw = !!isDraw;
  STATE.matchDraw = draw;
  const hold = holdMs | 0;
  const titleText = draw ? '平局' : (iWon ? '最终胜利' : '惜败');
  const titleColor = draw ? '#ffe08a' : (iWon ? '#7CFC98' : '#ff7a6b');
  if (hold > 0) {
    /* 定格阶段：冻住玩家操控 / 弹道命中 / 碰撞；matchEnded 已经停掉 AI 开火与重生调度。 */
    STATE.roundOver = true;
    setFiring(false);
    clearKillcam();   // 被最后一发带走的玩家：定格期间不要留"重生倒计时"卡片压着
    banner(titleText, titleColor, hold / 1000);
    clearMatchEndHold();
    endHoldPending = { iWon: !!iWon, draw };
    endHoldTimer = setTimeout(() => { endHoldTimer = null; endHoldPending = null; applyMatchEnd(iWon, 0, draw); }, hold);
    return;
  }
  clearMatchEndHold();
  /* v3.49：开镜状态下打完最后一局 → 结算面板后面还压着瞄准镜的外框/暗角（用户反馈）。
     这里统一收镜：zoom 置 false 之后，各载具每帧的 update*Scope 会把 .on 与 body.aimScope 收干净；
     再顺手直接摘一次，避免"最后一帧之后 loop 因别的原因停住"导致类残留。 */
  setZoom(false);
  if (typeof document !== 'undefined') {
    document.body.classList.remove('aimScope', 'bombView');
    for (const el of document.querySelectorAll('.asBox')) el.classList.remove('on');
    const _hcu = document.getElementById('heliCamUi'); if (_hcu) _hcu.classList.remove('on', 'bomb');
  }
  clearKillcam();   // 死斗：结算面板不能被击杀镜头小卡压住（卡片 z-index 高于遮罩）
  /* v3.54.2：结算即停火 —— 玩家一直按着左键时，面板弹出后循环仍会继续出枪 */
  setFiring(false);
  matchTitle.textContent = titleText;
  matchTitle.style.color = titleColor;
  matchSub.textContent = STATE.matchType === 'dm'
    ? '总击杀 ' + STATE.myScore + ' : ' + STATE.foeScore + '（先到 ' + (STATE.killTarget || DM_KILL_TARGET) + ' 杀' + (draw ? ' · 平局' : '') + '）'
    : '总比分 ' + STATE.myScore + ' : ' + STATE.foeScore + '（五局三胜）';
  $('btnRematch').classList.remove('hidden');
  matchPanel.classList.remove('hidden');
  if (sbRows.length) renderScoreboard(sbRows);      // 房主本地已构建；非房主等 scoreboard 消息到达再渲染
  if (document.pointerLockElement) document.exitPointerLock();
}
