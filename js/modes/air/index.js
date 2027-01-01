// js/modes/air/index.js —— 空战对决：**游戏内**专属内容（模式模块）
//
// 谁在用它：js/mode.js 按需动态加载（大厅切到本模式时才加载这个文件）。
// 放这里的 = 只有本模式（或主要是本模式）才需要的东西：
//   阵营卡片 / 大厅文案 / 模式名 / 可选地图集 / 默认地图 / 菜单 3D 展示参数 / 玩法说明。
// 不放这里的 = 两种模式共用的引擎与载具内核（大厅、联机、渲染、循环、飞机/防空车物理与命中）——
//   防空车模式里玩家也能开飞机，两种载具在两种玩法里都真实存在，拆开会把同一套内核复制两份。
//
// 模式包结构（新增模式：复制 docs/modes-template/ 整个目录）：
//   mode.json  名字/排序/主题色/默认地图（由 server/scan-modes.js 扫描成 /js/modes.json）
//   index.js   本文件：玩法内容与函数
//   net.js     联机契约（组队/地面载具/同步字段）
//   maps.js + maps/  本模式的地图目录与地形文件
//   lobby.css  本模式的大厅皮肤（切到本模式时动态注入）
import { AirBot } from './ai.js?v=1630';
import { partDamageAir } from '../../damage.js?v=1630';   // 全游戏部位倍率表（v3.32.9 合表）
import { addBotPlane, nextBotId, nameBot } from '../../practice-units.js?v=1630';   // v3.44 练习编成零件

export const MODE = {

  // ── 大厅 ──
  sides: [                                  // 练习/联机的阵营卡片（side 序号 → 文案）
    { side: 0, name: '🔴 红队', desc: '南侧空域\n向北突进' },
    { side: 1, name: '🔵 蓝队', desc: '北侧空域\n向南压制' },
  ],
  sideLabel: (t) => (t === 1 ? '蓝队' : '红队'),   // 战绩表/名单里的阵营名
  lobbyTitle: '你是主机 · 选择空域',                 // 选图大厅标题
  matchName: '空战对决',                            // 战绩/结算页里的玩法名

  // ── 游戏内容 ──
  // 本模式飞机的二号武器（同时决定 AI 的对地武器）：'rocket' = 机载火箭炮 / 'he' = 高爆子弹
  planeLoadout: 'rocket',
  magReload: 5,
  /* v3.32.9：部位倍率（飞机 3 / 2.5 / 2 / 1）—— 数据统一在 js/damage.js */
  partDamage: partDamageAir,
  spawn: { airY: 280, airZ: 900 },   // 飞机出生高度 / 前后距离（空战：高空对头）
  dropLabels: ['🔴 红队', '🔵 蓝队'],  // 房主拖拽分配阵营时的两个投放框标题

  // ── 菜单 3D 展示场景（飞机停在跑道）──
  menu: {
    world: 'base',
    scene: 'dogfight',
    target: [0, 1.8, -6],
    yaw: 0, pitch: 0.4, dist: 28,
    zoomBase: 28,
    props: [
      { kind: 'plane', color: 0x3fa7ff, pos: [0, 1.3, -6], gear: true, player: true },
    ],
  },

  // 本模式的编成函数（由共用代码在开局时调用；新增玩法只需实现这一个）
  spawnPractice,
};

// 练习模式编成（v3.44：1v1 / 3v3 / 5v5）
// 玩家占本队 0 号位，剩下的位置由 AI 填满 —— 己方是僚机、对面是敌机。
// ctx 由 match.js 提供（含实体工厂、容器、setter 与实时 getter、teamSize）
export function spawnPractice(ctx) {
  const { scene } = ctx;
  const ts = Math.max(1, ctx.teamSize | 0);          // 每队单位数（1 / 3 / 5）
  const myTeam = ctx.side === 1 ? 1 : 0;
  ctx.set.myTeam(myTeam);
  ctx.set.meIsAAGun(false);
  ctx.set.myPlane(ctx.buildPlane(ctx.color.ally)); scene.add(ctx.myPlane.group);
  ctx.set.me(ctx.makeFighter(ctx.myPlane));
  for (const team of [myTeam, 1 - myTeam]) {
    const first = team === myTeam ? 1 : 0;           // 本队 0 号位是玩家，AI 从 1 号开始
    for (let slot = first; slot < ts; slot++) {
      const idx = team === myTeam ? slot - 1 : slot; // 显示名里的序号（僚机/敌机都从 1 数起）
      const id = nextBotId();   // v3.44：全局发号，避免两队 id 撞车
      const fp = ctx.buildPlane(team === myTeam ? ctx.color.ally : ctx.color.foe); scene.add(fp.group);
      const b = new AirBot(fp); b.id = id;           // 空战 AI（js/modes/air/ai.js）
      addBotPlane(id, fp, team, slot, b);
      nameBot(id, team, myTeam, idx);
    }
  }
}

// 托管 AI 补位（仅服务器裁判房主本地调用）：按服务端分配的 id/队伍/槽位创建受 AirBot 控制的飞机并登记进 planes
export function spawnAiUnit(ctx, p) {
  const fp = ctx.buildAir(ctx.color);
  ctx.scene.add(fp.group);
  const b = new AirBot(fp); b.id = p.id;
  return addBotPlane(p.id, fp, p.team, p.slot, b);
}
MODE.spawnAiUnit = spawnAiUnit;

