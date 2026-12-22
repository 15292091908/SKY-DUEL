// js/modes/heli2/maps/oilrig.js —— 海上石油钻井平台（直升机对决专属）
//
// 五座平台：中央一座大型生产平台 + 东南西北各一座卫星平台（菱形分布）。
// 每座平台的结构（甲板 / 井架 / 吊车 / 集装箱）都是可破坏物：
//   机炮或霰弹打中 → 累计伤害 → 打炸后甲板起火（火焰外缘持续灼伤、核心瞬杀）。
// 平台本体**不会消失**：打炸后保留残骸，仍然是掩体与落脚点，但甲板整片燃烧。
//
// 破坏与火焰的游戏逻辑在模式包 index.js 里；本文件只负责「建模型 + 登记 RIGS」。
import * as THREE from 'three';
import { rand, setupSun, makeOcean, makeGroundTexture } from '../../../world/common.js?v=1616';
import { Batch, tf, stdMat } from '../../../modelkit.js?v=1616';

/* 平台状态表：模式包直接引用这个数组（同一个模块实例，双方共享引用）。
   build() 会清空并重新填充 —— 换图/重开一局都从干净状态开始。 */
export const RIGS = [];

const RIG_DEFS = [
  { id: 'core', x: 0, z: 0, r: 48, deckY: 21, big: true },
  { id: 'north', x: 0, z: -470, r: 34, deckY: 17 },
  { id: 'south', x: 0, z: 470, r: 34, deckY: 17 },
  { id: 'west', x: -470, z: 0, r: 34, deckY: 17 },
  { id: 'east', x: 470, z: 0, r: 34, deckY: 17 },
];

const steel = () => new THREE.MeshStandardMaterial({ color: 0xa9b1b8, metalness: 0.45, roughness: 0.5 });        // v3.46：原来的 0x7d848c 在 ACES 下发黑
const steelDark = () => new THREE.MeshStandardMaterial({ color: 0x707880, metalness: 0.45, roughness: 0.58 });
const deckMat = () => new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.25, roughness: 0.85 });     // 颜色由甲板贴图给
const rustMat = () => new THREE.MeshStandardMaterial({ color: 0xa6683e, metalness: 0.3, roughness: 0.8 });

const _up = new THREE.Vector3(0, 1, 0);
/* 两点之间摆一根圆管（和直升机模型同一套做法：端点即真实端点，斜撑不会穿模） */
function beam(parent, a, b, r, mat) {
  const A = new THREE.Vector3().fromArray(a), B = new THREE.Vector3().fromArray(b);
  const d = new THREE.Vector3().subVectors(B, A);
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, d.length(), 6), mat);
  m.position.copy(A).addScaledVector(d, 0.5);
  m.quaternion.setFromUnitVectors(_up, d.normalize());
  parent.add(m);
  return m;
}

/* 火焰锥（加法混合 + 双面，远景像一团跳动的火） */
/* 火焰锥：白天用**普通混合**（加法混合在亮蓝天空下会整片过曝成白球），
   靠颜色和透明度出火，而不是靠叠加加亮。 */
function makeFlame(color, h, r) {
  const g = new THREE.ConeGeometry(r, h, 8, 1, false);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.62, side: THREE.DoubleSide, depthWrite: false,
  }));
  m.position.y = h * 0.5;
  return m;
}

function buildRig(root, def, colliders) {
  const g = new THREE.Group();
  g.position.set(def.x, 0, def.z);
  root.add(g);
  const R = def.r, DY = def.deckY;
  const S = steel(), SD = steelDark(), DK = deckMat(), RU = rustMat();
  /* 平台的"可被子弹打中"的实体盒（世界坐标）。colliders 供物理/撞机使用，
     boxes 供模式包的子弹命中判定使用 —— 两者同源，改一处不会漏。 */
  const boxes = [];
  const pushBox = (bx, bz, hx, hz, y0, y1) => {
    const c = { s: 2, x: bx, z: bz, hx, hz, y0, y1 };
    colliders.push(c); boxes.push(c);
  };

  /* ---- 导管架（桩腿 + 水平撑 + 斜撑）---- */
  const legR = R * 0.045 + 0.7;
  const legs = [];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * R * 0.60, z = sz * R * 0.60;
    legs.push([x, z]);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(legR, legR * 1.2, DY + 10, 10), S);
    leg.position.set(x, (DY + 10) / 2 - 10, z);
    g.add(leg);
  }
  // 水平撑（三层）+ 每层四边
  for (const y of [DY * 0.30, DY * 0.58, DY * 0.86]) {
    const pts = legs.map(([x, z]) => [x, y, z]);
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      beam(g, a, b, R * 0.018 + 0.22, SD);
    }
  }
  // X 形斜撑（只在两面做，够看且省三角面）
  for (const s of [-1, 1]) {
    beam(g, [s * R * 0.60, DY * 0.20, -R * 0.60], [s * R * 0.60, DY * 0.86, R * 0.60], R * 0.014 + 0.16, SD);
    beam(g, [s * R * 0.60, DY * 0.86, -R * 0.60], [s * R * 0.60, DY * 0.20, R * 0.60], R * 0.014 + 0.16, SD);
  }

  /* ---- 甲板（方形，碰撞体与之完全一致）+ 边缘护栏 ---- */
  const deck = new THREE.Mesh(new THREE.BoxGeometry(R * 2, 2.6, R * 2), DK);
  deck.position.set(0, DY - 1.3, 0);
  g.add(deck);
  pushBox(def.x, def.z, R, R, DY - 2.6, DY);
  // 甲板下方的承重梁（横竖各两根，让底面不是一块平板）
  for (const k of [-0.5, 0.5]) {
    const bx = new THREE.Mesh(new THREE.BoxGeometry(R * 2, 1.1, R * 0.16), SD);
    bx.position.set(0, DY - 3.2, k * R); g.add(bx);
    const bz = new THREE.Mesh(new THREE.BoxGeometry(R * 0.16, 1.1, R * 2), SD);
    bz.position.set(k * R, DY - 3.2, 0); g.add(bz);
  }
  // 甲板围栏（只在四边做细管）
  for (const s of [-1, 1]) {
    beam(g, [-R, DY + 1.1, s * R], [R, DY + 1.1, s * R], 0.09, S);
    beam(g, [s * R, DY + 1.1, -R], [s * R, DY + 1.1, R], 0.09, S);
    for (let i = -2; i <= 2; i++) {
      beam(g, [i * R * 0.4, DY, s * R], [i * R * 0.4, DY + 1.1, s * R], 0.06, S);
      beam(g, [s * R, DY, i * R * 0.4], [s * R, DY + 1.1, i * R * 0.4], 0.06, S);
    }
  }
  // 直升机停机坪（贴甲板面的一层深色圆 + H 标记），不参与碰撞
  const pad = new THREE.Mesh(new THREE.CircleGeometry(R * 0.30, 28),
    new THREE.MeshStandardMaterial({ color: 0x2e3a3a, metalness: 0.1, roughness: 0.95 }));
  pad.rotation.x = -Math.PI / 2; pad.position.set(R * 0.30, DY + 0.03, -R * 0.28); g.add(pad);
  for (const s of [-1, 1]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(R * 0.03, 0.05, R * 0.26),
      new THREE.MeshStandardMaterial({ color: 0xd8d2b8, roughness: 0.9 }));
    bar.position.set(R * 0.30 + s * R * 0.075, DY + 0.05, -R * 0.28); g.add(bar);
  }
  const crossBar = new THREE.Mesh(new THREE.BoxGeometry(R * 0.15, 0.05, R * 0.03),
    new THREE.MeshStandardMaterial({ color: 0xd8d2b8, roughness: 0.9 }));
  crossBar.position.set(R * 0.30, DY + 0.05, -R * 0.28); g.add(crossBar);

  /* ---- 井架（derrick）：四腿收分 + 顶部天车 + 二层台 ---- */
  const DX = R * 0.16, DH = def.big ? 36 : 26;
  const baseX = -R * 0.44, baseZ = R * 0.20;
  const halfB = R * 0.20, halfT = R * 0.07;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    beam(g,
      [baseX + sx * halfB, DY, baseZ + sz * halfB],
      [baseX + sx * halfT, DY + DH, baseZ + sz * halfT],
      R * 0.016 + 0.18, S);
  }
  for (const y of [DY + DH * 0.35, DY + DH * 0.7]) {
    const k = 1 - 0.5 * (y - DY) / DH;
    const hb = halfB * k;
    for (const sz of [-1, 1]) beam(g, [baseX - hb, y, baseZ + sz * hb], [baseX + hb, y, baseZ + sz * hb], 0.09, SD);
    for (const sx of [-1, 1]) beam(g, [baseX + sx * hb, y, baseZ - hb], [baseX + sx * hb, y, baseZ + hb], 0.09, SD);
  }
  const crown = new THREE.Mesh(new THREE.BoxGeometry(halfT * 3.2, 1.0, halfT * 3.2), SD);
  crown.position.set(baseX, DY + DH, baseZ); g.add(crown);
  pushBox(def.x + baseX, def.z + baseZ, halfB + 0.6, halfB + 0.6, DY, DY + DH);

  /* ---- 吊车（基座 + 转台 + 吊臂）---- */
  const craneBase = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.09, R * 0.11, 3.0, 10), SD);
  craneBase.position.set(R * 0.46, DY + 1.5, R * 0.34); g.add(craneBase);
  const jib = new THREE.Mesh(new THREE.BoxGeometry(R * 0.95, 0.7, 0.7), rustMat());
  jib.position.set(R * 0.46 - R * 0.34, DY + 3.4, R * 0.34);
  jib.rotation.z = -0.22; g.add(jib);
  beam(g, [R * 0.46, DY + 4.6, R * 0.34], [R * 0.46 - R * 0.80, DY + 3.2, R * 0.34], 0.10, SD);

  /* ---- 集装箱 / 罐体（矮掩体，可打炸）---- */
  const containerDefs = [
    { x: R * 0.52, z: -R * 0.52, w: R * 0.34, h: 2.8, d: R * 0.20, rot: 0.15 },
    { x: R * 0.10, z: -R * 0.62, w: R * 0.30, h: 2.8, d: R * 0.18, rot: -0.1 },
    { x: -R * 0.60, z: -R * 0.42, w: R * 0.26, h: 2.8, d: R * 0.16, rot: 0.5 },
  ];
  for (const b of containerDefs) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(b.w, b.h, b.d),
      new THREE.MeshStandardMaterial({ color: Math.random() > 0.5 ? 0x2f6f8f : 0x9a6a2f, metalness: 0.3, roughness: 0.75 }));
    m.position.set(b.x, DY + b.h / 2, b.z); m.rotation.y = b.rot; g.add(m);
    pushBox(def.x + b.x, def.z + b.z, b.w * 0.55, b.d * 0.55, DY, DY + b.h);
  }
  // 两个立式储罐
  for (const s of [-1, 1]) {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.10, R * 0.10, 5.0, 12), S);
    tank.position.set(-R * 0.30 + s * R * 0.20, DY + 2.5, R * 0.60); g.add(tank);
  }

  /* ---- 火炬臂（斜伸出海面的一根长管）---- */
  beam(g, [R * 0.9, DY, -R * 0.9], [R * 1.9, DY + 14, -R * 1.9], 0.45, SD);
  const flareTip = new THREE.Mesh(new THREE.SphereGeometry(0.9, 10, 8),
    new THREE.MeshBasicMaterial({ color: 0xffb14a, transparent: true, opacity: 0.85 }));
  flareTip.position.set(R * 1.9, DY + 14.6, -R * 1.9); g.add(flareTip);

  /* ---- 火焰（默认隐藏；打炸后显示）---- */
  const fireG = new THREE.Group();
  fireG.visible = false;
  g.add(fireG);
  const flames = [];
  const nF = def.big ? 26 : 18;
  for (let i = 0; i < nF; i++) {
    const a = Math.random() * Math.PI * 2;
    const rr = Math.sqrt(Math.random()) * R * 0.84;
    // 火焰尺寸按平台半径缩放：甲板 96m 宽时 r=3 的火苗只是个小点，要 4~7m 才成"一片火海"
    const h = rand(R * 0.16, R * 0.40), fr = rand(R * 0.06, R * 0.12);
    const f = makeFlame(i % 3 === 0 ? 0xffc247 : (i % 3 === 1 ? 0xff7a1e : 0xe8451a), h, fr);
    f.position.set(Math.cos(a) * rr, DY, Math.sin(a) * rr);
    f.rotation.y = Math.random() * 3;
    fireG.add(f);
    flames.push({ mesh: f, phase: Math.random() * 6.28, baseH: h, h, fr });
  }
  // 火场底盘（橙色发光圆）
  const glow = new THREE.Mesh(new THREE.CircleGeometry(R * 0.95, 30),
    new THREE.MeshBasicMaterial({ color: 0xff7a2a, transparent: true, opacity: 0.30, blending: THREE.AdditiveBlending, depthWrite: false }));
  glow.rotation.x = -Math.PI / 2; glow.position.y = DY + 0.06; fireG.add(glow);
  fireG.userData.glow = glow;
  // 黑烟柱
  const smokes = [];
  for (let i = 0; i < (def.big ? 6 : 4); i++) {
    const s = new THREE.Mesh(new THREE.SphereGeometry(rand(R * 0.09, R * 0.16), 8, 6),
      new THREE.MeshBasicMaterial({ color: 0x1a1d21, transparent: true, opacity: 0.30, depthWrite: false }));
    const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * R * 0.7;
    s.position.set(Math.cos(a) * rr, DY + rand(8, 20), Math.sin(a) * rr);
    s.userData.y0 = s.position.y; s.userData.spd = rand(4, 9); s.userData.drift = rand(-3, 3);
    fireG.add(s); smokes.push(s);
  }

  const rig = {
    id: def.id, x: def.x, z: def.z, r: R, deckTop: DY,
    // 伤害判定半径：甲板边缘略收，火柱对外缘最烫
    edgeR: R * 1.02, coreR: R * 0.52, fireH: 30,
    maxHp: Math.round(R * 22), hp: Math.round(R * 22), dead: false,
    boxes,
    group: g, fireG, flames, smokes, glow,
    towerTop: DY + DH,
  };
  RIGS.push(rig);
  return rig;
}

function buildOilRig(root, colliders, dynamic, sunDir, quality) {
  root.add(new THREE.HemisphereLight(0xd8ecff, 0x5a7478, 1.5));   // 背光面靠它托底，太低会在 ACES 下压成死黑
  root.add(setupSun(sunDir, {
    color: 0xfff0d8, intensity: 2.3, dist: 2000,
    shadows: quality && quality.shadows, mapSize: quality ? quality.shadowSize : 0, half: 1200
  }));

  // 海面：动态涌浪着色器（每帧由 world.update 写 time）—— 仍是 1 个材质 + 1 个网格，随机消耗与原来相同
  const oceanMat = makeOcean({ sunDir, sunTint: 0xfff0d8, deep: 0x0a3a5e, shallow: 0x1f7a98, horizon: 0xd8ecfa, top: 0x1a5ec0, waveScale: 1.25 });
  dynamic.waters.push(oceanMat);
  const sea = new THREE.Mesh(new THREE.CircleGeometry(5200, 96), oceanMat);
  sea.rotation.x = -Math.PI / 2;
  root.add(sea);

  RIGS.length = 0;
  for (const def of RIG_DEFS) buildRig(root, def, colliders);
  decorateRigs();          // ★ 必须放在最后：上面的平台代码里有随机抽取，这里才开始 new 对象
}

/* ================= v3.46 观感升级：平台细化 =================
   ★ 全部在「五座平台建完之后」做（所有随机抽取都已结束），且：
     1) 不新增任何碰撞体（联机没有版本闸门，碰撞体必须与 v3.45 逐个一致）；
     2) 新增的都是细杆 / 贴面 / 已有碰撞体积内的构件，直升机撞上去不会明显穿模。
   ★ 按材质合批（Batch），每座平台每种材质只多 1 个 draw call。 */
const _UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion(), _m = new THREE.Matrix4();
const UNIT_CYL = new THREE.CylinderGeometry(1, 1, 1, 6);
/* 两点之间一根圆杆（a、b 为平台局部坐标，r 为半径） */
function strut(B, mat, a, b, r) {
  const d = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const len = d.length();
  _q.setFromUnitVectors(_UP, d.normalize());
  _m.compose(new THREE.Vector3(a[0], a[1], a[2]).addScaledVector(d, len * 0.5), _q, new THREE.Vector3(r, len, r));
  B.add(mat, UNIT_CYL, _m, 'keep');
}

function decorateRigs() {
  const mSteel = stdMat(0x9aa2aa, 0.5, 0.5);
  const mDark = stdMat(0x3a4046, 0.4, 0.7);
  const mYellow = stdMat(0xd9a521, 0.1, 0.6);
  const mWhite = stdMat(0xe8e6dc, 0.0, 0.8);
  const mOrange = stdMat(0xe0561c, 0.1, 0.6);
  const mRed = new THREE.MeshStandardMaterial({ color: 0x5a0a0a, emissive: 0xff2020, emissiveIntensity: 2.2 });
  const mLamp = new THREE.MeshStandardMaterial({ color: 0x555044, emissive: 0xffe9b0, emissiveIntensity: 1.6 });
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const lampGeo = new THREE.SphereGeometry(0.32, 8, 6);
  const deckTex = makeGroundTexture('deck', 3);

  for (const rig of RIGS) {
    const g = rig.group, R = rig.r, DY = rig.deckTop;
    const B = new Batch();
    const E = R - 0.12;                        // 甲板边线内缩一点

    /* ---- 甲板钢板贴图（顶面按 6m 一块板）---- */
    for (const o of g.children) {
      if (!o.isMesh || o.geometry.type !== 'BoxGeometry' || o.geometry.parameters.height !== 2.6) continue;
      const m = o.material;
      const map = deckTex.map.clone(); map.needsUpdate = true; map.repeat.set(R / 6, R / 6);
      const nor = deckTex.normalMap.clone(); nor.needsUpdate = true; nor.repeat.set(R / 6, R / 6);
      m.map = map; m.normalMap = nor; m.normalScale.set(0.8, 0.8); m.color.set(0xffffff); m.needsUpdate = true;
    }

    /* ---- 甲板边线（黄色警示带）+ 踢脚板 + 两道中间横杆 + 灯 ---- */
    for (const s of [-1, 1]) {
      B.put(mYellow, box(E * 2, 0.04, 0.55), [0, DY + 0.02, s * (E - 0.4)]);
      B.put(mYellow, box(0.55, 0.04, E * 2), [s * (E - 0.4), DY + 0.02, 0]);
      B.put(mDark, box(R * 2, 0.22, 0.05), [0, DY + 0.14, s * R]);
      B.put(mDark, box(0.05, 0.22, R * 2), [s * R, DY + 0.14, 0]);
      for (const h of [0.38, 0.74]) {
        B.put(mSteel, box(R * 2, 0.06, 0.06), [0, DY + h, s * R]);
        B.put(mSteel, box(0.06, 0.06, R * 2), [s * R, DY + h, 0]);
      }
      for (const t of [-1, 1]) {
        B.put(mRed, lampGeo, [s * R, DY + 1.4, t * R]);        // 四角航空障碍灯
        B.put(mLamp, lampGeo, [s * R * 0.4, DY + 1.22, s * R]); // 栏杆照明灯
      }
    }

    /* ---- 直升机坪：白色降落环 ---- */
    const px = R * 0.30, pz = -R * 0.28, pr = R * 0.30 * 0.9;
    B.add(mWhite, new THREE.TorusGeometry(pr, 0.22, 4, 48), tf([px, DY + 0.06, pz], [Math.PI / 2, 0, 0]), 'keep');

    /* ---- 导管架：水平撑之间补 X 形斜撑 + 中层水平撑 ---- */
    const L = R * 0.60;
    const ys = [DY * 0.30, DY * 0.44, DY * 0.58, DY * 0.72, DY * 0.86];
    const corners = [[-L, -L], [L, -L], [L, L], [-L, L]];
    for (let k = 0; k < ys.length - 1; k++) {
      const y0 = ys[k], y1 = ys[k + 1];
      for (let i = 0; i < 4; i++) {
        const [ax, az] = corners[i], [bx, bz] = corners[(i + 1) % 4];
        strut(B, mDark, [ax, y0, az], [bx, y1, bz], 0.13);
        if (k % 2 === 0) strut(B, mDark, [bx, y0, bz], [ax, y1, az], 0.13);
      }
      if (k % 2 === 1) for (let i = 0; i < 4; i++) {
        const [ax, az] = corners[i], [bx, bz] = corners[(i + 1) % 4];
        strut(B, mSteel, [ax, y1, az], [bx, y1, bz], 0.2);
      }
    }

    /* ---- 井架：四个面每层加 X 形腹杆 + 层间水平杆（都在井架碰撞盒内）---- */
    const DH = rig.towerTop - DY, baseX = -R * 0.44, baseZ = R * 0.20;
    const halfB = R * 0.20;
    const ysD = [0, 0.35, 0.7, 1].map((k) => DY + DH * k);
    const cornerAt = (sx, sz, k) => {
      const h = R * 0.20 + (R * 0.07 - R * 0.20) * [0, 0.35, 0.7, 1][k];   // 与原四腿同一条直线（半宽 halfB → halfT）
      return [baseX + sx * h, ysD[k], baseZ + sz * h];
    };
    for (let k = 0; k < 3; k++) {
      for (let face = 0; face < 4; face++) {
        const s = face === 0 ? -1 : face === 1 ? 1 : face === 2 ? -1 : 1;
        const A = face < 2 ? cornerAt(s, -1, k) : cornerAt(-1, s, k);
        const Bc = face < 2 ? cornerAt(s, 1, k) : cornerAt(1, s, k);
        const A2 = face < 2 ? cornerAt(s, -1, k + 1) : cornerAt(-1, s, k + 1);
        const B2 = face < 2 ? cornerAt(s, 1, k + 1) : cornerAt(1, s, k + 1);
        strut(B, mSteel, A, B2, 0.08);
        strut(B, mSteel, Bc, A2, 0.08);
        strut(B, mSteel, A2, B2, 0.09);
      }
    }
    strut(B, mDark, [baseX, DY, baseZ], [baseX, DY + DH, baseZ], 0.22);   // 井架里的钻井立管
    B.put(mYellow, box(1.4, 1.8, 0.8), [baseX, DY + DH * 0.55, baseZ]);    // 游车

    /* ---- 吊车：吊索 + 吊钩；吊臂改成上下两道弦杆 + 斜腹杆的桁架 ---- */
    const tipX = R * 0.46 - R * 0.80, tipY = DY + 3.2, cz = R * 0.34;
    strut(B, mDark, [tipX, tipY, cz], [tipX, DY + 9, cz], 0.05);
    B.put(mOrange, box(0.7, 0.8, 0.5), [tipX, DY + 8.6, cz]);
    for (const dy of [-0.5, 0.5]) {
      const a = [R * 0.46, DY + 3.4, cz], b = [R * 0.46 - R * 0.68, DY + 3.4 + 0.15, cz];
      strut(B, mSteel, [a[0], a[1] + dy, cz], [b[0], b[1] + dy, cz], 0.08);
      if (dy > 0) for (let i = 0; i < 7; i++) {
        const t0 = i / 7, t1 = (i + 1) / 7;
        const x0 = a[0] + (b[0] - a[0]) * t0, x1 = a[0] + (b[0] - a[0]) * t1;
        const y0 = a[1] + (b[1] - a[1]) * t0, y1 = a[1] + (b[1] - a[1]) * t1;
        strut(B, mDark, [x0, y0 + dy, cz], [x1, y1 - dy, cz], 0.05);
        strut(B, mDark, [x0, y0 - dy, cz], [x1, y1 + dy, cz], 0.05);
      }
    }

    /* ---- 集装箱：竖向波纹筋（贴着已有箱体的侧面，不外扩）---- */
    const conts = [
      { x: R * 0.52, z: -R * 0.52, w: R * 0.34, d: R * 0.20, rot: 0.15 },
      { x: R * 0.10, z: -R * 0.62, w: R * 0.30, d: R * 0.18, rot: -0.1 },
      { x: -R * 0.60, z: -R * 0.42, w: R * 0.26, d: R * 0.16, rot: 0.5 },
    ];
    const rotM = new THREE.Matrix4(), off = new THREE.Vector3();
    for (const c of conts) {
      rotM.makeRotationY(c.rot);
      const n = Math.max(3, Math.round(c.w / 0.9));
      for (let i = 0; i <= n; i++) {
        const lx = -c.w / 2 + (c.w / n) * i;
        for (const sd of [-1, 1]) {
          off.set(lx, 1.45, sd * (c.d / 2 + 0.02)).applyMatrix4(rotM);
          const mm = new THREE.Matrix4().makeRotationY(c.rot).setPosition(c.x + off.x, DY + off.y, c.z + off.z);
          B.add(mDark, box(0.10, 2.5, 0.03), mm, 'keep');
        }
      }
    }

    /* ---- 火炬臂：两根副弦杆 + 斜腹杆（把单管变成三角桁架）+ 常燃的火炬火焰 ---- */
    const f0 = [R * 0.9, DY, -R * 0.9], f1 = [R * 1.9, DY + 14, -R * 1.9];
    for (const o of [0.55, -0.55]) {
      strut(B, mSteel, [f0[0], f0[1] + 0.3, f0[2] + o], [f1[0], f1[1] - 1.6, f1[2] + o * 0.4], 0.14);
      for (let i = 0; i < 9; i++) {
        const t0 = i / 9, t1 = (i + 1) / 9;
        strut(B, mDark,
          [f0[0] + (f1[0] - f0[0]) * t0, f0[1] + (f1[1] - f0[1]) * t0 + 0.3, f0[2] + (f1[2] - f0[2]) * t0 + o],
          [f0[0] + (f1[0] - f0[0]) * t1, f0[1] + (f1[1] - f0[1]) * t1, f0[2] + (f1[2] - f0[2]) * t1], 0.06);
      }
    }
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.9, 4.2, 8),
      new THREE.MeshBasicMaterial({ color: 0xffb14a, transparent: true, opacity: 0.9, depthWrite: false }));
    flame.position.set(f1[0], f1[1] + 2.2, f1[2]); g.add(flame);
    const flameIn = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.4, 8),
      new THREE.MeshBasicMaterial({ color: 0xfff2c0, transparent: true, opacity: 0.95, depthWrite: false }));
    flameIn.position.set(f1[0], f1[1] + 1.4, f1[2]); g.add(flameIn);

    B.build(g, { name: 'rig-deco' });
  }
}

export const MAP = {
  id: 'oilrig',
  name: '海上钻井平台',
  desc: '五座平台 · 打炸即燃',
  sky: {
    top: 0x1a5ec0, mid: 0x5a9fe0, horizon: 0xd8ecfa,
    elevation: 44, azimuth: 120,
    sunTint: 0xfff0d2, cloudColor: 0xffffff, cloudShade: 0xa8bccd, clouds: 0.40,
  },
  background: 0x8fb8d6,
  fog: [0xb4d0e2, 1600, 5600],
  bounds: { warn: 1350, hurt: 1550, ceiling: 720 },
  aaSpawns: null,
  /* v3.57：平台之外全是海（平台甲板由碰撞体挡住，不会走到水面判定） */
  isWater: () => true,
  waterY: 0,
  build(root, colliders, dynamic, ctx) {
    buildOilRig(root, colliders, dynamic, ctx.sunDir, ctx.quality);
  }
};
