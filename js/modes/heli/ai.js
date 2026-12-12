import * as THREE from 'three';
import { Bot } from '../../ai.js?v=1607';
import { BULLET_DRAG_Q, BULLET_MUZZLE } from '../../config.js?v=1607';

const _hv = new THREE.Vector3();   // 本模块专用（不复用 ai.js 的内部向量）

/* ================= 直升机突袭 AI =================
   喷气机那套「高速掠过 → 脱离 → 再进入」放到直升机上是错的：
     · 直升机最大也就 108 m/s，脱离段又慢又没意义 → 表现为「打几枪就往回飞」；
     · 受伤/被咬尾的随机规避机动，方块机身做起大角度翻滚 → 像喝醉酒；
     · 一直被钉在 78 m/s 巡航 → 玩家根本打不到。
   直升机的正确打法是「接近 → 悬停压制 → 被逼近才后退」：
     · 机头始终对着目标（武器射界 ±150°，所以机身可以侧移而机头不动）；
     · 悬停段只做缓慢横向漂移（±11 m/s，周期 ~11s），有动感但不会飘到打不中；
     · 被击中只做 0.9 秒的小幅后退，不做翻滚机动；
     · 全程没有 egress，不会主动掉头跑。 */
export class HeliBot extends Bot {
  constructor(plane) {
    super(plane);
    this.groundTarget = true;    // 目标恒为地面防空车
    this.turnRate = 1.7;         // 机身转向比喷气机灵活一点
    this.speedLerp = 1.6;        // 速度响应（基类默认 0.8，直升机需要更快收油门）
    this.speed = 60;             // 初始巡航（基类默认 95 太快）
    this.phase = 'in';           // in（接近）/ hold（悬停压制）/ out（后退拉开）
    this.hurtT = 0;              // 被击中后的短促后退
    this.orbitT = Math.random() * 6.28;
    this.targetStrafe = 0;       // 给 flightHeli 的横向速度（机头不动、机身侧移）
    /* v3.34：航空炸弹 —— 与玩家一样每回合 2 枚；bombRunT > 0 表示正在投弹航线上，
       heli 模式的 botFire 只在这条航线上判断落点并松手。 */
    this.bombs = { left: true, right: true };
    this.bombCd = 8 + Math.random() * 6;
    this.bombRunT = 0;
    this.bombGap = 20 + Math.random() * 10;   // 投完一架次后的冷却（高难度在 reset 里收紧）
    /* v3.54：高难度开局压制 —— 见 reset() */
    this.earlyBomb = false;
    /* 投弹航线是俯冲，机头角速度追不上目标角速度：对地开火阈值从 0.965 放宽到 0.92，
       否则落点已经对准的那一帧仍被判"没对准"，炸弹永远投不出去（v3.34 实测）。 */
    this.groundFireDot = 0.92;
  }

  reset(pos, yaw) {
    super.reset(pos, yaw);
    this.phase = 'in'; this.hurtT = 0; this.orbitT = Math.random() * 6.28;
    this.targetStrafe = 0; this.speed = 60;
    this.groundTarget = true;
    this.bombs = { left: true, right: true };
    this.bombCd = 8 + Math.random() * 6;
    this.bombRunT = 0;
    /* v3.54：**高难度**直升机 AI 开局就能投弹 —— 用户要求"开局 10 秒内丢航空炸弹"。
       默认 bombCd 8~14s 会把第一枚弹推到 10 秒之后；高难度改成 0.3~0.9s 立刻进投弹航线。
       出生点离炮位约 420m，航线压上去 96m/s → 约 2~4 秒松手（再 2.8 秒落地），稳在 10 秒内。
       ★ 只认 aiLv.key === 'high'；难度由 match.js 在编成后 applyBotDifficulty 挂上，
         本 reset() 由 nextRound() 调用，顺序上一定拿得到。中/低难度与旧版完全一致。 */
    this.earlyBomb = !!(this.aiLv && this.aiLv.key === 'high');
    if (this.earlyBomb) this.bombCd = 0.3 + Math.random() * 0.6;
    /* v3.54.4：**高难度机炮零散布**（用户要求"高难度直升机 AI 射击无散布"）。
       散布只有一处来源 —— Bot.update 里的 swayOffset（子类可用 this.swayScale 覆盖）：
       置 0 之后瞄准点就是解算点，子弹沿机头/瞄点直飞。
       ★ 只在高难度开；中/低难度写回 undefined（回到基类默认：对地 0.4）。
       ★ 这是**行为**参数（瞄准稳定性），不是武器数值 —— 子弹伤害/弹速对所有人一致。 */
    this.swayScale = this.earlyBomb ? 0 : undefined;
    /* 高难度投弹更勤：投完一架次 8~12 秒就能再来（中/低难度仍是 20~30 秒） */
    this.bombGap = this.earlyBomb ? (8 + Math.random() * 4) : (20 + Math.random() * 10);
    /* v3.54.4：高难度扣扳机的节奏贴近武器本身（直升机机炮理论射速 1/0.042 ≈ 24 发/秒，
       基类默认对地 0.16 只有 6.25 发/秒）。这里给 0.06（≈16.7 发/秒）—— 仍是行为参数，
       子弹伤害/弹速不变。 */
    this.fireInterval = this.earlyBomb ? 0.07 : undefined;
    const rack = this.plane && this.plane.bombRack;
    if (rack) { rack.left.visible = true; rack.right.visible = true; }   // 新回合挂弹回位
  }

  /* 覆盖战术：只有「接近 / 悬停 / 后退」，没有脱离、没有随机规避。 */
  tactics(dt, ctx) {
    const { p, mePos, dist } = ctx;

    /* 被击中 → 后退（缩一下，不是乱窜）
       v3.54.4：高难度退得更久更狠（1.4s / -40 m/s）—— 防空车 6 点/发 × 16.7 发/秒，
       悬停挨打 1 秒就没了，必须能在被打中后真正脱离射界。 */
    if (this.hp < this.hpPrev - 0.5 && this.hurtT <= 0) this.hurtT = this.earlyBomb ? 1.4 : 0.9;
    if (this.hurtT > 0) this.hurtT -= dt;

    /* v3.34：投弹航线 —— 还有弹 + 冷却好了 + 距离合适就压上去投一枚。
       旧版 AI 在这个距离发射的是"近炸火箭"，而玩家只有自由落体炸弹；现在 AI 也用炸弹，
       由 heli 模式的 botFire 在 predictImpact() 落点进入致死半径时松手。
       190m 起投：75m 高度、96m/s 时炸弹约飞 190m，正好能在目标身上落地。 */
    this.bombCd -= dt;
    if (this.bombRunT > 0) this.bombRunT -= dt;
    const hasBomb = !!(this.bombs && (this.bombs.left || this.bombs.right));
    /* v3.54：高难度放开投弹航线的距离窗口 —— 出生 400~600m 之外也能提前压上去
       （旧窗口 190~620m 在远距离出生点会白等一轮冷却，第一枚弹必然晚于 10 秒）。 */
    const _bNear = this.earlyBomb ? 120 : 190;
    const _bFar = this.earlyBomb ? 1100 : 620;
    if (hasBomb && this.hurtT <= 0 && this.bombCd <= 0 && this.bombRunT <= 0 && dist > _bNear && dist < _bFar) {
      this.bombRunT = this.earlyBomb ? 14 : 7;   // 最长 7 秒：从 620m 压到落点足够；高难度远距航线给到 14 秒
      this.bombCd = this.bombGap || (20 + Math.random() * 10);
    }

    /* 距离带 + 滞回：没有滞回就会在临界距离来回抖（进→退→进）
       240m 停住打、150m 才后退、退到 390m 再停。 */
    if (this.phase === 'in') {
      if (dist < 240) this.phase = 'hold';
    } else if (this.phase === 'hold') {
      if (dist < 150) this.phase = 'out';
      else if (dist > 470) this.phase = 'in';
    } else if (dist > 390) this.phase = 'hold';

    let wantSpeed;
    if (this.phase === 'in') wantSpeed = dist > 520 ? 84 : 58;
    else if (this.phase === 'hold') wantSpeed = 7;
    else wantSpeed = -24;
    if (this.hurtT > 0) wantSpeed = Math.min(wantSpeed, this.earlyBomb ? -40 : -20);
    /* v3.54.4：高难度航线更凶（106 m/s）—— 更快压到投弹距离 = 更快松手、更难被提前打死 */
    if (this.bombRunT > 0 && this.hurtT <= 0) wantSpeed = Math.max(wantSpeed, this.earlyBomb ? 106 : 96);   // 投弹航线：压上去

    // 悬停段的缓慢侧移（机头仍对目标 → 射击判定不受影响）；投弹航线走直线
    this.orbitT += dt;
    this.targetStrafe = (this.phase === 'hold' && this.bombRunT <= 0) ? Math.sin(this.orbitT * 0.55) * 11 : 0;

    // 瞄准：按真实弹道飞行时间打提前量（打的是机枪，弹速 ≈ 880）
    const flyT = BULLET_DRAG_Q > 0
      ? (Math.exp(BULLET_DRAG_Q * dist) - 1) / (BULLET_DRAG_Q * BULLET_MUZZLE)
      : dist / BULLET_MUZZLE;
    _hv.copy(mePos).addScaledVector(this._tv, Math.min(0.9, flyT));

    return { aimPoint: _hv, wantSpeed, mode: 'attack' };
  }
}
