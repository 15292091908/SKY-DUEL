# 模式包（js/modes/）—— 自包含、按需加载

**一句话**：大厅、联机传输、引擎、主循环、载具内核是共用库；**每个玩法是一个自己的文件夹**。
大厅只读清单渲染，不写死任何玩法；玩到哪个模式，才动态加载哪个目录。

```
js/
  lobby.js          大厅外壳（渲染药丸/地图/阵营，不含任何玩法名）
  mode.js           读取器 + 装载器（读 js/modes.json → import 模式包）
  modes.json        ⚠ 自动生成，不要手改
  world/            共用世界基础设施（天空/边界/createWorld + common.js）
  modes/
    air/            空战对决（一个完整模式包）
      mode.json     名字 / 排序 / 主题色 / 默认地图
      index.js      游戏内容（MODE：阵营/出生点/菜单/武器/编成函数）
      net.js        联机契约（组队/地面载具/同步字段）
      maps.js       地图目录 + registerMap
      maps/         本模式的地形文件（island.js / city.js）
      lobby.css     本模式的大厅皮肤
    aavs/           防空车突袭（同结构）
    heli/           直升机突袭（同结构）
    heli2/          直升机对决（同结构，maps/oilrig.js）
    tank/           坦克对决（同结构，maps/farm.js；可破坏物 + 地形高度）
docs/
  modes.md          本文档
  modes-template/   新玩法模板（复制到 js/modes/<目录名> 后开工）
```

## 加一个模式（不用改 HTML / lobby.js / mode.js）

1. `cp -r docs/modes-template js/modes/<目录名>`
2. 改 `mode.json`（id / name / order / accent / defaultMap）
3. 改 `index.js`（阵营、出生点、菜单、spawnPractice）与 `net.js`（组队规则）
4. 地形：把 `maps/*.js` 换成自己的地图，在 `maps.js` 里登记
5. `node server/scan-modes.js`（或直接刷新开发服务器）→ 大厅自动多一个药丸

删除模式 = 删掉整个文件夹 → 清单自动少一个。

## 清单为什么需要生成

浏览器不能列目录，静态站点也没有目录索引。`server/scan-modes.js` 扫描
`js/modes/*/mode.json` 生成 `js/modes.json`：

- 开发：`node server/serve.js` 对每次 `/js/modes.json` 请求实时重扫（加/删文件夹立即生效）
- 打包：`node server/pack.js` 自动重扫并把清单带进 `发布/js/modes.json`

## 模式包内各文件职责

| 文件 | 职责 | 会被谁读 |
|---|---|---|
| `mode.json` | 名字、排序、主题色、默认地图、大厅 CSS 文件名 | `server/scan-modes.js` → 清单 → `mode.js` |
| `index.js` | `MODE` 描述符 + `spawnPractice` 等玩法函数 | `mode.js` 动态 import |
| `ai.js` | 本模式独有的 AI 战术（可选；共用基类在 `js/ai.js`） | 本模式 `index.js` |
| `net.js` | `NET`：`hostPrePick / groundTeam / maxSize / sync` | `mode.js` 合并进 MODE |
| `maps.js` | `MAPS` 数组 + `registerMap()` | `mode.js` → `modeDef().maps` → 大厅/世界 |
| `maps/*.js` | 地形（`MAP = { id,name,desc,sky,fog,bounds,build }`） | 该模式的 `maps.js` |
| `lobby.css` | 只作用于 `#menu[data-mode="<id>"]` 的大厅皮肤 | `mode.js` 切模式时注入 |

## 常用模式钩子（按需实现，不实现就走引擎默认）

| 钩子 | 用途 |
|---|---|
| `partDamage(part, base, df)` | 部位倍率（**数据统一在 `js/damage.js`**，本模式只是挂个引用；v3.32.9 起五个模式都走倍率制） |
| `killVerb` | 击杀镜头标题动词（坦克「击毁」，缺省「击落」）；武器名不再显示 |
| `groundRespawnPos(pos, team, slot)` | 地面载具死斗重生点避让（坦克：跳过残骸/活车） |
| `respawnReset(id?)` | 单命重生（默认回退 `roundReset`）：heli2 只补炸弹不动平台，tank 清掉身上的火 |
| `groundDisable` / `groundMobility` / `ammoBlast` | 坦克部位瘫痪（履带 / 发动机 / 炮塔卡死） |
| `hud` / `hideWeaponHud` / `zoomLabel` / `weaponSwitchText` | 本模式 HUD 文案与显隐 |
| `planeWeaponName(w)` | 飞机武器显示名（aavs：`机炮-普通子弹` / `机炮-高爆子弹`），HUD 与切换提示共用 |
| `heMag` / `heAmmo` | 高爆子弹的弹匣容量（默认 30，备弹 ∞，**玩家与 AI 共用**） / 历史字段（v3.34 起 AI 不再有独立备弹，`__heAmmo` 已删除） |
| `tick(dt)` / `update(dt, ctx)` / `sessionEnd()` | 每帧全局逻辑 / 玩家操控时逻辑 / 退出清理 |
| `netEvent(d)` | 本模式的自定义联机事件（`modeEvt` 通道，房主应用后 `relay` 转发；带 `eid` 去重） |

> **v3.45 · 抛壳**：所有载具开火都要抛弹壳，统一走 `effects.casing(pos, dir, kind, iv)`：
> `kind` = `'mg'`（飞机/防空车/直升机共用的机枪壳）/ `'he'`（飞机高爆子弹的红色壳）/
> `'tank_ap'` / `'tank_heat'`（坦克大弹壳，两色区分）/ `'drum'`（直升机霰弹打空后整巢抛下）。
> `iv` 传载具速度，弹壳才会被气流带走；落地/落海 1s 后自动回收，110m 外不生成（距离剔除）。
> 联机时**不要单独发报文**：机枪/高爆靠子弹报文里的 `ck` 字段（`bulletNetParams` 自动带，
> `applyRemoteBullet` 落到远端），坦克炮靠既有的 `shot` 事件，弹巢靠 `modeEvt('drum')`。

> **v3.35 · 同枪管换弹**：共用一根枪管的 1/2 号（aavs 普通↔高爆、tank 穿甲↔燃烧）切换时**不换当前弹夹/炮膛**，
> 只改"打空后装填什么"—— `planeWeapon` / `aagunWeapon` 是玩家的选择，`state.magLoaded` / `ent.tankLoaded`
> 是膛里实际装的弹种。伤害类型、HUD 武器名、瞄准镜读数都读"实际装的"；不同枪管（heli2 机炮↔霰弹、
> 飞机的机炮↔火箭/炸弹）仍各自分仓。
> **v3.36**：装填过程中 1/2 被锁死（`selectWeapon` / `switchAAGunWeapon` 弹「装填中 · 无法切换弹种」）——
> 正在装哪一发就等它装完，装完才能改下一夹/下一发，避免"装到一半改成另一发"变相取消装填。
> **v3.37**：AI 侧同样锁死。`js/ai.js` 的 `MAG_API` 增加 `barrel*`（`barrelLoaded / barrelWant / barrelAmmo`，
> 同枪管单弹仓），aavs 的 AI 飞机不再用 he / gun 两套独立弹仓 —— 开局弹夹是 100 发普通子弹，
> 打空后按选中弹种装填，装填中目标飞远也不能切机炮打断。heli2 副武规则改为"只锁自己这个枪管"
> （霰弹换弹时可切机炮，与玩家不同枪管语义一致）。坦克 AI 本来就在 `tankReload > 0` 时直接返回，无需改动。
> **v3.38**：以上规则全部收进 `js/magazine.js`，玩家与 AI 调同一组函数（状态各自持有）：
> `magSelect` 切弹种（同枪管只改 want / 装填中返回 false）、`magGate` 开火门控、`magUse` 扣弹、
> `magTick` 换弹读条、`magReset` 复位。玩家侧通过 `playerMagSelect / playerMagGate / playerMagUse /
> playerMagTick` 适配 `state.js` 的 `magAmmo / magReload / magLoaded / magSwap`；AI 侧直接持有
> `bot.mag = { ammo, reload, loaded, want, stash }`。**改弹夹规则只改 magazine.js。**

## 练习模式编成（v3.44）

`startPractice(gm, side, map, size, diff)` 会把 **规模** 与 **AI 难度** 一起透传给 `spawnPractice(ctx)`：

| ctx 字段 | 含义 |
|---|---|
| `ctx.side` | 玩家选的阵营编号（0/1） |
| `ctx.teamSize` | **每队单位数** = 练习规模 / 2（1 / 3 / 5） |
| `ctx.difficulty` | `'low' / 'mid' / 'high'`（真正生效是在 match.js 编成后统一调 `applyBotDifficulty`） |

编成要点（照 air / aavs / heli / heli2 / tank 的 `spawnPractice` 抄）：

- 玩家恒占本队 **0 号位**（`nextRound` 用 `spawnPos(team, mySlot, teamSize)` / `aagunSpawnPos(mySlot,…)`
  复位，slot 不一致会在第二回合瞬移）；
- AI 用 `js/practice-units.js` 的 `nextBotId()` 发号（**全局自增**，两队各自从 0 数会撞 id，
  友军刚建好就被敌军覆盖 → 孤儿网格漂在原点）、`addBotPlane / addBotGround` 登记实体、
  `nameBot(id, team, myTeam, idx)` 登记显示名（「僚机 1」「敌机 2」）；
- 难度只读乘数：`js/aidiff.js` 的 `lv(bot, 'swayMul' | 'fireMul' | 'turnMul' | 'dropMul' | 'dotDelta' | …)`。
  **不要**把乘数烘焙进 `bot.swayScale` 之类的字段 —— 各模式 `reset()` 会把它写回默认值，第二回合就失效。

## 共用部分（不要复制进模式包）

`lobby.js / mode.js / match.js / combat.js / netev.js / sdp.js / loop.js / camera.js /
scene3d.js / hud.js / units.js / plane.js / aagun.js / world/` 是引擎与传输层。
模式包只声明"差异"，不复制 WebRTC、物理、命中、渲染这些内核——否则五个模式会各跑一套、
互相打架（2026-10-13 整目录拆两套的教训）。
