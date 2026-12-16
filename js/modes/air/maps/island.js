// js/modes/air/maps/island.js — 太平洋海岛地图（千岛环礁）
// 地图元数据（名字/八字介绍）由选图界面直接读取展示；新增地图只需在本目录加一个同结构文件
//
// v3.46 观感重做：
//   · 每座岛从「圆柱 + 圆锥」换成一张极坐标地形网格（沙滩 → 草坡 → 岩峰），按高度/坡度上顶点色
//   · 海面换成动态波浪着色器（菲涅尔 + 天空反射 + 太阳高光），岸边加一圈浪花
//   · 棕榈（实例化）+ 礁石 + 细节法线贴图
//   ★ 布局（岛位置 / 峰 / 碰撞球 / 树）在 build 最开头一次算完，并用 burn() 在同样的位置补回
//     原版建对象时消耗的随机数 → 与 v3.45 逐个一致；之后才 new 任何 three 对象，
//     所以后面加多少装饰都不会再挪动碰撞体（见 buildIsland 与 world/common.js 的说明）。
import * as THREE from 'three';
import { rand, setupSun, makeOcean, makePalmBatch, makeRockGeo, makeDetailTexture, prng, burn } from '../../../world/common.js?v=1611';

const SPAWNS = [{ x: 0, z: 850 }, { x: 0, z: -850 }];
/* v3.57：本局生成出来的岛屿参数（水面 / 地表高度判定用；不参与随机序列，不影响确定性） */
const ISLES_INFO = [];

const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/* 不吃随机序列的伪噪声（sin 叠加）—— 地形起伏用 */
const wob = (x, z, s) => Math.sin(x * 0.045 + s) * Math.cos(z * 0.052 + s * 1.7) * 0.6
  + Math.sin((x + z) * 0.021 + s * 0.6) * 0.4;

/* 岛屿高度场：d = 到岛心的距离 / 岛半径。
   岸边（d≈1）落在水下 -2.5m，往里是 1.2m 的沙滩，再往里抬到 ~7m 的草坡台地，
   最后叠加各个山峰（与碰撞球同源：底半径 cr、高 h、起点 y=8）。 */
function isleH(x, z, R, peaks, s) {
  const d = Math.hypot(x, z) / R;
  const rough = wob(x, z, s) * 0.9;
  let h = -2.6 + 3.8 * smooth(1.06, 0.84, d) + 6.4 * smooth(0.82, 0.50, d) + rough * smooth(0.95, 0.5, d);
  for (const p of peaks) {
    const dd = Math.hypot(x - p.x, z - p.z) / (p.cr * 1.45);
    if (dd < 1) {
      const k = 1 - dd;
      // 圆润的火山锥：山脚缓、山顶尖；再加一点脊线起伏
      const ridge = 1 + 0.16 * Math.sin(Math.atan2(z - p.z, x - p.x) * 5 + p.x);
      const ph = 7.5 + p.h * Math.pow(k, 1.18) * ridge;
      if (ph > h) h = ph;
    }
  }
  return h;
}

function islandGeo(R, peaks, s, rnd) {
  const NR = 24, NA = 44;
  const pos = [], uv = [], idx = [];
  for (let i = 0; i <= NR; i++) {
    const d = 1.32 * Math.pow(i / NR, 0.82);
    for (let j = 0; j <= NA; j++) {
      const a = (j / NA) * Math.PI * 2 + (i > 0 && i < NR ? (rnd() - 0.5) * 0.05 : 0);
      const x = Math.cos(a) * d * R, z = Math.sin(a) * d * R;
      pos.push(x, isleH(x, z, R, peaks, s), z);
      uv.push(x / 14, z / 14);
    }
  }
  const W = NA + 1;
  for (let i = 0; i < NR; i++) {
    for (let j = 0; j < NA; j++) {
      const a = i * W + j, b = a + 1, c = a + W, e = c + 1;
      idx.push(a, b, c, b, e, c);      // 逆时针（从 +y 往下看）→ 法线朝上
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  // 按高度 + 坡度上色：沙滩 → 湿沙 → 草 → 岩石
  const P = g.attributes.position, N = g.attributes.normal;
  const col = new Float32Array(P.count * 3);
  const cSand = new THREE.Color(0xdccb9c), cWet = new THREE.Color(0xa8976c);
  const cGrass = new THREE.Color(0x5f8f45), cGrass2 = new THREE.Color(0x3f6f38);
  const cRock = new THREE.Color(0xa39f92), cRock2 = new THREE.Color(0x86837a);
  const c = new THREE.Color();
  for (let i = 0; i < P.count; i++) {
    const y = P.getY(i), ny = N.getY(i);
    const x = P.getX(i), z = P.getZ(i);
    if (y < 1.9) c.copy(cWet).lerp(cSand, smooth(-0.2, 1.5, y));
    else {
      c.copy(cGrass).lerp(cGrass2, 0.5 + 0.5 * wob(x * 2.3, z * 2.1, s + 3));
      c.lerp(cSand, 1 - smooth(1.9, 3.6, y));                       // 沙滩与草的过渡带
      const rocky = Math.max(smooth(0.80, 0.58, ny), smooth(34, 58, y));   // 陡坡 / 高处露出岩石
      c.lerp(wob(x * 1.3, z * 1.7, s + 9) > 0 ? cRock : cRock2, rocky);
    }
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/* 岸边浪花：贴水面的一圈白，带顶点透明度（内外两侧淡出）+ 沿岸线的随机起伏 */
function foamGeo(R, s) {
  const seg = 48, pos = [], col = [], idx = [];
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    const k = 0.90 + 0.05 * Math.sin(a * 3 + s) + 0.03 * Math.sin(a * 7 + s * 2.1);
    const cs = Math.cos(a), sn = Math.sin(a);
    const r0 = R * (k - 0.035), r1 = R * (k + 0.085);
    pos.push(cs * r0, 0, sn * r0, cs * (r0 + (r1 - r0) * 0.4), 0, sn * (r0 + (r1 - r0) * 0.4), cs * r1, 0, sn * r1);
    col.push(1, 1, 1, 0, 1, 1, 1, 0.85, 1, 1, 1, 0);
  }
  for (let i = 0; i < seg; i++) {
    const a = i * 3, b = a + 3;
    idx.push(a, a + 1, b + 1, a, b + 1, b, a + 1, a + 2, b + 2, a + 1, b + 2, b + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  g.setIndex(idx);
  return g;
}

function buildIsland(root, colliders, dynamic, sunDir, quality) {
  /* ★ 布局循环放在**最前面**：这一遍只抽随机数、不建任何网格（Vector3 没有 uuid，安全）。
     原因：three.js 每 new 一个 Object3D / Material / Geometry / Texture 都会调 4 次
     Math.random()（生成 uuid），而地图的确定性随机序列（withSeed）正是靠 Math.random 驱动。
     原版把「抽随机数」和「建对象」混在一起写，所以这里用 burn(n) 在同样的位置补回同样的消耗，
     使岛 / 山峰 / 碰撞球与 v3.45 **逐个一致**（见 world/common.js 的 unseeded / burn 说明）。
     布局算完后，后面无论再加多少装饰（海面、材质、棕榈……）都不会再挪动碰撞体。 */
  burn(44);          // 原版循环前的消耗：半球光 4 + setupSun 12 + 海面网格 12 + 四个材质 16（实测，与阴影开关无关）
  const isles = [];
  ISLES_INFO.length = 0;
  for (let i = 0; i < 16; i++) {
    const ang = Math.random() * Math.PI * 2;
    const r = rand(220, 1450);
    const ix = Math.cos(ang) * r, iz = Math.sin(ang) * r;
    if (SPAWNS.some((s) => Math.hypot(ix - s.x, iz - s.z) < 280)) continue;
    // 远处的小岛放大体量：否则 1km 外只剩一粒没有细节的色块
    const farK = r > 700 ? 1.6 : 1;
    burn(4);         // new THREE.Group()
    const baseR = rand(28, 90) * farK;
    burn(8);         // CylinderGeometry + Mesh
    const isle = { i, ix, iz, baseR, peaks: [], trees: [], s: i * 2.37 + 1.1 };
    colliders.push({ s: 0, v: new THREE.Vector3(ix, 4, iz), r: baseR * 0.95 });
    const nPeaks = 1 + Math.floor(Math.random() * 3);
    for (let p = 0; p < nPeaks; p++) {
      const h = rand(22, 85);
      const cr = rand(14, baseR * 0.7);
      const px = rand(-baseR * 0.4, baseR * 0.4);
      const pz = rand(-baseR * 0.4, baseR * 0.4);
      burn(8);       // ConeGeometry + Mesh
      isle.peaks.push({ x: px, z: pz, cr, h });
      colliders.push({ s: 0, v: new THREE.Vector3(ix + px, 8 + h * 0.45, iz + pz), r: Math.max(cr * 0.85, h * 0.42) });
    }
    for (let t = 0; t < 7; t++) {
      const ta = Math.random() * Math.PI * 2;
      const tr = rand(baseR * 0.35, baseR * 0.78);
      burn(12);      // Group + 树干 Cylinder/Mesh
      const s1 = rand(3.2, 5), s2 = rand(6, 9);
      burn(8);       // 第一层树冠 Cone/Mesh
      const s3 = rand(2, 3.2), s4 = rand(4, 6);
      burn(8);       // 第二层树冠 Cone/Mesh
      const rot = Math.random() * Math.PI;
      isle.trees.push({ tx: Math.cos(ta) * tr, tz: Math.sin(ta) * tr, s1, s2, s3, s4, rot });
    }
    isles.push(isle);
    ISLES_INFO.push(isle);
  }

  /* ---- 布局已定，下面开始随便 new ---- */
  root.add(new THREE.HemisphereLight(0xd6ecff, 0x8a9a7c, 1.5));
  root.add(setupSun(sunDir, {
    color: 0xfff1da, intensity: 2.3, dist: 2000,
    shadows: quality && quality.shadows, mapSize: quality ? quality.shadowSize : 0, half: 1500
  }));

  // 海面：动态波浪着色器（每帧由 world.update 写 time）
  const oceanMat = makeOcean({
    sunDir, sunTint: 0xfff1da,
    deep: 0x0a3350, shallow: 0x1e7f9c, horizon: 0xcfe8f8, top: 0x1e63c8, waveScale: 1.15,
  });
  dynamic.waters.push(oceanMat);
  const sea = new THREE.Mesh(new THREE.CircleGeometry(4600, 96), oceanMat);
  sea.rotation.x = -Math.PI / 2;
  root.add(sea);

  const detail = makeDetailTexture(21, 1.0);
  const landMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.94, metalness: 0,
    map: detail.map, normalMap: detail.normalMap, normalScale: new THREE.Vector2(0.7, 0.7),
    envMapIntensity: 0.55,
  });
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x6f7468, roughness: 0.92, metalness: 0, flatShading: true });
  const foamMat = new THREE.MeshBasicMaterial({
    color: 0xffffff, vertexColors: true, transparent: true, opacity: 0.55,
    depthWrite: false, side: THREE.DoubleSide, fog: true,
  });
  const rockGeos = [makeRockGeo(31, 1, 1), makeRockGeo(47, 1, 1), makeRockGeo(59, 1, 1)];
  const palms = makePalmBatch(1207);
  const rnd = prng(90210);          // 装饰专用随机（不碰 Math.random 序列）

  for (const isle of isles) {
    const { i, ix, iz, baseR, peaks } = isle;
    const s = i * 2.37 + 1.1;
    const isl = new THREE.Group();
    isl.position.set(ix, 0, iz);

    const land = new THREE.Mesh(islandGeo(baseR, peaks, s, rnd), landMat);
    land.castShadow = true; land.receiveShadow = true;
    isl.add(land);

    // 岸边浪花带（贴水面的一圈白，半径跟着地形的水线走）
    const foam = new THREE.Mesh(foamGeo(baseR, s), foamMat);
    foam.rotation.x = 0; foam.position.y = 0.08;
    isl.add(foam);

    for (const t of isle.trees) {
      const { tx, tz, s1, s2, s3, s4, rot } = t;
      const ty = isleH(tx, tz, baseR, peaks, s);
      if (ty < 1.2) continue;
      palms.add(ix + tx, ty - 0.2, iz + tz, 1.05 + (s2 / 9) * 0.7, rot);
      // 礁石：原"第二层树冠"的两个尺寸拿来当石头大小
      if (s3 > 2.6) {
        const rk = new THREE.Mesh(rockGeos[i % 3], rockMat);
        const ra = rot * 3.1, rr = Math.hypot(tx, tz) * 0.72;
        const rx = Math.cos(ra) * rr, rz = Math.sin(ra) * rr;
        rk.scale.set(s1 * 0.55, s4 * 0.28, s1 * 0.55);
        rk.position.set(rx, isleH(rx, rz, baseR, peaks, s) + 0.1, rz);
        rk.rotation.y = rot;
        rk.castShadow = true; rk.receiveShadow = true;
        isl.add(rk);
      }
    }
    // 额外的棕榈（装饰随机）：让沙滩上不是稀稀拉拉 7 棵
    for (let t = 0; t < 9; t++) {
      const ta = rnd() * Math.PI * 2, tr = baseR * (0.45 + rnd() * 0.42);
      const tx = Math.cos(ta) * tr, tz = Math.sin(ta) * tr;
      const ty = isleH(tx, tz, baseR, peaks, s);
      if (ty < 1.3 || ty > 26) continue;
      palms.add(ix + tx, ty - 0.2, iz + tz, 0.85 + rnd() * 0.75, rnd() * 6.28);
    }
    root.add(isl);
  }
  palms.build(root);
}

/* v3.57：水面判定 / 地表高度（供子弹 / 火箭 / 飞机残骸的水花与落地使用） */
function islandWaterAt(x, z) {
  for (let i = 0; i < ISLES_INFO.length; i++) {
    const is = ISLES_INFO[i];
    const dx = x - is.ix, dz = z - is.iz;
    if (dx * dx + dz * dz > is.baseR * is.baseR * 1.15) continue;
    if (isleH(dx, dz, is.baseR, is.peaks, is.s) > 0.15) return false;
  }
  return true;
}
function islandGroundAt(x, z) {
  let best = 0;
  for (let i = 0; i < ISLES_INFO.length; i++) {
    const is = ISLES_INFO[i];
    const dx = x - is.ix, dz = z - is.iz;
    if (dx * dx + dz * dz > is.baseR * is.baseR * 1.8) continue;
    const h = isleH(dx, dz, is.baseR, is.peaks, is.s);
    if (h > best) best = h;
  }
  return best;
}

export const MAP = {
  id: 'island',
  name: '太平洋海岛',
  desc: '碧海岛屿 · 山峰掩体',
  sky: {
    top: 0x1b5cc4, mid: 0x5aa0e6, horizon: 0xd4ebfa,
    elevation: 55, azimuth: 135,
    sunTint: 0xfff2d6, cloudColor: 0xffffff, cloudShade: 0x9db6d0, clouds: 0.46,
  },
  background: 0x87b5d9,
  fog: [0xa9cbe4, 1500, 5200],
  bounds: { warn: 1700, hurt: 2100, ceiling: 780 },
  aaSpawns: null,   // 防空车点位：仅基地图有
  isWater: islandWaterAt,
  waterY: 0,
  groundAt: islandGroundAt,
  build(root, colliders, dynamic, ctx) {
    buildIsland(root, colliders, dynamic, ctx.sunDir, ctx.quality);
  }
};
