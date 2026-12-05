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

/* 取系数（AI 内部统一走这里，避免到处写 `bot.aiLv ? bot.aiLv.x : 1`） */
export function lv(bot, field, dflt) {
  const L = bot && bot.aiLv;
  if (!L) return dflt === undefined ? 1 : dflt;
  const v = L[field];
  return v === undefined ? (dflt === undefined ? 1 : dflt) : v;
}
