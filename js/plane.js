import * as THREE from 'three';
import { ensureScopeSkin } from './hud.js?v=1597';   // 开镜外框皮肤（四台载具共用，v3.32.6）
import { Batch, tf, loft, wing, wingStations, zCyl, rodGeo, ball, torusZ, paintMat, stdMat } from './modelkit.js?v=1597';

// 翼站位镜像（左翼）：x 取反，绕向由 wing() 内部自检纠正
const mirrorSt = (st) => st.map((s) => Object.assign({}, s, { x: -s.x }));

// 唯一机型：单引擎螺旋桨战斗机（机头朝 -Z）
// 弱点（本地坐标）：部位决定伤害倍率（v3.27 恢复，但界面只报部位名、不显示 ×N）。
// 机身是 fallback：只做整体兜底，不参与"最近命中"竞争，否则会把驾驶舱整个包住。
//
// v3.46 重新建模：机身改为「超椭圆截面放样」（机头整流罩 → 座舱段 → 收细尾锥），
// 机翼 / 平尾 / 垂尾 / 桨叶全部走真实翼型（NACA 厚度分布），蒙皮带接缝 + 铆钉 + 污渍的
// 程序化 PBR 贴图；所有零件按材质合批（46 个 Mesh → 约 8 个）。
// ★ 判定几何（弱点球 / 炮口 / 火箭巢口）坐标与旧版完全一致 —— 只换外观，不动玩法。
export function buildPlane(color) {
  const group = new THREE.Group();          // 位置+航向（yaw/pitch）
  const mesh = new THREE.Group();           // 视觉层（滚转动画）
  group.add(mesh);

  const team = new THREE.Color(color);
  const hexOf = (c) => '#' + c.getHexString();
  const skinBase = hexOf(team);
  const skinDark = hexOf(team.clone().multiplyScalar(0.5));
  const white = '#e9ecef';

  // ===== 材质 =====
  const mSkin = paintMat({ key: 'pl' + skinBase, base: skinBase, size: 512, seed: 11, panels: [6, 4], grime: 0.42, scratch: 0.3, rough: 0.5, metalness: 0.28, lineAlpha: 0.4 });
  const mDark = paintMat({ key: 'pld' + skinDark, base: skinDark, size: 256, seed: 12, panels: [4, 3], grime: 0.5, scratch: 0.35, rough: 0.6, metalness: 0.3 });
  const mWhite = paintMat({ key: 'plw', base: white, size: 256, seed: 13, panels: [3, 3], grime: 0.5, scratch: 0.3, rough: 0.55, metalness: 0.2 });
  const mSteel = stdMat(0x565c64, 0.85, 0.34);
  const mBlack = stdMat(0x1c2026, 0.45, 0.55);
  const mGlass = new THREE.MeshStandardMaterial({
    color: 0x9fd8ff, metalness: 0.9, roughness: 0.06, envMapIntensity: 1.5,
    transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide,
  });
  const mSuit = stdMat(0x3a3528, 0.05, 0.9);
  const mLeather = stdMat(0x4a3323, 0.05, 0.8);
  const mYellow = stdMat(0xe8c33a, 0.2, 0.5);

  const B = new Batch();      // 机体（静态）
  const UV = 2.4;             // 蒙皮贴图：每 2.4m 重复一次

  // ===== 机身：放样（整流罩后 → 尾锥），n≈2.4 的超椭圆 = 略带方肩的椭圆 =====
  const fus = loft([
    { z: -4.12, w: 1.04, top: 0.56, bot: 0.54, y: 0.00, n: 2.4 },
    { z: -3.30, w: 1.02, top: 0.57, bot: 0.53, y: 0.00, n: 2.5 },
    { z: -2.20, w: 0.97, top: 0.58, bot: 0.51, y: 0.02, n: 2.6 },
    { z: -1.00, w: 0.93, top: 0.60, bot: 0.49, y: 0.03, n: 2.6 },
    { z: 0.30, w: 0.91, top: 0.60, bot: 0.48, y: 0.03, n: 2.6 },
    { z: 1.50, w: 0.80, top: 0.53, bot: 0.42, y: 0.05, n: 2.5 },
    { z: 2.50, w: 0.60, top: 0.41, bot: 0.32, y: 0.08, n: 2.3 },
    { z: 3.20, w: 0.38, top: 0.28, bot: 0.22, y: 0.11, n: 2.2 },
    { z: 3.62, w: 0.17, top: 0.14, bot: 0.11, y: 0.13, n: 2.0 },
    { z: 3.74, w: 0.05, top: 0.05, bot: 0.04, y: 0.13, n: 2.0 },
  ], { segs: 24, uvU: 3, uvV: 4 });
  B.add(mSkin, fus, null, 'keep');

  // 发动机整流罩（深色涂装，略粗于机身，罩住发动机）
  const cowl = loft([
    { z: -5.16, w: 0.60, h: 0.60, n: 2 },
    { z: -5.06, w: 0.90, h: 0.90, n: 2.1 },
    { z: -4.72, w: 1.08, h: 1.08, n: 2.2 },
    { z: -4.20, w: 1.10, h: 1.10, n: 2.3 },
    { z: -4.08, w: 1.05, h: 1.05, n: 2.3 },
  ], { segs: 24, uvU: 3, uvV: 1, capEnd: false });
  B.add(mDark, cowl, null, 'keep');
  // 整流罩前缘的进气环（亮金属）
  B.add(mSteel, torusZ(0.50, 0.035, 20), tf([0, 0, -5.10]));
  // 罩内发动机正面（深色圆盘，挡住"空心"）
  B.add(mBlack, new THREE.CircleGeometry(0.46, 20), tf([0, 0, -5.12], [0, Math.PI, 0]));
  // 排气管：每侧 4 根短管，沿整流罩后缘微后掠
  for (const s of [-1, 1]) {
    for (let i = 0; i < 4; i++) {
      const z = -4.55 + i * 0.26;
      B.add(mSteel, zCyl(z - 0.02, z + 0.34, 0.055, 0.068, 8), tf([s * 0.53, 0.12 + (i % 2) * 0.09, 0], [0, s * -0.22, 0]));
    }
  }
  // 化油器进气口（罩下）
  B.add(mDark, loft([
    { z: -4.95, w: 0.16, h: 0.12, y: -0.56, n: 2 },
    { z: -4.60, w: 0.30, h: 0.24, y: -0.58, n: 2.4 },
    { z: -4.05, w: 0.26, h: 0.20, y: -0.56, n: 2.4 },
  ], { segs: 12, uvU: 1, uvV: 1 }), null, 'keep');
  // 机头防眩光涂装（座舱前到整流罩的深色背板）
  B.add(mDark, loft([
    { z: -4.05, w: 0.60, top: 0.02, bot: 0.0, y: 0.565, n: 2 },
    { z: -3.30, w: 0.66, top: 0.03, bot: 0.0, y: 0.578, n: 2 },
    { z: -2.20, w: 0.62, top: 0.03, bot: 0.0, y: 0.60, n: 2 },
    { z: -1.20, w: 0.52, top: 0.02, bot: 0.0, y: 0.61, n: 2 },
    { z: -0.60, w: 0.30, top: 0.01, bot: 0.0, y: 0.60, n: 2 },
  ], { segs: 12, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');

  // ===== 主翼：真实翼型（根弦 2.3 → 尖弦 1.15，后掠 + 上反 + 圆翼尖） =====
  const wingSt = wingStations({
    span: 5.4, rootC: 2.30, tipC: 1.15, rootZ: -1.00, sweep: 0.55, dihedral: 0.030,
    y: -0.10, thick: 0.13, tipRound: 0.30, n: 6,
  }).map((s) => Object.assign({}, s, { x: s.x + 0.30 }));
  B.add(mSkin, wing(wingSt, { K: 8, uvU: 2, uvV: 2 }), null, 'keep');
  B.add(mSkin, wing(mirrorSt(wingSt), { K: 8, uvU: 2, uvV: 2 }), null, 'keep');
  // 翼根整流罩（填掉机身与机翼之间的折角）
  for (const s of [-1, 1]) {
    B.add(mSkin, loft([
      { z: -1.05, w: 0.10, top: 0.02, bot: 0.02, x: s * 0.44, y: -0.02, n: 2 },
      { z: -0.60, w: 0.34, top: 0.10, bot: 0.08, x: s * 0.52, y: -0.03, n: 2 },
      { z: 0.40, w: 0.40, top: 0.11, bot: 0.08, x: s * 0.54, y: -0.03, n: 2 },
      { z: 1.30, w: 0.16, top: 0.04, bot: 0.03, x: s * 0.46, y: -0.03, n: 2 },
    ], { segs: 10, uvU: 1, uvV: 1 }), null, 'keep');
  }
  // 翼面几何的解析式（贴识别带 / 分缝时用，保证贴在蒙皮上而不是悬空）
  const wingY = (x) => -0.10 + 0.030 * (Math.abs(x) - 0.30);
  const wingC = (x) => { const t = (Math.abs(x) - 0.30) / 5.4; return 2.30 + (1.15 - 2.30) * t; };
  const wingT = (x) => { const t = (Math.abs(x) - 0.30) / 5.4; return 0.13 * (1 - 0.25 * t); };
  const wingLE = (x) => { const t = (Math.abs(x) - 0.30) / 5.4; return -1.00 + 0.55 * t; };
  const wingUpperY = (x, f) => {            // f = 弦向比例 0（前缘）→ 1（后缘）
    const c = wingC(x), t = wingT(x);
    const yt = 5 * t * (0.2969 * Math.sqrt(f) - 0.1260 * f - 0.3516 * f * f + 0.2843 * f * f * f - 0.1036 * f * f * f * f);
    return wingY(x) + c * (0.02 * 4 * f * (1 - f) + yt);
  };
  // 副翼 / 襟翼分缝（后缘前的一条暗缝，让翼面不是一整块）
  for (const s of [-1, 1]) {
    for (const [x0, x1, f] of [[1.3, 3.2, 0.74], [3.3, 5.2, 0.76]]) {
      B.add(mBlack, rodGeo(
        [s * x0, wingUpperY(x0, f) + 0.004, wingLE(x0) + wingC(x0) * f],
        [s * x1, wingUpperY(x1, f) + 0.004, wingLE(x1) + wingC(x1) * f], 0.011, 0.011, 4));
    }
  }
  // 翼尖航行灯（左红右绿）+ 翼尖白色识别带
  const tipY = -0.10 + 0.030 * 5.4 + 0.02;
  const mLampL = new THREE.MeshStandardMaterial({ color: 0x883333, emissive: 0xff2222, emissiveIntensity: 1.8 });
  const mLampR = new THREE.MeshStandardMaterial({ color: 0x338844, emissive: 0x22ff44, emissiveIntensity: 1.8 });
  B.add(mLampL, ball(0.085, 10, 8), tf([-5.74, tipY, 0.62]));
  B.add(mLampR, ball(0.085, 10, 8), tf([5.74, tipY, 0.62]));
  for (const s of [-1, 1]) {      // 翼尖白带：贴着上表面的一小片（按翼型解析式取高度）
    const x = s * 5.02, c = wingC(x), le = wingLE(x);
    const sec = [];
    for (const f of [0.06, 0.25, 0.5, 0.75, 0.94]) {
      sec.push({ z: le + c * f, w: 0.46, top: 0.006, bot: 0.0, x, y: wingUpperY(x, f) - 0.002, n: 2 });
    }
    B.add(mWhite, loft(sec, { segs: 8, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  }
  // 空速管（右翼尖前缘）
  B.add(mSteel, zCyl(-0.95, -0.10, 0.012, 0.02, 6), tf([5.2, -0.10 + 0.030 * 4.9 + 0.02, 0]));

  // ===== 尾翼：平尾 + 垂尾（都是翼型放样） =====
  const stabSt = wingStations({
    span: 1.85, rootC: 1.25, tipC: 0.62, rootZ: 2.62, sweep: 0.38, dihedral: 0.035,
    y: 0.17, thick: 0.10, tipRound: 0.14, n: 3,
  }).map((s) => Object.assign({}, s, { x: s.x + 0.06 }));
  B.add(mSkin, wing(stabSt, { K: 6, uvU: 1, uvV: 1 }), null, 'keep');
  B.add(mSkin, wing(mirrorSt(stabSt), { K: 6, uvU: 1, uvV: 1 }), null, 'keep');
  // 垂尾：展向沿 +Y，根部沉入尾锥
  const finSt = [
    { x: 0, y: 0.16, z: 2.50, c: 1.38, t: 0.10 },
    { x: 0, y: 0.70, z: 2.74, c: 1.12, t: 0.10 },
    { x: 0, y: 1.25, z: 2.98, c: 0.84, t: 0.09 },
    { x: 0, y: 1.62, z: 3.16, c: 0.58, t: 0.08 },
    { x: 0, y: 1.74, z: 3.30, c: 0.30, t: 0.06 },
  ];
  B.add(mSkin, wing(finSt, { K: 6, vertical: true, uvU: 1, uvV: 1 }), null, 'keep');
  // 背鳍（垂尾根部的过渡整流）
  B.add(mSkin, loft([
    { z: 1.60, w: 0.06, top: 0.03, bot: 0.0, y: 0.55, n: 2 },
    { z: 2.20, w: 0.10, top: 0.16, bot: 0.0, y: 0.50, n: 2 },
    { z: 2.70, w: 0.12, top: 0.34, bot: 0.0, y: 0.42, n: 2 },
  ], { segs: 8, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  // 方向舵 / 升降舵分缝
  B.add(mBlack, rodGeo([0.065, 0.30, 3.38], [0.045, 1.55, 3.42], 0.011, 0.011, 4));
  for (const s of [-1, 1]) B.add(mBlack, rodGeo([s * 0.35, 0.20, 3.42], [s * 1.85, 0.26, 3.52], 0.011, 0.011, 4));
  // 尾轮
  B.add(mBlack, new THREE.CylinderGeometry(0.11, 0.11, 0.08, 10), tf([0, -0.20, 3.25], [0, 0, Math.PI / 2]));
  B.add(mSteel, rodGeo([0, -0.05, 3.18], [0, -0.20, 3.25], 0.03, 0.03, 6));

  // ===== 座舱：气泡罩（放样穹顶）+ 三道框条 + 飞行员 =====
  const domeSec = [
    { z: -0.62, w: 0.26, top: 0.04, bot: 0.0, y: 0.58, n: 2 },
    { z: -0.30, w: 0.60, top: 0.34, bot: 0.0, y: 0.59, n: 2 },
    { z: 0.30, w: 0.72, top: 0.50, bot: 0.0, y: 0.60, n: 2 },
    { z: 1.00, w: 0.70, top: 0.48, bot: 0.0, y: 0.60, n: 2 },
    { z: 1.62, w: 0.54, top: 0.33, bot: 0.0, y: 0.58, n: 2 },
    { z: 2.02, w: 0.26, top: 0.10, bot: 0.0, y: 0.55, n: 2 },
  ];
  B.add(mGlass, loft(domeSec, { segs: 18, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  // 框条：沿穹顶截面取点连成弧管
  const domeAt = (z) => {
    for (let i = 0; i < domeSec.length - 1; i++) {
      const a = domeSec[i], b = domeSec[i + 1];
      if (z >= a.z && z <= b.z) {
        const k = (z - a.z) / (b.z - a.z);
        return { w: a.w + (b.w - a.w) * k, top: a.top + (b.top - a.top) * k, y: a.y + (b.y - a.y) * k };
      }
    }
    return domeSec[domeSec.length - 1];
  };
  for (const fz of [-0.34, 0.28, 1.02, 1.66]) {
    const s = domeAt(fz);
    const pts = [];
    for (let i = 0; i <= 10; i++) {
      const a = (i / 10) * Math.PI;
      pts.push([Math.cos(a) * (s.w / 2 + 0.012), s.y + Math.sin(a) * (s.top + 0.012), fz]);
    }
    for (let i = 0; i < pts.length - 1; i++) B.add(mDark, rodGeo(pts[i], pts[i + 1], 0.022, 0.022, 5));
  }
  // 座舱底沿（玻璃与机身交界的压条）
  for (const s of [-1, 1]) {
    B.add(mDark, rodGeo([s * 0.31, 0.585, -0.60], [s * 0.37, 0.60, 0.30], 0.026, 0.026, 5));
    B.add(mDark, rodGeo([s * 0.37, 0.60, 0.30], [s * 0.35, 0.60, 1.02], 0.026, 0.026, 5));
    B.add(mDark, rodGeo([s * 0.35, 0.60, 1.02], [s * 0.14, 0.56, 2.00], 0.026, 0.026, 5));
  }
  // 飞行员：座椅 + 躯干 + 头盔 + 护目镜
  B.add(mLeather, new THREE.BoxGeometry(0.42, 0.50, 0.10), tf([0, 0.68, 0.72], [0.12, 0, 0]));
  B.add(mSuit, new THREE.BoxGeometry(0.40, 0.36, 0.24), tf([0, 0.62, 0.50], [0.1, 0, 0]));
  B.add(mSuit, ball(0.14, 10, 8), tf([0, 0.90, 0.46]));
  B.add(mLeather, ball(0.155, 12, 9), tf([0, 0.93, 0.48], [0, 0, 0], [1, 0.92, 1.05]));
  B.add(mBlack, new THREE.BoxGeometry(0.20, 0.06, 0.05), tf([0, 0.93, 0.36]));

  // 天线杆 + 张线（座舱桅杆 → 垂尾顶端）
  B.add(mBlack, rodGeo([0, 0.60, -0.20], [0, 1.16, -0.16], 0.035, 0.022, 5));
  B.add(mBlack, rodGeo([0, 1.14, -0.16], [0, 1.66, 3.28], 0.010, 0.010, 4));

  // 机身识别带（翼根后白色环带，贴合该处机身）
  B.add(mWhite, loft([
    { z: 1.28, w: 0.845, top: 0.555, bot: 0.445, y: 0.045, n: 2.5 },
    { z: 1.72, w: 0.775, top: 0.510, bot: 0.400, y: 0.058, n: 2.5 },
  ], { segs: 20, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');

  // 副油箱（机腹中轴线）+ 挂架
  B.add(mSkin, loft([
    { z: -1.05, w: 0.10, h: 0.10, y: -0.80, n: 2 },
    { z: -0.85, w: 0.40, h: 0.40, y: -0.80, n: 2 },
    { z: -0.30, w: 0.52, h: 0.52, y: -0.80, n: 2 },
    { z: 0.60, w: 0.50, h: 0.50, y: -0.80, n: 2 },
    { z: 1.10, w: 0.30, h: 0.30, y: -0.79, n: 2 },
    { z: 1.28, w: 0.08, h: 0.08, y: -0.78, n: 2 },
  ], { segs: 14, uvU: 2, uvV: 2 }), null, 'keep');
  B.add(mDark, new THREE.BoxGeometry(0.14, 0.30, 0.72), tf([0, -0.52, 0.25]));

  /* 机翼机炮（炮口 = 开火坐标）
     v3.49：以前炮管从 z=-1.70 伸到 -0.45、而且略低于翼面，从上方看只剩前缘外那一截黑棍悬在空中
     （用户反馈的"机翼左右各飘着一个黑块"）。现在改成"短炮管 + 翼面整流罩"：
       · 整流罩从翼面长出来，把炮管根部和前缘的台阶完全糊住；
       · 炮管只在前缘外露 ~0.25m，带炮口环；
       · 开火坐标随之移到炮口（x=±2.4, y=-0.03, z=-1.20），弹道/命中完全不变。 */
  const GUN_Z = -1.20;
  for (const s of [-1, 1]) {
    B.add(mBlack, zCyl(GUN_Z, -0.55, 0.042, 0.050, 8), tf([s * 2.4, -0.03, 0]));
    B.add(mSteel, torusZ(0.058, 0.016, 10), tf([s * 2.4, -0.03, GUN_Z + 0.06]));
    B.add(mSkin, loft([
      { z: -1.04, w: 0.10, top: 0.045, bot: 0.045, x: s * 2.4, y: -0.03, n: 2.2 },
      { z: -0.85, w: 0.17, top: 0.070, bot: 0.055, x: s * 2.4, y: -0.025, n: 2.2 },
      { z: -0.45, w: 0.22, top: 0.085, bot: 0.060, x: s * 2.4, y: -0.020, n: 2.2 },
      { z: 0.00, w: 0.25, top: 0.075, bot: 0.030, x: s * 2.4, y: -0.015, n: 2.2 },
      { z: 0.38, w: 0.15, top: 0.040, bot: 0.000, x: s * 2.4, y: -0.010, n: 2.0 },
    ], { segs: 10, uvU: 1, uvV: 1, capStart: false, capEnd: false }), null, 'keep');
  }

  // 翼下火箭发射巢 ×2（v3.10.5：2 号武器火箭炮的视觉挂载，常驻可见）
  // 位置与出膛点保持旧版：巢体中心 (±2.9, -0.36, 0.35)，管口 z=-0.28
  for (const s of [-1, 1]) {
    const px = s * 2.9, py = -0.36;
    B.add(mDark, loft([
      { z: -0.24, w: 0.34, h: 0.34, x: px, y: py, n: 2.6 },
      { z: -0.10, w: 0.36, h: 0.36, x: px, y: py, n: 2.6 },
      { z: 0.62, w: 0.36, h: 0.36, x: px, y: py, n: 2.6 },
      { z: 0.92, w: 0.24, h: 0.24, x: px, y: py, n: 2.4 },
      { z: 1.00, w: 0.08, h: 0.08, x: px, y: py, n: 2 },
    ], { segs: 14, uvU: 2, uvV: 2 }), null, 'keep');
    B.add(mSteel, new THREE.BoxGeometry(0.38, 0.38, 0.05), tf([px, py, -0.25]));
    for (const [ox, oy] of [[-0.075, 0.075], [0.075, 0.075], [0, -0.09]]) {
      B.add(mBlack, zCyl(-0.30, -0.22, 0.052, 0.052, 8), tf([px + ox, py + oy, 0]));
    }
    // 挂架：从翼下表面连到巢体顶部
    const wy = -0.10 + 0.030 * (2.9 - 0.3);
    B.add(mDark, new THREE.BoxGeometry(0.12, wy - (py + 0.17) + 0.06, 0.62), tf([px, (wy + py + 0.17) / 2, 0.35]));
  }

  B.build(mesh, { name: 'plane-body' });

  // ===== 螺旋桨：整流锥 + 三叶桨（applyFlight 按 prop.rotation.z 旋转） =====
  const prop = new THREE.Group();
  const PB = new Batch();
  PB.add(mDark, loft([
    { z: -0.62, w: 0.03, h: 0.03, n: 2 },
    { z: -0.46, w: 0.20, h: 0.20, n: 2 },
    { z: -0.20, w: 0.36, h: 0.36, n: 2 },
    { z: 0.00, w: 0.44, h: 0.44, n: 2 },
    { z: 0.16, w: 0.44, h: 0.44, n: 2 },
  ], { segs: 16, uvU: 1, uvV: 1 }), null, 'keep');
  // 桨叶：翼型放样（展向 0.16 → 1.22），绕展向扭一个桨距角
  const bladeSt = [
    { x: 0.14, y: 0, z: -0.09, c: 0.20, t: 0.20 },
    { x: 0.34, y: 0, z: -0.14, c: 0.30, t: 0.14 },
    { x: 0.70, y: 0, z: -0.15, c: 0.31, t: 0.10 },
    { x: 1.02, y: 0, z: -0.12, c: 0.25, t: 0.09 },
    { x: 1.20, y: 0, z: -0.07, c: 0.14, t: 0.08 },
  ];
  const bladeGeo = wing(bladeSt, { K: 6, camber: 0.04, uvU: 1, uvV: 1 });
  bladeGeo.rotateX(0.52);            // 桨距角（绕展向 X 轴）
  bladeGeo.rotateZ(Math.PI / 2);     // 展向 X → Y
  for (let b = 0; b < 3; b++) {
    const a = b * (Math.PI * 2 / 3);
    PB.add(mBlack, bladeGeo, tf([0, 0, 0], [0, 0, a]));
    // 黄色桨尖（位置跟着桨叶转：把 (0, 1.19) 绕 Z 轴转 a）
    PB.add(mYellow, new THREE.BoxGeometry(0.13, 0.10, 0.035), tf([-Math.sin(a) * 1.19, Math.cos(a) * 1.19, 0], [0, 0, a]));
  }
  PB.build(prop, { name: 'plane-prop' });
  prop.position.z = -5.35;
  mesh.add(prop);

  /* v3.31：弱点判定球只负责几何与命中顺序；伤害倍率由各模式文件夹的 damage.js 决定
     （空战 / 防空车：驾驶舱 3× / 发动机 2.5× / 机翼 2× / 机身 1×）。 */
  const weakPoints = [
    { name: '驾驶舱', part: 'cockpit', offset: new THREE.Vector3(0, 0.55, 0.9), r: 1.05, _w: new THREE.Vector3() },
    { name: '发动机', part: 'engine',  offset: new THREE.Vector3(0, 0, -3.6),  r: 1.15, _w: new THREE.Vector3() },
    { name: '左翼',   part: 'wing',    offset: new THREE.Vector3(-3.6, 0, 0.2), r: 1.35, _w: new THREE.Vector3() },
    { name: '右翼',   part: 'wing',    offset: new THREE.Vector3(3.6, 0, 0.2),  r: 1.35, _w: new THREE.Vector3() },
    { name: '机身',   part: 'body',    offset: new THREE.Vector3(0, 0, 1.2),    r: 2.0, fallback: true, _w: new THREE.Vector3() }
  ];
  // 机炮口（本地坐标）
  const guns = [new THREE.Vector3(-2.4, -0.03, -1.20), new THREE.Vector3(2.4, -0.03, -1.20)];   // v3.49：与翼炮炮口一致
  /* 火箭巢口（v3.17.1）：左右翼下各一个发射巢，每侧取上方内管作为出膛点，
     两发备弹按 左 → 右 交替（旧版固定取 [0]，两发都从左翼飞出来）。 */
  const rocketMuzzles = [
    new THREE.Vector3(-2.825, -0.285, -0.28),   // 左巢
    new THREE.Vector3(2.825, -0.285, -0.28),    // 右巢
  ];

  return { group, mesh, prop, weakPoints, guns, rocketMuzzles };
}

// 由 yaw/pitch 计算机头朝向
const _e = new THREE.Euler();
export function forwardOf(f, out) {
  out = out || new THREE.Vector3();
  _e.set(f.pitch, f.yaw, 0, 'YXZ');
  return out.set(0, 0, -1).applyEuler(_e);
}

// 通用飞行积分：f 需要 {plane, yaw, pitch, roll, yawVel, speed, targetSpeed}
const _dir = new THREE.Vector3();
export function applyFlight(f, dt) {
  f.speed += (f.targetSpeed - f.speed) * Math.min(1, dt * 1.3);
  _e.set(f.pitch, f.yaw, 0, 'YXZ');
  f.plane.group.quaternion.setFromEuler(_e);
  _dir.set(0, 0, -1).applyEuler(_e);
  f.plane.group.position.addScaledVector(_dir, f.speed * dt);
  // 视觉滚转（根据偏航角速度）：向右转→右翼下沉→右滚
  const target = THREE.MathUtils.clamp(f.yawVel * 0.38, -1.05, 1.05);
  f.roll += (target - f.roll) * Math.min(1, dt * 5.5);
  f.plane.mesh.rotation.z = f.roll;
  if (f.plane.prop) f.plane.prop.rotation.z -= dt * (12 + f.speed * 0.4);
}

// 构造一个战斗机实体（玩家本地 / AI 通用）
export function makeFighter(plane) {
  return {
    plane, yaw: 0, pitch: 0, targetYaw: 0, targetPitch: 0,
    roll: 0, yawVel: 0,
    speed: 95, targetSpeed: 95,
    hp: 100, alive: true, gunSide: false, rocketSide: 0
  };
}

/* ================= 机炮瞄准镜（v3.32.6 右键开镜） =================
   放在载具内核里而不是单独一个模块 —— 和直升机枪镜（heli.js）、坦克观察窗（模式包）同一个归属：
   谁的开镜视角就写在谁身上。外框皮肤由 js/hud.js 的 ensureScopeSkin() 提供，四台载具共用。
   顺序：战斗机 · 机炮瞄准镜 / GYRO GUNSIGHT，冷白青配色。

   为什么机炮镜是「固定分划」：机炮沿机头射出（fireGun → forwardOf），镜心是「机头 + 瞄准偏移」
   的视线。两者只有在视角不甩动时才重合 —— 所以开镜时 loop.js 会把鼠标灵敏度压到 SCOPE_SENS，
   让机头始终跟得上视角，屏幕中心就是弹着点（不再另做"活动光环"）。 */

const SC_C = 400;   // 分划中心（viewBox 800×800）

// 沿圆周均匀打刻度（长刻度每 longEvery 个一根）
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

// 竖直梯尺：每 step 一条横线，长度依次收窄，隔一条标数字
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

// 陀螺瞄准具：中心留空，靠光环 + 十字定位，下方是测距梯尺
function gunsightSvg() {
  const C = SC_C;
  const lad = scLadder(C, C + 128, 4, 44, 26);
  return `
      <g fill="none" stroke="currentColor">
        <circle cx="${C}" cy="${C}" r="300" stroke-opacity=".46" stroke-width="1.8"/>
        <circle cx="${C}" cy="${C}" r="252" stroke-opacity=".16" stroke-width="1.4"/>
        <circle cx="${C}" cy="${C}" r="112" stroke-opacity=".70" stroke-width="2.2"/>
        <circle cx="${C}" cy="${C}" r="84" stroke-opacity=".22" stroke-width="1.4"/>
        <path stroke-opacity=".42" stroke-width="1.7"
          d="M${C} ${C - 112}V104M${C} ${C + 112}V696M${C - 112} ${C}H104M${C + 112} ${C}H696"/>
        <path stroke-opacity=".64" stroke-width="1.9"
          d="M${C} ${C - 122}v-44M${C} ${C + 122}v44M${C - 122} ${C}h-44M${C + 122} ${C}h44"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".52" stroke-width="1.6">
        <path d="${scRingTicks(C, 300, 24, 6)}"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".60" stroke-width="1.6">
        <path d="${lad.path}"/>
      </g>
      <g fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="11" opacity=".5">
        ${lad.texts}
      </g>
      <circle cx="${C}" cy="${C}" r="3.6" fill="currentColor"/>
      <circle cx="${C}" cy="${C}" r="1.6" fill="#ffffff" opacity=".9"/>`;
}

let planeScopeEl = null;
function ensurePlaneScope() {
  if (planeScopeEl) return planeScopeEl;
  ensureScopeSkin();
  const d = document.createElement('div');
  d.id = 'airScope';
  d.className = 'asBox';
  d.style.setProperty('--sc', '#cfe9ff');
  d.innerHTML = `
    <div class="asVig"></div>
    <div class="asGlare"></div>
    <div class="asRing"><svg viewBox="0 0 800 800" aria-hidden="true">${gunsightSvg()}</svg></div>
    <div class="asTop"><b>战斗机</b> · 机炮瞄准镜<em>GYRO GUNSIGHT</em></div>
    <div class="asStat"><i></i>弹道联动 · 陀螺稳像</div>
    <div class="asData">
      <div class="c"><em class="lb">空速</em><b><span id="asSpd">0</span><i>km/h</i></b></div>
      <div class="c"><em class="lb">高度</em><b><span id="asAlt">0</span><i>m</i></b></div>
    </div>
    <div class="asAmmo"><span id="asWp">机炮</span><b id="asAmmo">100</b><i id="asRes">/ ∞</i></div>
    <div class="asReload"><i></i></div>
    <div class="asHint">右键 收起瞄准镜 · 左键 开火</div>`;
  document.body.appendChild(d);
  d.__ref = {
    a: d.querySelector('#asSpd'), b: d.querySelector('#asAlt'),
    wp: d.querySelector('#asWp'), ammo: d.querySelector('#asAmmo'), res: d.querySelector('#asRes'),
    rl: d.querySelector('.asReload'), rlf: d.querySelector('.asReload > i'),
  };
  planeScopeEl = d;
  return d;
}

function scopeText(el, v) {
  if (!el) return;
  const s = String(v);
  if (el.__v !== s) { el.__v = s; el.textContent = s; }
}

/**
 * 每帧由 js/loop.js 调用：开镜就显示并把读数写进去，关镜就收起（含 body 类还原）。
 * @param {boolean} on   是否开镜且可开（存活、回合进行中）
 * @param {object}  d    { spd, alt, weapon, ammo, res, reload }
 */
export function updatePlaneScope(on, d) {
  const el = ensurePlaneScope();
  if (!on) {
    if (el.classList.contains('on')) el.classList.remove('on');
    document.body.classList.remove('aimScope');
    return;
  }
  if (!el.classList.contains('on')) el.classList.add('on');
  document.body.classList.add('aimScope');
  const R = el.__ref, i = d || {};
  scopeText(R.a, Math.round(i.spd || 0));
  scopeText(R.b, Math.round(i.alt || 0));
  scopeText(R.wp, i.weapon || '');
  scopeText(R.ammo, i.ammo == null ? '—' : i.ammo);
  scopeText(R.res, '/ ' + (i.res == null ? '∞' : i.res));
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

/** 回大厅 / 切模式时收起（js/reset.js 调用；重复调用无副作用） */
export function hidePlaneScope() {
  if (typeof document === 'undefined') return;
  if (planeScopeEl) planeScopeEl.classList.remove('on');
  document.body.classList.remove('aimScope');
}
