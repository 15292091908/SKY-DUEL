// js/practice-units.js — 练习模式编成的公共零件（v3.44）
/*
  3v3 / 5v5 练习要在每个模式里造 N 架 AI 飞机 / N 辆 AI 地面车。
  这些实体的字段结构（tPos/tQuat/tBodyYaw/isBot/bot…）两年来一直靠手写，
  漏一个字段就是"远程同步分支算出 NaN"这类事故（v3.10.6 踩过）。
  所以统一收在这里：模式只负责「造模型 + 造 AI」，实体登记与命名走这两个函数。

  ★ id 约定：第一台机器恒定叫 'bot'（历史契约：HUD / killFeed / 存档脚本都认它），
    之后是 'bot2'、'bot3'…（**不是** bot1，保持「bot = 第一个」的语义不破）。
*/
import * as THREE from 'three';
import { planes, aaguns, botNames } from './state.js?v=1600';

/* ★ 全局自增：两队都要造 AI，用「每队各自从 0 数」会在 3v3 里撞 id
   （友军 'bot' 刚建好就被敌军 'bot' 覆盖 → 友机变成孤儿网格漂在原点，
   场上只剩敌人）。所以 id 统一由这里发号，名字才按队伍各数各的。 */
let _seq = 0;
export function resetBotSeq() { _seq = 0; }
export function nextBotId() { const i = _seq++; return i === 0 ? 'bot' : ('bot' + (i + 1)); }
export function botIdOf(i) { return i === 0 ? 'bot' : ('bot' + (i + 1)); }

/* 登记一架人机飞机。plane = buildAir/buildPlane 的返回值，bot = AI 实例。 */
export function addBotPlane(id, plane, team, slot, bot) {
  if (bot) bot.id = id;      // 模式内部（投弹/霰弹归因）要能报出自己的 id
  planes[id] = {
    id, plane, team, slot,
    alive: true, hp: 100,
    tPos: new THREE.Vector3(), tQuat: new THREE.Quaternion(),
    lastState: 0, isBot: true, bot,
  };
  return planes[id];
}

/* 登记一辆人机地面载具（防空车 / 坦克）。hp 取模式给的血量上限。 */
export function addBotGround(id, aagun, ent, team, slot, hp, bot) {
  if (bot) bot.id = id;      // 同上（坦克 AI 的殉爆归因也用它）
  if (ent) ent.id = id;
  aaguns[id] = {
    id, aagun, ent, team, slot,
    alive: true, hp,
    /* tBodyYaw 必填（v3.10.6）：缺字段会让远程同步分支算出 NaN → 车体/炮塔旋转全 NaN
       → 出膛点 NaN → 这辆车的弹永远不判定碰撞。 */
    tPos: new THREE.Vector3(), tTurretYaw: 0, tTurretPitch: 0, tBodyYaw: 0,
    lastState: 0, isBot: true, bot,
  };
  return aaguns[id];
}

/* 人机显示名：己方 = 练习队友N，敌方 = 练习对手N（v3.46 按用户口径统一用词）。
   击杀播报、观战条、赛后战绩都靠它。
   ★ 不要再用「僚机 / 敌机」——坦克与防空车模式里没有"机"，跨模式用词不当。 */
export function nameBot(id, team, myTeam, index) {
  const mine = (team === myTeam);
  botNames[id] = (mine ? '练习队友' : '练习对手') + (index + 1);
}

/* 队伍编号列表：本队 & 敌方（用于给每个 slot 造单位） */
export function teamsOf(myTeam) { return { mine: myTeam, foe: 1 - myTeam }; }
