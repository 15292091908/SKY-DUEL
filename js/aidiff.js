// js/aidiff.js — 练习模式 AI 难度（低 / 中 / 高）v3.44
/*
  设计原则：
  · **不覆盖**各模式自己的手感参数，只给一组乘数/偏移 —— 直升机 AI 的手抖本来就该比喷气机大，
    加难度不能把它的个性抹平，只能在它自己的基数上放大/收紧。
  · 难度存在 `bot.aiLv` 上，而**不是**把乘数烘焙进 turnRate / swayScale：
    HeliDuelBot.reset() 每回合会把 swayScale 重新写回 2.0，烘焙进去会在第二回合悄悄失效。
  · 读的地方只有几处（js/ai.js 的 Bot / AAGunBot，js/modes/tank/ai.js 的 TankBot），
    都用 `lv('xxx')` 取系数，缺省 1 —— 不挂难度的 AI 行为与旧版完全一致。

  三档定位（以空战 1v1 为基准）：
    低：新手能赢。转向慢、手抖翻倍、开火间隔 2 倍、不打火箭弹、几乎不规避、下坠补偿只算 45%。
    中：= v3.43 的现状（所有系数 1），玩家第一次点练习模式看到的就是这个。
    高：会咬人。转向更快、瞄准接近弹道计算机、开火更密、会主动规避、火箭弹照打。
*/
export const AI_LEVELS = {
  low: {
    key: 'low', name: '低', desc: '新手友好',
    turnMul: 0.74,     // 转向速率
    swayMul: 2.1,      // 瞄准手抖（越大越飘）
    fireMul: 2.0,      // 开火间隔倍率
    dropMul: 0.45,     // 弹道下坠补偿（<1 = 打得更低）
    dotDelta: -0.030,  // 对准阈值（越负越松）
    evadeMul: 0.5,     // 规避机动时长
    noRocket: true,    // 不放二号武器
    aimTickMul: 1.8,   // 坦克：解算节奏
    mistake: 0.55,     // 坦克：算错一档的概率
    reactMul: 1.9,     // 坦克：首发反应延迟
  },
  mid: {
    key: 'mid', name: '中', desc: '标准对手',
    turnMul: 1.0, swayMul: 1.0, fireMul: 1.0, dropMul: 1.0, dotDelta: 0,
    evadeMul: 1.0, noRocket: false, aimTickMul: 1.0, mistake: 0.20, reactMul: 1.0,
  },
  high: {
    key: 'high', name: '高', desc: '老练王牌',
    turnMul: 1.24,     // 咬得更死
    swayMul: 0.42,     // 弹着点收紧一半以上
    fireMul: 0.68,     // 点射更密
    dropMul: 1.25,     // 下坠算得更准
    dotDelta: 0.004,   // 对准要求更严 → 出枪窗口更短但更致命
    evadeMul: 1.35,
    noRocket: false,
    aimTickMul: 0.7,
    mistake: 0.05,
    reactMul: 0.55,
  },
};

export const AI_LEVEL_ORDER = ['low', 'mid', 'high'];

export function aiLevel(key) { return AI_LEVELS[key] || AI_LEVELS.mid; }

/* 把难度挂到一台 AI 上。重复调用是幂等的（只改指针）。
   兼容：传 null/undefined → 中档。 */
export function applyBotDifficulty(bot, key) {
  if (!bot) return;
  bot.aiLv = aiLevel(key);
}

/* 练习模式里的「友军加成」（v3.46）
   用户反馈 3v3/5v5 里己方 AI 明显比对面弱：直升机突袭打不过防空车、直升机对决被对面压着打，
   每次都要玩家收尾。两边其实是同一套 AI，差距来自**几何与集火**（见 loop.js 的按槽位分散目标）
   以及"AI 不会像人一样找机会"。
   这里给己方 AI 一层不改变难度的能力补偿：更准一点、出手更快一点、更会规避 ——
   敌人仍按玩家选的难度走，所以挑战性不变，只是僚机不再白给。
   实现上返回一个新的 aiLv 对象（不改动共享的 AI_LEVELS 表）。 */
const ALLY_BIAS = { swayMul: 0.97, fireMul: 0.97, turnMul: 1.02, dotDelta: 0.001, evadeMul: 1.03, aimTickMul: 0.97, mistake: 0.9, reactMul: 0.97 };
/* v3.54.2/3：**地面僚机的补偿要明显更强**。
   用户反馈 5v5 最高难度里自家防空车队友只在开局拿了两个人头，之后一个都打不到 ——
   空中僚机的 0.97 只是"微调"，而防空车打高速横穿目标本来就难，需要的是量级上的补偿。
   v3.54.3：手抖 0.62 → 0.45（再砍三成），目标是在 5v5 高难度下与飞机阵营打到四六开以上。 */
const ALLY_BIAS_GROUND = { swayMul: 0.32, fireMul: 0.92, turnMul: 1.12, dotDelta: 0.004, aimTickMul: 0.9, mistake: 0.7, reactMul: 0.85 };
export function applyAllyBias(bot, isGround) {
  if (!bot || !bot.aiLv) return;
  const L = bot.aiLv;
  const out = Object.assign({}, L);
  const BIAS = isGround ? ALLY_BIAS_GROUND : ALLY_BIAS;
  for (const k in BIAS) {
    /* dotDelta 是"对准阈值偏移"（加性），其余都是乘性 —— 且这两个系数自己就是"越小越好"，
       乘上 <1 的偏置正好变强，不需要取倒数。 */
    out[k] = (k === 'dotDelta') ? (L[k] || 0) + BIAS[k] : (L[k] === undefined ? BIAS[k] : L[k] * BIAS[k]);
  }
  bot.aiLv = out;
}

/* 取系数（AI 内部统一走这里，避免到处写 `bot.aiLv ? bot.aiLv.x : 1`） */
export function lv(bot, field, dflt) {
  const L = bot && bot.aiLv;
  if (!L) return dflt === undefined ? 1 : dflt;
  const v = L[field];
  return v === undefined ? (dflt === undefined ? 1 : dflt) : v;
}
