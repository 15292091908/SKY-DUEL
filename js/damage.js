// js/damage.js —— 全游戏部位倍率表（v3.32.9 合表）
//
// 为什么集中到一份：v3.31 起每个模式各自有一份 damage.js（air/aavs/heli/heli2/tank 五个文件），
// 内容是同一套「基础 × 弹速系数 × 部位倍率」，只是表不同。改一次平衡要开五个文件、还容易漏，
// 所以全部收到这里：**倍率数据在下面这张表里，算法只有一份**（makePartDamage）。
//
// 谁在用：各模式 index.js 把对应的 partDamageXxx 挂到 MODE.partDamage，
// combat.js 的 hostSettleHit（房主权威）与 loop.js 的本地结算都经 modeField('partDamage') 调用。
// 未挂钩子的模式（理论上没有）退回 base × df。
//
// 改倍率只需要动本文件：数值 = 单发基础伤害的倍数，1.0 就是"标准一发"。

/* ================= 空中载具 ================= */
/* 飞机：驾驶舱 3× / 发动机 2.5× / 机翼 2× / 机身 1×（v3.27 基线） */
export const PLANE_MULT = {
  '驾驶舱': 3,
  '发动机': 2.5,
  '左翼': 2,
  '右翼': 2,
  '机身': 1,
};
/* 直升机：驾驶舱 3× / 发动机 2× / 尾梁 1.5× */
export const HELI_MULT = {
  '驾驶舱': 3,
  '发动机': 2,
  '尾梁': 1.5,
};
/* 防空车（守方）：弹药箱 2× / 炮塔 1.3× / 车体 1× */
export const AAGUN_MULT = {
  '弹药箱': 2,
  '炮塔': 1.3,
  '车体': 1,
};

/* ================= 坦克（v3.32.9 穿深制 → 倍率制）=================
   旧版是「穿深 P vs 有效装甲 armor/cos(着角)」的物理模型，玩家看不到数字，只看到
   跳弹/未击穿，体验上跟倍率没区别，却多一层算不明白的随机感。现在统一成倍率：
   **倍率 = 这一块装甲吃多少伤害**，厚的地方倍率低，薄的地方倍率高。

   基础伤害 = 40（`DUEL.shellDmg`，房主侧 wd 夹紧上限也是 40，正好顶格）。

     部位        倍率    单发     设计意图
     车体        0.70    28      默认命中点；4 发击毁（HP 100）
     炮塔        0.32    13      最厚的铸造炮塔；**正面 ±60° 内直接 0（未击穿）**
     炮盾        0.60    24      打穿即卡死（turretJam），伤害不高但很致命
     左/右履带   0.45    18      断带后速度减半、不能朝断侧转
     发动机      0.55    22      熄火，整车动不了（炮塔还能打）
     弹药箱      1.00    40      炮塔尾舱；只有这一发致命才殉爆（22m 范围）

   跳弹按部位给阈值（度，`TANK_RICOCHET`）：装甲越厚越容易跳。旧的全局 72° 让
   "打炮塔"和"打履带"一样容易跳，反而不真实 —— 现在厚甲 46° 就跳，履带要掠到 84°。 */
export const TANK_MULT = {
  '车体': 0.70,
  '炮塔': 0.32,
  '炮盾': 0.60,
  '左履带': 0.45,
  '右履带': 0.45,
  '发动机': 0.55,
  '弹药箱': 1.00,
};
export const TANK_RICOCHET = {   // 超过这个着角 → 跳弹（0 伤害）
  '炮塔': 46,
  '炮盾': 52,
  '车体': 64,
  '弹药箱': 70,
  '发动机': 78,
  '左履带': 84,
  '右履带': 84,
};
/* 炮塔正面的"未击穿"扇区（命中点落在炮塔前方这个半角内 → 倍率 0）。
   侧面/后面仍然吃 0.32 的倍率 —— 想打炮塔就得绕到侧面。 */
export const TANK_TURRET_FRONT_DEG = 60;

/* ================= 一次部位命中的伤害 =================
   @param table 倍率表
   @param part  部位名（弱点表里的 name）
   @param base  单发基础伤害
   @param df    弹速系数（0.2~1.6；坦克恒为 1）
   未知部位按 1×，最低 1 点（"未击穿"由调用方在算伤害之前拦掉，不走这里）。 */
export function makePartDamage(table) {
  return function partDamage(part, base, df) {
    const k = (df === undefined || df === null || !isFinite(df)) ? 1 : df;
    const m = (table[part] === undefined) ? 1 : table[part];
    return Math.max(1, Math.round(base * k * m));
  };
}

/* 各模式挂到 MODE.partDamage 的成品函数 */
export const partDamageAir = makePartDamage(PLANE_MULT);
export const partDamageHeli = makePartDamage({ ...HELI_MULT, ...AAGUN_MULT });
export const partDamageHeli2 = makePartDamage(HELI_MULT);
export const partDamageAAVS = makePartDamage({ ...PLANE_MULT, ...AAGUN_MULT });
export const partDamageTank = makePartDamage(TANK_MULT);
