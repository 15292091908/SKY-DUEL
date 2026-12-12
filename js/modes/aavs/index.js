// js/modes/aavs/index.js —— 防空车突袭：**游戏内**专属内容（模式模块）
//
// 谁在用它：js/mode.js 按需动态加载（大厅切到本模式时才加载这个文件）。
// 放这里的 = 只有本模式才需要的东西：阵营卡片 / 大厅文案 / 模式名 / 可选地图集 / 默认地图 /
//   菜单 3D 展示参数（防空车停跑道 + 天上飞机悬停）。
// 模式包结构见 docs/modes.md（mode.json / net.js / maps.js / maps/ / lobby.css）。
import * as THREE from 'three';
import { AavsBot } from './ai.js?v=1606';
import { partDamageAAVS } from '../../damage.js?v=1606';   // 全游戏部位倍率表（v3.32.9 合表）
import { addBotPlane, addBotGround, nextBotId, nameBot } from '../../practice-units.js?v=1606';
import { forwardOf } from '../../plane.js?v=1606';
import { BULLET_MUZZLE } from '../../config.js?v=1606';

export const MODE = {

  // ── 大厅 ──
  sides: [
    { side: 0, name: '✈ 飞机突袭', desc: '驾驶战机\n击爆敌方防空车' },
    { side: 1, name: '🛡 防空拦截', desc: '操控高炮车\n击败来袭战机' },
  ],
  sideLabel: (t) => (t === 1 ? '防空车' : '飞机'),
  lobbyTitle: '你是主机 · 选择突袭空域',
  matchName: '防空车突袭',

  // ── 游戏内容 ──
  // 本模式飞机对地攻击 + AI 都用高爆子弹，二号武器 = 高爆子弹
  planeLoadout: 'he',
  magReload: 5,
  /* v3.32.3：本模式飞机的两门武器都有型号文案（HUD / 切换提示共用） */
  planeWeaponName: (w) => (w === 'he' ? '机炮-高爆子弹' : '机炮-普通子弹'),
  /* v3.32.9：部位倍率（飞机 3/2.5/2/1 + 防空车 2/1.3/1）—— 数据统一在 js/damage.js */
  partDamage: partDamageAAVS,
  /* v3.32.3：高爆子弹改成 30 发弹匣 + 备弹 ∞（打空自动换弹 5s，不再"用尽"）。
     v3.34：AI 也走这一套 —— 玩家与 AI 共用 heMag，不再给 AI 单独的 80 发备弹。 */
  heMag: 30,
  spawn: { airY: 240, airZ: 520 },   // 飞机出生高度 / 前后距离（本模式地图更紧凑，收紧到岛两侧近空）
  dropLabels: ['✈ 飞机', '🛡 防空车'],   // 房主拖拽分配阵营时的两个投放框标题

  // ── 菜单 3D 展示场景（防空车停跑道 + 天上飞机悬停）──
  menu: {
    world: 'base',
    scene: 'aavs',
    target: [0, 8.5, 0],         // 对准跑道上的防空车（曾因目标过高导致相机贴到天上飞机旁边）
    yaw: 0, pitch: 0.33, dist: 30,
    zoomBase: 30,
    props: [
      { kind: 'aagun', color: 0x3fa7ff, pos: [0, 0, 6], bodyYaw: Math.PI },
      { kind: 'planeFly', color: 0xff6b5e, pos: [0, 17, -34], rot: [0.14, Math.PI, 0] },
    ],
  },

  // 本模式的编成函数（由共用代码在开局时调用；新增玩法只需实现这一个）
  spawnPractice,

  /* v3.52：**AI 机炮沿"瞄点方向"出枪**（与直升机 v3.46 同一套做法）。
     机头受转向速率限制，对地开火容差 15° —— 在 300m 外就是 78m 的横向误差，
     实测敌方 AI 打一整局都命不中防空车（最近 2.7m、零伤害，用户反馈"练习对手打不到我"）。
     改成从瞄点方向出膛后，机头只负责姿态，弹道直接落在瞄点上。 */
  botGunDir,
};

const _bdV = new THREE.Vector3();
const _bdCarrier = new THREE.Vector3();
export function botGunDir(bot, out) {
  const p = bot && bot.plane ? bot.plane.group.position : null;
  if (!p || !bot.aimPt) return null;
  out.copy(bot.aimPt).sub(p);
  if (out.lengthSq() < 1e-4) return null;
  out.normalize();
  /* ★ 子弹会继承载具速度（combat.spawnBullet 里 vel = 弹轴×初速 + 载具速度）。
     所以弹轴必须反解：弹轴 = 视线 − 载具速度/初速。不修正的话 120m/s 的机速
     在 500m 外会偏出 60~70m —— 实测 AI 子弹最近只到 102m，整局零命中。 */
  const sp = bot.speed || 0;
  if (sp > 1) {
    forwardOf(bot, _bdV);
    _bdCarrier.copy(_bdV).multiplyScalar(sp / BULLET_MUZZLE);
    out.sub(_bdCarrier).normalize();
  }
  return out;
}

// 练习模式编成（v3.44：1v1 / 3v3 / 5v5）
// side1 = 玩家开防空车（team1，AI 飞机 team0 来打）；side0 = 玩家开飞机（team0，AI 防空车 team1 在地面）
// 两队各 ts 台：玩家占本队 0 号位，其余由 AI 补齐。
export function spawnPractice(ctx) {
  const { scene } = ctx;
  const ts = Math.max(1, ctx.teamSize | 0);
  const myTeam = ctx.side === 1 ? 1 : 0;
  const iAmAAGun = (myTeam === 1);

  // ── 玩家 ──
  ctx.set.myTeam(myTeam);
  ctx.set.meIsAAGun(iAmAAGun);
  if (iAmAAGun) {
    ctx.set.myAAGun(ctx.buildAAGun(ctx.color.ally)); scene.add(ctx.myAAGun.group);
    ctx.set.meAAGun(ctx.makeAAGun(ctx.myAAGun));
    ctx.myAAGun.group.position.copy(ctx.aagunSpawnPos(0, ctx.aaSpawns, myTeam));
  } else {
    ctx.set.myPlane(ctx.buildPlane(ctx.color.ally)); scene.add(ctx.myPlane.group);
    ctx.set.me(ctx.makeFighter(ctx.myPlane));
  }

  // ── 两队 AI ──
  for (const team of [0, 1]) {
    const mine = team === myTeam;
    const teamIsGround = (team === 1);            // 本模式：team1 恒为防空车阵营
    const first = mine ? 1 : 0;
    for (let slot = first; slot < ts; slot++) {
      const idx = mine ? slot - 1 : slot;
      const id = nextBotId();   // v3.44：全局发号，避免两队 id 撞车
      const color = mine ? ctx.color.ally : ctx.color.foe;
      if (teamIsGround) {
        const ag = ctx.buildGround(color); scene.add(ag.group);
        const ent = ctx.makeGround(ag);
        const ab = new ctx.AAGunBot(ent);
        addBotGround(id, ag, ent, team, slot, ctx.groundHp, ab);
        ag.group.position.copy(ctx.aagunSpawnPos(slot, ctx.aaSpawns, team));
      } else {
        const fp = ctx.buildAir(color); scene.add(fp.group);
        const b = new AavsBot(fp); b.id = id;   // 对地扫射 AI（js/modes/aavs/ai.js）
        addBotPlane(id, fp, team, slot, b);
      }
      nameBot(id, team, myTeam, idx);
    }
  }
}
