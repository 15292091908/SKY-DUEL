/* ==========================================================================
   落地页 03 武器档案 · 3D 拆解台（v3.61 新增）
   - 纯程序化建模（three 基本体拼装）：机炮子弹 / 高爆弹 / 高射机枪弹 / 双管霰弹 /
     火箭弹 / 航空炸弹 / 坦克穿甲弹 / 坦克燃烧弹
   - 每件武器由若干「零件」组成：拆解时沿各自方向飞散，滑杆 0~100% 连续控制
   - 拖拽旋转、滚轮/双指缩放、松手缓慢回转（与载具浮层同一套操作手感）
   ========================================================================== */

import * as THREE from 'three';

/* ---------------- 材质库 ---------------- */
const mat = (color, metalness, roughness, extra) => new THREE.MeshStandardMaterial(Object.assign({ color, metalness, roughness }, extra || {}));
const MATS = {
  steel: mat(0x9aa6b5, 0.86, 0.30),
  dark: mat(0x2b3340, 0.72, 0.42),
  gun: mat(0x4b5563, 0.78, 0.36),
  brass: mat(0xd7a23e, 0.90, 0.26),
  copper: mat(0xb96a3a, 0.88, 0.30),
  lead: mat(0x70777f, 0.72, 0.52),
  olive: mat(0x5f6f4b, 0.32, 0.62),
  olive2: mat(0x73825c, 0.28, 0.66),
  orange: mat(0xe06a1f, 0.24, 0.52),
  yellow: mat(0xd9b13a, 0.20, 0.56),
  red: mat(0xb6402c, 0.30, 0.50),
  white: mat(0xe9eef5, 0.10, 0.70),
  shell: mat(0xa8392c, 0.20, 0.58),
  black: mat(0x1c2129, 0.42, 0.62),
  tungsten: mat(0x7c8899, 0.92, 0.24),
};
const C = {
  steel: '#9aa6b5', dark: '#2b3340', gun: '#4b5563', brass: '#d7a23e', copper: '#b96a3a',
  lead: '#70777f', olive: '#5f6f4b', olive2: '#73825c', orange: '#e06a1f', yellow: '#d9b13a',
  red: '#b6402c', white: '#e9eef5', shell: '#a8392c', black: '#1c2129', tungsten: '#7c8899',
};

/* ---------------- 几何小工具 ---------------- */
const geoCache = new Map();
function cached(key, make) {
  if (!geoCache.has(key)) geoCache.set(key, make());
  return geoCache.get(key);
}
const cylG = (rt, rb, h, seg = 24, open = false) => cached(`c|${rt}|${rb}|${h}|${seg}|${open}`, () => new THREE.CylinderGeometry(rt, rb, h, seg, 1, open));
const coneG = (r, h, seg = 24) => cached(`k|${r}|${h}|${seg}`, () => new THREE.ConeGeometry(r, h, seg));
const boxG = (w, h, d) => cached(`b|${w}|${h}|${d}`, () => new THREE.BoxGeometry(w, h, d));
const sphG = (r, seg = 18) => cached(`s|${r}|${seg}`, () => new THREE.SphereGeometry(r, seg, Math.max(8, seg >> 1)));
const torG = (r, tube, seg = 24) => cached(`t|${r}|${tube}|${seg}`, () => new THREE.TorusGeometry(r, tube, 10, seg));

function put(parent, geo, material, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Mesh(geo, material);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

/* 零件收集器：meta = { name, note, color, dir:[x,y,z], dist } */
function makeKit() {
  const root = new THREE.Group();
  const list = [];
  const part = (meta, fn) => {
    const g = new THREE.Group();
    fn(g);
    const dir = new THREE.Vector3().fromArray(meta.dir || [0, 1, 0]).normalize();
    g.userData.dir = dir;
    g.userData.dist = meta.dist || 1.5;
    root.add(g);
    list.push({ name: meta.name, note: meta.note || '', color: meta.color || C.steel, obj: g });
    return g;
  };
  return { root, list, part };
}

/* 弹头（尖头 + 圆柱段）：从 y=0 向上 */
function bulletShape(g, r, len, material, tipMat) {
  const bodyH = len * 0.55, tipH = len * 0.45;
  put(g, cylG(r, r, bodyH, 24), material, 0, bodyH / 2, 0);
  put(g, coneG(r, tipH, 24), tipMat || material, 0, bodyH + tipH / 2, 0);
}

/* ==========================================================================
   1) 30mm 机炮子弹
   ========================================================================== */
function buildCannon() {
  const k = makeKit();
  const { root, part } = k;
  const R = 0.34, caseTop = 0.55, caseBot = -1.15, caseH = caseTop - caseBot;
  part({ name: '弹头', note: '铜被甲 + 铅芯，靠动能击穿', color: C.copper, dir: [0, 1, 0], dist: 2.0 }, (g) => {
    const b = new THREE.Group();
    bulletShape(b, R, 1.25, MATS.copper);
    put(b, cylG(R * 0.55, R * 0.55, 0.08, 18), MATS.lead, 0, 0.04, 0);
    b.position.y = 0.48;
    g.add(b);
  });
  part({ name: '发射药', note: '点燃后在弹壳内瞬时燃气推进', color: C.yellow, dir: [1, 0.15, 0], dist: 2.1 }, (g) => {
    put(g, cylG(R * 0.62, R * 0.62, 1.25, 16), MATS.yellow, 0, -0.3, 0);
    for (let i = 0; i < 3; i++) put(g, torG(R * 0.63, 0.025, 20), MATS.orange, 0, 0.1 - i * 0.36, 0, Math.PI / 2, 0, 0);
  });
  part({ name: '弹壳', note: '黄铜壳，打空后随弹夹一起换下', color: C.brass, dir: [0, -1, 0], dist: 1.75 }, (g) => {
    put(g, cylG(R * 1.06, R * 1.06, caseH, 24, true), MATS.brass, 0, (caseTop + caseBot) / 2, 0);
    put(g, cylG(R * 1.16, R * 1.16, 0.12, 24), MATS.brass, 0, caseBot + 0.04, 0);
    put(g, cylG(R * 1.06, R * 0.9, 0.10, 24), MATS.brass, 0, caseTop - 0.05, 0);
  });
  part({ name: '底火', note: '击针撞击发火', color: C.gun, dir: [0, -1, 0], dist: 3.0 }, (g) => {
    put(g, cylG(0.16, 0.16, 0.10, 18), MATS.gun, 0, caseBot - 0.08, 0);
  });
  return k;
}

/* ==========================================================================
   2) 30mm 高爆弹
   ========================================================================== */
function buildHE() {
  const k = makeKit();
  const { part } = k;
  const R = 0.36, caseTop = 0.55, caseBot = -1.15, caseH = caseTop - caseBot;
  part({ name: '引信', note: '碰炸引信，命中即引爆装药', color: C.red, dir: [0, 1, 0], dist: 3.1 }, (g) => {
    put(g, cylG(0.13, 0.16, 0.34, 18), MATS.red, 0, 1.78, 0);
    put(g, sphG(0.11, 14), MATS.steel, 0, 1.98, 0);
  });
  part({ name: '弹头壳体', note: '钢壳破片，爆炸段再造成范围伤害', color: C.olive, dir: [0, 1, 0], dist: 1.85 }, (g) => {
    put(g, cylG(R, R, 0.85, 24, true), MATS.olive, 0, 1.02, 0);
    put(g, coneG(R, 0.42, 24), MATS.olive, 0, 1.65, 0);
    put(g, cylG(R * 1.03, R * 1.03, 0.08, 24), MATS.dark, 0, 0.58, 0);
  });
  part({ name: '高爆炸药', note: '命中后追加 8 点爆炸伤害', color: C.yellow, dir: [1, 0.1, 0], dist: 2.2 }, (g) => {
    put(g, cylG(R * 0.68, R * 0.68, 0.86, 18), MATS.yellow, 0, 1.0, 0);
    put(g, coneG(R * 0.68, 0.34, 18), MATS.orange, 0, 1.60, 0);
  });
  part({ name: '弹壳', note: '黄铜壳，弹夹 30 发', color: C.brass, dir: [0, -1, 0], dist: 1.75 }, (g) => {
    put(g, cylG(R * 1.05, R * 1.05, caseH, 24, true), MATS.brass, 0, (caseTop + caseBot) / 2, 0);
    put(g, cylG(R * 1.15, R * 1.15, 0.12, 24), MATS.brass, 0, caseBot + 0.04, 0);
    put(g, cylG(R * 1.05, R * 0.9, 0.10, 24), MATS.brass, 0, caseTop - 0.05, 0);
  });
  part({ name: '发射药', note: '高爆弹装药量略低于机炮弹', color: C.yellow, dir: [-1, 0.15, 0], dist: 2.0 }, (g) => {
    put(g, cylG(R * 0.6, R * 0.6, 1.2, 16), MATS.yellow, 0, -0.3, 0);
  });
  part({ name: '底火', note: '击针撞击发火', color: C.gun, dir: [0, -1, 0], dist: 3.0 }, (g) => {
    put(g, cylG(0.16, 0.16, 0.10, 18), MATS.gun, 0, caseBot - 0.08, 0);
  });
  return k;
}

/* ==========================================================================
   3) 20mm 高射机枪弹
   ========================================================================== */
function buildAA() {
  const k = makeKit();
  const { part } = k;
  const R = 0.28, caseTop = 0.50, caseBot = -1.05, caseH = caseTop - caseBot;
  part({ name: '弹头（曳光）', note: '尾部曳光剂，连发时可见弹道', color: C.copper, dir: [0, 1, 0], dist: 1.95 }, (g) => {
    const b = new THREE.Group();
    bulletShape(b, R, 1.05, MATS.copper);
    put(b, cylG(R * 0.5, R * 0.5, 0.12, 16), MATS.orange, 0, -0.02, 0);
    b.position.y = 0.43;
    g.add(b);
  });
  part({ name: '弹壳', note: '短粗黄铜壳，300 发弹夹', color: C.brass, dir: [0, -1, 0], dist: 1.65 }, (g) => {
    put(g, cylG(R * 1.12, R * 1.12, caseH, 24, true), MATS.brass, 0, (caseTop + caseBot) / 2, 0);
    put(g, cylG(R * 1.22, R * 1.22, 0.11, 24), MATS.brass, 0, caseBot + 0.04, 0);
    put(g, cylG(R * 1.12, R * 0.92, 0.09, 24), MATS.brass, 0, caseTop - 0.045, 0);
  });
  part({ name: '发射药', note: '双管连发 18 发/秒', color: C.yellow, dir: [1, 0.15, 0], dist: 1.95 }, (g) => {
    put(g, cylG(R * 0.64, R * 0.64, 1.05, 16), MATS.yellow, 0, -0.28, 0);
    for (let i = 0; i < 2; i++) put(g, torG(R * 0.65, 0.022, 20), MATS.orange, 0, -0.1 - i * 0.36, 0, Math.PI / 2, 0, 0);
  });
  part({ name: '底火', note: '击针撞击发火', color: C.gun, dir: [0, -1, 0], dist: 2.85 }, (g) => {
    put(g, cylG(0.14, 0.14, 0.09, 18), MATS.gun, 0, caseBot - 0.075, 0);
  });
  return k;
}

/* ==========================================================================
   4) 双管霰弹
   ========================================================================== */
function buildShotgun() {
  const k = makeKit();
  const { part } = k;
  const R = 0.50, caseTop = 0.95, caseBot = -1.15, caseH = caseTop - caseBot;
  part({ name: '霰弹丸', note: '一轮 8 颗，单颗基础伤害 18', color: C.lead, dir: [0, 1, 0], dist: 2.7 }, (g) => {
    const offs = [[0, 0], [0.17, 0], [-0.17, 0], [0, 0.17], [0, -0.17], [0.12, 0.12], [-0.12, -0.12], [0.12, -0.12]];
    for (const [x, z] of offs) put(g, sphG(0.115, 14), MATS.lead, x, 0.15, z);
  });
  part({ name: '弹托', note: '塑料弹托，出膛后与弹丸分离', color: C.white, dir: [0.85, 0.55, 0], dist: 2.0 }, (g) => {
    put(g, cylG(R * 0.62, R * 0.72, 0.42, 20), MATS.white, 0, 0.30, 0);
    put(g, cylG(R * 0.72, R * 0.72, 0.10, 20), MATS.white, 0, 0.08, 0);
  });
  part({ name: '发射药', note: '霰弹壳底部的片状发射药', color: C.yellow, dir: [-1, 0.2, 0], dist: 1.9 }, (g) => {
    put(g, cylG(R * 0.78, R * 0.78, 0.34, 20), MATS.yellow, 0, -0.52, 0);
  });
  part({ name: '弹壳', note: '红色塑料壳 + 黄铜底，6 发弹夹', color: C.shell, dir: [0, -1, 0], dist: 1.75 }, (g) => {
    put(g, cylG(R, R, caseH, 24, true), MATS.shell, 0, (caseTop + caseBot) / 2, 0);
    put(g, cylG(R * 1.08, R * 1.08, 0.28, 24), MATS.brass, 0, caseBot + 0.14, 0);
    put(g, cylG(R * 1.04, R * 1.04, 0.08, 24), MATS.brass, 0, caseTop - 0.04, 0);
  });
  part({ name: '底火', note: '泵动 0.9 秒 / 发', color: C.gun, dir: [0, -1, 0], dist: 2.95 }, (g) => {
    put(g, cylG(0.16, 0.16, 0.10, 18), MATS.gun, 0, caseBot - 0.08, 0);
  });
  return k;
}

/* ==========================================================================
   5) 火箭弹
   ========================================================================== */
function buildRocket() {
  const k = makeKit();
  const { part } = k;
  part({ name: '引信', note: '对敌 10m 近炸；对队友只实碰', color: C.red, dir: [0, 1, 0], dist: 2.5 }, (g) => {
    put(g, coneG(0.16, 0.42, 18), MATS.red, 0, 2.02, 0);
    put(g, cylG(0.18, 0.18, 0.14, 18), MATS.dark, 0, 1.78, 0);
  });
  part({ name: '战斗部', note: '主目标 150 点，爆炸半径 40m', color: C.olive, dir: [0, 1, 0], dist: 1.45 }, (g) => {
    put(g, cylG(0.34, 0.38, 1.15, 24), MATS.olive, 0, 1.12, 0);
    put(g, coneG(0.34, 0.52, 24), MATS.olive, 0, 1.96, 0);
    put(g, cylG(0.40, 0.40, 0.08, 24), MATS.dark, 0, 0.53, 0);
  });
  part({ name: '固体推进剂', note: '点火 1 秒加速到 300 m/s', color: C.orange, dir: [1, 0.1, 0], dist: 2.2 }, (g) => {
    put(g, cylG(0.26, 0.26, 1.35, 18), MATS.orange, 0, -0.18, 0);
    put(g, cylG(0.10, 0.10, 1.35, 12), MATS.yellow, 0, -0.18, 0);
  });
  part({ name: '发动机壳体', note: '燃烧室 + 喷管，燃料烧完转无动力滑翔', color: C.gun, dir: [-0.9, 0, 0], dist: 1.9 }, (g) => {
    put(g, cylG(0.34, 0.34, 1.45, 24, true), MATS.gun, 0, -0.16, 0);
    put(g, cylG(0.36, 0.36, 0.10, 24), MATS.dark, 0, 0.52, 0);
    put(g, cylG(0.36, 0.36, 0.10, 24), MATS.dark, 0, -0.86, 0);
  });
  part({ name: '尾翼', note: '四片稳定翼，出管后保持弹道', color: C.olive2, dir: [0.8, -0.6, 0], dist: 1.7 }, (g) => {
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const f = put(g, boxG(0.06, 0.78, 0.46), MATS.olive2, Math.cos(a) * 0.52, -0.86, Math.sin(a) * 0.52);
      f.rotation.y = -a;
    }
  });
  part({ name: '喷管', note: '拉瓦尔喷管，尾焰只出现在动力段', color: C.dark, dir: [0, -1, 0], dist: 2.3 }, (g) => {
    put(g, cylG(0.20, 0.34, 0.34, 24), MATS.dark, 0, -1.06, 0);
  });
  return k;
}

/* ==========================================================================
   6) 航空炸弹
   ========================================================================== */
function buildBomb() {
  const k = makeKit();
  const { part } = k;
  /* 弹体：车削轮廓（尾细 → 腰粗 → 圆头） */
  const prof = [
    new THREE.Vector2(0.00, -1.75), new THREE.Vector2(0.24, -1.70), new THREE.Vector2(0.38, -1.45),
    new THREE.Vector2(0.52, -1.05), new THREE.Vector2(0.62, -0.55), new THREE.Vector2(0.64, 0.05),
    new THREE.Vector2(0.60, 0.62), new THREE.Vector2(0.50, 1.08), new THREE.Vector2(0.34, 1.42),
    new THREE.Vector2(0.18, 1.60), new THREE.Vector2(0.00, 1.66),
  ];
  part({ name: '引信', note: '落地起爆；致死 20m / 爆炸 40m', color: C.red, dir: [0, 1, 0], dist: 3.1 }, (g) => {
    put(g, cylG(0.16, 0.18, 0.30, 20), MATS.red, 0, 1.80, 0);
    put(g, cylG(0.22, 0.22, 0.08, 20), MATS.dark, 0, 1.64, 0);
  });
  part({ name: '装药', note: '高爆炸药，爆炸段按距离衰减', color: C.yellow, dir: [1.05, 0.1, 0], dist: 2.1 }, (g) => {
    put(g, cylG(0.38, 0.38, 2.0, 20), MATS.yellow, 0, -0.12, 0);
    put(g, sphG(0.38, 18), MATS.orange, 0, 0.88, 0);
    put(g, sphG(0.30, 18), MATS.orange, 0, -1.12, 0);
  });
  part({ name: '弹体', note: '钢制弹壳，落地即炸', color: C.olive, dir: [-0.95, 0.25, 0], dist: 1.75 }, (g) => {
    const lathe = new THREE.LatheGeometry(prof, 28);
    put(g, lathe, MATS.olive, 0, 0, 0);
    put(g, cylG(0.655, 0.655, 0.10, 28), MATS.dark, 0, 0.05, 0);
    put(g, cylG(0.655, 0.655, 0.08, 28), MATS.dark, 0, -0.95, 0);
  });
  part({ name: '尾翼组件', note: '四片尾翼 + 稳定环', color: C.olive2, dir: [0, -1, 0], dist: 2.1 }, (g) => {
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const f = put(g, boxG(0.06, 0.80, 0.52), MATS.olive2, Math.cos(a) * 0.46, -1.48, Math.sin(a) * 0.46);
      f.rotation.y = -a;
    }
    put(g, torG(0.54, 0.035, 28), MATS.olive2, 0, -1.82, 0, Math.PI / 2, 0, 0);
    put(g, cylG(0.12, 0.34, 0.34, 20), MATS.dark, 0, -1.62, 0);
  });
  part({ name: '吊耳', note: '挂在 MH-6 两侧挂架，左右各一枚', color: C.dark, dir: [0.6, 0.75, 0.5], dist: 1.9 }, (g) => {
    put(g, boxG(0.16, 0.14, 0.26), MATS.dark, 0, 0.62, -0.70);
    put(g, boxG(0.16, 0.14, 0.26), MATS.dark, 0, 0.10, -0.68);
  });
  return k;
}

/* ==========================================================================
   7) 坦克穿甲弹（尾翼稳定脱壳穿甲弹）
   ========================================================================== */
function buildAPFSDS() {
  const k = makeKit();
  const { part } = k;
  part({ name: '弹芯', note: '钨合金细长弹芯，穿甲主体', color: C.tungsten, dir: [0, 1, 0], dist: 1.9 }, (g) => {
    put(g, cylG(0.11, 0.13, 2.9, 16), MATS.tungsten, 0, 0.95, 0);
    put(g, coneG(0.11, 0.46, 16), MATS.tungsten, 0, 2.62, 0);
    put(g, cylG(0.15, 0.15, 0.10, 16), MATS.dark, 0, 0.32, 0);
    put(g, cylG(0.15, 0.15, 0.10, 16), MATS.dark, 0, 1.52, 0);
  });
  const petal = (name, dir, ang) => part({ name, note: '三瓣弹托之一，出膛后张开脱离', color: C.white, dir, dist: 1.75 }, (g) => {
    const p = new THREE.Group();
    put(p, boxG(0.20, 0.92, 0.14), MATS.white, 0.24, 0.28, 0);
    put(p, boxG(0.12, 0.92, 0.24), MATS.white, 0.19, 0.28, 0);
    p.rotation.y = ang;
    g.add(p);
  });
  petal('弹托瓣 A', [1, 0.15, 0], 0);
  petal('弹托瓣 B', [-0.5, 0.15, 0.85], Math.PI * 2 / 3);
  petal('弹托瓣 C', [-0.5, 0.15, -0.85], Math.PI * 4 / 3);
  part({ name: '稳定尾翼', note: '四片小尾翼，保持弹芯飞行稳定', color: C.gun, dir: [0, -1, 0], dist: 1.35 }, (g) => {
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const f = put(g, boxG(0.04, 0.44, 0.24), MATS.gun, Math.cos(a) * 0.22, -0.42, Math.sin(a) * 0.22);
      f.rotation.y = -a;
    }
  });
  part({ name: '发射药筒', note: '半可燃药筒，发射后大部分随燃气烧尽', color: C.olive2, dir: [-1, -0.35, 0], dist: 1.8 }, (g) => {
    put(g, cylG(0.48, 0.48, 1.55, 26, true), MATS.olive2, 0, -1.42, 0);
    put(g, cylG(0.52, 0.52, 0.14, 26), MATS.dark, 0, -0.68, 0);
    put(g, cylG(0.54, 0.54, 0.16, 26), MATS.brass, 0, -2.22, 0);
  });
  part({ name: '发射药', note: '筒内发射药，点燃后推动弹托与弹芯', color: C.yellow, dir: [1, -0.35, 0], dist: 2.0 }, (g) => {
    put(g, cylG(0.36, 0.36, 1.25, 18), MATS.yellow, 0, -1.40, 0);
    put(g, cylG(0.12, 0.12, 1.25, 12), MATS.orange, 0, -1.40, 0);
  });
  part({ name: '底火', note: '击针撞击发火，装填 3.6 秒', color: C.gun, dir: [0, -1, 0], dist: 3.0 }, (g) => {
    put(g, cylG(0.16, 0.16, 0.12, 18), MATS.gun, 0, -2.38, 0);
  });
  return k;
}

/* ==========================================================================
   8) 坦克燃烧弹（破甲燃烧弹）
   ========================================================================== */
function buildHEAT() {
  const k = makeKit();
  const { part } = k;
  const R = 0.46;
  part({ name: '弹头引信', note: '碰炸引信，命中即起爆', color: C.red, dir: [0, 1, 0], dist: 3.15 }, (g) => {
    put(g, cylG(0.12, 0.16, 0.34, 18), MATS.red, 0, 1.88, 0);
    put(g, sphG(0.10, 14), MATS.steel, 0, 2.06, 0);
  });
  part({ name: '弹头罩', note: '破甲弹钢罩，命中后形成金属射流', color: C.olive, dir: [0.2, 1, 0], dist: 2.0 }, (g) => {
    put(g, cylG(R, R, 0.95, 24, true), MATS.olive, 0, 1.05, 0);
    put(g, coneG(R, 0.56, 24), MATS.olive, 0, 1.78, 0);
    put(g, cylG(R * 1.04, R * 1.04, 0.08, 24), MATS.dark, 0, 0.58, 0);
  });
  part({ name: '聚能装药', note: '中空锥形装药，命中后点燃车体 16 秒', color: C.yellow, dir: [1, 0.1, 0], dist: 2.2 }, (g) => {
    put(g, cylG(R * 0.74, R * 0.74, 0.72, 20), MATS.yellow, 0, 0.98, 0);
    put(g, coneG(R * 0.70, 0.44, 20), MATS.orange, 0, 1.56, 0);
    put(g, coneG(R * 0.44, 0.38, 18), MATS.copper, 0, 1.46, 0, Math.PI, 0, 0);
  });
  part({ name: '发射药筒', note: '装填 5.2 秒；直接命中 6 点伤害', color: C.olive2, dir: [-0.95, -0.3, 0], dist: 1.85 }, (g) => {
    put(g, cylG(R, R, 1.5, 26, true), MATS.olive2, 0, -1.38, 0);
    put(g, cylG(R * 1.08, R * 1.08, 0.14, 26), MATS.brass, 0, -2.12, 0);
    put(g, cylG(R * 1.04, R * 1.04, 0.12, 26), MATS.dark, 0, -0.64, 0);
  });
  part({ name: '发射药', note: '筒内发射药', color: C.yellow, dir: [1, -0.35, 0], dist: 2.05 }, (g) => {
    put(g, cylG(R * 0.68, R * 0.68, 1.2, 18), MATS.yellow, 0, -1.36, 0);
  });
  part({ name: '稳定尾翼', note: '四片尾翼，保持弹道稳定', color: C.gun, dir: [0, -1, 0], dist: 1.45 }, (g) => {
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const f = put(g, boxG(0.05, 0.44, 0.30), MATS.gun, Math.cos(a) * 0.32, -0.88, Math.sin(a) * 0.32);
      f.rotation.y = -a;
    }
  });
  part({ name: '底火', note: '击针撞击发火', color: C.gun, dir: [0, -1, 0], dist: 3.05 }, (g) => {
    put(g, cylG(0.16, 0.16, 0.12, 18), MATS.gun, 0, -2.30, 0);
  });
  return k;
}

/* ---------------- 武器档案表 ---------------- */
export const WEAPONS = [
  {
    key: 'cannon', name: '30mm 机炮子弹', en: '30mm Cannon Round', role: '螺旋桨战斗机 · 主武器',
    desc: '机炮沿机头射出，弹丸继承载机速度；伤害按相对目标速度的平方结算，飞得越快越疼。',
    specs: [['口径', '30', 'mm'], ['初速', '880', 'm/s'], ['弹夹', '100', '发'], ['基础伤害', '7', '点']],
    build: buildCannon,
  },
  {
    key: 'he', name: '30mm 高爆弹', en: '30mm HE Round', role: '螺旋桨战斗机 · 2 号武器',
    desc: '动能段命中后追加爆炸段，9.6m 内溅射；弹夹 30 发，打空 5 秒自动装填。',
    specs: [['口径', '30', 'mm'], ['弹夹', '30', '发'], ['基础伤害', '14', '点'], ['爆炸段', '8', '点']],
    build: buildHE,
  },
  {
    key: 'aa', name: '20mm 高射机枪弹', en: '20mm AA Round', role: '高射炮车 · 主武器',
    desc: '双管连发，18 发每秒，300 发弹夹；车体 150 点，弹药箱被致命一发命中会殉爆。',
    specs: [['口径', '20', 'mm'], ['射速', '18', '/s'], ['弹夹', '300', '发'], ['单发', '6', '点']],
    build: buildAA,
  },
  {
    key: 'shotgun', name: '12 号双管霰弹', en: 'Twin Shotgun Shell', role: 'MH-6 霰弹型 · 2 号武器',
    desc: '机身两侧吊舱平射，一轮 8 颗弹丸、初速 430 m/s，泵动间隔 0.9 秒，6 发弹夹。',
    specs: [['弹丸', '8', '颗'], ['初速', '430', 'm/s'], ['弹夹', '6', '发'], ['单颗', '18', '点']],
    build: buildShotgun,
  },
  {
    key: 'rocket', name: '火箭弹', en: 'Rocket', role: '战斗机 / 高射炮车 · 2 号武器',
    desc: '零初速点火，1 秒加速到 300 m/s；对敌 10m 近炸，对队友只实碰，备弹 2 发。',
    specs: [['战斗部', '150', '点'], ['极速', '300', 'm/s'], ['备弹', '2', '发'], ['近炸', '10', 'm']],
    build: buildRocket,
  },
  {
    key: 'bomb', name: '航空炸弹', en: 'Aerial Bomb', role: 'MH-6 轰炸型 · 2 号武器',
    desc: '投下后继承载机速度走抛物线；20m 致死、40m 爆炸，左右挂架各 1 枚，共 2 枚。',
    specs: [['致死', '20', 'm'], ['爆炸', '40', 'm'], ['载弹', '2', '枚'], ['初速', '继承载机', '']],
    build: buildBomb,
  },
  {
    key: 'apfsds', name: '主炮穿甲弹', en: 'APFSDS', role: '主战坦克 · 1 号武器',
    desc: '尾翼稳定脱壳穿甲弹：弹托脱离后细长弹芯继续飞行，伤害随残余动能衰减。',
    specs: [['基础伤害', '40', '点'], ['装填', '3.6', 's'], ['弹芯', '钨合金', ''], ['动能系数', '0.55~1', '×']],
    build: buildAPFSDS,
  },
  {
    key: 'heat', name: '主炮燃烧弹', en: 'HEAT-FS', role: '主战坦克 · 2 号武器',
    desc: '破甲弹头命中后点燃车体 16 秒；受热目标装填最多慢 85%，瞄准持续晃动。',
    specs: [['直接伤害', '6', '点'], ['装填', '5.2', 's'], ['燃烧', '16', 's'], ['受热', '+85%', '装填']],
    build: buildHEAT,
  },
];

/* ==========================================================================
   舞台（轨道相机 + 拆解动画）
   ========================================================================== */
let stage = null;

function disposeTree(obj) {
  obj.traverse((o) => {
    if (o.geometry && ![...geoCache.values()].includes(o.geometry)) o.geometry.dispose?.();
    const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    for (const m of mats) if (m && !Object.values(MATS).includes(m)) {
      Object.values(m).forEach((v) => { if (v && v.isTexture) v.dispose?.(); });
      m.dispose?.();
    }
  });
}

function createStage(host) {
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;cursor:grab;touch-action:none';
  host.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ side: THREE.BackSide, color: 0xdfe9f7 })));
  const skyLight = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  skyLight.position.set(0.6, 1.4, 0.4); skyLight.rotation.x = -Math.PI / 2;
  envScene.add(skyLight);
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;

  scene.add(new THREE.HemisphereLight(0xffffff, 0xb9cbe4, 1.45));
  const key = new THREE.DirectionalLight(0xffffff, 2.0); key.position.set(4, 6, 5); scene.add(key);
  const rim = new THREE.DirectionalLight(0x9cc4ff, 1.3); rim.position.set(-5, 2, -4); scene.add(rim);

  const cam = new THREE.PerspectiveCamera(32, 1, 0.1, 200);
  const pivot = new THREE.Group();
  scene.add(pivot);

  const shadow = new THREE.Mesh(new THREE.CircleGeometry(1, 48), new THREE.MeshBasicMaterial({ color: 0x0b1b3f, transparent: true, opacity: 0.12 }));
  shadow.rotation.x = -Math.PI / 2;
  scene.add(shadow);

  const st = {
    yaw: -0.62, pitch: 0.22, dist: 9, fit: 9, yawV: 0, drag: false, lastX: 0, lastY: 0,
    auto: true, model: null, parts: [], explode: 0, target: 0, raf: 0, alive: true, active: true, radius: 2, shadowY: -2
  };

  const resize = () => {
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    renderer.setSize(r.width, r.height, false);
    cam.aspect = r.width / r.height;
    cam.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  const apply = () => {
    const cp = Math.cos(st.pitch), sp = Math.sin(st.pitch);
    cam.position.set(st.dist * cp * Math.sin(st.yaw), st.dist * sp, st.dist * cp * Math.cos(st.yaw));
    cam.lookAt(0, 0, 0);
  };

  const onDown = (e) => {
    st.drag = true; st.auto = false;
    st.lastX = e.clientX; st.lastY = e.clientY;
    canvas.style.cursor = 'grabbing';
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
  };
  const onMove = (e) => {
    if (!st.drag) return;
    const dx = e.clientX - st.lastX, dy = e.clientY - st.lastY;
    st.lastX = e.clientX; st.lastY = e.clientY;
    st.yaw -= dx * 0.0075;
    st.pitch = Math.max(-1.15, Math.min(1.15, st.pitch + dy * 0.006));
    st.yawV = -dx * 0.0008;
  };
  const onUp = () => {
    if (!st.drag) return;
    st.drag = false; canvas.style.cursor = 'grab';
    setTimeout(() => { if (!st.drag) st.auto = true; }, 1800);
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onUp);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    st.dist = Math.max(st.fit * 0.55, Math.min(st.fit * 2.0, st.dist + e.deltaY * st.fit * 0.0011));
  }, { passive: false });
  let pinch = 0;
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2) return;
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    if (pinch) st.dist = Math.max(st.fit * 0.55, Math.min(st.fit * 2.0, st.dist - (d - pinch) * st.fit * 0.005));
    pinch = d;
    e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('touchend', () => { pinch = 0; });

  const applyExplode = () => {
    for (const p of st.parts) {
      const dir = p.obj.userData.dir, d = p.obj.userData.dist || 1.5;
      p.obj.position.copy(dir).multiplyScalar(d * st.explode);
    }
  };

  let lastT = 0;
  const loop = (now) => {
    if (!st.alive) return;
    if (!st.active) { st.raf = 0; return; }
    st.raf = requestAnimationFrame(loop);
    const t = now || performance.now();
    const dt = Math.min(0.5, lastT ? (t - lastT) / 1000 : 0.016);
    lastT = t;
    if (st.auto && !st.drag) st.yaw += dt * 0.18;
    st.yaw += st.yawV * Math.min(1, dt * 60); st.yawV *= 0.94;
    if (Math.abs(st.target - st.explode) > 0.001) {
      /* 按时间收敛（低帧率环境也能在半秒内拆开/合拢） */
      const k = 1 - Math.exp(-dt * 9);
      st.explode += (st.target - st.explode) * k;
      if (Math.abs(st.target - st.explode) <= 0.001) st.explode = st.target;
      applyExplode();
    }
    apply();
    renderer.render(scene, cam);
  };

  resize(); apply(); loop();

  return {
    mount(key) {
      const def = WEAPONS.find((w) => w.key === key) || WEAPONS[0];
      if (st.model) { pivot.remove(st.model); disposeTree(st.model); st.model = null; st.parts = []; }
      const kit = def.build();
      const wrap = new THREE.Group();
      wrap.add(kit.root);
      pivot.add(wrap);
      st.model = wrap;
      st.parts = kit.list;
      /* 居中：按未拆解时的包围盒中心平移内部模型 */
      wrap.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(wrap);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      kit.root.position.sub(center);
      st.radius = Math.max(size.length() * 0.5, 1.2);
      const fov = cam.fov * Math.PI / 180;
      /* 拆解后模型横向约扩展 1.6 倍：取景按拆解状态留余量，合拢时看起来也舒展 */
      st.fit = st.radius / Math.sin(fov / 2) * 1.95;
      st.dist = st.fit;
      st.yaw = -0.62; st.pitch = 0.22;
      st.explode = 0; st.target = 0;
      applyExplode();
      st.shadowY = -size.y * 0.52;
      shadow.position.y = st.shadowY;
      shadow.scale.setScalar(Math.max(size.x, size.z) * 0.72);
      resize(); apply();
      return {
        def,
        parts: kit.list.map((p) => ({ name: p.name, note: p.note, color: p.color })),
      };
    },
    state: st,
    setActive(v) {
      st.active = !!v;
      if (st.active && !st.raf) { lastT = 0; st.raf = requestAnimationFrame(loop); }
    },
    setExplode(t, immediate) {
      st.target = Math.max(0, Math.min(1, Number(t) || 0));
      if (immediate) { st.explode = st.target; applyExplode(); }
    },
    destroy() {
      st.alive = false;
      cancelAnimationFrame(st.raf);
      ro.disconnect();
      if (st.model) disposeTree(st.model);
      disposeTree(scene);
      renderer.dispose();
      canvas.remove();
    },
  };
}

export function weaponParts(key) {
  const def = WEAPONS.find((w) => w.key === key) || WEAPONS[0];
  const kit = def.build();
  const list = kit.list.map((p) => ({ name: p.name, note: p.note, color: p.color }));
  disposeTree(kit.root);
  return list;
}
export function mountWeapon(host, key) {
  if (!stage) stage = createStage(host);
  return stage.mount(key);
}
export function setWeaponExplode(t, immediate) {
  if (stage) stage.setExplode(t, immediate);
}
export function currentWeaponStage() { return stage; }
