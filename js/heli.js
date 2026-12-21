// js/heli.js —— MH-6「小鸟」直升机：载具内核（模型 + 视角领先操控）
//
// v3.20 模型重做：旧版是「旋成体 + 一堆直接怼进蒙皮的方块」——
//   机炮吊舱半埋在机腹里、滑橇横撑从蒙皮里穿出来、外挂长凳压在机身上，
//   近距离一眼就能看到部件互相穿插（用户报的"穿模太多"）。
//   新版按「真实装配关系」重建：每个外挂件都有独立的挂架/支座，与机身留出间隙，
//   所有杆件用 rod(端点, 端点) 精确摆放（不再用欧拉角"估"角度），
//   旋转件（炮塔/旋翼/尾桨）的扫掠范围内不放任何其它几何。
//
// 操控：
//   · 鼠标 = 视角（绝对角，1:1）→ 机头缓慢追随视角；小准星恒在屏幕中心 = 弹道方向
//   · W/S 前进 / 后退；A/D 纯横向平移；Q/E 上升 / 下降；可悬停
//   · 姿态：前飞时机头下压（随速度）+ 加速额外低头；转弯/侧移向内侧压坡度
//   · 相机跟"视角"而不是"炮塔"→ 机体追赶时画面不再被拽回（修复一抽一抽）
//   · 所有角度差都做 ±π 归一 → 不会绕远路 / 下一回合原地狂转
import * as THREE from 'three';
import { ensureScopeSkin } from './hud.js?v=1615';   // 开镜外框皮肤（四台载具共用，v3.32.6）
import { Batch, tf, loft, wing, zCyl, rodGeo, ball, paintMat } from './modelkit.js?v=1615';

export const HELI = {
  speedMax: 108, speedBack: -40,
  accel: 1.4,            // 速度响应
  yawRate: 2.2,          // 机体追赶视角的基础角速度
  yawRateMax: 4.6,       // 大偏差时的追赶上限
  aimSens: 0.0021,       // 鼠标 → 视角灵敏度
  pitchMin: -0.85, pitchMax: 0.55,   // 视角俯仰范围（下 / 上）
  climbMax: 20, climbAccel: 2.8,
  strafeMax: 16, strafeAccel: 2.4,
  cruisePitch: 0.17,     // 满速前飞时的机头下压角（弧度）
  accelPitch: 0.010,     // 加速度 → 额外低头系数
  pitchMaxAtt: 0.30,     // 姿态俯仰上限
  rollMax: 0.42,
  rotorSpin: 26, tailSpin: 62,
  hoverBob: 0.035,
};

export const MG_LIMIT = {
  yaw: THREE.MathUtils.degToRad(150),
  pitchUp: THREE.MathUtils.degToRad(55),
  pitchDown: THREE.MathUtils.degToRad(80),
};

const _e = new THREE.Euler();
const _dir = new THREE.Vector3();
const _v1 = new THREE.Vector3();

// 角度归一化到 (-π, π]
export function wrapPi(a) {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}

/* 材质统一压金属度：旧版 metalness 0.6~0.85 的"哑光黑"部件会整块反射天空，
   远景看着像浅蓝色塑料。旋翼/蒙皮这类大面积件必须粗糙。 */
const std = (color, m = 0.25, r = 0.68, extra) => new THREE.MeshStandardMaterial(Object.assign({ color, metalness: m, roughness: r }, extra || {}));

/* =====================================================================
   MH-6 Little Bird（机头朝 -Z，全长 ≈ 8.7m，主旋翼直径 8.0m）
   v3.46 重新建模：机身改「超椭圆截面放样」，旋翼 / 垂尾 / 平尾 / 桨叶走真实翼型，
   蒙皮带接缝 + 铆钉贴图，零件按材质合批（74 个 Mesh → 约 12 个）。
   ★ 所有对外坐标（弱点球 / 枪口 / 炮塔 / 旋翼盘 / 尾桨 / 滑橇 / 挂弹位）与旧版一致。
   ===================================================================== */
export function buildHeli(color, opts) {
  const o = opts || {};
  const group = new THREE.Group();       // 位置 + 航向（yaw/pitch）
  const mesh = new THREE.Group();        // 视觉层（滚转 / 悬停浮动）
  group.add(mesh);

  const team = new THREE.Color(color);
  const hexOf = (c) => '#' + c.getHexString();
  const bodyColor = team.clone().lerp(new THREE.Color(0x1b2320), 0.62);   // 军绿/近黑
  const bodyHex = hexOf(bodyColor);
  const darkHex = hexOf(bodyColor.clone().multiplyScalar(0.62));
  const body = paintMat({ key: 'he' + bodyHex, base: bodyHex, size: 512, seed: 21, panels: [5, 4], grime: 0.45, scratch: 0.25, rough: 0.62, metalness: 0.2, lineAlpha: 0.42 });
  const bodyDark = paintMat({ key: 'hed' + darkHex, base: darkHex, size: 256, seed: 22, panels: [4, 3], grime: 0.5, scratch: 0.25, rough: 0.66, metalness: 0.2 });
  const accent = std(team, 0.3, 0.5, { emissive: team.clone().multiplyScalar(0.16) });
  const metal = std(0x555d66, 0.72, 0.38);
  const tube = std(0x39424a, 0.28, 0.66);
  const dark = std(0x1a2026, 0.18, 0.74);
  const rubber = std(0x101418, 0.12, 0.9);
  const glass = new THREE.MeshStandardMaterial({
    color: 0x8fc4dd, metalness: 0.25, roughness: 0.06,
    transparent: true, opacity: 0.30, side: THREE.DoubleSide, depthWrite: false,
  });
  const suit = std(0x2c3327, 0.05, 0.9);
  const helmet = std(0x23282c, 0.2, 0.5);

  const B = new Batch();

  /* ---------- 1. 机身：超椭圆截面放样（机头 → 尾梁根部），略扁的"蛋形" ---------- */
  const fusSec = [
    { z: -3.05, w: 0.06, h: 0.06, y: -0.06, n: 2 },
    { z: -2.90, w: 0.46, h: 0.44, y: -0.06, n: 2 },
    { z: -2.62, w: 0.86, h: 0.82, y: -0.05, n: 2.1 },
    { z: -2.20, w: 1.24, h: 1.22, y: -0.03, n: 2.2 },
    { z: -1.65, w: 1.56, h: 1.58, y: -0.01, n: 2.3 },
    { z: -1.05, w: 1.70, h: 1.78, y: 0.00, n: 2.35 },
    { z: -0.45, w: 1.72, h: 1.84, y: 0.01, n: 2.35 },
    { z: 0.05, w: 1.66, h: 1.80, y: 0.02, n: 2.35 },
    { z: 0.55, w: 1.42, h: 1.58, y: 0.05, n: 2.3 },
    { z: 0.95, w: 1.06, h: 1.22, y: 0.09, n: 2.25 },
    { z: 1.25, w: 0.66, h: 0.80, y: 0.13, n: 2.2 },
    { z: 1.45, w: 0.42, h: 0.50, y: 0.15, n: 2.1 },
  ];
  B.add(body, loft(fusSec, { segs: 28, uvU: 3, uvV: 4 }), null, 'keep');
  // 机腹龙骨整流罩
  B.add(bodyDark, loft([
    { z: -1.90, w: 0.10, h: 0.06, y: -0.86, n: 2 },
    { z: -1.30, w: 0.34, h: 0.16, y: -0.88, n: 2.4 },
    { z: 0.10, w: 0.34, h: 0.16, y: -0.88, n: 2.4 },
    { z: 0.90, w: 0.12, h: 0.08, y: -0.72, n: 2 },
  ], { segs: 10, uvU: 1, uvV: 1 }), null, 'keep');

  /* ---------- 2. 座舱：气泡风挡（放样穹顶）+ 贴合表面的框条 + 两名机组 ---------- */
  const domeSec = [
    { z: -2.86, w: 0.20, top: 0.02, bot: 0.0, y: 0.28, n: 2 },
    { z: -2.60, w: 0.72, top: 0.26, bot: 0.0, y: 0.34, n: 2 },
    { z: -2.15, w: 1.16, top: 0.56, bot: 0.0, y: 0.42, n: 2.1 },
    { z: -1.60, w: 1.36, top: 0.74, bot: 0.0, y: 0.48, n: 2.2 },
    { z: -1.05, w: 1.34, top: 0.72, bot: 0.0, y: 0.52, n: 2.2 },
    { z: -0.62, w: 1.08, top: 0.50, bot: 0.0, y: 0.58, n: 2.1 },
    { z: -0.40, w: 0.60, top: 0.16, bot: 0.0, y: 0.66, n: 2 },
  ];
  B.add(glass, loft(domeSec, { segs: 22, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  const domeAt = (z) => {
    for (let i = 0; i < domeSec.length - 1; i++) {
      const a = domeSec[i], b = domeSec[i + 1];
      if (z >= a.z && z <= b.z) {
        const k = (z - a.z) / (b.z - a.z);
        return { w: a.w + (b.w - a.w) * k, top: a.top + (b.top - a.top) * k, y: a.y + (b.y - a.y) * k, n: a.n + (b.n - a.n) * k };
      }
    }
    return domeSec[domeSec.length - 1];
  };
  // 框条：风挡中梁 + 两道横框（沿穹顶截面取点连成弧管，贴在玻璃外 1cm）
  for (const fz of [-2.30, -1.55, -0.80]) {
    const s = domeAt(fz), ex = 2 / s.n;
    const pts = [];
    for (let i = 0; i <= 12; i++) {
      const a = (i / 12) * Math.PI;
      const ca = Math.cos(a), sa = Math.sin(a);
      pts.push([Math.sign(ca) * Math.pow(Math.abs(ca), ex) * (s.w / 2 + 0.012), s.y + Math.pow(sa, ex) * (s.top + 0.012), fz]);
    }
    for (let i = 0; i < pts.length - 1; i++) B.add(dark, rodGeo(pts[i], pts[i + 1], 0.022, 0.022, 5));
  }
  // 风挡中梁（沿机身轴线的一道细梁）
  for (let i = 0; i < domeSec.length - 1; i++) {
    const a = domeSec[i], b = domeSec[i + 1];
    B.add(dark, rodGeo([0, a.y + a.top + 0.012, a.z], [0, b.y + b.top + 0.012, b.z], 0.020, 0.020, 5));
  }
  // 舱底沿（玻璃与机身交界的一圈压条）
  for (const s of [-1, 1]) {
    for (let i = 0; i < domeSec.length - 1; i++) {
      const a = domeSec[i], b = domeSec[i + 1];
      B.add(dark, rodGeo([s * a.w / 2, a.y + 0.01, a.z], [s * b.w / 2, b.y + 0.01, b.z], 0.028, 0.028, 5));
    }
  }
  // 机组（左右各一）：座椅 + 躯干 + 头盔 + 护目镜
  for (const s of [-1, 1]) {
    B.add(dark, new THREE.BoxGeometry(0.46, 0.62, 0.10), tf([s * 0.36, 0.34, -1.02], [0.10, 0, 0]));
    B.add(suit, new THREE.BoxGeometry(0.42, 0.40, 0.26), tf([s * 0.36, 0.26, -1.26], [0.08, 0, 0]));
    B.add(helmet, ball(0.155, 12, 9), tf([s * 0.36, 0.60, -1.24], [0, 0, 0], [1, 0.95, 1.05]));
    B.add(dark, new THREE.BoxGeometry(0.21, 0.07, 0.05), tf([s * 0.36, 0.60, -1.39]));
  }
  // 仪表板罩（风挡下方）
  B.add(bodyDark, loft([
    { z: -2.55, w: 0.70, top: 0.06, bot: 0.0, y: 0.40, n: 2.4 },
    { z: -2.25, w: 1.00, top: 0.14, bot: 0.0, y: 0.50, n: 2.4 },
    { z: -2.05, w: 1.00, top: 0.10, bot: 0.0, y: 0.54, n: 2.4 },
  ], { segs: 12, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  /* 舱门框（机身两侧的暗色门缝）
     v3.49：以前是固定 x=0.845 / 0.86 的竖杆 —— 但机身在 z=-1.95 处半宽只有 ≈0.70，
     这两根杆就悬在蒙皮外侧 0.14m，从侧面/上方看是"机身左右各飘着一根黑棍"（用户反馈）。
     现在按机身的超椭圆截面逐点求宽度，门缝贴着蒙皮走。 */
  const hullAt = (z) => {
    const f = fusSec;
    if (z <= f[0].z) return f[0];
    if (z >= f[f.length - 1].z) return f[f.length - 1];
    for (let i = 0; i < f.length - 1; i++) {
      const a = f[i], b = f[i + 1];
      if (z >= a.z && z <= b.z) {
        const k = (z - a.z) / ((b.z - a.z) || 1);
        return { w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k, y: a.y + (b.y - a.y) * k, n: a.n + (b.n - a.n) * k };
      }
    }
    return f[f.length - 1];
  };
  const hullX = (z, y) => {
    const q = hullAt(z);
    const hy = Math.max(1e-4, q.h / 2);
    const u = Math.min(0.99, Math.abs((y - q.y) / hy));
    return (q.w / 2) * Math.pow(Math.max(0.001, 1 - Math.pow(u, q.n)), 1 / q.n);
  };
  for (const s of [-1, 1]) {
    for (const [z, ys] of [[-1.95, [0.44, 0.24, 0.02, -0.20, -0.42]], [-0.85, [0.48, 0.28, 0.04, -0.20, -0.46]]]) {
      const pts = ys.map((y) => [s * (hullX(z, y) - 0.006), y, z]);
      for (let i = 0; i < pts.length - 1; i++) B.add(dark, rodGeo(pts[i], pts[i + 1], 0.013, 0.013, 4));
    }
  }

  /* ---------- 3. 发动机舱 / 主减速器 / 排气 ---------- */
  B.add(body, loft([
    { z: -0.55, w: 0.50, top: 0.10, bot: 0.0, y: 0.78, n: 2.4 },
    { z: -0.20, w: 0.84, top: 0.30, bot: 0.0, y: 0.80, n: 2.6 },
    { z: 0.55, w: 0.92, top: 0.36, bot: 0.0, y: 0.74, n: 2.6 },
    { z: 1.10, w: 0.70, top: 0.28, bot: 0.0, y: 0.60, n: 2.5 },
    { z: 1.42, w: 0.36, top: 0.14, bot: 0.0, y: 0.46, n: 2.3 },
  ], { segs: 16, uvU: 2, uvV: 2 }), null, 'keep');
  // 主减速器（旋翼桅杆基座）
  B.add(metal, new THREE.BoxGeometry(0.52, 0.16, 0.52), tf([0, 1.06, -0.52]));
  B.add(dark, new THREE.CylinderGeometry(0.20, 0.26, 0.14, 12), tf([0, 1.14, -0.52]));
  // 进气格栅（发动机舱两侧）
  for (const s of [-1, 1]) {
    for (let i = 0; i < 4; i++) B.add(dark, new THREE.BoxGeometry(0.02, 0.05, 0.34), tf([s * 0.47, 0.86 + i * 0.05, 0.20]));
  }
  // 排气：右侧向后上方
  B.add(dark, rodGeo([0.30, 0.86, 0.70], [0.52, 0.98, 1.26], 0.15, 0.13, 10));
  B.add(metal, new THREE.TorusGeometry(0.135, 0.024, 6, 14), tf([0.52, 0.98, 1.26], [Math.PI / 2 - 0.30, 0, 0.22]));
  // 机身两侧队伍色识别条（贴在蒙皮外侧）
  for (const s of [-1, 1]) B.add(accent, new THREE.BoxGeometry(0.02, 0.06, 2.2), tf([s * 0.865, 0.10, -0.90]));

  /* ---------- 4. 尾梁 + 垂尾 + T 型平尾 + 尾桨（整段挂在 tailBoom 组） ---------- */
  const tailBoom = new THREE.Group();
  mesh.add(tailBoom);
  const TB = new Batch();
  TB.add(body, loft([
    { z: 1.30, w: 0.44, h: 0.50, y: 0.15, n: 2.1 },
    { z: 2.20, w: 0.36, h: 0.40, y: 0.17, n: 2.1 },
    { z: 3.60, w: 0.28, h: 0.31, y: 0.19, n: 2.1 },
    { z: 5.00, w: 0.22, h: 0.24, y: 0.20, n: 2.0 },
    { z: 5.72, w: 0.16, h: 0.18, y: 0.20, n: 2.0 },
  ], { segs: 14, uvU: 2, uvV: 3 }), null, 'keep');
  // 尾梁上的传动轴整流罩
  TB.add(bodyDark, loft([
    { z: 1.40, w: 0.14, top: 0.05, bot: 0.0, y: 0.40, n: 2 },
    { z: 3.00, w: 0.12, top: 0.04, bot: 0.0, y: 0.36, n: 2 },
    { z: 5.20, w: 0.09, top: 0.03, bot: 0.0, y: 0.32, n: 2 },
  ], { segs: 8, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  // 垂尾（翼型，后掠）+ 顶帽（队伍色）
  TB.add(body, wing([
    { x: 0, y: 0.18, z: 5.22, c: 0.62, t: 0.12 },
    { x: 0, y: 0.62, z: 5.36, c: 0.52, t: 0.11 },
    { x: 0, y: 1.06, z: 5.52, c: 0.42, t: 0.10 },
    { x: 0, y: 1.34, z: 5.66, c: 0.30, t: 0.09 },
  ], { K: 6, vertical: true, uvU: 1, uvV: 1 }), null, 'keep');
  TB.add(accent, wing([
    { x: 0, y: 1.34, z: 5.66, c: 0.30, t: 0.09 },
    { x: 0, y: 1.48, z: 5.76, c: 0.20, t: 0.09 },
  ], { K: 6, vertical: true, uvU: 1, uvV: 1 }), null, 'keep');
  // T 型平尾（翼型）+ 两端端板
  const hStab = [
    { x: 0, y: 1.22, z: 5.40, c: 0.42, t: 0.10 },
    { x: 0.55, y: 1.22, z: 5.44, c: 0.38, t: 0.10 },
    { x: 0.92, y: 1.22, z: 5.48, c: 0.33, t: 0.09 },
  ];
  TB.add(body, wing(hStab, { K: 6, uvU: 1, uvV: 1 }), null, 'keep');
  TB.add(body, wing(hStab.map((s) => Object.assign({}, s, { x: -s.x })), { K: 6, uvU: 1, uvV: 1 }), null, 'keep');
  for (const s of [-1, 1]) TB.add(dark, new THREE.BoxGeometry(0.05, 0.16, 0.30), tf([s * 0.95, 1.22, 5.64]));
  // 尾撑斜杆 + 尾橇
  TB.add(tube, rodGeo([0, 0.32, 4.90], [0, 1.18, 5.52], 0.026, 0.026, 6));
  TB.add(tube, rodGeo([0, 0.14, 5.55], [0, -0.18, 5.86], 0.022, 0.022, 6));
  // 尾桨减速器
  TB.add(metal, new THREE.CylinderGeometry(0.11, 0.13, 0.22, 10), tf([-0.16, 0.92, 5.62], [0, 0, Math.PI / 2]));
  TB.build(tailBoom, { name: 'heli-tail' });

  // 尾桨（左侧）：桨毂 + 2 叶（翼型），绕 X 轴转
  const tail = new THREE.Group(); tail.position.set(-0.28, 0.92, 5.62); tailBoom.add(tail);
  const TR = new Batch();
  TR.add(dark, new THREE.CylinderGeometry(0.07, 0.07, 0.14, 10), tf([0, 0, 0], [0, 0, Math.PI / 2]));
  const tBlade = wing([
    { x: 0.06, y: 0, z: -0.045, c: 0.09, t: 0.14 },
    { x: 0.30, y: 0, z: -0.055, c: 0.11, t: 0.12 },
    { x: 0.62, y: 0, z: -0.040, c: 0.08, t: 0.12 },
  ], { K: 5, camber: 0.03, uvU: 1, uvV: 1 });
  tBlade.rotateX(0.35);
  tBlade.rotateZ(Math.PI / 2);          // 展向 X → Y
  for (let i = 0; i < 2; i++) TR.add(dark, tBlade, tf([0, 0, 0], [i * Math.PI, 0, 0]));
  TR.build(tail, { name: 'heli-tailrotor' });

  /* ---------- 5. 滑橇起落架：橇管 + 前后各两根斜撑 + 横管 + 踏板 ---------- */
  const SKID_Y = -1.26, SKID_X = 0.78;
  for (const sx of [-1, 1]) {
    const x = sx * SKID_X;
    B.add(tube, rodGeo([x, SKID_Y, -1.05], [x, SKID_Y + 0.06, 1.10], 0.052, 0.052, 8));
    B.add(tube, rodGeo([x, SKID_Y + 0.06, -1.05], [x, SKID_Y + 0.34, -1.72], 0.05, 0.05, 8));
    B.add(tube, rodGeo([x, SKID_Y + 0.06, 1.10], [x, SKID_Y + 0.30, 1.58], 0.048, 0.048, 8));
    B.add(tube, rodGeo([x, SKID_Y, -0.60], [sx * 0.42, -0.80, -0.60], 0.042, 0.042, 8));
    B.add(tube, rodGeo([x, SKID_Y, 0.82], [sx * 0.42, -0.78, 0.82], 0.042, 0.042, 8));
    B.add(rubber, new THREE.BoxGeometry(0.10, 0.04, 0.16), tf([x, SKID_Y - 0.02, -1.70]));
    B.add(rubber, new THREE.BoxGeometry(0.10, 0.04, 0.16), tf([x, SKID_Y + 0.02, 1.10]));
    // 踏板（橇管与机身之间的小踏板）
    B.add(dark, new THREE.BoxGeometry(0.22, 0.03, 0.34), tf([sx * 0.66, -1.02, -0.10]));
    B.add(tube, rodGeo([sx * 0.66, -1.02, -0.10], [sx * 0.60, -0.86, -0.10], 0.02, 0.02, 6));
  }
  B.add(tube, rodGeo([-SKID_X, SKID_Y, -0.60], [SKID_X, SKID_Y, -0.60], 0.038, 0.038, 8));
  B.add(tube, rodGeo([-SKID_X, SKID_Y, 0.82], [SKID_X, SKID_Y, 0.82], 0.038, 0.038, 8));

  /* ---------- 6. MH-6 外挂长凳（特种部队侧座）：挂架 + 座板 + 靠背 ---------- */
  if (o.benches !== false) {
    for (const s of [-1, 1]) {
      B.add(bodyDark, new THREE.BoxGeometry(0.34, 0.05, 1.05), tf([s * 0.99, -0.60, -0.62]));
      B.add(bodyDark, new THREE.BoxGeometry(0.04, 0.26, 1.05), tf([s * 1.14, -0.46, -0.62]));
      B.add(metal, rodGeo([s * 1.13, -0.34, -1.05], [s * 0.72, -0.28, -1.05], 0.02, 0.02, 6));
      B.add(metal, rodGeo([s * 1.13, -0.34, -0.20], [s * 0.72, -0.28, -0.20], 0.02, 0.02, 6));
      B.add(metal, rodGeo([s * 0.98, -0.58, -1.02], [s * 0.66, -0.82, -1.02], 0.022, 0.022, 6));
      B.add(metal, rodGeo([s * 0.98, -0.58, -0.22], [s * 0.66, -0.82, -0.22], 0.022, 0.022, 6));
      // 挂弹架（makeHeli 会把航弹挂在 (±1.18, -0.56, 0.45)）
      B.add(metal, rodGeo([s * 0.78, -0.44, 0.45], [s * 1.10, -0.50, 0.45], 0.03, 0.03, 6));
      B.add(dark, new THREE.BoxGeometry(0.10, 0.05, 0.34), tf([s * 1.16, -0.49, 0.45]));
    }
  }

  /* ---------- 7. 主旋翼：桅杆 + 倾斜盘 + 桨毂 + 5 叶（翼型）+ 桨盘 ---------- */
  B.add(metal, new THREE.CylinderGeometry(0.075, 0.10, 0.62, 10), tf([0, 1.34, -0.52]));
  B.add(dark, new THREE.CylinderGeometry(0.20, 0.20, 0.05, 14), tf([0, 1.30, -0.52]));       // 倾斜盘
  for (let i = 0; i < 5; i++) {                                                                // 变距拉杆
    const a = (i * Math.PI * 2) / 5;
    B.add(metal, rodGeo([Math.sin(a) * 0.20, 1.30, -0.52 + Math.cos(a) * 0.20], [Math.sin(a) * 0.26, 1.60, -0.52 + Math.cos(a) * 0.26], 0.012, 0.012, 5));
  }
  const prop = new THREE.Group(); prop.position.set(0, 1.62, -0.52); mesh.add(prop);
  const RB = new Batch();
  RB.add(dark, new THREE.CylinderGeometry(0.15, 0.17, 0.18, 12), tf([0, 0, 0]));
  RB.add(metal, new THREE.CylinderGeometry(0.09, 0.09, 0.26, 10), tf([0, 0.02, 0]));
  const mBlade = wing([
    { x: 0.30, y: 0, z: -0.11, c: 0.20, t: 0.14 },
    { x: 0.90, y: 0, z: -0.14, c: 0.27, t: 0.12 },
    { x: 2.20, y: 0, z: -0.14, c: 0.27, t: 0.11 },
    { x: 3.40, y: 0, z: -0.13, c: 0.26, t: 0.10 },
    { x: 3.92, y: 0, z: -0.11, c: 0.22, t: 0.09 },
  ], { K: 6, camber: 0.03, uvU: 1, uvV: 3 });
  mBlade.rotateX(0.10);                    // 桨叶安装角
  for (let i = 0; i < 5; i++) {
    const a = (i * Math.PI * 2) / 5;
    const dx = Math.cos(a), dz = -Math.sin(a);      // 桨叶展向（几何体沿 +X，绕 Y 转 a）
    RB.add(dark, mBlade, tf([0, 0, 0], [0, a, 0]));
    // 桨叶夹头 + 桨尖（队伍色）
    RB.add(metal, new THREE.BoxGeometry(0.34, 0.07, 0.12), tf([dx * 0.24, 0, dz * 0.24], [0, a, 0]));
    RB.add(accent, new THREE.BoxGeometry(0.16, 0.045, 0.20), tf([dx * 3.88, 0, dz * 3.88], [0, a, 0]));
  }
  RB.build(prop, { name: 'heli-rotor' });
  // 旋翼盘（极淡，告诉玩家桨叶范围）
  const tipRing = new THREE.Mesh(
    new THREE.CylinderGeometry(3.92, 3.92, 0.012, 40, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xbcd2e4, transparent: true, opacity: 0.05, side: THREE.DoubleSide, depthWrite: false }));
  prop.add(tipRing);

  /* ---------- 8. 光电球 / 天线 / 航行灯 / 割线器 ---------- */
  B.add(dark, ball(0.115, 14, 10), tf([0, -0.06, -2.94]));                 // 机头光电球
  B.add(metal, new THREE.CylinderGeometry(0.05, 0.05, 0.03, 10), tf([0, -0.06, -3.045], [Math.PI / 2, 0, 0]));
  B.add(metal, new THREE.CylinderGeometry(0.011, 0.008, 0.54, 5), tf([0, 0.60, 2.24], [0.26, 0, 0]));   // 鞭状天线
  B.add(dark, new THREE.BoxGeometry(0.03, 0.34, 0.10), tf([0, 1.16, -1.90], [-0.5, 0, 0]));               // 割线器
  const lampR = new THREE.MeshStandardMaterial({ color: 0x8a1f1f, emissive: 0xff2a2a, emissiveIntensity: 2.0 });
  const lampG = new THREE.MeshStandardMaterial({ color: 0x1f7a3a, emissive: 0x2aff5a, emissiveIntensity: 2.0 });
  const lampW = new THREE.MeshStandardMaterial({ color: 0xcfd8e0, emissive: 0xfff2c8, emissiveIntensity: 1.5 });
  const lampB = new THREE.MeshStandardMaterial({ color: 0x8a1f1f, emissive: 0xff3a2a, emissiveIntensity: 2.2 });
  B.add(lampR, ball(0.042, 8, 6), tf([-0.76, 0.06, -2.26]));
  B.add(lampG, ball(0.042, 8, 6), tf([0.76, 0.06, -2.26]));
  B.add(lampW, ball(0.038, 8, 6), tf([0, 0.32, 5.94]));
  B.add(lampB, ball(0.045, 8, 6), tf([0, 1.14, 0.95]));                    // 防撞灯（尾梁上方）

  /* ---------- 9. 机腹炮塔：挂架 + 转座 + 机炮 ----------
     挂架吊在机腹下方（y=-0.86 → -1.06），转座在 y=-1.08，枪管轴 y=-1.13，
     两侧滑橇（y=-1.26 / x=±0.78）之内，扫掠范围与滑橇、蒙皮都不相交。 */
  const mgPod = new THREE.Group(); mgPod.position.set(0, -1.08, -1.42); mesh.add(mgPod);
  B.add(metal, rodGeo([0, -0.84, -1.42], [0, -1.06, -1.42], 0.09, 0.09, 10));       // 挂架（不随炮塔转）
  const MB = new Batch();
  MB.add(metal, new THREE.CylinderGeometry(0.125, 0.125, 0.10, 12), tf([0, 0, 0]));  // 转座
  MB.add(bodyDark, new THREE.BoxGeometry(0.32, 0.26, 0.58), tf([0, -0.06, -0.22]));  // 炮舱
  MB.add(dark, ball(0.15, 14, 10), tf([0, -0.05, -0.52]));                           // 球形耳轴
  // 转管机炮：护套 + 6 根枪管 + 枪口盘
  MB.add(metal, new THREE.CylinderGeometry(0.085, 0.075, 0.26, 10), tf([0, -0.05, -0.66], [Math.PI / 2, 0, 0]));
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    MB.add(dark, zCyl(-1.46, -0.76, 0.016, 0.016, 6), tf([Math.sin(a) * 0.045, -0.05 + Math.cos(a) * 0.045, 0]));
  }
  MB.add(metal, new THREE.CylinderGeometry(0.070, 0.070, 0.04, 10), tf([0, -0.05, -1.18], [Math.PI / 2, 0, 0]));
  MB.add(metal, new THREE.CylinderGeometry(0.062, 0.062, 0.05, 10), tf([0, -0.05, -1.45], [Math.PI / 2, 0, 0]));
  MB.add(metal, new THREE.BoxGeometry(0.09, 0.24, 0.30), tf([0.20, -0.02, -0.16]));  // 供弹盒
  MB.add(dark, rodGeo([0.20, 0.06, -0.30], [0.10, 0.10, -0.52], 0.03, 0.03, 6));     // 弹链
  MB.build(mgPod, { name: 'heli-gun' });
  // 枪口节点（world 用；子弹/枪口焰从这里出）
  const muzzle = new THREE.Object3D(); muzzle.position.set(0, -0.05, -1.54); mgPod.add(muzzle);

  /* ---------- 10. 霰弹吊舱（新模式专用：机身两侧各一具双管） ---------- */
  const shotPods = [];
  if (o.shotgun) {
    for (const s of [-1, 1]) {
      const pod = new THREE.Group();
      pod.position.set(s * 1.02, -0.66, -0.50);
      mesh.add(pod);
      B.add(metal, rodGeo([s * 0.62, -0.52, -0.50], [s * 0.88, -0.64, -0.50], 0.045, 0.045, 8));
      const SB = new Batch();
      SB.add(bodyDark, loft([
        { z: -0.42, w: 0.26, h: 0.24, n: 2.6 },
        { z: -0.30, w: 0.30, h: 0.28, n: 2.8 },
        { z: 0.30, w: 0.30, h: 0.28, n: 2.8 },
        { z: 0.44, w: 0.20, h: 0.20, n: 2.4 },
      ], { segs: 12, uvU: 1, uvV: 1 }), null, 'keep');
      SB.add(dark, zCyl(-1.06, -0.36, 0.034, 0.034, 8), tf([s * 0.06, -0.03, 0]));
      SB.add(dark, zCyl(-1.06, -0.36, 0.028, 0.028, 8), tf([s * 0.06, 0.05, 0]));
      SB.add(metal, new THREE.BoxGeometry(0.14, 0.20, 0.05), tf([s * 0.06, 0.01, -0.44]));
      SB.build(pod, { name: 'heli-shotpod' });
      const tip = new THREE.Object3D();
      tip.position.set(s * 0.05, 0.015, -0.98);
      pod.add(tip);
      shotPods.push(tip);
    }
  }

  B.build(mesh, { name: 'heli-body' });

  /* ---------- 弱点（局部坐标，判定球比模型略大一点，便于命中） ----------
     v3.31：判定球只负责几何；伤害倍率由 heli / heli2 模式文件夹的 damage.js 决定
     （驾驶舱 3× / 发动机 2× / 尾梁 1.5×）。 */
  const weakPoints = [
    { name: '驾驶舱', part: 'cockpit', offset: new THREE.Vector3(0, 0.30, -1.80), r: 2.3, _w: new THREE.Vector3() },
    { name: '发动机', part: 'engine', offset: new THREE.Vector3(0, 0.72, 0.35), r: 2.1, _w: new THREE.Vector3() },
    { name: '尾梁', part: 'tail', offset: new THREE.Vector3(0, 0.16, 4.60), r: 2.6, _w: new THREE.Vector3() },
  ];

  // 机头摄像头（枪口视角用）：在机头蒙皮（-3.05）与下颚面板前方
  const gunCam = new THREE.Object3D();
  gunCam.position.set(0, -0.70, -3.38);
  mesh.add(gunCam);

  /* v3.14.7：把「旋翼怎么转」写进模型，远端玩家（别人的客户端里）也能正确转 ——
     旧版 loop.js 对所有远端飞机统一 `prop.rotation.z -= dt*40`（那是螺旋桨的轴向），
     直升机的 prop 是主旋翼盘，绕 z 转会整个盘翻滚 = 防空车玩家看到的"鬼畜旋翼"。
     propAxis/propSpeed/tailSpeed 由 loop.js 的远端插值分支读取。 */
  return {
    group, mesh, prop, weakPoints, shotPods,
    guns: [new THREE.Vector3(0, -1.13, -2.96), new THREE.Vector3(0, -1.13, -2.96)],
    muzzle, mgPod, tail, tailBoom, gunCam,
    propAxis: 'y', propSpeed: HELI.rotorSpin, tailSpeed: HELI.tailSpin,
  };
}

/* ---------- 航空炸弹模型 ---------- */
export function buildBomb() {
  const g = new THREE.Group();
  const dark = std(0x2d333a, 0.55, 0.42);
  const band = std(0xd8a33a, 0.4, 0.5);
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.20, 0.95, 12), dark);
  body.rotation.x = Math.PI / 2; g.add(body);
  const nose = new THREE.Mesh(new THREE.SphereGeometry(0.20, 12, 9), dark);
  nose.scale.z = 1.9; nose.position.z = -0.53; g.add(nose);
  const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.205, 0.205, 0.10, 12), band);
  ring.rotation.x = Math.PI / 2; ring.position.z = -0.26; g.add(ring);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.36, 0.30), dark);
    fin.position.set(Math.sin(a) * 0.24, Math.cos(a) * 0.24, 0.45);
    fin.rotation.z = -a; g.add(fin);
  }
  const lug = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.10, 0.22), std(0x59616a, 0.7, 0.4));
  lug.position.set(0, 0.22, 0.05); g.add(lug);
  return g;
}

/* ---------- 实体 ---------- */
export function makeHeli(plane, opts) {
  const o = opts || {};
  // 机身两侧常驻挂弹（v3.10.5）：与 dropBomb 的 releasePos 同坐标（mesh 层），
  // 投一侧隐藏一侧（dropBomb），回合重置恢复（resetHeli）。
  // 新模式（机炮+霰弹）不需要挂弹 → opts.bombs === false 时整段跳过。
  let bombL = null, bombR = null;
  if (o.bombs !== false) {
    bombL = buildBomb(); bombL.position.set(-1.18, -0.56, 0.45);
    bombR = buildBomb(); bombR.position.set(1.18, -0.56, 0.45);
    plane.mesh.add(bombL); plane.mesh.add(bombR);
  }
  /* v3.34：挂弹也挂到模型上 —— AI 直升机的"实体"就是模型本身（不像玩家有 makeHeli 的
     独立状态对象），投弹后要能隐藏对应一侧的挂弹模型。 */
  plane.bombRack = bombL ? { left: bombL, right: bombR } : null;
  return {
    plane, yaw: 0, pitch: 0, roll: 0, yawVel: 0,
    speed: 0, targetSpeed: 0, vSpeed: 0, strafe: 0,
    hp: 100, alive: true, gunSide: false, rocketSide: 0, kind: 'heli',
    viewYaw: 0, viewPitch: 0, mgYaw: 0, mgPitch: 0,
    vel: new THREE.Vector3(),
    bombs: bombL ? { left: true, right: true } : null,
    bombRack: bombL ? { left: bombL, right: bombR } : null,
    bobPhase: Math.random() * Math.PI * 2,
  };
}

/* ---------- 重置（出生 / 新回合）：视角、姿态、速度全部对齐机头 ---------- */
export function resetHeli(f, yaw) {
  if (!f) return;
  f.yaw = wrapPi(yaw || 0);
  f.pitch = 0; f.roll = 0; f.yawVel = 0;
  f.viewYaw = f.yaw; f.viewPitch = 0;
  f.mgYaw = 0; f.mgPitch = 0;
  f.speed = 0; f.targetSpeed = 0; f.vSpeed = 0; f.strafe = 0;
  if (f.vel) f.vel.set(0, 0, 0);
  if (f.bombs) f.bombs = { left: true, right: true };
  const p = f.plane;
  if (p) {
    if (p.mesh) { p.mesh.rotation.x = 0; p.mesh.rotation.z = 0; }
    if (p.mgPod) { p.mgPod.rotation.set(0, 0, 0); }
    if (p.tailBoom) p.tailBoom.visible = true;
    if (p.tail) p.tail.visible = true;
    if (f.bombRack) { f.bombRack.left.visible = true; f.bombRack.right.visible = true; }   // 新回合挂弹回位
    p.group.quaternion.setFromEuler(_e.set(0, f.yaw, 0, 'YXZ'));
  }
}

/* ---------- 瞄准：鼠标累积绝对视角 → 炮塔限幅 → 大准星 = 机头相对视角偏移 ---------- */
export function aimHeli(f, ctx) {
  const c = ctx || {};
  const k = c.ctlActive ? 1 : 0;
  if (f.viewYaw === undefined) f.viewYaw = f.yaw || 0;
  f.viewYaw = wrapPi(f.viewYaw - (c.rawAccX || 0) * HELI.aimSens * k);
  f.viewPitch = THREE.MathUtils.clamp(
    (f.viewPitch || 0) - (c.rawAccY || 0) * HELI.aimSens * k,
    HELI.pitchMin, HELI.pitchMax);
  // 炮塔相对机身（限幅）
  f.mgYaw = THREE.MathUtils.clamp(wrapPi(f.viewYaw - f.yaw), -MG_LIMIT.yaw, MG_LIMIT.yaw);
  f.mgPitch = THREE.MathUtils.clamp(f.viewPitch - (f.pitch || 0), -MG_LIMIT.pitchDown, MG_LIMIT.pitchUp);
  // 大准星 = 相机相对机身：屏幕坐标偏移（clamp 到边缘内，避免飞出屏幕）
  if (c.setAim) {
    c.setAim(
      THREE.MathUtils.clamp(wrapPi(f.viewYaw - f.yaw), -0.62, 0.62),
      THREE.MathUtils.clamp(f.viewPitch - (f.pitch || 0), -0.5, 0.5));
  }
}

/* ---------- 飞行 ----------
   机头以有限角速度追赶"视角"（不是炮塔）；姿态由速度和加速度决定；存世界速度供投弹继承 */
export function flightHeli(f, dt, ctx) {
  const keys = (ctx && ctx.keys) || {};
  if (f.vSpeed === undefined) f.vSpeed = 0;
  if (f.strafe === undefined) f.strafe = 0;
  if (!f.vel) f.vel = new THREE.Vector3();
  if (f.bobPhase === undefined) f.bobPhase = Math.random() * Math.PI * 2;
  if (f.viewYaw === undefined) f.viewYaw = f.yaw || 0;

  if (ctx && ctx.isBot) {
    /* ---- AI：跟 ai.js 的 HeliBot 给出的目标角飞，保持 55~110m 高度带 ---- */
    const dy = wrapPi((f.targetYaw || 0) - f.yaw);
    const turn = THREE.MathUtils.clamp(dy, -HELI.yawRate * 1.5 * dt, HELI.yawRate * 1.5 * dt);
    f.yaw = wrapPi(f.yaw + turn); f.yawVel = turn / Math.max(dt, 1e-4);
    if (f.targetPitch !== undefined) f.pitch += (THREE.MathUtils.clamp(f.targetPitch, -0.6, 0.6) - f.pitch) * Math.min(1, dt * 3.0);
    /* 速度：Bot.update 已按战术给的 targetSpeed 平滑过（HeliBot.speedLerp = 1.6），
       这里不再二次积分。旧版写死 speedMax*0.72 → AI 不管想悬停还是想后退都永远 78 m/s。 */
    /* 横向漂移：机头仍对着目标（射击判定只看机头），机身缓慢侧移 —— 悬停压制时不会像桩子。 */
    const wantStrafe = THREE.MathUtils.clamp(f.targetStrafe || 0, -HELI.strafeMax, HELI.strafeMax);
    f.strafe += (wantStrafe - f.strafe) * Math.min(1, dt * 1.5);
    const y = f.plane.group.position.y;
    if (y < 62) f.vSpeed += (12 - f.vSpeed) * Math.min(1, dt * 1.5);
    else if (y > 108) f.vSpeed += (-14 - f.vSpeed) * Math.min(1, dt * 1.5);
    else f.vSpeed += (0 - f.vSpeed) * Math.min(1, dt * 1.2);
    const gb = f.plane.group;
    _e.set(f.pitch, f.yaw, 0, 'YXZ');
    _dir.set(0, 0, -1).applyEuler(_e);
    _v1.set(1, 0, 0).applyEuler(_e);       // 机身右向（pitch 绕 X 轴，不影响 X 轴方向）
    f.vel.copy(_dir).multiplyScalar(f.speed).addScaledVector(_v1, f.strafe);
    f.vel.y += f.vSpeed;
    gb.position.addScaledVector(f.vel, dt);
    gb.quaternion.setFromEuler(_e);
    /* AI 直升机每帧写入 mesh 滚转，避免上一回合的姿态残留到下一回合。 */
    const m = f.plane.mesh;
    if (m) { m.rotation.x = 0; m.rotation.z = f.roll || 0; }
    if (f.plane.prop) f.plane.prop.rotation.y += dt * HELI.rotorSpin;
    if (f.plane.tail) f.plane.tail.rotation.x += dt * HELI.tailSpin;
    return;
  }

  /* ---- 机体偏航追赶视角（±π 归一 → 永远走最短路径，不会绕圈） ---- */
  const dyaw = wrapPi(f.viewYaw - f.yaw);
  const rate = HELI.yawRate + Math.min(HELI.yawRateMax - HELI.yawRate, Math.abs(dyaw) * 1.6);
  const step = THREE.MathUtils.clamp(dyaw, -rate * dt, rate * dt);
  f.yaw = wrapPi(f.yaw + step);
  f.yawVel = step / Math.max(dt, 1e-4);

  /* ---- W/S 前后；A/D 纯横移；Q/E 升降（v3.32.7：触屏/摇杆输入已随安卓版下线） ---- */
  const fwdIn = (keys.KeyW ? 1 : 0) - (keys.KeyS ? 1 : 0);
  const want = fwdIn >= 0 ? fwdIn * HELI.speedMax : fwdIn * (-HELI.speedBack);
  const prevSpeed = f.speed;
  f.speed += (want - f.speed) * Math.min(1, dt * HELI.accel);
  const strafeIn = (keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0);
  f.strafe += (strafeIn * HELI.strafeMax - f.strafe) * Math.min(1, dt * HELI.strafeAccel);
  const up = (keys.KeyQ ? 1 : 0) - (keys.KeyE ? 1 : 0);
  f.vSpeed += (up * HELI.climbMax - f.vSpeed) * Math.min(1, dt * HELI.climbAccel);

  /* ---- 世界速度（投弹继承 / 物理一致） ---- */
  const g = f.plane.group;
  _e.set(0, f.yaw, 0, 'YXZ');
  _dir.set(0, 0, -1).applyEuler(_e);      // 前
  _v1.set(1, 0, 0).applyEuler(_e);        // 右
  f.vel.copy(_dir).multiplyScalar(f.speed).addScaledVector(_v1, f.strafe);
  f.vel.y += f.vSpeed;
  g.position.addScaledVector(f.vel, dt);

  /* ---- 姿态：前飞低头（随速度）+ 加速额外低头；转弯/侧移压坡度 ---- */
  const accel = (f.speed - prevSpeed) / Math.max(dt, 1e-4);
  const speedK = THREE.MathUtils.clamp(f.speed / HELI.speedMax, -0.4, 1);
  const dip = THREE.MathUtils.clamp(accel * HELI.accelPitch, -0.10, 0.10);
  const pitchT = THREE.MathUtils.clamp(-HELI.cruisePitch * speedK - dip, -HELI.pitchMaxAtt, HELI.pitchMaxAtt);
  f.pitch += (pitchT - (f.pitch || 0)) * Math.min(1, dt * 2.6);
  // 左转（yaw 增大）→ 左倾（roll 正）；右移 → 右倾（负）
  const rollT = THREE.MathUtils.clamp(f.yawVel * 0.30 - f.strafe * 0.010, -HELI.rollMax, HELI.rollMax);
  f.roll += (rollT - (f.roll || 0)) * Math.min(1, dt * 3.6);

  const bob = Math.sin((f.bobPhase += dt * 1.6)) * HELI.hoverBob;
  _e.set(f.pitch, f.yaw, 0, 'YXZ');
  g.quaternion.setFromEuler(_e);
  const m = f.plane.mesh;
  m.rotation.x += (bob - m.rotation.x) * Math.min(1, dt * 5);
  m.rotation.z = f.roll;
  // 炮塔"视觉"跟随：角度衰减 + 硬限幅（±35° / -25°~+15°）。
  // 弹道不受影响（fireHeli 沿准星方向射击，mgDirection 不用这里的角度）。
  if (f.plane.mgPod) {
    const visYaw = THREE.MathUtils.clamp(f.mgYaw * 0.35, -0.61, 0.61);
    const visPitch = THREE.MathUtils.clamp(f.mgPitch * 0.5, -0.44, 0.26);
    f.plane.mgPod.rotation.y += (visYaw - f.plane.mgPod.rotation.y) * Math.min(1, dt * 18);
    f.plane.mgPod.rotation.x += (visPitch - f.plane.mgPod.rotation.x) * Math.min(1, dt * 18);
  }
  if (f.plane.prop) f.plane.prop.rotation.y += dt * HELI.rotorSpin;
  if (f.plane.tail) f.plane.tail.rotation.x += dt * HELI.tailSpin;
}

/* ---------- 炮塔世界方向 ---------- */
const _me2 = new THREE.Euler();
export function mgDirection(f, out) {
  out = out || new THREE.Vector3();
  _me2.set(f.mgPitch || 0, (f.yaw || 0) + (f.mgYaw || 0), 0, 'YXZ');
  return out.set(0, 0, -1).applyEuler(_me2);
}

/* ---------- 视角世界方向（相机 / 弹道汇聚） ---------- */
export function viewDirection(f, out) {
  out = out || new THREE.Vector3();
  _me2.set(f.viewPitch || 0, f.viewYaw || 0, 0, 'YXZ');
  return out.set(0, 0, -1).applyEuler(_me2);
}

/* ================= 机头枪镜 / 投弹视角（body 级动态创建，不依赖 index.html）=================
   v3.20.1：从 heli 模式包移到载具内核，heli（直升机突袭）与 heli2（直升机对决）共用同一套。
   v3.32.6：枪镜改用和飞机/防空车/坦克同一套外框（js/hud.js 的 ensureScopeSkin）；
          **分划仍是本机自己的 SVG**（只同步 UI 壳，不动中心准星）。
   投弹视角（bomb）不是瞄准镜，保持原来的四角框 + 扫描线那套。
   kind: null 关闭 / 'gun' 机炮枪镜 / 'shot' 双管霰弹枪镜 / 'bomb' 投弹视角 */

// 枪镜分划（原样保留）：中心小环 + 十字 + 内外短刻 + 000/180 方位字
const GUN_SIGHT_SVG = `
      <g fill="none" stroke="currentColor">
        <circle cx="400" cy="400" r="58" opacity=".55" stroke-width="1.6"/>
        <path d="M400 296v56M400 448v56M296 400h56M448 400h56" stroke-width="1.6"/>
        <path d="M400 342v18M400 440v18M342 400h18M440 400h18" opacity=".65" stroke-width="1.6"/>
        <path d="M352 400h-30M448 400h30M400 352v-30M400 448v30" opacity=".35" stroke-width="1.6"/>
        <path d="M400 176v22M400 602v22M176 400h22M602 400h22" opacity=".45" stroke-width="1.2"/>
      </g>
      <g fill="currentColor" opacity=".75" font-family="monospace" font-size="13">
        <text x="404" y="286">000</text><text x="404" y="528">180</text>
      </g>
      <circle cx="400" cy="400" r="4" fill="currentColor"/>`;

let heliScopeEl = null;
function ensureScopeUi() {
  if (heliScopeEl) return heliScopeEl;
  ensureScopeSkin();
  const d = document.createElement('div');
  d.id = 'heliScope';
  d.className = 'asBox';
  d.style.setProperty('--sc', '#a9f5cd');
  d.innerHTML = `
    <div class="asVig"></div>
    <div class="asGlare"></div>
    <div class="asRing"><svg viewBox="0 0 800 800" aria-hidden="true">${GUN_SIGHT_SVG}</svg></div>
    <div class="asTop"><b>MH-6</b> · 机头枪镜<em>GUN CAMERA</em></div>
    <div class="asStat"><i></i><span id="hsStat">光电稳像 · 30MM</span></div>
    <div class="asData">
      <div class="c"><em class="lb">高度</em><b><span id="hsAlt">0</span><i>m</i></b></div>
      <div class="c"><em class="lb">空速</em><b><span id="hsSpd">0</span><i>km/h</i></b></div>
    </div>
    <div class="asAmmo"><span id="hsWp">机枪</span><b id="hsAmmo">100</b><i id="hsRes">/ ∞</i></div>
    <div class="asReload"><i></i></div>
    <div class="asHint">右键 收起枪镜 · 左键 开火</div>`;
  document.body.appendChild(d);
  d.__ref = {
    alt: d.querySelector('#hsAlt'), spd: d.querySelector('#hsSpd'), stat: d.querySelector('#hsStat'),
    wp: d.querySelector('#hsWp'), ammo: d.querySelector('#hsAmmo'), res: d.querySelector('#hsRes'),
    rl: d.querySelector('.asReload'), rlf: d.querySelector('.asReload > i'),
  };
  heliScopeEl = d;
  return d;
}

function hsText(el, v) {
  if (!el) return;
  const s = String(v);
  if (el.__v !== s) { el.__v = s; el.textContent = s; }
}

/* 投弹视角：四角框 + 扫描线（原样保留 —— 它不是瞄准镜，是炸弹落点视角） */
let camUi = null;
export function ensureCamUi() {
  if (camUi) return camUi;
  const css = `
  #heliCamUi{position:fixed;inset:0;z-index:45;pointer-events:none;display:none;overflow:hidden;
    font:700 11px/1.5 'Noto Sans SC','PingFang SC',sans-serif;color:#ffd9a0;letter-spacing:2px;
    background:radial-gradient(ellipse at center,rgba(0,0,0,0) 46%,rgba(12,8,0,.42) 100%)}
  #heliCamUi.on{display:block}
  #heliCamUi .scan{position:absolute;inset:0;opacity:.06;
    background:repeating-linear-gradient(90deg,rgba(255,220,150,.5) 0 1px,transparent 1px 5px)}
  #heliCamUi .bk{position:absolute;width:58px;height:58px;border:2px solid rgba(255,215,150,.62)}
  #heliCamUi .bk.tl{left:26px;top:26px;border-right:0;border-bottom:0}
  #heliCamUi .bk.tr{right:26px;top:26px;border-left:0;border-bottom:0}
  #heliCamUi .bk.bl{left:26px;bottom:26px;border-right:0;border-top:0}
  #heliCamUi .bk.br{right:26px;bottom:26px;border-left:0;border-top:0}
  #heliCamUi .tag{position:absolute;left:34px;top:96px;color:#ffe6bf;text-shadow:0 0 10px rgba(255,180,80,.4)}
  #heliCamUi .tag b{font-size:13px;letter-spacing:3px}
  #heliCamUi .foot{position:absolute;left:50%;bottom:34px;transform:translateX(-50%);
    color:#ffd9a0;letter-spacing:4px;font-size:10px;opacity:.85;white-space:nowrap}
  `;
  const st = document.createElement('style'); st.id = 'heliCamUiCss'; st.textContent = css;
  document.head.appendChild(st);
  const el = document.createElement('div');
  el.id = 'heliCamUi';
  el.innerHTML = `
    <div class="scan"></div>
    <div class="bk tl"></div><div class="bk tr"></div><div class="bk bl"></div><div class="bk br"></div>
    <div class="tag"><b>MH-6</b> · BOMB CAM<br><span class="alt">落点投影</span></div>
    <div class="foot">左键投弹 · 按 1 切回机枪</div>`;
  document.body.appendChild(el);
  camUi = el;
  return el;
}

/**
 * @param {string} kind  null / 'gun' / 'shot' / 'bomb'
 * @param {number} alt   高度（枪镜 / 投弹都要）
 * @param {object} extra { spd, weapon, ammo, res, reload } —— 枪镜读数
 */
export function setCamUi(kind, alt, extra) {
  /* v3.55：投弹视角（bomb）给 body 挂 bombView —— hud.js 的皮肤 CSS 据此收起
     常规 HUD（自机面板 / 武器条 / 战术地图 / 按键提示 / 准星），只留投弹框与落点环。
     其它 kind（null / gun / shot）一律摘掉，避免类残留到普通视角或下一个模式。 */
  if (typeof document !== 'undefined') document.body.classList.toggle('bombView', kind === 'bomb');
  if (!kind) {
    if (camUi && camUi.dataset.kind) { camUi.classList.remove('on'); camUi.dataset.kind = ''; }
    if (heliScopeEl && heliScopeEl.classList.contains('on')) heliScopeEl.classList.remove('on');
    if (typeof document !== 'undefined') document.body.classList.remove('aimScope');
    return;
  }
  if (kind === 'bomb') {
    if (heliScopeEl && heliScopeEl.classList.contains('on')) heliScopeEl.classList.remove('on');
    document.body.classList.remove('aimScope');
    const el = ensureCamUi();
    if (el.dataset.kind !== 'bomb') { el.classList.add('on'); el.dataset.kind = 'bomb'; }
    return;
  }
  // ---- 枪镜（gun / shot）----
  if (camUi && camUi.dataset.kind) { camUi.classList.remove('on'); camUi.dataset.kind = ''; }
  const el = ensureScopeUi();
  const R = el.__ref, i = extra || {};
  if (!el.classList.contains('on')) el.classList.add('on');
  document.body.classList.add('aimScope');
  hsText(R.alt, Math.round(alt || 0));
  hsText(R.spd, Math.round(i.spd || 0));
  hsText(R.stat, kind === 'shot' ? '光电稳像 · 12G' : '光电稳像 · 30MM');
  hsText(R.wp, i.weapon || (kind === 'shot' ? '双管霰弹' : '机枪'));
  hsText(R.ammo, i.ammo == null ? '—' : i.ammo);
  hsText(R.res, '/ ' + (i.res == null ? '∞' : i.res));
  const p = (typeof i.reload === 'number' && i.reload >= 0) ? Math.min(1, i.reload) : -1;
  if (p >= 0) {
    if (!R.rl.classList.contains('on')) R.rl.classList.add('on');
    R.rlf.style.width = (p * 100).toFixed(1) + '%';
    if (!el.classList.contains('reloading')) el.classList.add('reloading');
  } else {
    if (R.rl.classList.contains('on')) R.rl.classList.remove('on');
    if (el.classList.contains('reloading')) el.classList.remove('reloading');
  }
}
