import * as THREE from 'three';
import { ensureScopeSkin } from './hud.js?v=1597';   // 开镜外框皮肤（四台载具共用，v3.32.6）
import { Batch, tf, loft, profile, cbox, zCyl, rodGeo, ball, wheelX, beltGeo, trackLoop, paintMat, stdMat, trackMaps } from './modelkit.js?v=1597';

// 防空车：履带底盘 + 旋转炮塔 + 双管高射机枪（v3.46 重做）
// 机头方向 -Z；turretYaw 控制炮塔水平旋转，turretPitch 控制枪管俯仰，bodyYaw 车体朝向
// ★ 判定几何（弱点球 / 枪口 / 火箭巢口 / 炮塔枢轴）与旧版完全一致，只换外观。
export function buildAAGun(color) {
  const group = new THREE.Group();   // 位置（地面）+ 车体朝向（bodyYaw）
  const team = new THREE.Color(color);
  const hexOf = (c) => '#' + c.getHexString();
  const baseHex = hexOf(team);
  const armorHex = hexOf(team.clone().lerp(new THREE.Color(0x3d4a3a), 0.55));
  const darkHex = hexOf(team.clone().multiplyScalar(0.42));

  const mBody = paintMat({ key: 'ag' + baseHex, base: baseHex, size: 512, seed: 31, panels: [4, 4], grime: 0.55, scratch: 0.35, rough: 0.62, metalness: 0.3, lineAlpha: 0.5, mottle: 0.34, mottleColor: armorHex });
  const mArmor = paintMat({ key: 'aga' + armorHex, base: armorHex, size: 256, seed: 32, panels: [3, 3], grime: 0.6, scratch: 0.4, rough: 0.68, metalness: 0.28 });
  const mDark = stdMat(0x2a2f35, 0.5, 0.55);
  const mSteel = stdMat(0x5a6068, 0.75, 0.4);
  const mBlack = stdMat(0x16191c, 0.3, 0.7);
  const tm = trackMaps();
  const mTrack = new THREE.MeshStandardMaterial({ map: tm.map, normalMap: tm.normalMap, roughness: 0.82, metalness: 0.35, side: THREE.DoubleSide });
  const mRubber = stdMat(0x23262a, 0.1, 0.92);
  const mLamp = new THREE.MeshStandardMaterial({ color: 0xd8dde2, emissive: 0xfff0c0, emissiveIntensity: 0.9 });

  const B = new Batch();
  const UV = 2.6;

  // ===== 车体：侧视轮廓拉伸（下船体 + 上层结构），棱边倒角 =====
  B.add(mBody, profile([
    [-2.20, 0.60], [2.45, 0.60], [2.45, 1.52], [-2.46, 1.52], [-2.46, 1.08],
  ], 3.30, 0.05), null, UV);
  B.add(mBody, profile([
    [-2.36, 1.50], [2.32, 1.50], [2.32, 1.82], [1.92, 2.18], [-1.32, 2.18], [-2.36, 1.64],
  ], 2.90, 0.05), null, UV);
  // 首上甲板附加装甲块（3 块）
  for (let i = -1; i <= 1; i++) {
    B.add(mArmor, cbox(0.86, 0.10, 1.06, 0.03), tf([i * 0.94, 1.90, -1.86], [0.48, 0, 0]));
  }
  // 发动机格栅（后甲板）
  for (let i = 0; i < 5; i++) B.add(mBlack, new THREE.BoxGeometry(1.9, 0.03, 0.07), tf([0, 2.19, 0.90 + i * 0.16]));
  // 挡泥板（盖住履带上支，带前后斜边）
  for (const s of [-1, 1]) {
    B.add(mBody, profile([
      [-2.78, 1.26], [-2.56, 1.56], [2.58, 1.56], [2.78, 1.34], [2.74, 1.28], [2.54, 1.49], [-2.52, 1.49], [-2.72, 1.21],
    ], 1.12, 0.02), tf([s * 1.95, 0, 0]), UV);
    // 侧裙板（4 段装甲板）
    for (let i = 0; i < 4; i++) {
      B.add(mArmor, cbox(0.09, 0.56, 1.12, 0.025), tf([s * 2.54, 1.18, -1.72 + i * 1.16]));
    }
    // 裙板挂点
    for (let i = 0; i < 5; i++) B.add(mSteel, new THREE.BoxGeometry(0.06, 0.08, 0.14), tf([s * 2.50, 1.48, -2.30 + i * 1.16]));
  }
  // 车体前部备用履带板（战地储备件）
  for (let i = 0; i < 3; i++) {
    B.add(mTrack, new THREE.BoxGeometry(0.5, 0.1, 0.42), tf([-0.62 + i * 0.62, 1.70, -2.30], [0.48, 0, 0]), 'keep');
  }
  // 车灯 + 护罩
  for (const s of [-1, 1]) {
    B.add(mSteel, zCyl(-2.44, -2.30, 0.13, 0.15, 10), tf([s * 1.10, 1.34, 0]));
    B.add(mLamp, new THREE.CircleGeometry(0.11, 10), tf([s * 1.10, 1.34, -2.445], [0, Math.PI, 0]));
  }
  // 牵引钩（前后）
  for (const s of [-1, 1]) {
    B.add(mSteel, new THREE.TorusGeometry(0.10, 0.03, 6, 10), tf([s * 0.95, 0.92, -2.48], [0, Math.PI / 2, 0]));
    B.add(mSteel, new THREE.TorusGeometry(0.10, 0.03, 6, 10), tf([s * 0.95, 0.92, 2.50], [0, Math.PI / 2, 0]));
  }
  // 车尾：备用油桶 ×2 + 拖钩 + 工具（铁锹 / 撬棍）
  for (const s of [-1, 1]) {
    B.add(mArmor, new THREE.CylinderGeometry(0.17, 0.17, 0.52, 10), tf([s * 0.62, 1.90, 2.44], [0, 0, Math.PI / 2]));
    B.add(mSteel, new THREE.CylinderGeometry(0.175, 0.175, 0.04, 10), tf([s * 0.62, 1.90, 2.44], [0, 0, Math.PI / 2]));
  }
  B.add(mDark, new THREE.BoxGeometry(0.5, 0.18, 0.3), tf([0, 0.80, 2.60]));
  B.add(mSteel, rodGeo([-1.30, 1.60, 2.40], [-1.30, 1.60, 0.90], 0.025, 0.025, 6));
  B.add(mSteel, new THREE.BoxGeometry(0.22, 0.03, 0.30), tf([-1.30, 1.60, 0.78]));
  B.add(mSteel, rodGeo([1.30, 1.60, 2.40], [1.30, 1.60, 1.10], 0.022, 0.022, 6));

  // ===== 履带 + 负重轮 =====
  const TR = { zF: -2.13, zR: 2.13, yC: 0.70, r: 0.42, yB: 0.03 };
  const loop = trackLoop(TR);
  for (const s of [-1, 1]) {
    const tx = s * 1.95;
    B.add(mTrack, beltGeo(loop, 1.02, 0.62), tf([tx, 0, 0]), 'keep');
    // 履带内侧的深色填充（比负重轮窄，挡住镂空但不遮住轮子）
    B.add(mBlack, new THREE.BoxGeometry(0.16, 0.86, 4.1), tf([tx, 0.62, 0]));
    // 负重轮 ×5（胶圈 + 轮毂 + 轮轴盖）
    for (let i = 0; i < 5; i++) {
      const wz = -1.85 + i * 0.92;
      B.add(mRubber, wheelX(0.40, 0.30, 16), tf([tx, 0.45, wz]));
      B.add(mSteel, wheelX(0.27, 0.34, 12), tf([tx, 0.45, wz]));
      B.add(mDark, wheelX(0.10, 0.40, 8), tf([tx, 0.45, wz]));
    }
    // 主动轮（后，带齿）+ 诱导轮（前）
    for (const [wz, teeth] of [[TR.zR, true], [TR.zF, false]]) {
      B.add(mSteel, wheelX(0.36, 0.30, 14), tf([tx, TR.yC, wz]));
      B.add(mDark, wheelX(0.14, 0.36, 8), tf([tx, TR.yC, wz]));
      if (teeth) {
        for (let k = 0; k < 10; k++) {
          const a = (k / 10) * Math.PI * 2;
          B.add(mSteel, new THREE.BoxGeometry(0.26, 0.09, 0.09), tf([tx, TR.yC + Math.sin(a) * 0.40, wz + Math.cos(a) * 0.40], [a, 0, 0]));
        }
      }
    }
    // 托带轮 ×2
    for (const wz of [-0.9, 0.9]) B.add(mSteel, wheelX(0.14, 0.24, 10), tf([tx, 1.02, wz]));
  }

  B.build(group, { name: 'aagun-hull' });

  // ===== 炮塔组（yaw 旋转） =====
  const turret = new THREE.Group();
  turret.position.y = 2.2;
  group.add(turret);
  const T = new Batch();
  // 座圈
  T.add(mDark, new THREE.CylinderGeometry(1.34, 1.40, 0.14, 20), tf([0, 0.02, 0]));
  // 炮塔主体：侧视轮廓拉伸（前后斜甲 + 顶板），棱边倒角
  T.add(mBody, profile([
    [-1.22, 0.08], [1.28, 0.08], [1.28, 0.62], [0.92, 1.06], [-0.72, 1.06], [-1.22, 0.60],
  ], 2.16, 0.06), null, UV);
  // 炮塔两侧附加装甲
  for (const s of [-1, 1]) {
    T.add(mArmor, cbox(0.10, 0.62, 1.70, 0.03), tf([s * 1.12, 0.50, 0.06]));
    for (let i = 0; i < 3; i++) T.add(mSteel, new THREE.BoxGeometry(0.05, 0.07, 0.10), tf([s * 1.18, 0.78, -0.60 + i * 0.66]));
  }
  // 舱盖（车长）+ 舱口环 + 潜望镜
  T.add(mDark, new THREE.CylinderGeometry(0.36, 0.36, 0.14, 14), tf([0.42, 1.12, 0.42]));
  T.add(mSteel, new THREE.TorusGeometry(0.36, 0.035, 6, 14), tf([0.42, 1.18, 0.42], [Math.PI / 2, 0, 0]));
  T.add(mBlack, new THREE.BoxGeometry(0.16, 0.10, 0.06), tf([0.42, 1.24, 0.12]));
  // 后部储物篮（框条 + 弹药箱）
  T.add(mDark, new THREE.BoxGeometry(1.60, 0.06, 0.62), tf([0, 0.30, 1.52]));
  for (const s of [-1, 1]) {
    T.add(mSteel, rodGeo([s * 0.80, 0.30, 1.22], [s * 0.80, 0.86, 1.22], 0.022, 0.022, 6));
    T.add(mSteel, rodGeo([s * 0.80, 0.86, 1.22], [s * 0.80, 0.86, 1.84], 0.022, 0.022, 6));
    T.add(mSteel, rodGeo([s * 0.80, 0.86, 1.84], [s * 0.80, 0.30, 1.84], 0.022, 0.022, 6));
  }
  T.add(mSteel, rodGeo([-0.80, 0.86, 1.84], [0.80, 0.86, 1.84], 0.022, 0.022, 6));
  T.add(mArmor, cbox(0.52, 0.34, 0.44, 0.03), tf([-0.36, 0.52, 1.52]));
  T.add(mArmor, cbox(0.52, 0.34, 0.44, 0.03), tf([0.36, 0.52, 1.52]));
  // 烟雾弹发射器（4 联装，两侧各 2）
  for (const s of [-1, 1]) {
    for (let i = 0; i < 2; i++) {
      T.add(mDark, new THREE.CylinderGeometry(0.085, 0.085, 0.50, 8), tf([s * (0.70 + i * 0.20), 1.02, 0.86], [Math.PI / 2 - 0.55, 0, 0]));
    }
  }
  // 火控雷达：桅杆 + 抛物面天线 + 馈源
  T.add(mDark, rodGeo([0, 1.02, -0.55], [0, 1.95, -0.55], 0.05, 0.04, 8));
  {
    const dish = new THREE.LatheGeometry([
      [0.0, 0.0], [0.18, 0.012], [0.34, 0.05], [0.46, 0.11], [0.54, 0.19],
    ].map(([r, y]) => new THREE.Vector2(r, y)), 20);
    dish.rotateX(-Math.PI / 2);      // 凹面朝 -Z（机头方向）
    T.add(mBody, dish, tf([0, 2.10, -0.50]));
    T.add(mSteel, rodGeo([0, 2.10, -0.52], [0, 2.10, -0.82], 0.015, 0.015, 5));
    T.add(mDark, ball(0.05, 8, 6), tf([0, 2.10, -0.84]));
  }
  // 通信天线
  T.add(mDark, rodGeo([-0.86, 1.04, 0.96], [-0.96, 2.90, 1.06], 0.032, 0.012, 6));
  T.build(turret, { name: 'aagun-turret' });

  // ===== 机枪组（pitch 俯仰） =====
  const guns = new THREE.Group();
  turret.add(guns);
  const G = new Batch();
  for (const gx of [-0.3, 0.3]) {
    // 枪管（后粗前细）+ 散热护套 + 消焰器
    G.add(mDark, zCyl(-2.85, -0.60, 0.065, 0.085, 10), tf([gx, 0.78, 0]));
    G.add(mSteel, zCyl(-1.60, -0.62, 0.115, 0.125, 12), tf([gx, 0.78, 0]));
    for (let i = 0; i < 4; i++) G.add(mDark, new THREE.TorusGeometry(0.128, 0.02, 6, 12), tf([gx, 0.78, -0.80 - i * 0.22]));
    // 消焰器（多孔）
    G.add(mDark, zCyl(-3.12, -2.82, 0.115, 0.095, 10), tf([gx, 0.78, 0]));
    for (let i = 0; i < 3; i++) G.add(mBlack, new THREE.BoxGeometry(0.24, 0.035, 0.05), tf([gx, 0.78, -2.90 - i * 0.07]));
  }
  // 枪架（连接两管）
  G.add(mDark, new THREE.BoxGeometry(0.90, 0.16, 0.30), tf([0, 0.78, -0.74]));
  G.add(mDark, new THREE.BoxGeometry(0.90, 0.12, 0.22), tf([0, 0.78, -1.50]));
  // 枪盾（带观察窗的装甲板）
  G.add(mArmor, cbox(1.40, 0.86, 0.09, 0.03), tf([0, 0.88, -0.56]));
  G.add(mBlack, new THREE.BoxGeometry(0.26, 0.14, 0.02), tf([0.46, 1.12, -0.61]));
  // 两侧弹链箱 + 弹链
  for (const s of [-1, 1]) {
    G.add(mArmor, cbox(0.50, 0.44, 0.66, 0.03), tf([s * 0.64, 0.52, 0.10]));
    G.add(mSteel, new THREE.BoxGeometry(0.52, 0.04, 0.68), tf([s * 0.64, 0.76, 0.10]));
    G.add(mDark, rodGeo([s * 0.56, 0.74, -0.16], [s * 0.36, 0.80, -0.60], 0.05, 0.05, 6));
  }
  // 炮塔两侧火箭发射巢 ×2（v3.10.5：2 号武器火箭炮的视觉挂载，随炮塔俯仰）
  // 位置与出膛点保持旧版：巢体中心 (±1.05, 0.72, -0.75)，面板 z=-1.45
  for (const s of [-1, 1]) {
    const px = s * 1.05;
    G.add(mArmor, cbox(0.46, 0.46, 1.35, 0.04), tf([px, 0.72, -0.75]));
    G.add(mDark, new THREE.BoxGeometry(0.40, 0.40, 0.05), tf([px, 0.72, -1.45]));
    for (const [ox, oy] of [[-0.105, 0.105], [0.105, 0.105], [-0.105, -0.105], [0.105, -0.105]]) {
      G.add(mBlack, zCyl(-1.50, -1.42, 0.078, 0.078, 10), tf([px + ox, 0.72 + oy, 0]));
    }
    G.add(mSteel, new THREE.BoxGeometry(0.50, 0.06, 0.10), tf([px, 0.97, -0.30]));
    G.add(mSteel, new THREE.BoxGeometry(0.50, 0.06, 0.10), tf([px, 0.97, -1.20]));
  }
  G.build(guns, { name: 'aagun-guns' });

  /* ===== 弱点判定球（车体静止；炮塔弱点跟随炮塔旋转） =====
     v3.31：判定球只负责几何；伤害倍率由各模式文件夹的 damage.js 决定
     （防空车：弹药箱 2× / 炮塔 1.3× / 车体 1×）。
     弹药箱只在**这一发会清空血量**时才殉爆，平时打弹药箱只是普通倍率伤害。 */
  const weakPoints = [
    { name: '弹药箱', part: 'ammo',   offset: new THREE.Vector3(0, 3.60, 0.0),  r: 1.10, onTurret: true, _w: new THREE.Vector3() },
    { name: '炮塔',   part: 'turret', offset: new THREE.Vector3(0, 2.6, -0.2),  r: 1.55, onTurret: true, _w: new THREE.Vector3() },
    { name: '车体',   part: 'body',   offset: new THREE.Vector3(0, 1.35, 0),    r: 2.65, fallback: true, _w: new THREE.Vector3() }
  ];
  // 枪口（相对 guns 机枪组坐标系）
  const gunMuzzles = [new THREE.Vector3(-0.3, 0.78, -3.1), new THREE.Vector3(0.3, 0.78, -3.1)];
  /* 火箭巢口（v3.17.1）：炮塔左右各一个发射巢，每侧取上方内管作为出膛点，
     两发备弹按 左 → 右 交替（旧版固定 [0]，两发都从左边飞出来）。 */
  const rocketMuzzles = [
    new THREE.Vector3(-0.945, 0.825, -1.48),   // 左巢
    new THREE.Vector3(0.945, 0.825, -1.48),    // 右巢
  ];

  return { group, turret, guns, weakPoints, gunMuzzles, rocketMuzzles };
}

// 构造防空车实体
export function makeAAGun(aagun) {
  return {
    aagun, bodyYaw: 0, turretYaw: 0, turretPitch: 0.35,
    speed: 0, targetSpeed: 0,
    hp: 120, alive: true, gunSide: false, rocketSide: 0
  };
}

// 炮塔朝向（yaw/pitch → 方向向量）
const _e = new THREE.Euler();
export function forwardOfTurret(ag, out) {
  out = out || new THREE.Vector3();
  _e.set(ag.turretPitch, ag.turretYaw, 0, 'YXZ');
  return out.set(0, 0, -1).applyEuler(_e);
}

// 车体朝向（bodyYaw → 移动方向，坦克式前进后退）
export function forwardOfBody(ag, out) {
  out = out || new THREE.Vector3();
  return out.set(-Math.sin(ag.bodyYaw), 0, -Math.cos(ag.bodyYaw));
}

// 将车体朝向 + 炮塔角度应用到模型
export function applyAAGun(ag) {
  ag.aagun.group.rotation.y = ag.bodyYaw;
  ag.aagun.turret.rotation.y = ag.turretYaw - ag.bodyYaw;
  ag.aagun.guns.rotation.x = ag.turretPitch;
}

// 防空车弱点世界坐标（炮塔弱点跟随炮塔旋转；兼容容器 {aagun, ent} 与实体 {aagun, turretYaw}）
export function updateWeakAAGun(ag) {
  const ent = ag.ent || ag;
  const model = ag.aagun;
  model.group.updateMatrixWorld(true);
  const rot = (ent.turretYaw || 0) - (ent.bodyYaw || 0);
  const c = Math.cos(rot), s = Math.sin(rot);
  for (const wp of model.weakPoints) {
    if (wp.onTurret) {
      /* v3.31：绕**炮塔枢轴**旋转，而不是绕车体原点 —— 炮盾/弹药箱这类偏出枢轴的点
         绕原点转会偏 0.3m，精确判定点（炮盾 r=0.30）会因此错位。 */
      const px = model.turret ? (model.turret.position.x || 0) : 0;
      const pz = model.turret ? (model.turret.position.z || 0) : 0;
      const ox = wp.offset.x - px, oz = wp.offset.z - pz;
      wp._w.set(px + ox * c + oz * s, wp.offset.y, pz - ox * s + oz * c);
    } else {
      wp._w.copy(wp.offset);
    }
    wp._w.applyMatrix4(model.group.matrixWorld);
  }
}

/* ================= 高炮指挥镜（v3.32.6 右键开镜） =================
   和飞机机炮镜（plane.js）、直升机枪镜（heli.js）、坦克观察窗（模式包）同一归属：
   开镜视角跟着载具走，外框皮肤由 js/hud.js 的 ensureScopeSkin() 统一提供。
   顺序：高射炮车 · 高炮指挥镜 / AA DIRECTOR SIGHT，军绿配色。
   分划：外环 36 齿密位方位刻度 + 三圈提前量环 + 十字（中心留缺口）+ 下方密位梯尺。 */

const SC_C = 400;

function scRingTicks(cx, r, n, longEvery) {
  let d = '';
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const long = longEvery > 1 && i % longEvery === 0;
    const r1 = r - (long ? 26 : 14);
    const s = Math.sin(a), c = Math.cos(a);
    d += 'M' + (cx + s * r).toFixed(1) + ' ' + (cx - c * r).toFixed(1)
      + 'L' + (cx + s * r1).toFixed(1) + ' ' + (cx - c * r1).toFixed(1);
  }
  return d;
}

function scLadder(cx, y0, n, step, w0) {
  let path = '', texts = '';
  for (let i = 0; i < n; i++) {
    const y = y0 + i * step;
    const w = Math.max(8, w0 - i * 5);
    path += 'M' + (cx - w) + ' ' + y + 'H' + (cx + w);
    if (i % 2 === 1) texts += '<text x="' + (cx + w + 8) + '" y="' + (y + 4) + '">' + (i + 1) * 2 + '</text>';
  }
  return { path, texts };
}

function aaSightSvg() {
  const C = SC_C;
  const lad = scLadder(C, C + 96, 5, 40, 22);
  return `
      <g fill="none" stroke="currentColor">
        <circle cx="${C}" cy="${C}" r="300" stroke-opacity=".48" stroke-width="1.8"/>
        <circle cx="${C}" cy="${C}" r="216" stroke-opacity=".18" stroke-width="1.3" stroke-dasharray="3 10"/>
        <circle cx="${C}" cy="${C}" r="124" stroke-opacity=".44" stroke-width="1.6"/>
        <circle cx="${C}" cy="${C}" r="54" stroke-opacity=".64" stroke-width="1.7"/>
        <path stroke-opacity=".44" stroke-width="1.7"
          d="M${C} ${C - 58}V104M${C} ${C + 58}V696M${C - 58} ${C}H104M${C + 58} ${C}H696"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".52" stroke-width="1.5">
        <path d="${scRingTicks(C, 300, 36, 3)}"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".58" stroke-width="1.5">
        <path d="${lad.path}"/>
      </g>
      <g fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="11" opacity=".48">
        ${lad.texts}
      </g>
      <g fill="currentColor" opacity=".55">
        <rect x="${C - 2.5}" y="${C - 26}" width="5" height="5"/>
        <rect x="${C - 2.5}" y="${C + 21}" width="5" height="5"/>
        <rect x="${C - 26}" y="${C - 2.5}" width="5" height="5"/>
        <rect x="${C + 21}" y="${C - 2.5}" width="5" height="5"/>
      </g>
      <circle cx="${C}" cy="${C}" r="2.6" fill="currentColor"/>`;
}

let aaScopeEl = null;
function ensureAAGunScope() {
  if (aaScopeEl) return aaScopeEl;
  ensureScopeSkin();
  const d = document.createElement('div');
  d.id = 'aaScope';
  d.className = 'asBox';
  d.style.setProperty('--sc', '#dff3d8');
  d.innerHTML = `
    <div class="asVig"></div>
    <div class="asGlare"></div>
    <div class="asRing"><svg viewBox="0 0 800 800" aria-hidden="true">${aaSightSvg()}</svg></div>
    <div class="asTop"><b>高射炮车</b> · 高炮指挥镜<em>AA DIRECTOR SIGHT</em></div>
    <div class="asStat"><i></i>火控雷达 · 提前量解算</div>
    <div class="asData">
      <div class="c"><em class="lb">仰角</em><b><span id="aaElev">0</span><i>°</i></b></div>
      <div class="c"><em class="lb">方位</em><b><span id="aaAz">000</span><i>°</i></b></div>
    </div>
    <div class="asAmmo"><span id="aaWp">高射机枪</span><b id="aaAmmo">300</b><i id="aaRes">/ ∞</i></div>
    <div class="asReload"><i></i></div>
    <div class="asHint">右键 收起瞄准镜 · 左键 开火</div>`;
  document.body.appendChild(d);
  d.__ref = {
    a: d.querySelector('#aaElev'), b: d.querySelector('#aaAz'),
    wp: d.querySelector('#aaWp'), ammo: d.querySelector('#aaAmmo'), res: d.querySelector('#aaRes'),
    rl: d.querySelector('.asReload'), rlf: d.querySelector('.asReload > i'),
  };
  aaScopeEl = d;
  return d;
}

function aaText(el, v) {
  if (!el) return;
  const s = String(v);
  if (el.__v !== s) { el.__v = s; el.textContent = s; }
}

/**
 * 每帧由 js/loop.js 调用。
 * @param {boolean} on 是否开镜
 * @param {object}  d  { elev, az, weapon, ammo, res, reload }
 */
export function updateAAGunScope(on, d) {
  const el = ensureAAGunScope();
  if (!on) {
    if (el.classList.contains('on')) el.classList.remove('on');
    document.body.classList.remove('aimScope');
    return;
  }
  if (!el.classList.contains('on')) el.classList.add('on');
  document.body.classList.add('aimScope');
  const R = el.__ref, i = d || {};
  aaText(R.a, Math.round(i.elev || 0));
  const az = Math.round(i.az || 0) % 360;
  aaText(R.b, (az < 0 ? az + 360 : az).toString().padStart(3, '0'));
  aaText(R.wp, i.weapon || '');
  aaText(R.ammo, i.ammo == null ? '—' : i.ammo);
  aaText(R.res, '/ ' + (i.res == null ? '∞' : i.res));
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

/** 回大厅 / 切模式时收起（js/reset.js 调用） */
export function hideAAGunScope() {
  if (typeof document === 'undefined') return;
  if (aaScopeEl) aaScopeEl.classList.remove('on');
  document.body.classList.remove('aimScope');
}
