// js/tank.js —— 主战坦克：载具内核（模型 + 观察窗 + 装填/受热数据）
//
// 与 js/aagun.js 的关系：同一套「车体 + 旋转炮塔 + 俯仰炮组」的对外结构
// （group / turret / guns / weakPoints / gunMuzzles），所以 applyAAGun / updateWeakAAGun /
// 引擎的地面载具同步都能直接复用。区别在视觉与武器：
//   · 单管高射机枪 → **单管 125mm 主炮**（长身管 + 热护套 + 炮口制退器）
//   · 删除炮塔两侧的火箭发射巢（本模式二号武器是燃烧弹，从主炮打出去）
//   · 炮塔左前方加**观察窗/瞄准镜**（scopeEye）：右键开镜时相机就贴在这个位置，
//     炮管在视野右上角（位置关系：镜在左、炮在中，所以炮管天然偏右）。
//
// 车体坐标：机头 -Z，地面 y=0；炮塔中心 y≈2.55。
import * as THREE from 'three';
import { Batch, tf, loft, profile, cbox, zCyl, rodGeo, ball, wheelX, beltGeo, trackLoop, paintMat, stdMat, trackMaps } from './modelkit.js?v=1607';

const std = (color, m, r, extra) => new THREE.MeshStandardMaterial(Object.assign({
  color, metalness: m === undefined ? 0.28 : m, roughness: r === undefined ? 0.68 : r,
}, extra || {}));

/* =====================================================================
   主战坦克（机头朝 -Z，含炮管全长 ≈ 11.6m，车体宽 4.0m，炮塔顶 3.6m）
   v3.46 重新建模：车体 = 侧视轮廓拉伸（首上 / 首下 / 尾板），炮塔 = 超椭圆截面放样（焊接炮塔），
   履带 = 闭合履带环 + 负重轮 / 主动轮 / 诱导轮 / 托带轮，蒙皮带接缝 + 铆钉 + 迷彩斑贴图。
   ★ 判定几何（弱点球 / 炮口 / 观察窗机位 / 炮塔枢轴）与旧版完全一致，只换外观。
   ===================================================================== */
export function buildTank(color) {
  const group = new THREE.Group();      // 位置 + 车体朝向（bodyYaw）
  group.name = 'tank';
  group.rotation.order = 'YXZ';         // 先 yaw，再按地形做俯仰/侧倾（见 tank 模式的 applySlope）
  const mesh = new THREE.Group();       // 视觉层（地形俯仰/侧倾）
  group.add(mesh);

  const team = new THREE.Color(color);
  const hexOf = (c) => '#' + c.getHexString();
  const bodyColor = team.clone().lerp(new THREE.Color(0x2b3224), 0.50);      // 军绿（保留队伍色，别黑成一团）
  const bodyHex = hexOf(bodyColor);
  const armorHex = hexOf(bodyColor.clone().lerp(new THREE.Color(0x3b4236), 0.45));
  const darkHex = hexOf(bodyColor.clone().multiplyScalar(0.6));
  const mBody = paintMat({ key: 'tk' + bodyHex, base: bodyHex, size: 512, seed: 41, panels: [4, 4], grime: 0.6, scratch: 0.35, rough: 0.64, metalness: 0.3, lineAlpha: 0.5, mottle: 0.36, mottleColor: armorHex });
  const mArmor = paintMat({ key: 'tka' + armorHex, base: armorHex, size: 256, seed: 42, panels: [3, 3], grime: 0.6, scratch: 0.4, rough: 0.7, metalness: 0.26 });
  const mDark = paintMat({ key: 'tkd' + darkHex, base: darkHex, size: 256, seed: 43, panels: [3, 3], grime: 0.6, scratch: 0.3, rough: 0.7, metalness: 0.3 });
  const metal = std(0x59616a, 0.62, 0.42);
  const dark = std(0x1c2228, 0.30, 0.70);
  const gunMat = std(0x6d757e, 0.46, 0.54);   // 炮管：别用近黑色，逆光时观察窗里就是一根纯黑剪影
  const rubber = std(0x121619, 0.12, 0.92);
  const tm = trackMaps();
  const mTrack = new THREE.MeshStandardMaterial({ map: tm.map, normalMap: tm.normalMap, roughness: 0.82, metalness: 0.35, side: THREE.DoubleSide });
  const mWood = std(0x5a4028, 0.05, 0.85);
  const mCanvas = std(0x4a4a38, 0.05, 0.95);
  const glass = new THREE.MeshStandardMaterial({
    color: 0x9fd0e8, metalness: 0.2, roughness: 0.08,
    transparent: true, opacity: 0.42, side: THREE.DoubleSide, depthWrite: false,
  });
  const mLamp = new THREE.MeshStandardMaterial({ color: 0xd8dde2, emissive: 0xfff0c0, emissiveIntensity: 0.9 });

  const B = new Batch();
  const UV = 2.8;

  /* ---------- 1. 车体：侧视轮廓拉伸（首上 / 首下 / 顶板 / 尾板），棱边倒角 ---------- */
  B.add(mBody, profile([
    [-3.05, 0.92], [-3.05, 1.30], [-1.90, 1.95], [2.15, 1.95], [3.05, 1.50], [3.05, 0.78], [2.70, 0.45], [-2.62, 0.45],
  ], 3.50, 0.05), null, UV);
  // 发动机舱盖板（后部略高的一层）
  B.add(mBody, profile([
    [0.95, 1.90], [2.10, 1.90], [2.60, 1.62], [2.60, 1.56], [0.95, 1.56],
  ], 3.10, 0.03), null, UV);
  // 发动机散热格栅
  for (let i = 0; i < 6; i++) B.add(dark, new THREE.BoxGeometry(1.10, 0.03, 0.07), tf([1.10, 1.925, 1.10 + i * 0.15]));
  for (let i = 0; i < 6; i++) B.add(dark, new THREE.BoxGeometry(1.10, 0.03, 0.07), tf([-1.10, 1.925, 1.10 + i * 0.15]));
  // 首上甲板反应装甲块（2 排 × 5 块）
  for (let r = 0; r < 2; r++) {
    for (let i = -2; i <= 2; i++) {
      B.add(mArmor, cbox(0.62, 0.10, 0.52, 0.03), tf([i * 0.68, 1.67 - r * 0.24, -2.42 - r * 0.36], [0.515, 0, 0]));
    }
  }
  // 车体前部拖钩 / 大灯
  for (const s of [-1, 1]) {
    B.add(metal, new THREE.BoxGeometry(0.42, 0.16, 0.26), tf([s * 1.10, 1.12, -3.10]));
    B.add(metal, zCyl(-3.16, -3.00, 0.13, 0.15, 10), tf([s * 1.42, 1.62, 0]));
    B.add(mLamp, new THREE.CircleGeometry(0.11, 10), tf([s * 1.42, 1.62, -3.165], [0, Math.PI, 0]));
  }
  // 排气管（车体左后）+ 车尾油桶 ×2 + 拖缆
  B.add(dark, new THREE.CylinderGeometry(0.16, 0.16, 0.50, 10), tf([-1.10, 1.72, 2.86], [Math.PI / 2, 0, 0]));
  for (const s of [-1, 1]) {
    B.add(mArmor, new THREE.CylinderGeometry(0.30, 0.30, 0.86, 14), tf([s * 0.95, 1.66, 3.02], [0, 0, Math.PI / 2]));
    B.add(metal, new THREE.CylinderGeometry(0.31, 0.31, 0.05, 14), tf([s * 0.95, 1.66, 3.02], [0, 0, Math.PI / 2]));
  }
  B.add(metal, rodGeo([-1.60, 1.98, 2.00], [-1.60, 1.72, 3.00], 0.035, 0.035, 6));
  B.add(metal, rodGeo([1.60, 1.98, 2.00], [1.60, 1.72, 3.00], 0.035, 0.035, 6));
  // 车体两侧储物箱
  for (const s of [-1, 1]) B.add(mArmor, cbox(0.52, 0.34, 0.90, 0.03), tf([s * 1.42, 1.96, 1.55]));

  /* ---------- 2. 履带 + 负重轮 ---------- */
  const TR = { zF: -2.80, zR: 2.70, yC: 0.86, r: 0.38, yB: 0.03 };
  const loop = trackLoop(TR);
  for (const s of [-1, 1]) {
    const tx = s * 2.02;
    B.add(mTrack, beltGeo(loop, 1.06, 0.66), tf([tx, 0, 0]), 'keep');
    B.add(dark, new THREE.BoxGeometry(0.16, 0.94, 4.9), tf([tx, 0.66, 0.05]));      // 履带内侧填充（比轮子窄）
    // 负重轮 ×6（胶圈 + 轮毂 + 轮轴盖）
    for (let i = 0; i < 6; i++) {
      const wz = -2.35 + i * 0.94;
      B.add(rubber, wheelX(0.44, 0.32, 18), tf([tx, 0.48, wz]));
      B.add(metal, wheelX(0.30, 0.36, 14), tf([tx, 0.48, wz]));
      B.add(dark, wheelX(0.11, 0.42, 8), tf([tx, 0.48, wz]));
    }
    // 主动轮（后，带齿）+ 诱导轮（前）
    for (const [wz, teeth] of [[TR.zR, true], [TR.zF, false]]) {
      B.add(metal, wheelX(0.33, 0.32, 16), tf([tx, TR.yC, wz]));
      B.add(dark, wheelX(0.13, 0.38, 8), tf([tx, TR.yC, wz]));
      if (teeth) {
        for (let k = 0; k < 11; k++) {
          const a = (k / 11) * Math.PI * 2;
          B.add(metal, new THREE.BoxGeometry(0.28, 0.09, 0.09), tf([tx, TR.yC + Math.sin(a) * 0.37, wz + Math.cos(a) * 0.37], [a, 0, 0]));
        }
      }
    }
    // 托带轮 ×3
    for (const wz of [-1.5, 0, 1.5]) B.add(metal, wheelX(0.13, 0.26, 10), tf([tx, 1.10, wz]));
    // 挡泥板（前后带斜边）
    B.add(mBody, profile([
      [-3.32, 1.22], [-3.06, 1.56], [3.06, 1.56], [3.32, 1.30], [3.28, 1.24], [3.02, 1.49], [-3.02, 1.49], [-3.26, 1.17],
    ], 1.15, 0.02), tf([tx, 0, 0]), UV);
    // 侧裙板（5 段）+ 裙板上的反应装甲块
    for (let i = 0; i < 5; i++) {
      const pz = -2.40 + i * 1.16;
      B.add(mArmor, cbox(0.10, 0.58, 1.10, 0.025), tf([s * 2.62, 1.06, pz]));
      for (let k = 0; k < 2; k++) B.add(mBody, cbox(0.06, 0.24, 0.46, 0.02), tf([s * 2.69, 1.06, pz - 0.26 + k * 0.52]));
    }
  }

  B.build(mesh, { name: 'tank-hull' });

  /* ---------- 3. 炮塔 ---------- */
  const turret = new THREE.Group();
  turret.name = 'turret';
  turret.position.set(0, 2.18, 0.30);
  group.add(turret);
  const T = new Batch();
  // 座圈
  T.add(mDark, new THREE.CylinderGeometry(1.46, 1.52, 0.16, 24), tf([0, 0.04, 0]));
  // 炮塔主体：超椭圆截面放样（n≈5 = 圆角矩形），前窄后宽
  T.add(mBody, loft([
    { z: -1.46, w: 1.26, h: 0.60, y: 0.50, n: 4.0 },
    { z: -1.20, w: 2.06, h: 0.78, y: 0.50, n: 4.8 },
    { z: -0.45, w: 2.48, h: 0.90, y: 0.50, n: 5.4 },
    { z: 0.60, w: 2.50, h: 0.92, y: 0.50, n: 5.4 },
    { z: 1.40, w: 2.24, h: 0.84, y: 0.50, n: 5.0 },
    { z: 1.78, w: 1.84, h: 0.68, y: 0.50, n: 4.4 },
  ], { segs: 28, uvU: 4, uvV: 3 }), null, 'keep');
  // 炮塔正面 / 颊部反应装甲块
  for (const s of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      T.add(mArmor, cbox(0.46, 0.34, 0.12, 0.03), tf([s * (0.74 + i * 0.02), 0.50, -1.36 + i * 0.18], [0, s * -0.52, 0]));
    }
    // 侧面附加装甲块
    for (let i = 0; i < 3; i++) T.add(mArmor, cbox(0.14, 0.36, 0.62, 0.03), tf([s * 1.28, 0.58, -0.55 + i * 0.66]));
    // 烟雾弹发射器（4 联）
    for (let i = 0; i < 4; i++) {
      T.add(dark, new THREE.CylinderGeometry(0.075, 0.075, 0.34, 8), tf([s * (1.02 + (i % 2) * 0.18), 0.96, -1.02 + Math.floor(i / 2) * 0.20], [Math.PI / 2 - 0.35, 0, 0]));
    }
  }
  // 炮塔尾舱储物筐（框条 + 圆木 + 帆布包）
  T.add(dark, new THREE.BoxGeometry(2.00, 0.06, 0.62), tf([0, 0.32, 2.02]));
  for (const s of [-1, 1]) {
    T.add(metal, rodGeo([s * 1.00, 0.32, 1.70], [s * 1.00, 0.88, 1.70], 0.022, 0.022, 6));
    T.add(metal, rodGeo([s * 1.00, 0.88, 1.70], [s * 1.00, 0.88, 2.34], 0.022, 0.022, 6));
    T.add(metal, rodGeo([s * 1.00, 0.88, 2.34], [s * 1.00, 0.32, 2.34], 0.022, 0.022, 6));
  }
  T.add(metal, rodGeo([-1.00, 0.88, 2.34], [1.00, 0.88, 2.34], 0.022, 0.022, 6));
  T.add(mWood, new THREE.CylinderGeometry(0.11, 0.11, 1.70, 10), tf([0, 0.46, 2.06], [0, 0, Math.PI / 2]));
  T.add(mCanvas, cbox(0.56, 0.30, 0.40, 0.06), tf([-0.52, 0.72, 2.02]));
  T.add(mCanvas, cbox(0.50, 0.26, 0.40, 0.06), tf([0.46, 0.70, 2.04]));
  // 顶部舱盖（车长）+ 舱口环 + 潜望镜
  T.add(mDark, new THREE.CylinderGeometry(0.44, 0.44, 0.12, 16), tf([0.45, 1.00, 0.22]));
  T.add(metal, new THREE.TorusGeometry(0.42, 0.045, 6, 16), tf([0.45, 1.05, 0.22], [Math.PI / 2, 0, 0]));
  for (let i = 0; i < 5; i++) {
    const a = -0.9 + i * 0.45;
    T.add(dark, new THREE.BoxGeometry(0.16, 0.09, 0.05), tf([0.45 + Math.sin(a) * 0.50, 1.02, 0.22 - Math.cos(a) * 0.50], [0, -a, 0]));
  }
  // 高射机枪（车长位，小口径，纯装饰）
  T.add(dark, new THREE.CylinderGeometry(0.045, 0.055, 1.05, 8), tf([0.45, 1.44, -0.18], [Math.PI / 2, 0, 0]));
  T.add(dark, cbox(0.24, 0.24, 0.38, 0.03), tf([0.45, 1.26, 0.14]));
  T.add(metal, new THREE.BoxGeometry(0.30, 0.05, 0.10), tf([0.45, 1.36, 0.14]));
  // 天线
  T.add(dark, rodGeo([0.92, 0.94, 0.95], [1.02, 3.10, 1.15], 0.028, 0.010, 6));
  T.build(turret, { name: 'tank-turret' });

  /* 观察窗（瞄准镜）：炮塔左前方一个突出的小镜箱，正面一块窄玻璃。
     scopeEye 是相机机位 —— 在镜箱后面一点点，所以视野里看不到镜箱自身，只看到炮管在右。 */
  const S = new Batch();
  S.add(mDark, cbox(0.46, 0.34, 0.62, 0.03), tf([-0.86, 1.02, -0.98]));
  S.add(glass, new THREE.BoxGeometry(0.32, 0.20, 0.08), tf([-0.86, 1.04, -1.30]));
  S.add(mArmor, cbox(0.52, 0.06, 0.10, 0.02), tf([-0.86, 1.20, -1.31]));
  S.build(turret, { name: 'tank-sight' });
  const scopeEye = new THREE.Object3D();
  /* 观察窗机位：炮盾左侧、炮管轴线下方一点。
     ★ 机位比炮管低 → 炮管会出现在视野**右上方**（这是用户要的效果）；
       如果机位在炮管上方，炮管就跑到画面右下角了。 */
  scopeEye.position.set(-0.95, 0.40, -1.80);   // 相对炮塔
  turret.add(scopeEye);

  /* ---------- 4. 主炮（pitch 组）—— 单管 125mm ---------- */
  const guns = new THREE.Group();
  guns.name = 'guns';
  turret.add(guns);
  const G = new Batch();
  // 炮盾（随炮管俯仰）+ 帆布套
  G.add(mArmor, cbox(1.30, 0.62, 0.30, 0.05), tf([0, 0.56, -1.42]));
  G.add(mCanvas, new THREE.CylinderGeometry(0.30, 0.34, 0.42, 14), tf([0, 0.56, -1.72], [Math.PI / 2, 0, 0]));
  // 身管（后粗前细）+ 热护套 + 抽烟装置 + 炮口制退器
  G.add(gunMat, zCyl(-6.15, -1.60, 0.105, 0.135, 14), tf([0, 0.56, 0]));
  G.add(mArmor, zCyl(-3.20, -1.75, 0.170, 0.185, 14), tf([0, 0.56, 0]));
  for (let i = 0; i < 4; i++) G.add(metal, new THREE.TorusGeometry(0.180, 0.018, 6, 14), tf([0, 0.56, -1.95 - i * 0.38]));
  G.add(metal, zCyl(-4.60, -3.95, 0.185, 0.185, 14), tf([0, 0.56, 0]));           // 抽烟装置
  G.add(metal, new THREE.TorusGeometry(0.185, 0.02, 6, 14), tf([0, 0.56, -3.96]));
  G.add(metal, new THREE.TorusGeometry(0.185, 0.02, 6, 14), tf([0, 0.56, -4.59]));
  G.add(metal, zCyl(-6.32, -5.80, 0.200, 0.170, 14), tf([0, 0.56, 0]));           // 炮口制退器
  for (let i = 0; i < 3; i++) G.add(dark, new THREE.BoxGeometry(0.42, 0.06, 0.07), tf([0, 0.56, -5.92 - i * 0.12]));
  G.add(dark, zCyl(-6.38, -6.32, 0.085, 0.085, 12), tf([0, 0.56, 0]));            // 炮口内孔
  // 同轴机枪（主炮右侧，细）
  G.add(dark, zCyl(-2.70, -1.40, 0.040, 0.050, 8), tf([0.52, 0.80, 0]));
  G.build(guns, { name: 'tank-gun' });
  // 炮口基准（单根，居中）
  const gunMuzzles = [new THREE.Vector3(0, 0.56, -6.42)];

  /* ---------- 5. 弱点判定球 ---------- */
  /* 命中部位（v3.32.9）：这里只保留**位置 / 半径 / 损伤类型**，
     伤害倍率与跳弹角全部在 js/damage.js 的 TANK_MULT / TANK_RICOCHET 里（穿深/装甲厚度已删）。
     数组顺序 = 判定优先级：细部位先判，最后才落到车体大球。
       · 左 / 右履带（各两段）：击穿 = 该侧履带断裂（速度减半、不能朝该侧转）
       · 发动机（车体后部）：击穿 = 熄火，整车不能移动
       · 弹药箱（炮塔尾舱）：只有致命那一发才殉爆（22m 范围伤害）
       · 炮盾（炮塔正面 0.30m 精确点）：击穿 = 炮塔卡死
       · 炮塔：正面 ±60° 倍率 0（未击穿），侧面/后面 0.32
       · 车体：兜底部位，0.70
     左右履带用**不同的名字**（左履带/右履带），房主结算时才能分辨断的是哪一侧。 */
  const weakPoints = [
    { name: '左履带', part: 'track', offset: new THREE.Vector3(-1.55, 0.45, -1.25), r: 0.85, effect: 'trackL', _w: new THREE.Vector3() },
    { name: '左履带', part: 'track', offset: new THREE.Vector3(-1.55, 0.45, 1.25), r: 0.85, effect: 'trackL', _w: new THREE.Vector3() },
    { name: '右履带', part: 'track', offset: new THREE.Vector3(1.55, 0.45, -1.25), r: 0.85, effect: 'trackR', _w: new THREE.Vector3() },
    { name: '右履带', part: 'track', offset: new THREE.Vector3(1.55, 0.45, 1.25), r: 0.85, effect: 'trackR', _w: new THREE.Vector3() },
    { name: '发动机', part: 'engine', offset: new THREE.Vector3(0, 1.45, 2.55), r: 0.95, effect: 'engine', _w: new THREE.Vector3() },
    { name: '弹药箱', part: 'ammo', offset: new THREE.Vector3(0, 2.90, 2.05), r: 1.15, effect: 'ammo', onTurret: true, _w: new THREE.Vector3() },
    /* v3.31：炮盾中心 / 炮管根部 —— 只有 0.30m 半径的精确点。
       位置在炮塔正前方防盾外缘（比炮塔大球凸出约 0.2m），正面精确瞄准才会被它先接住；
       打穿后按 0.60 倍率（24 点）结算，存活则炮塔卡死（不能旋转/俯仰，但仍可朝当前方向开火）。 */
    { name: '炮盾', part: 'mantlet', offset: new THREE.Vector3(0, 2.78, -1.18), r: 0.30, effect: 'turretJam', onTurret: true, _w: new THREE.Vector3() },
    { name: '炮塔', part: 'turret', offset: new THREE.Vector3(0, 3.20, 0.10), r: 1.45, _w: new THREE.Vector3() },
    /* 车体是"兜底"部位：它的大球会包住其它小部位，所以不参加"最近命中"竞争，
       只有其它部位都没命中时才按车体算（否则侧面/后方的任何一发都会被它抢先）。 */
    { name: '车体', part: 'body', offset: new THREE.Vector3(0, 1.45, 0), r: 3.05, fallback: true, _w: new THREE.Vector3() },
  ];

  return { group, mesh, turret, guns, weakPoints, gunMuzzles, scopeEye, barrelTipY: 2.74 };
}

/* 观察窗里的"自己的炮管"：相机空间的一个前伸件，单独挂在场景里跟着相机走。
   不做 depthTest 关闭 —— 它离相机 0.9m，正常深度就能盖住远处景物；关掉反而会糊到 UI 上。 */
export function buildScopeViewmodel() {
  const g = new THREE.Group();
  const dark = std(0x20262b, 0.35, 0.62);
  const metal = std(0x6a727a, 0.55, 0.45);
  const b1 = new THREE.CylinderGeometry(0.052, 0.060, 1.35, 10);
  b1.rotateX(Math.PI / 2);
  const m1 = new THREE.Mesh(b1, dark);
  m1.position.set(0, 0, -0.72);
  g.add(m1);
  const b2 = new THREE.CylinderGeometry(0.075, 0.088, 0.22, 10);
  b2.rotateX(Math.PI / 2);
  const m2 = new THREE.Mesh(b2, metal);
  m2.position.set(0, 0, -1.36);
  g.add(m2);
  // 炮口内孔（深色圆面）
  const hole = new THREE.Mesh(new THREE.CircleGeometry(0.040, 10), std(0x050607, 0.1, 0.95));
  hole.position.set(0, 0, -1.471);
  g.add(hole);
  g.traverse((o) => { if (o.isMesh) o.frustumCulled = false; });
  return g;
}

// 构造坦克实体（引擎把它当"地面载具"用；tankLoaded/tankNext/tankReload 是本模式自己的状态）
export function makeTank(tank) {
  return {
    aagun: tank, bodyYaw: 0, turretYaw: 0, turretPitch: 0.02,
    speed: 0, targetSpeed: 0,
    hp: 100, alive: true,
    /* v3.30 装甲损伤：一炮击穿即瘫痪，本回合不恢复（回合重置 / 重生时清零） */
    trackL: false, trackR: false, engOut: false, turretJammed: false, immobilized: null,
    /* v3.35：一根炮管，一套装填。tankLoaded = 炮膛里实际装的弹种（'mg' 穿甲 / 'rocket' 燃烧），
       tankNext = 玩家按 1/2 选的"下一发"，装填完成才换上；tankReload = 共用的装填剩余秒数。 */
    tankLoaded: 'mg',
    tankNext: 'mg',
    tankReload: 0,
    heat: 0,           // 车体受热 0~1（影响装填与瞄准）
    burned: 0,         // 本车被点燃的剩余时间
  };
}

export const TANK = {
  apReload: 3.6,        // 穿甲弹装填（秒）
  heatReload: 5.2,      // 燃烧弹装填（秒）
  apSpeed: 1670,        // 炮口初速（m/s）—— M829A2 级 APFSDS 实测值
  apMaxPen: 700,        // （历史字段）击穿判定已改为动能模型，见 modes/tank/index.js 的 DUEL
  apLife: 2.4,          // 飞行寿命（秒）
  apLethal: true,       // 命中即击毁
  heatSpeed: 760,       // 燃烧弹初速
  heatDmg: 6,           // 直接命中伤害（少量）
  heatLife: 2.6,
  heatFireT: 16,        // 燃烧弹在地面/车体上的持续火焰（秒）
  heatReloadPenalty: 0.85,   // 满受热时装填时间 +85%
  heatAimJitter: 0.010,      // 观察窗被火干扰的最大偏摆（弧度）
  /* v3.54：燃烧弹命中反馈 —— 中弹瞬间震屏 + 车身着火后的持续抖动
     · burnHitShake：燃烧弹直接命中我车时的额外震屏（上面 applyMeAAGunDamage 另有 0.4）
     · burnShakeK：着火期间的持续微抖（每帧喂 effects.shake(burnShakeK*dt)，
       稳态幅度 ≈ 0.75*burnShakeK/2.2 —— 与帧率无关）
     · burnShakeT：强抖持续时长（秒），之后降到 25% 的余火轻晃
     · burnAimJitterMul：AI 着火时炮塔瞄准的偏摆 = heatAimJitter × 这个倍数 */
  burnHitShake: 0.34,
  burnShakeK: 1.0,
  burnShakeT: 2.5,
  burnAimJitterMul: 2.2,
  heatRadius: 9,        // 距离火源多近开始受热
  heatRise: 0.55,       // 受热上升速率（/秒）
  heatCool: 0.22,       // 冷却速率（/秒）
  groundPitchMin: -0.10,
  groundPitchMax: 0.36,
  speedFwd: 14, speedBack: 7, turnRate: 0.82,
};

/* =====================================================================
   装甲损伤（v3.30 / v3.31）
   ---------------------------------------------------------------------
   · 一炮击穿履带 / 发动机 / 炮盾 → 立刻瘫痪，本回合不修复
   · 左右履带分开：断一侧 → 速度减半、不能朝断带方向转
   · 两侧履带全断 或 发动机损毁 → 完全不能移动（炮塔仍可旋转、仍可开火）
   · 炮盾被击穿 → 炮塔卡死（不能旋转/俯仰，但仍可朝当前方向开火）
   状态只挂在坦克实体上，空中四个模式完全不受影响。
   ===================================================================== */
export function applyTankDamage(unit, code) {
  if (!unit || !code) return;
  const set = (e) => {
    if (!e) return;
    if (code === 'turretJam') { e.turretJammed = true; return; }
    if (code === 'trackL') e.trackL = true;
    else if (code === 'trackR') e.trackR = true;
    else if (code === 'engine') e.engOut = true;
    else return;
    if (e.engOut) e.immobilized = 'engine';
    else if (e.trackL && e.trackR) e.immobilized = 'track';
  };
  set(unit);
  if (unit.ent) set(unit.ent);   // 防空车/坦克 wrapper + ent 两层结构
}

/* 当前机动能力：loop.js（玩家）与 modes/tank/ai.js（AI）共用。
   speedK 是速度倍率，turnL/turnR 表示还能不能朝该侧转车体。 */
export function tankMobility(ent) {
  if (!ent) return { speedK: 1, turnL: true, turnR: true };
  if (ent.immobilized || (ent.trackL && ent.trackR)) return { speedK: 0, turnL: false, turnR: false };
  return { speedK: (ent.trackL || ent.trackR) ? 0.5 : 1, turnL: !ent.trackL, turnR: !ent.trackR };
}
