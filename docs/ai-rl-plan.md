# AI 对手强化学习方案（实施手册）

> 目标读者：未来的我（或接手的人）。
> 目标：把"只会按固定规则打"的练习 AI，升级成能自己学战术、并且**像人**的对手。
>
> 本文不是论文，是施工图：每一步做什么、改哪些文件、怎么验收、坑在哪。
> 结论先给：**能做成，但 90% 的工作量在"无头仿真"，不在强化学习本身。**
> 如果只想解决"死板"，先做第 10 节的 A / B 两条路线，性价比高一个数量级。

---

## 0. 一页速览

| 阶段 | 内容 | 产出 | 估时（业余） |
|---|---|---|---|
| P0 | 无头仿真（固定 dt + 种子随机 + 伪 DOM） | `node sim/run.js --steps 600` 能跑完一局 | 3~5 天 |
| P1 | 环境 API + 批量并行 + 仿真保真度自检 | 每秒 ≥ 10k 决策步 | 2~3 天 |
| P2 | 1v1 狗斗 PPO 自博弈 | 能打赢 `AirBot` 的 checkpoint | 1~2 周 |
| P3 | 难度分级 + 集成 + 体感调优 | 3 档练习对手 | 3~5 天 |
| 可选 | 参数进化（CMA-ES）/ 行为克隆 | 一周内见效的"不那么呆" | 3~5 天 |

**先做 P0。** 它不浪费：改平衡数值（比如坦克倍率表）时，"改一个数跑 1000 局看胜率"这件事现在做不了，P0 做完就能。

---

## 1. 现状盘点

### 1.1 AI 代码分布

| 文件 | 内容 |
|---|---|
| `js/ai.js` | `Bot`（飞机）/ `AAGunBot`（防空车）基类：目标选择、`tactics()` 状态机（attack/egress/evade）、`swayOffset()` 手抖、`fireInterval` |
| `js/modes/air/ai.js` | `AirBot`：能量战/脱离逻辑 |
| `js/modes/heli/ai.js` | `HeliBot`：接近 → 悬停压制 → 后退（无 egress） |
| `js/modes/tank/ai.js` | `TankBot`：阶梯解算瞄准（1.4~2.4s 一次）+ 手抖 + 倒车 |
| `js/loop.js` | AI 的"开火决策"其实在这里：目标筛选、二号武器（火箭/航弹/高爆）的发射条件、弹道提前量 |
| `js/modes/*/index.js` | `MODE.botFire` / `MODE.botFireGround`（模式专属副武器）、`MODE.update`、`MODE.tick` |

### 1.2 现在为什么"死板"

不是 AI 不够强，而是**它的行为空间太小**：

- `tactics()` 只有三个状态（攻击 / 脱离 / 规避），进入条件写死；
- 瞄准 = 目标位置 + 固定前置量 + 正弦手抖，没有假动作、没有诱骗、没有能量管理；
- 开火间隔固定（喷气 0.6~1.2s、坦克 7~11s），没有"故意不打等你露头"；
- 2 号武器有"开局 9 秒保护""200~800m 才发射"这类硬编码窗口。

这些参数**故意**留了手感（手抖、首发 ×1.8、目标 +1.45m 的瞄准高度）。任何学习方案都必须保留这层"人味"，否则训出来的是外挂。

### 1.3 为什么这个项目适合做

1. **AI 只在房主跑**：客户端只看 20Hz 快照，推理开销只落在一台机器上。
2. **仿真便宜**：没有渲染时一次 `tick` 是 0.05~0.2ms 量级，单个 CPU 核每秒能跑几万步。
3. **模型可以极小**：1v1 狗斗的观测 40~60 维、动作 4~6 维，64×64 MLP ≈ 1 万参数 ≈ 40KB JSON，用 30 行手写矩阵乘法就能推理 —— 不违反"零外部依赖"。

---

## 2. 目标与验收标准

"更好的练习对手" ≠ "更强的对手"。验收按这四条，缺一不可：

| 指标 | 目标 | 怎么测 |
|---|---|---|
| 强度可调 | 三档：新手能赢 / 老手五五开 / 高手也吃力 | 每档 vs 人类 20 局胜率 |
| 不呆板 | 单局内至少出现 2 种不同战术（佯攻、脱离再进入、绕侧） | 人工看 5 局录像 + 统计"交战间隔方差" |
| 不作弊 | 不做人类做不到的事（瞬时反应、全图透视、完美前置） | 观测加噪 + 动作延迟（见 5.2） |
| 可解释 | 出问题时能看到它在干什么（状态机标签 / 动作分量） | 调试 HUD 打印 |

反例：一个胜率 95%、每局都在 800m 外绕圈不交战的 AI —— 指标全废。

---

## 3. 总体架构

```
训练侧（离线，不进发布包）              运行侧（进游戏）
┌───────────────────┐                ┌──────────────────────────┐
│ Python: PPO 训练器 │  obs/act IPC   │ 浏览器：脚本 AI（现状）    │
│  ↓ 梯度            │ ←──────────→   │ 或 NN 推理（js/ai-nn.js） │
│ 权重 JSON（40KB）  │ ─────────────→ │ 只在房主跑，10Hz 决策      │
└───────────────────┘                └──────────────────────────┘
        ↑
┌───────────────────┐
│ Node 无头仿真 ×N   │  ← 同一份 js/ 代码，没有渲染/音频/DOM
└───────────────────┘
```

关键原则：**训练和运行共用同一份物理代码**。不要用 Python 重写弹道 —— 两份实现必然漂移，训出来的策略一上线就废。

---

## 4. P0：无头仿真（所有路线的前置）

### 4.1 把 `tick()` 拆成 `step(dt)`

现状（`js/loop.js:362`）：

```js
function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.05);   // 可变步长 + rAF 驱动
  ...
}
```

改成：

```js
function tick() { requestAnimationFrame(tick); step(Math.min(clock.getDelta(), 0.05)); }

export function step(dt) {          // ← 原 tick 主体，一行都不改
  ...
}
```

验收：浏览器里行为完全不变；Node 里 `import { step } from '../js/loop.js'` 能手动推进。

### 4.2 剥离渲染 / 音频 / DOM

`js/core.js` 在导入时就 `new THREE.WebGLRenderer()` 和 `new AudioEngine()`，Node 里必炸。加一个开关（**最小侵入，不要改 40 个 import 点**）：

```js
// js/core.js 顶部
export const HEADLESS = (typeof window === 'undefined') || !!globalThis.__SD_HEADLESS__;

export const canvas   = HEADLESS ? null : document.getElementById('c');
export const renderer = HEADLESS ? null : new THREE.WebGLRenderer({ canvas, antialias: true });
export const effects  = HEADLESS ? makeNoopEffects() : new Effects(scene);   // 粒子全部 no-op
export const audio    = HEADLESS ? makeNoopAudio()   : new AudioEngine();
```

- `Effects` 的构造函数会 `document.createElement('canvas')` 做发光贴图 → 无头必须整个替换成 no-op（`update(){}` / `explosion(){}` / `shake(){}` …）。
- `AudioEngine` 依赖 Web Audio → 同样 no-op。
- `scene` / `camera` 可以保留真 three.js 对象（不渲染就行，`Vector3` 运算照常用）。

DOM 兜底：写一个 `sim/dom-stub.js`（约 80 行）给 `document.getElementById` 返回一个万能假元素：

```js
const fakeEl = () => new Proxy({ style:{}, classList:{ add(){}, remove(){}, toggle(){}, contains(){return false} },
  textContent:'', innerHTML:'', dataset:{}, appendChild(){}, removeChild(){}, querySelector(){return null},
  querySelectorAll(){return []}, addEventListener(){}, removeEventListener(){}, getBoundingClientRect(){return {left:0,top:0,width:1,height:1}} },
  { get:(t,k)=> (k in t ? t[k] : (()=>{})) });
```

再补 `global.window`、`localStorage`（内存 Map）、`navigator`、`requestAnimationFrame`（空实现）。

> 长期方案：把 `canvas/renderer/effects/audio` 抽成 `js/platform.js` 两套实现。短期不建议 —— 14 个文件、二十几处 import 都要改，diff 会撑得很大，收益不匹配。

### 4.3 随机数种子化（决定能不能复现）

`js/ai.js` / `js/loop.js` / `js/combat.js` / 各模式 `ai.js` 里共 **38 处 `Math.random`**（其中一部分是粒子特效，可以不动），凡是会影响实体状态的都要换成种子 RNG，否则同策略跑两次结果不同，训练曲线就是噪声。

```js
// js/rng.js
let _s = 1;
export function seed(n) { _s = n >>> 0; }
export function rnd() {                     // mulberry32
  _s |= 0; _s = (_s + 0x6D2B79F5) | 0;
  let t = Math.imul(_s ^ (_s >>> 15), 1 | _s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
```

替换清单（按影响排序）：

| 文件 | 用途 | 是否影响仿真 |
|---|---|---|
| `js/ai.js` | `swayPhase`、`evadeT/evadeDir`、`patrolT` | **是**（瞄准抖动 = 命中率） |
| `js/modes/*/ai.js` | 坦克手抖、直升机 orbit | **是** |
| `js/loop.js`（AI 投弹分支） | 投弹散布（18% 精准 / 0.055 偏移） | **是** |
| `js/combat.js`（`fireAAGun`） | 防空车 AI 炮口抖动 | **是** |
| `js/effects.js` | 粒子初速/方向 | 否（无头已 no-op） |

**不要**把 `Math.random` 全删 —— 粒子那类留着无所谓，只有"会影响实体状态"的必须换。

### 4.4 时钟虚拟化

`performance.now()` 在仿真路径里的用途：`STATE.lastHit.t`（击杀镜头 2.6s 新鲜度）、ping、坦克 `heat` 计时、观战。

做法：新增 `js/clock.js` → `export let simNow = 0; export function advanceClock(dt){ simNow += dt*1000; }`，然后把**仿真路径**里的 `performance.now()` 换成 `simNow`。浏览器里 `simNow` 由 `step(dt)` 累加，和真实时间基本一致，不影响手感。

### 4.5 一进程一个世界（ESM 单例问题）

`js/state.js` 是模块级 `export let` 单例，一个 Node 进程只能有一个世界。**不要**为了并行去把整个 state 重构成 class（工程量巨大）。

用 `worker_threads`：每个 worker 加载一份独立的模块图，互不干扰。

```
main.js ─┬─ worker #0 → 一个 env（一个世界）
         ├─ worker #1 → 一个 env
         └─ worker #N …
```

每个 worker 用共享内存/消息传 `obs/action`；主进程负责和 Python 通信。8 核机器开 8~16 个 worker。

### 4.6 仿真保真度自检（必做）

训出来的策略在浏览器里失效，最常见原因就是"仿真和游戏不是同一个东西"。加一条自动化验收：

1. 固定种子 + 固定动作序列（比如"一直左转 + 开火"600 步）；
2. 浏览器（加 `?fixeddt=1`，强制 `dt=1/60`）与 Node 无头各跑一遍；
3. 每 60 步对 `myPlane.group.position` + 所有实体 hp 做哈希，两边必须逐位相同（浮点用 1e-6 容差）。

这条不通，后面所有训练都是白跑。

---

## 5. 观测 / 动作 / 奖励（先只做 1v1 狗斗）

### 5.1 观测向量（草案，约 50 维）

| 组 | 字段 | 维 |
|---|---|---|
| 自己 | 位置(3)、速度矢量(3)、yaw/pitch/roll(3)、当前速度、hp、弹夹余弹、当前武器 onehot(3) | 15 |
| 目标（机体系） | 相对位置(3)、相对速度(3)、距离、方位角、俯仰角、接近率、目标 hp、目视 LOS(0/1) | 13 |
| 战术量 | 目标相对我的"AoA 优势"（是否在尾后）、我相对目标的高度差、到边界距离、到地面高度、剩余时间 | 5 |
| 记忆（可选） | 上一帧动作(4)、目标可见持续时间、上次开火距今 | 6 |

**归一化**：所有量除以量纲（位置 /1000、速度 /200、角度 /π），统计量（mean/std）**必须和权重一起导出**，否则一次改常量就全崩。

**观测噪声（像人的关键）**：

```js
// 目标位置：以 10Hz 更新 + 角度噪声 ±Ndeg + 0.15s 延迟
seenTarget = lastSeen + noise;   // 噪声幅度 = 难度档位（见 P3）
```

不给噪声，PPO 会学出"完美前置 + 瞬时反应"，人类会觉得在跟外挂打。

### 5.2 动作空间：分层，别让网络直接输出鼠标

**推荐**（收敛快 10 倍，且保持现有手感）：

| 动作 | 范围 | 映射 |
|---|---|---|
| `dirX / dirY` | [-1, 1] | 期望视线方向偏移 → 写 `aimYaw/aimPitch`（受 `TURN_RATE` 限制，飞机自己追） |
| `throttle` | [-1, 1] | → `targetSpeed`（W/S 的模拟量） |
| `fire` | [0,1] | >0.5 开火（仍受 `fireInterval` 节流） |
| `weapon` | 0/1 | 1 号 / 2 号武器（`selectWeapon`） |

决策频率 **10Hz**（每 6 个物理帧一次），动作在两次决策之间保持不变 —— 顺便模拟人类反应延迟。

**不要**做的两件事：
- 直接输出 60Hz 的鼠标增量（高频抖动、训练不稳）；
- 屏幕像素当输入（要 WebGL readback + CNN，成本 ×100，且破坏零依赖）。

### 5.3 奖励（先跑通，再调）

```python
reward = 0
reward += 1.0 * (damage_dealt / 100)        # 打掉的血
reward -= 1.2 * (damage_taken / 100)        # 挨的血（略高于输出 → 鼓励规避）
reward += 0.2 * (closing_speed > 0 and behind_target)   # 占位（尾后接近）
reward -= 0.002                              # 每步时间压力（60Hz → 每秒 -0.12）
reward += +6 if win else (-6 if lose else 0)
reward -= 8 if crashed or out_of_bounds else 0
```

必须加的**反退化**项（不加必翻车）：

1. **交战率下限**：连续 20s 没有开火/受伤 → 每步 -0.01；
2. **脱离惩罚**：距离 > 1200m 且持续增大 → 每步 -0.01；
3. **高度惩罚**：贴地 < 30m 或爬升 > 700m → 每步 -0.005；
4. **回合上限** 180s，超时按血量判（避免"绕圈不输"）。

奖励里所有"事件"都可以从 `hp` 差值算，**不需要改 combat.js 加事件钩子**。

### 5.4 Episode

- 1v1，双方同机型（先只做 `air` 模式，机型/武器一致）；
- 出生点用 `spawnPractice` 的默认布局（`spawn.airY/airZ`）；
- 结束：一方 hp ≤ 0 / 坠地 / 出界 / 超时；
- 每回合重置 `STATE`（复用 `nextRound` 的复位逻辑，见 `js/match.js`）。

---

## 6. 训练管线

### 6.1 结构

```
Python (PyTorch + PPO)  ──obs/act──  Node 主进程  ──worker──  env × N
```

- 通信：`stdin/stdout` 的 JSON 行协议就够（每步几十个 float），或 `msgpack` + 命名管道；
- 批量：每个 worker 连续跑一局，回合结束后 `reset()` 返回初始 obs；
- 训练器只负责 PPO，不碰物理。

### 6.2 超参起点（别一上来就调）

```yaml
algo: PPO
net: [64, 64] tanh
lr: 3e-4            # 线性退火到 1e-5
gamma: 0.99
gae_lambda: 0.95
clip: 0.2
entropy: 0.01       # 0.001 会过早收敛到"绕圈"
batch: 4096 steps
epochs: 4
rollout: 2048 per worker
```

### 6.3 算力预算

| 量 | 估算 |
|---|---|
| 单 env 速度 | 60Hz 物理 ≈ 5k~15k tick/s（无渲染，单核） |
| 8 worker | ≈ 4~10 万 tick/s → 10Hz 决策 ≈ **7k~17k 决策/s** |
| 1M 决策 | 1~2 分钟 |
| 10M 决策（能打的起点） | **20~40 分钟** |
| 50M（自博弈联盟成型） | 2~4 小时 |

一晚上能跑 10 轮左右。**瓶颈是奖励设计，不是算力。**

### 6.4 课程学习（按顺序，别跳）

1. **静止靶**：目标不动、不开火 → 学会瞄准/开火/不撞地（10 万步内收敛）；
2. **弱脚本 AI**：`AirBot` + `swayScale×2`、`fireInterval×2`（50 万步）；
3. **正常脚本 AI**（100 万步）；
4. **自博弈**：对手池 = {脚本 AI, 最近 5 个 checkpoint 随机抽}（1000 万步+）。

第 4 步必须用**冻结池**，不要"永远打最新的自己" —— 会出现石头剪刀布循环，胜率永远在震荡。

---

## 7. 评测

### 7.1 离线指标（每次训练自动跑）

| 指标 | 合格线 |
|---|---|
| vs `AirBot` 胜率 | > 70% |
| vs 上一代 checkpoint 胜率 | 50%±10%（说明还在进步但没崩） |
| 平均交战时长 | < 40s（太长 = 在绕圈） |
| 平均射击次数 / 局 | > 8 次 |
| 撞地/出界率 | < 10% |

### 7.2 人类体感（不可省）

- 至少 5 局真人试玩，记录"是否觉得它在耍赖"；
- 观察是否出现：原地悬停对射、贴地绕圈、永远不正面对头。

---

## 8. 集成到游戏

### 8.1 权重格式（零依赖）

```json
{ "v": 1, "obsMean": [...], "obsStd": [...],
  "layers": [ {"w": [[...]], "b": [...]}, {"w": [[...]], "b": [...]} ] }
```

`js/ai-nn.js` 约 60 行：

```js
export function loadBrain(json) { /* 预转 Float32Array */ }
export function act(brain, obs) {          // 返回 [dirX, dirY, throttle, fire]
  let x = normalize(obs, brain);
  for (const L of brain.layers) x = matmulTanh(L, x);
  return x;
}
```

前向 ≈ 1 万次乘加 / 10Hz → 对帧率无影响。

### 8.2 挂载点

在 `MODE` 上加一个可选字段，**不破坏现有脚本 AI**：

```js
// js/modes/air/index.js
botBrain: 'nn-dogfight-l2',    // 空 = 用脚本 AI
```

`js/loop.js` 的 AI 分支里：

```js
const brain = modeField('botBrain', null);
if (brain && nnReady) { const a = nnAct(brain, buildObs(pl, target)); applyNN(pl, a); }
else { pl.bot.update(dt, target, fireCb); }   // 现有逻辑原样保留
```

**必须保留脚本 AI**：NN 加载失败 / 文件缺失 / 低端设备 → 自动回退。

### 8.3 难度分级

| 档 | checkpoint | 观测噪声 | 动作延迟 | 生效方式 |
|---|---|---|---|---|
| 新手 | 30 万步 | 4° | 4 帧（~66ms） | 同一份权重 + 噪声参数 |
| 老兵 | 100 万步 | 2° | 2 帧 | 同上 |
| 王牌 | 最终 | 1° | 0 | 同上 |

**不要**用"同一个网络调 `temperature`"，那是软的，动作分布会变怪；用"checkpoint + 噪声"最直观。

### 8.4 约束

- **只在房主跑**（现状已如此）：客户端不需要权重，联机不同步 AI 内部状态；
- **体积**：单份权重 ≤ 60KB，按需 `fetch`（不进首屏）；
- **依赖**：训练用 PyTorch，**不发布**；运行时只有 `js/ai-nn.js` 手写矩阵乘法；
- **许可**：stable-baselines3 / CleanRL 都是 MIT，可以直接用来训练；不要把 torch 打包进站点。

---

## 9. 风险与反模式

| 风险 | 表现 | 对策 |
|---|---|---|
| **奖励作弊** | 绕圈不交战、贴地苟活、卡地图边缘 | 交战率下限 + 时间压力 + 出界重罚（5.3） |
| **不公平** | 瞬时反应、完美前置、全图透视 | 观测噪声 + 10Hz 决策 + 动作延迟 |
| **仿真漂移** | 训练里百发百中，游戏里打不中 | 4.6 的状态哈希自检 |
| **不可复现** | 同一配置两次训练曲线差一倍 | 种子 RNG + 虚拟时钟 + 固定 dt |
| **过拟合地图** | 只会在 island 打，换图就废 | 训练时随机地图/出生点（先做单图，P3 再说） |
| **难度失控** | 新手档也打不过 | 训练时留 checkpoint 快照，按胜率选档 |
| **黑箱不可调** | 玩家反馈"它老做 X"却改不了 | 保留 `MODE.botBrain` 开关 + 观测/动作可视化调试 HUD |

---

## 10. 更便宜的替代路线（建议先做）

### A. 参数进化（3~5 天，风险最低）

现有 AI 的"死板"很大程度是参数写死。把下面这些暴露成一张表，用 CMA-ES 刷：

| 参数 | 位置 | 现状 |
|---|---|---|
| `swayScale` | `js/ai.js` / `Bot` | 1 |
| `fireInterval` | 各 `Bot` | 0.6~1.2s |
| `pitchLimit` / `turnRate` | `Bot` | 1.22 rad/s |
| 交战距离窗口 | `loop.js` AI 分支 | 200~800m |
| 脱离时长 / 触发条件 | `Bot.tactics` | 写死 |
| 首发惩罚 | `Bot` | ×1.8 |

流程：

1. P0 的无头仿真跑 N 局（脚本 AI 对脚本 AI，参数不同）；
2. 适应度 = 胜率 × 0.7 + 交战率 × 0.2 - 撞地率 × 0.1；
3. CMA-ES（`cma` 包，或 30 行手写）迭代 200 代；
4. 产物是一张参数表 → 直接改常量，**不改一行逻辑**。

收益：AI 明显变强、不那么呆；风险接近 0；可解释、可手调。

### B. 行为克隆（1~2 周，最像人）

1. 加录像：`?debug=1` 时以 20Hz 记录 `{obs, action}`（玩家输入 + 状态），用现成的 `downloadFile()` 导出 JSONL；
2. 录 2~3 小时自己的对局（或找几个人）；
3. 小 MLP 做监督学习（MSE 或交叉熵），输入同 5.1 的观测；
4. 与脚本 AI 混合：30% 决策走 BC，70% 走脚本 → 立刻有"人类的坏习惯"（提前开火、犹豫、绕后）。

优点：不需要奖励函数，不会奖励作弊；缺点：上限等于被模仿的人。

---

## 11. 里程碑清单

- [ ] **M0** `tick()` 拆 `step(dt)`，浏览器行为不变（回归：五种玩法各跑 30s 无报错）
- [ ] **M1** 无头跑通一局（`node sim/run.js`），无 DOM/WebGL/音频报错
- [ ] **M2** 种子 RNG + 虚拟时钟，同种子两次跑出相同状态哈希
- [ ] **M3** 浏览器 vs 无头 600 步状态哈希一致（1e-6）
- [ ] **M4** `worker_threads` 并行 8 env，≥ 5k 决策/s
- [ ] **M5** 静止靶课程收敛（命中率 > 50%）
- [ ] **M6** 打赢 `AirBot`（胜率 > 70%）
- [ ] **M7** 三档难度 + 噪声参数，真人试玩通过"不作弊"验收
- [ ] **M8** 集成 `js/ai-nn.js`，`MODE.botBrain` 开关 + 自动回退
- [ ] **M9**（可选）扩展到 AAVS / 坦克

---

## 12. 附录

### 12.1 动过的文件（预估）

| 文件 | 改动 | 影响面 |
|---|---|---|
| `js/loop.js` | `tick → step`，AI 分支加 `botBrain` | 大（核心） |
| `js/core.js` | `HEADLESS` 开关 | 中 |
| `js/effects.js` / 新增 `sim/noop.js` | 无头空实现 | 小 |
| `js/ai.js`、`js/modes/*/ai.js` | `Math.random → rnd()` | 中（38 处） |
| 新增 `js/rng.js`、`js/clock.js` | 种子/虚拟时钟 | 小 |
| 新增 `sim/`（不进发布包） | 环境、worker、训练入口 | — |
| 新增 `js/ai-nn.js` | 推理 | 小 |
| `js/modes/*/index.js` | `botBrain` 字段 | 小 |

### 12.2 观测/动作字段速查（现有实体）

```js
// 自己（玩家或 bot 实体）
me.yaw / me.pitch / me.roll / me.speed / me.targetSpeed / me.vel / me.hp / me.alive
myPlane.group.position            // 世界坐标
planeWeapon                        // 'gun' | 'he' | 'rocket' | 'bomb' | 'shot'
magAmmo / magReload                // state.js

// 目标
planes[id].plane.group.position / .hp / .alive
planes[id].bot.speed / .yaw        // 仅本地 AI 有

// 常用工具
forwardOf(ent, out)                // 机头方向
forwardOfTurret(ent, out)          // 炮塔方向（地面）
modeField('groundPitch')           // 俯仰限制
```

### 12.3 参考实现顺序（如果只记得一句话）

> 先把 `tick` 变成 `step(dt)`、把 `Math.random` 变成种子随机 —— 这两件事做完，你就有了一个可以批量跑一千局的游戏；
> 剩下的（观测、奖励、PPO）都是在这个地基上盖房子。

---

_最后更新：2026-11-28 · 对应 v3.33.0_
