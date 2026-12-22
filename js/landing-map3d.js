/* ==========================================================================
   落地页 02 战场 · 3D 地图沙盘（v3.61 新增，v3.63 按 YHMX 剖面制图 / 地层重做）
   - 直接复用游戏内真实地图构建器（js/modes/<dir>/maps.js 注册 → world.createWorld）
   - 通用后处理展示方式（不改地图源码）：
       real    实景：原材质 + 原地图灯光 + 动态海面
       clay    白模：全部网格换成统一素模材质
       line    线稿：全部网格换成线框材质（密集实例化植被自动隐藏）
       section 剖面：参考 YHMX「剖面制图」——
               由真实高度场生成实体地形块（深色顶面 + 白色等高线 + 分层侧壁），
               斜向垂直剖切面（角度 / 位置可调）切开，断面是亮黄斜纹剖切面 + 橙色顶边，
               底下垫一张白底等高线总图
       layers  分层：参考 YHMX「拆开地层」——
               高度场量化成 14 级阶梯地形板，按 4 组地层拆开成爆炸视图；
               每级顶面等高线 + 分层侧壁（含一条黄色标志层），底板印全图等高线
   - 鼠标拖拽旋转、滚轮/双指缩放；进入视口才渲染，切走暂停
   ========================================================================== */

import * as THREE from 'three';
import { createWorld } from './world/index.js?v=1616';

const MAP_IDS = ['island', 'city', 'base', 'oilrig', 'farm'];
const GRID_N = 64;          // 高度场网格（实体块 / 阶梯地层 / 等高线）
const STEP_N = 14;          // 分层阶梯数（YHMX 地层：薄板逐级叠出地貌）
const BANDS = 4;            // 地层分组数（爆炸视图里拉开间距的 4 摞）
const BAND_SPLIT = [0, 3, 7, 10, STEP_N];
const PROFILE_N = 120;      // 剖面采样点数

/* 地层调色板：4 组由深到浅，第 4 级侧壁用 YHMX 标志性的黄色夹层 */
const BAND_PALETTE = [
  { top: ['#33587f', '#3d6690', '#4875a1'], side: ['#1c3450', '#23405f', '#2a4c6e'] },
  { top: ['#5f88ad', '#7399ba', '#86a9c7', '#99b9d2'], side: ['#34587b', '#3c6489', '#446f96', '#4c7aa3'] },
  { top: ['#aecadf', '#bdd5e7', '#cce0ef'], side: ['#527ea6', '#5b88b0', '#6492ba'] },
  { top: ['#e1edf7', '#e9f2fa', '#f1f7fc', '#f8fbfe'], side: ['#6e9cc3', '#78a6cc', '#82afd3', '#8cb8da'] },
];
const BASE_TOP = '#223a54';
const BASE_SIDE = '#14263a';
const ACCENT_YELLOW = '#ffc233';
const ACCENT_ORANGE = '#ff6a1a';

let mapsReady = null;
function ensureMaps() {
  if (!mapsReady) {
    mapsReady = Promise.all([
      import('./modes/air/maps.js?v=1616'),      // island / city（同时登记 base）
      import('./modes/heli2/maps.js?v=1616'),    // oilrig
      import('./modes/tank/maps.js?v=1616'),     // farm
    ]).catch((e) => { mapsReady = null; throw e; });
  }
  return mapsReady;
}

function disposeObject(obj) {
  const geos = new Set(), mats = new Set();
  obj.traverse((o) => {
    if (o.geometry) geos.add(o.geometry);
    if (o.material) {
      const arr = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of arr) if (m) mats.add(m);
    }
  });
  for (const g of geos) { try { g.dispose(); } catch (e) {} }
  for (const m of mats) {
    try {
      for (const v of Object.values(m)) {
        if (v && v.isTexture) v.dispose();
        if (v && v.uniforms) for (const u of Object.values(v.uniforms)) if (u && u.value && u.value.isTexture) u.value.dispose();
      }
      m.dispose();
    } catch (e) {}
  }
}

/* 斜纹剖切面贴图：亮黄底 + 深蓝斜线（YHMX 剖面制图同款） */
function makeHatchTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#FFC233';
  g.fillRect(0, 0, 128, 128);
  g.strokeStyle = 'rgba(11,27,63,.62)';
  g.lineWidth = 7;
  for (let i = -128; i < 256; i += 32) {
    g.beginPath(); g.moveTo(i, 128); g.lineTo(i + 128, 0); g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/* 网格等高线（marching squares）：返回扁平数组 [x0,z0,x1,z1, ...]（世界坐标） */
function contourSegments(heights, N, R, level, out) {
  const stride = N + 1;
  const at = (i, j) => heights[j * stride + i];
  const wx = (i) => -R + 2 * R * i / N;
  const wz = (j) => -R + 2 * R * j / N;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const h00 = at(i, j), h10 = at(i + 1, j), h01 = at(i, j + 1), h11 = at(i + 1, j + 1);
      const lo = Math.min(h00, h10, h01, h11), hi = Math.max(h00, h10, h01, h11);
      if (level <= lo || level > hi) continue;
      const pts = [];
      if ((h00 < level) !== (h10 < level)) { const t = (level - h00) / (h10 - h00); pts.push(wx(i + t), wz(j)); }
      if ((h10 < level) !== (h11 < level)) { const t = (level - h10) / (h11 - h10); pts.push(wx(i + 1), wz(j + t)); }
      if ((h01 < level) !== (h11 < level)) { const t = (level - h01) / (h11 - h01); pts.push(wx(i + t), wz(j + 1)); }
      if ((h00 < level) !== (h01 < level)) { const t = (level - h00) / (h01 - h00); pts.push(wx(i), wz(j + t)); }
      if (pts.length === 4) out.push(pts[0], pts[1], pts[2], pts[3]);
      else if (pts.length === 8) {
        const center = (h00 + h10 + h01 + h11) / 4;
        if ((center < level) === (h00 < level)) out.push(pts[0], pts[1], pts[2], pts[3], pts[4], pts[5], pts[6], pts[7]);
        else out.push(pts[0], pts[1], pts[6], pts[7], pts[2], pts[3], pts[4], pts[5]);
      }
    }
  }
}

/* 由世界碰撞体 + 地表高度函数构建高程场（空间分桶加速，不依赖具体地图源码） */
function buildHeightField(world, R, N) {
  const stride = N + 1;
  const heights = new Float32Array(stride * stride);
  const cols = world.colliders || [];
  const boxes = [], spheres = [];
  for (const c of cols) {
    if (c.s === 1 || c.s === 2) boxes.push(c);
    else if (c.s === 0) spheres.push(c);
  }
  const B = 28, inv = B / (2 * R);
  const boxBuckets = new Array(B * B), sphBuckets = new Array(B * B);
  const bidx = (x, z) => {
    const bx = Math.max(0, Math.min(B - 1, Math.floor((x + R) * inv)));
    const bz = Math.max(0, Math.min(B - 1, Math.floor((z + R) * inv)));
    return bz * B + bx;
  };
  for (let i = 0; i < boxes.length; i++) {
    const c = boxes[i];
    const x0 = Math.max(0, Math.floor((c.x - c.hx + R) * inv)), x1 = Math.min(B - 1, Math.floor((c.x + c.hx + R) * inv));
    const z0 = Math.max(0, Math.floor((c.z - c.hz + R) * inv)), z1 = Math.min(B - 1, Math.floor((c.z + c.hz + R) * inv));
    for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
      const k = bz * B + bx; (boxBuckets[k] || (boxBuckets[k] = [])).push(i);
    }
  }
  for (let i = 0; i < spheres.length; i++) {
    const c = spheres[i], r = c.r;
    const x0 = Math.max(0, Math.floor((c.v.x - r + R) * inv)), x1 = Math.min(B - 1, Math.floor((c.v.x + r + R) * inv));
    const z0 = Math.max(0, Math.floor((c.v.z - r + R) * inv)), z1 = Math.min(B - 1, Math.floor((c.v.z + r + R) * inv));
    for (let bz = z0; bz <= z1; bz++) for (let bx = x0; bx <= x1; bx++) {
      const k = bz * B + bx; (sphBuckets[k] || (sphBuckets[k] = [])).push(i);
    }
  }
  const groundAt = (typeof world.groundAt === 'function')
    ? (x, z) => { const v = world.groundAt(x, z); return Number.isFinite(v) ? v : 0; }
    : () => 0;
  const sample = (x, z) => {
    let h = groundAt(x, z);
    const k = bidx(x, z);
    const bl = boxBuckets[k];
    if (bl) for (let n = 0; n < bl.length; n++) {
      const c = boxes[bl[n]];
      if (Math.abs(x - c.x) <= c.hx && Math.abs(z - c.z) <= c.hz) {
        const t = c.s === 1 ? c.h : c.y1;
        if (t > h) h = t;
      }
    }
    const sl = sphBuckets[k];
    if (sl) for (let n = 0; n < sl.length; n++) {
      const c = spheres[sl[n]];
      const dx = x - c.v.x, dz = z - c.v.z, d2 = dx * dx + dz * dz, r2 = c.r * c.r;
      if (d2 <= r2) { const t = c.v.y + Math.sqrt(r2 - d2); if (t > h) h = t; }
    }
    return h;
  };
  let minH = Infinity, maxH = -Infinity;
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const x = -R + 2 * R * i / N, z = -R + 2 * R * j / N;
      const h = sample(x, z);
      heights[j * stride + i] = h;
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
  }
  const bilinear = (x, z) => {
    const fx = (x + R) / (2 * R) * N, fz = (z + R) / (2 * R) * N;
    const i = Math.max(0, Math.min(N - 1, Math.floor(fx)));
    const j = Math.max(0, Math.min(N - 1, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - i)), tz = Math.max(0, Math.min(1, fz - j));
    const a = heights[j * stride + i], b = heights[j * stride + i + 1];
    const c = heights[(j + 1) * stride + i], d = heights[(j + 1) * stride + i + 1];
    const top = a + (b - a) * tx, bot = c + (d - c) * tx;
    return top + (bot - top) * tz;
  };
  return { heights, stride, N, R, minH, maxH, bilinear, sample };
}

/* 自动挑选一条"经过最多高点"的剖线（角度 θ + 法向偏移 s） */
function chooseBestCut(hf) {
  const R = hf.R;
  let best = { score: -1e9, theta: 0, s: 0 };
  const SAMPLES = 72;
  for (let ai = 0; ai < 24; ai++) {
    const theta = ai * Math.PI / 24;
    const dx = Math.cos(theta), dz = Math.sin(theta);
    const nx = -Math.sin(theta), nz = Math.cos(theta);
    for (let oi = -3; oi <= 3; oi++) {
      const s = oi * R * 0.22;
      let max = -1e9, sum = 0, sum2 = 0, above = 0, cnt = 0;
      for (let k = 0; k < SAMPLES; k++) {
        const t = (-1 + 2 * (k + 0.5) / SAMPLES) * R * 1.02;
        const x = s * nx + t * dx, z = s * nz + t * dz;
        if (Math.abs(x) > R || Math.abs(z) > R) continue;
        const h = hf.bilinear(x, z);
        if (h > max) max = h;
        sum += h; sum2 += h * h; cnt++;
        if (h > Math.max(2, hf.maxH * 0.18)) above++;
      }
      if (!cnt) continue;
      const mean = sum / cnt;
      const variance = Math.max(0, sum2 / cnt - mean * mean);
      const score = max * 2.2 + Math.sqrt(variance) * 1.5 + above * 0.5 - Math.abs(s) * 0.004;
      if (score > best.score) best = { score, theta, s };
    }
  }
  return best;
}

/* ---------- 剖面：实体地形块（深色顶面 + 等高线 + 分层侧壁） ---------- */
const BLOCK_BAND_EDGES = [0, 0.16, 0.30, 0.36, 0.58, 0.80, 1.0];
const BLOCK_BAND_COLORS = ['#14263a', '#1e3854', '#ffc233', '#2b4e70', '#3e6588', '#7899b7', '#c7dcec'];
const BLOCK_TOP_COLOR = '#243b56';

function buildTerrainBlock(hf, baseY, maxH) {
  const N = hf.N, R = hf.R, stride = hf.stride, H = hf.heights;
  const xAt = (i) => -R + 2 * R * i / N;
  const zAt = (j) => -R + 2 * R * j / N;
  const hAt = (i, j) => Math.max(baseY + 0.3, H[j * stride + i]);
  const span = Math.max(8, maxH - baseY);
  const topPos = [], topCol = [], sidePos = [], sideCol = [];
  const cTop = new THREE.Color(BLOCK_TOP_COLOR);
  const pushTri = (pos, col, a, b, c, cc) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    if (col) for (let k = 0; k < 3; k++) col.push(cc.r, cc.g, cc.b);
  };
  // 顶面（每个网格两片三角形，逐片独立顶点 → 平面法线）
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x0 = xAt(i), x1 = xAt(i + 1), z0 = zAt(j), z1 = zAt(j + 1);
      const y00 = hAt(i, j), y10 = hAt(i + 1, j), y01 = hAt(i, j + 1), y11 = hAt(i + 1, j + 1);
      const A = [x0, y00, z0], B = [x1, y10, z0], C = [x0, y01, z1], D = [x1, y11, z1];
      pushTri(topPos, topCol, A, C, B, cTop);
      pushTri(topPos, topCol, B, C, D, cTop);
    }
  }
  // 侧壁（仅方块外边界，竖直向下到 baseY，按高度分成 7 条地层色带）
  const bandCols = BLOCK_BAND_COLORS.map((c) => new THREE.Color(c));
  const pushWall = (x1, z1, t1, x2, z2, t2) => {
    for (let b = 0; b < BLOCK_BAND_EDGES.length - 1; b++) {
      const y0 = baseY + span * BLOCK_BAND_EDGES[b];
      const y1 = baseY + span * BLOCK_BAND_EDGES[b + 1];
      const tA = Math.min(y1, t1), tB = Math.min(y1, t2);
      if (tA <= y0 + 1e-4 && tB <= y0 + 1e-4) continue;
      const A = [x1, y0, z1], B = [x2, y0, z2], C = [x2, Math.max(y0, tB), z2], D = [x1, Math.max(y0, tA), z1];
      pushTri(sidePos, sideCol, A, B, C, bandCols[b]);
      pushTri(sidePos, sideCol, A, C, D, bandCols[b]);
    }
  };
  for (let i = 0; i < N; i++) {
    const x0 = xAt(i), x1 = xAt(i + 1);
    pushWall(x0, -R, hAt(i, 0), x1, -R, hAt(i + 1, 0));
    pushWall(x0, R, hAt(i, N), x1, R, hAt(i + 1, N));
  }
  for (let j = 0; j < N; j++) {
    const z0 = zAt(j), z1 = zAt(j + 1);
    pushWall(-R, z0, hAt(0, j), -R, z1, hAt(0, j + 1));
    pushWall(R, z0, hAt(N, j), R, z1, hAt(N, j + 1));
  }
  const group = new THREE.Group();
  const matTop = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.93, metalness: 0.0, side: THREE.DoubleSide, flatShading: true });
  const gTop = new THREE.BufferGeometry();
  gTop.setAttribute('position', new THREE.Float32BufferAttribute(topPos, 3));
  gTop.setAttribute('color', new THREE.Float32BufferAttribute(topCol, 3));
  gTop.computeVertexNormals();
  group.add(new THREE.Mesh(gTop, matTop));
  const matSide = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide, flatShading: true });
  const gSide = new THREE.BufferGeometry();
  gSide.setAttribute('position', new THREE.Float32BufferAttribute(sidePos, 3));
  gSide.setAttribute('color', new THREE.Float32BufferAttribute(sideCol, 3));
  gSide.computeVertexNormals();
  group.add(new THREE.Mesh(gSide, matSide));

  // 顶面等高线（白色细线，YHMX 地形块质感）
  const linePos = [];
  const levels = 12;
  for (let k = 1; k <= levels; k++) {
    const L = maxH * Math.pow(k / (levels + 1), 1.12);
    if (L < baseY + 1) continue;
    const segs = [];
    contourSegments(H, N, R, L, segs);
    for (let s = 0; s < segs.length; s += 4) {
      linePos.push(segs[s], L + 0.32, segs[s + 1], segs[s + 2], L + 0.32, segs[s + 3]);
    }
  }
  const matLine = new THREE.LineBasicMaterial({ color: 0xd7e8fa, transparent: true, opacity: 0.5, depthWrite: false });
  if (linePos.length) {
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
    group.add(new THREE.LineSegments(lg, matLine));
  }
  return { group, materials: [matTop, matSide, matLine], topMat: matTop, sideMat: matSide };
}

/* ---------- 分层：高度场量化成 14 级阶梯地形板，按 4 组地层拆开 ---------- */
function buildStrata(hf, baseY, maxH) {
  const N = hf.N, R = hf.R, stride = hf.stride, H = hf.heights;
  const span = Math.max(12, maxH - baseY);
  const stepH = Math.max(1.2, maxH / STEP_N);
  const xAt = (i) => -R + 2 * R * i / N;
  const zAt = (j) => -R + 2 * R * j / N;
  const hAt = (i, j) => H[j * stride + i];

  // 每格阶梯级数（四角最大值向上取整）
  const cellK = new Int8Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const m = Math.max(hAt(i, j), hAt(i + 1, j), hAt(i, j + 1), hAt(i + 1, j + 1));
      cellK[j * N + i] = m > 0.05 ? Math.max(1, Math.min(STEP_N, Math.ceil(m / stepH - 1e-5))) : 0;
    }
  }
  const bandOf = (s) => {
    for (let b = 0; b < BANDS; b++) if (s > BAND_SPLIT[b] && s <= BAND_SPLIT[b + 1]) return b;
    return BANDS - 1;
  };

  const group = new THREE.Group();
  const bandGroups = [];
  const materials = [];
  for (let b = 0; b < BANDS; b++) { const bg = new THREE.Group(); group.add(bg); bandGroups.push(bg); }
  const bandLinePos = Array.from({ length: BANDS }, () => []);

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0, side: THREE.DoubleSide, flatShading: true });
  materials.push(mat);

  /* 底板（第 0 级）：顶面 y=0，覆盖全图；上面印整张地形等高线（蓝图感） */
  {
    const pos = [], col = [];
    const cBaseTop = new THREE.Color(BASE_TOP), cBaseSide = new THREE.Color(BASE_SIDE);
    const pushTri = (arr, cc, a, b, c) => {
      arr.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      col.push(cc.r, cc.g, cc.b, cc.r, cc.g, cc.b, cc.r, cc.g, cc.b);
    };
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const x0 = xAt(i), x1 = xAt(i + 1), z0 = zAt(j), z1 = zAt(j + 1);
        const A = [x0, 0, z0], B = [x1, 0, z0], C = [x0, 0, z1], D = [x1, 0, z1];
        pushTri(pos, cBaseTop, A, C, B);
        pushTri(pos, cBaseTop, B, C, D);
      }
    }
    // 底板外侧壁（baseY → 0）
    const wall = (x1, z1, x2, z2) => {
      const A = [x1, baseY, z1], B = [x2, baseY, z2], C = [x2, 0, z2], D = [x1, 0, z1];
      pushTri(pos, cBaseSide, A, B, C);
      pushTri(pos, cBaseSide, A, C, D);
    };
    wall(-R, -R, R, -R); wall(R, -R, R, R); wall(R, R, -R, R); wall(-R, R, -R, -R);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    bandGroups[0].add(new THREE.Mesh(g, mat));

    // 底板上的整图等高线
    const lp = [];
    for (let k = 1; k <= 12; k++) {
      const L = maxH * k / 13;
      if (L < 0.5) continue;
      const segs = [];
      contourSegments(H, N, R, L, segs);
      for (let s = 0; s < segs.length; s += 4) lp.push(segs[s], 0.22, segs[s + 1], segs[s + 2], 0.22, segs[s + 3]);
    }
    if (lp.length) {
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
      bandGroups[0].add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x9ec4e4, transparent: true, opacity: 0.42, depthWrite: false })));
    }
  }

  /* 第 1..STEP_N 级阶梯板 */
  for (let s = 1; s <= STEP_N; s++) {
    const band = bandOf(s);
    const local = s - 1 - BAND_SPLIT[band];
    const pal = BAND_PALETTE[band];
    const cTop = new THREE.Color(pal.top[Math.min(local, pal.top.length - 1)]);
    const cSide = new THREE.Color(s === 4 ? ACCENT_YELLOW : pal.side[Math.min(local, pal.side.length - 1)]);
    const yTop = s * stepH, yBot = (s - 1) * stepH;
    const pos = [], col = [];
    const pushTri = (cc, a, b, c) => {
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      col.push(cc.r, cc.g, cc.b, cc.r, cc.g, cc.b, cc.r, cc.g, cc.b);
    };
    const inCell = (i, j) => (i < 0 || j < 0 || i >= N || j >= N) ? 0 : cellK[j * N + i];
    const lp = bandLinePos[band];
    const addWall = (x1, z1, x2, z2) => {
      const A = [x1, yBot, z1], B = [x2, yBot, z2], C = [x2, yTop, z2], D = [x1, yTop, z1];
      pushTri(cSide, A, B, C); pushTri(cSide, A, C, D);
      lp.push(x1, yTop + 0.08, z1, x2, yTop + 0.08, z2);
    };
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        if (cellK[j * N + i] < s) continue;
        const x0 = xAt(i), x1 = xAt(i + 1), z0 = zAt(j), z1 = zAt(j + 1);
        const A = [x0, yTop, z0], B = [x1, yTop, z0], C = [x0, yTop, z1], D = [x1, yTop, z1];
        pushTri(cTop, A, C, B);
        pushTri(cTop, B, C, D);
        if (inCell(i - 1, j) < s) addWall(x0, z0, x0, z1);
        if (inCell(i + 1, j) < s) addWall(x1, z0, x1, z1);
        if (inCell(i, j - 1) < s) addWall(x0, z0, x1, z0);
        if (inCell(i, j + 1) < s) addWall(x0, z1, x1, z1);
      }
    }
    if (!pos.length) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    bandGroups[band].add(new THREE.Mesh(g, mat));
  }

  for (let b = 0; b < BANDS; b++) {
    const lp = bandLinePos[b];
    if (!lp.length) continue;
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
    const dark = b >= 2;
    const lm = new THREE.LineBasicMaterial({ color: dark ? 0x18385a : 0xd7e8fa, transparent: true, opacity: dark ? 0.42 : 0.55, depthWrite: false });
    materials.push(lm);
    bandGroups[b].add(new THREE.LineSegments(lg, lm));
  }
  return {
    group, bandGroups, materials, cellK,
    span, baseY, maxH, stepH, gapUnit: Math.max(span * 0.72, 26),
  };
}

/* 等高线总图（剖面视图底部的纸面蓝图） */
function buildPlanTexture(hf, baseY, maxH) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  g.fillStyle = '#F8FBFF'; g.fillRect(0, 0, S, S);
  g.strokeStyle = 'rgba(11,27,63,.06)'; g.lineWidth = 1;
  for (let k = 1; k < 8; k++) {
    const p = k * S / 8;
    g.beginPath(); g.moveTo(p, 0); g.lineTo(p, S); g.moveTo(0, p); g.lineTo(S, p); g.stroke();
  }
  const span = Math.max(8, maxH - baseY);
  const levels = 12;
  for (let k = 1; k <= levels; k++) {
    const L = baseY + span * k / (levels + 1);
    const segs = [];
    contourSegments(hf.heights, hf.N, hf.R, L, segs);
    if (!segs.length) continue;
    g.strokeStyle = k % 4 === 0 ? 'rgba(11,27,63,.46)' : 'rgba(11,27,63,.24)';
    g.lineWidth = k % 4 === 0 ? 1.6 : 1.0;
    g.beginPath();
    for (let s = 0; s < segs.length; s += 4) {
      const x0 = (segs[s] / hf.R * 0.5 + 0.5) * S, z0 = (segs[s + 1] / hf.R * 0.5 + 0.5) * S;
      const x1 = (segs[s + 2] / hf.R * 0.5 + 0.5) * S, z1 = (segs[s + 3] / hf.R * 0.5 + 0.5) * S;
      g.moveTo(x0, z0); g.lineTo(x1, z1);
    }
    g.stroke();
  }
  g.strokeStyle = 'rgba(11,27,63,.55)'; g.lineWidth = 2; g.strokeRect(1, 1, S - 2, S - 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function createMapStage(host, opts) {
  const o = opts || {};
  const canvas = document.createElement('canvas');
  canvas.className = 'm3d-canvas';
  canvas.style.cssText = 'display:block;width:100%;height:100%;cursor:grab;touch-action:none';
  host.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.localClippingEnabled = true;

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(34, 1, 2, 60000);
  const pivot = new THREE.Group();
  scene.add(pivot);

  /* 剖面叠加层（剖切面 + 橙色顶边 + 等高线总图）：裁剪关闭的第二趟渲染 */
  const cutScene = new THREE.Scene();

  /* 分层地层组（只有 layers 视图显示） */
  const strataGroup = new THREE.Group();
  strataGroup.visible = false;
  pivot.add(strataGroup);

  /* 剖面实体地形块（只有 section 视图显示） */
  const blockGroup = new THREE.Group();
  blockGroup.visible = false;
  pivot.add(blockGroup);

  /* 白模专用棚灯 */
  const studio = new THREE.Group();
  studio.visible = false;
  studio.add(new THREE.HemisphereLight(0xffffff, 0x8798b3, 0.55));
  {
    const k1 = new THREE.DirectionalLight(0xffffff, 2.3); k1.position.set(-0.55, 1.15, 0.65); studio.add(k1);
    const k2 = new THREE.DirectionalLight(0xbcd2f2, 0.9); k2.position.set(0.85, 0.45, -0.7); studio.add(k2);
  }
  scene.add(studio);

  /* 剖面 / 分层专用平光 */
  const flatLights = new THREE.Group();
  flatLights.visible = false;
  flatLights.add(new THREE.HemisphereLight(0xffffff, 0x8ea4bd, 1.05));
  {
    const l1 = new THREE.DirectionalLight(0xffffff, 1.9); l1.position.set(-0.55, 1.25, 0.7); flatLights.add(l1);
    const l2 = new THREE.DirectionalLight(0xcfe0f2, 0.75); l2.position.set(0.85, 0.4, -0.65); flatLights.add(l2);
  }
  scene.add(flatLights);

  /* 通用材质 */
  const clayMat = new THREE.MeshStandardMaterial({ color: 0xf7f9fc, roughness: 0.9, metalness: 0.0 });
  const lineMat = new THREE.MeshBasicMaterial({ color: 0x17325f, wireframe: true, transparent: true, opacity: 0.27 });
  const hatchTex = makeHatchTexture();
  const cutFaceMat = new THREE.MeshBasicMaterial({ map: hatchTex, side: THREE.DoubleSide, toneMapped: false });
  const cutEdgeMat = new THREE.MeshBasicMaterial({ color: ACCENT_ORANGE, side: THREE.DoubleSide, toneMapped: false });
  const cutFaceMesh = new THREE.Mesh(new THREE.BufferGeometry(), cutFaceMat);
  const cutEdgeMesh = new THREE.Mesh(new THREE.BufferGeometry(), cutEdgeMat);
  cutFaceMesh.frustumCulled = false;
  cutEdgeMesh.frustumCulled = false;
  cutScene.add(cutFaceMesh, cutEdgeMesh);

  /* 全局裁剪面（仅剖面视图 1 个斜向垂直平面） */
  const clipSection = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);

  const st = {
    mapId: null, world: null, root: null, meshes: [], oceans: [], lights: [],
    view: 'real', cut: 0.5, gap: 0.55, angleDeg: 0,
    yaw: 0.72, pitch: 0.58, dist: 1000, fit: 1000, yawV: 0,
    drag: false, auto: true, lastX: 0, lastY: 0,
    radius: 1000, yMin: -8, maxY: 60, baseY: -8, clipCount: 0,
    hf: null, strata: null, block: null, planTex: null, vScale: 1,
    cutNormal: new THREE.Vector3(0, 0, 1), cutDir: new THREE.Vector3(1, 0, 0), cutS: 0,
    profile: [], profileMax: 60, profileHalfLen: 800, profileT0: -800, profileT1: 800,
    fog: null,
    raf: 0, active: true, alive: true, loadToken: 0, loading: false, dirty: true,
    lastT: 0, t: 0
  };

  const resize = () => {
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    st.dirty = true;
    renderer.setSize(r.width, r.height, false);
    cam.aspect = r.width / r.height;
    cam.updateProjectionMatrix();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  /* ---------- 材质 / 可见性切换 ---------- */
  const setOcean = (vis) => { for (const it of st.oceans) it.mesh.visible = vis ? it.vis : false; };
  const restoreMeshes = () => {
    for (const it of st.meshes) {
      it.mesh.material = it.mat;
      it.mesh.visible = it.vis;
    }
    setOcean(true);
  };

  const updateStrataSep = () => {
    if (!st.strata) return;
    const s = st.gap, g = st.strata;
    for (let b = 0; b < g.bandGroups.length; b++) {
      const d = b - (BANDS - 1) / 2;
      g.bandGroups[b].position.y = d * s * g.gapUnit;
    }
  };

  const applyView = () => {
    restoreMeshes();
    if (!st.root) return;
    const clipCount = st.view === 'section' ? 1 : 0;
    if (clipCount !== st.clipCount) {
      st.clipCount = clipCount;
      if (st.block) for (const m of st.block.materials) m.needsUpdate = true;
    }
    if (st.view === 'clay' || st.view === 'line') {
      const mat = st.view === 'clay' ? clayMat : lineMat;
      for (const it of st.meshes) {
        const m = it.mesh;
        if (!it.vis) continue;
        if (m.isInstancedMesh && m.count > 80) { m.visible = false; continue; }
        m.material = mat;
      }
      setOcean(false);
    } else if (st.view === 'section' || st.view === 'layers') {
      setOcean(false);
    }
    st.root.visible = !(st.view === 'section' || st.view === 'layers');
    strataGroup.visible = st.view === 'layers';
    blockGroup.visible = st.view === 'section';
    const clay = st.view === 'clay';
    const flat = st.view === 'section' || st.view === 'layers';
    for (const l of st.lights) l.visible = !clay && !flat;
    studio.visible = clay;
    flatLights.visible = flat;
    scene.fog = (st.view === 'real' || st.view === 'clay' || st.view === 'line') ? st.fog : null;
    renderer.toneMapping = flat ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    if (st.world) {
      const map = st.world.map || {};
      const bg = st.view === 'real' ? (map.background || 0x87b5d9)
        : st.view === 'line' ? 0xf7fafe
          : st.view === 'clay' ? 0xd7e2f0
            : 0xeef4fb;
      scene.background = new THREE.Color(bg);
    }
  };

  /* ---------- 剖面：斜向垂直切面 + 黄色斜纹断面 + 2D 高差 ---------- */
  const rebuildSection = () => {
    if (!st.hf) return;
    const R = st.radius, baseY = st.baseY, maxY = st.maxY;
    const nx = st.cutNormal.x, nz = st.cutNormal.z;
    const dx = st.cutDir.x, dz = st.cutDir.z;
    const s = st.cutS;
    /* 剖线与方块 [-R,R]² 的相交参数区间（只在方块内取剖面，避免悬空） */
    let t0 = -R * 2, t1 = R * 2;
    if (Math.abs(dx) > 1e-6) {
      const a = (-R - s * nx) / dx, b = (R - s * nx) / dx;
      t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
    } else if (Math.abs(s * nx) > R) { t0 = 0; t1 = 0; }
    if (Math.abs(dz) > 1e-6) {
      const a = (-R - s * nz) / dz, b = (R - s * nz) / dz;
      t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
    } else if (Math.abs(s * nz) > R) { t0 = 0; t1 = 0; }
    if (t1 < t0) { t0 = 0; t1 = 0; }
    st.profileT0 = t0; st.profileT1 = t1;
    const L = Math.max(1, t1 - t0);
    st.profileHalfLen = L / 2;
    const prof = new Array(PROFILE_N + 1);
    let maxP = baseY + 1;
    for (let k = 0; k <= PROFILE_N; k++) {
      const t = t0 + L * k / PROFILE_N;
      const x = s * nx + t * dx, z = s * nz + t * dz;
      let h = st.hf.bilinear(x, z);
      h = Math.max(baseY + 0.35, Math.min(maxY * 1.03, h));
      prof[k] = h;
      if (h > maxP) maxP = h;
    }
    st.profile = prof;
    st.profileMax = maxP;

    const pos = [], uv = [];
    const off = 0.08;
    const P = (k, y, extra) => {
      const t = t0 + L * k / PROFILE_N;
      const o2 = off + (extra || 0);
      return [s * nx + t * dx + nx * o2, y, s * nz + t * dz + nz * o2];
    };
    const pushTri = (arr, a, b, c) => { arr.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); };
    for (let k = 0; k < PROFILE_N; k++) {
      const a0 = P(k, baseY), a1 = P(k, prof[k]), b0 = P(k + 1, baseY), b1 = P(k + 1, prof[k + 1]);
      pushTri(pos, a0, b0, b1); pushTri(pos, a0, b1, a1);
      const u0 = (k / PROFILE_N) * L / 30, u1 = ((k + 1) / PROFILE_N) * L / 30;
      const v0 = 0, v1 = (prof[k] - baseY) / 30, v2 = (prof[k + 1] - baseY) / 30;
      uv.push(u0, v0, u1, v0, u1, v2, u0, v0, u1, v2, u0, v1);
    }
    cutFaceMesh.geometry.dispose();
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    fg.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    cutFaceMesh.geometry = fg;

    const th = Math.max(1.2, (maxY - baseY) * 0.018);
    const epos = [];
    for (let k = 0; k < PROFILE_N; k++) {
      const a0 = P(k, prof[k] - 0.2, 0.08), a1 = P(k, prof[k] + th, 0.08);
      const b0 = P(k + 1, prof[k + 1] - 0.2, 0.08), b1 = P(k + 1, prof[k + 1] + th, 0.08);
      pushTri(epos, a0, b0, b1); pushTri(epos, a0, b1, a1);
    }
    cutEdgeMesh.geometry.dispose();
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(epos, 3));
    cutEdgeMesh.geometry = eg;
  };

  const setCutInternal = (frac, deg) => {
    st.cut = Math.max(0, Math.min(1, Number(frac)));
    if (deg !== undefined) {
      st.angleDeg = Math.max(0, Math.min(180, Number(deg) || 0));
      const th = st.angleDeg * Math.PI / 180;
      st.cutDir.set(Math.cos(th), 0, Math.sin(th));
      st.cutNormal.set(-Math.sin(th), 0, Math.cos(th));
    }
    st.cutS = (st.cut * 2 - 1) * st.radius * 0.85;
  };

  /* ---------- 地图装载 ---------- */
  const clearWorld = () => {
    if (st.root) {
      pivot.remove(st.root);
      disposeObject(st.root);
    }
    for (const c of strataGroup.children.slice()) strataGroup.remove(c);
    disposeObject(strataGroup);
    for (const c of blockGroup.children.slice()) blockGroup.remove(c);
    disposeObject(blockGroup);
    for (const c of cutScene.children.slice()) cutScene.remove(c);
    disposeObject(cutScene);
    cutScene.add(cutFaceMesh, cutEdgeMesh);
    if (st.planTex) { try { st.planTex.dispose(); } catch (e) {} st.planTex = null; }
    st.root = null; st.world = null; st.meshes = []; st.oceans = []; st.lights = [];
    st.hf = null; st.strata = null; st.block = null;
    renderer.clippingPlanes = [];
  };

  async function setMap(id) {
    if (!MAP_IDS.includes(id)) id = MAP_IDS[0];
    if (st.mapId === id && st.root) return;
    const token = ++st.loadToken;
    st.loading = true;
    o.onLoading && o.onLoading(true, id);
    try {
      await ensureMaps();
      if (token !== st.loadToken || !st.alive) return;
      const tmp = new THREE.Scene();
      const w = createWorld(tmp, id, null, { shadows: false });
      tmp.remove(w.root);
      for (const c of tmp.children.slice()) { tmp.remove(c); disposeObject(c); }
      tmp.environment = null;
      if (token !== st.loadToken || !st.alive) { disposeObject(w.root); return; }
      clearWorld();
      st.mapId = id;
      st.world = w;
      st.root = w.root;
      st.meshes = []; st.oceans = []; st.lights = [];
      st.root.traverse((obj) => {
        if (obj.isLight) st.lights.push(obj);
        else if (obj.isMesh) {
          const rec = { mesh: obj, mat: obj.material, vis: obj.visible };
          if (obj.material && obj.material.isShaderMaterial) st.oceans.push(rec);
          else st.meshes.push(rec);
        }
      });
      pivot.add(st.root);

      const map = w.map || {};
      const warn = (map.bounds && map.bounds.warn) || 800;
      st.radius = warn * 0.47;

      const hf = buildHeightField(w, st.radius, GRID_N);
      st.baseY = Math.min(-2, hf.minH - 2);
      /* v3.63：剖面 / 分层做垂直夸张 —— 低起伏地图（乡村 11m、基地 18m）按比例拉高，
         高地地图（都市 444m）不压缩；0 高程保持不动（海平面/地面不抬升）。 */
      const rawSpan = Math.max(1, hf.maxH - st.baseY);
      const vScale = Math.max(1, Math.min(8, (st.radius * 0.40) / rawSpan));
      if (vScale > 1.001) {
        for (let i = 0; i < hf.heights.length; i++) {
          const v = hf.heights[i];
          hf.heights[i] = v > 0 ? v * vScale : v;
        }
        hf.maxH *= vScale;
      }
      st.vScale = vScale;
      st.hf = hf;
      st.maxY = Math.max(hf.maxH, st.baseY + 10);
      st.yMin = st.baseY;

      /* 剖面实体地形块 */
      const block = buildTerrainBlock(hf, st.baseY, st.maxY);
      st.block = block;
      blockGroup.add(block.group);

      /* 分层阶梯地层 */
      const strata = buildStrata(hf, st.baseY, st.maxY);
      st.strata = strata;
      strataGroup.add(strata.group);

      /* 等高线总图：剖面垫底 / 分层垫在底板下方 */
      const planTex = buildPlanTexture(hf, st.baseY, st.maxY);
      st.planTex = planTex;
      const planSize = st.radius * 2.18;
      const planGeo = new THREE.PlaneGeometry(planSize, planSize);
      planGeo.rotateX(-Math.PI / 2);
      const planMat = new THREE.MeshBasicMaterial({ map: planTex, side: THREE.DoubleSide, toneMapped: false });
      const planA = new THREE.Mesh(planGeo, planMat);
      planA.position.y = st.baseY - 1.2;
      cutScene.add(planA);
      const planB = new THREE.Mesh(planGeo, planMat);
      planB.position.y = st.baseY - 0.9;
      strata.bandGroups[0].add(planB);

      const best = chooseBestCut(hf);
      const cutFrac = Math.max(0.06, Math.min(0.94, best.s / (st.radius * 0.85) * 0.5 + 0.5));
      setCutInternal(cutFrac, best.theta * 180 / Math.PI);
      rebuildSection();

      const fov = cam.fov * Math.PI / 180;
      st.fit = st.radius / Math.sin(fov / 2) * 0.96;
      st.dist = st.fit;
      st.yaw = 0.72; st.pitch = 0.58; st.yawV = 0;
      st.cut = cutFrac; st.gap = 0.55;
      st.dirty = true;
      st.fog = new THREE.Fog(map.background || 0x87b5d9, st.radius * 4.5, st.radius * 12);
      scene.fog = st.fog;
      applyView();
      o.onMap && o.onMap(id, { maxY: st.maxY, radius: st.radius });
      o.onView && o.onView(st.view, st);
    } catch (e) {
      console.error('[landing-map3d] 构建地图失败：', e);
      o.onError && o.onError(e);
    } finally {
      if (token === st.loadToken) {
        st.loading = false;
        o.onLoading && o.onLoading(false, id);
      }
    }
  }

  /* ---------- 相机 ---------- */
  const PITCH_MIN = 0.12, PITCH_MAX = 1.25;
  const applyCam = () => {
    const fov = cam.fov * Math.PI / 180;
    let lookY = st.maxY * 0.08;
    let dist = st.dist;
    if (st.view === 'layers' && st.strata) {
      const g = st.strata;
      const stackH = g.span + (BANDS - 1) * st.gap * g.gapUnit;
      lookY = (g.baseY + g.maxH) / 2;
      const need = (stackH * 0.5) / Math.tan(fov / 2) * 1.12;
      const ratio = Math.max(0.45, Math.min(1.9, st.dist / st.fit));
      dist = Math.max(st.dist, need * ratio);
    } else if (st.view === 'section') {
      lookY = st.baseY + (st.maxY - st.baseY) * 0.30;
    }
    const cp = Math.cos(st.pitch), sp = Math.sin(st.pitch);
    cam.position.set(dist * cp * Math.sin(st.yaw), lookY + dist * sp, dist * cp * Math.cos(st.yaw));
    cam.up.set(0, 1, 0);
    cam.lookAt(0, lookY, 0);
    cam.near = Math.max(1, dist * 0.02);
    cam.far = dist * 8 + st.radius * 8;
    cam.updateProjectionMatrix();
  };

  /* ---------- 渲染 ---------- */
  const render = () => {
    if (!st.root) {
      renderer.setClearColor(0xedf3fb, 1);
      renderer.clippingPlanes = [];
      renderer.clear();
      renderer.render(scene, cam);
      return;
    }
    if (st.world && typeof st.world.update === 'function') st.world.update(0.016, st.t);
    if (st.view === 'section') {
      clipSection.normal.set(-st.cutNormal.x, 0, -st.cutNormal.z);
      clipSection.constant = st.cutS;
      renderer.clippingPlanes = [clipSection];
      renderer.render(scene, cam);
      renderer.clippingPlanes = [];
      renderer.autoClear = false;
      renderer.render(cutScene, cam);
      renderer.autoClear = true;
    } else {
      renderer.clippingPlanes = [];
      renderer.render(scene, cam);
    }
  };

  const loop = (now) => {
    if (!st.alive || !st.active) { st.raf = 0; return; }
    st.raf = requestAnimationFrame(loop);
    const t = now || performance.now();
    const dt = Math.min(0.05, st.lastT ? (t - st.lastT) / 1000 : 0.016);
    st.lastT = t; st.t += dt;
    const heavy = st.view === 'layers' || st.view === 'section';
    if (st.auto && !st.drag && !heavy) st.yaw += dt * 0.10;
    st.yaw += st.yawV;
    st.yawV *= 0.93;
    if (heavy && !st.dirty && !st.drag) return;
    st.dirty = false;
    applyCam();
    render();
  };
  const start = () => {
    if (!st.alive || st.raf) return;
    st.lastT = 0;
    st.raf = requestAnimationFrame(loop);
  };
  const stop = () => {
    if (st.raf) cancelAnimationFrame(st.raf);
    st.raf = 0;
  };

  /* ---------- 交互 ---------- */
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
    st.yaw -= dx * 0.0065;
    st.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, st.pitch + dy * 0.005));
    st.yawV = -dx * 0.0006;
    st.dirty = true;
  };
  const onUp = () => {
    if (!st.drag) return;
    st.drag = false;
    canvas.style.cursor = 'grab';
    setTimeout(() => { if (!st.drag) st.auto = true; }, 1800);
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onUp);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    st.dist = Math.max(st.fit * 0.42, Math.min(st.fit * 2.6, st.dist + e.deltaY * st.fit * 0.0009));
    st.dirty = true;
  }, { passive: false });
  let pinch = 0;
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2) return;
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    if (pinch) {
      st.dist = Math.max(st.fit * 0.42, Math.min(st.fit * 2.6, st.dist - (d - pinch) * st.fit * 0.004));
      st.dirty = true;
    }
    pinch = d;
    e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('touchend', () => { pinch = 0; });

  resize();
  applyCam();
  start();

  const aimSectionCamera = () => {
    st.yaw = Math.atan2(st.cutNormal.x, st.cutNormal.z) - 0.52;
    st.pitch = 0.46;
    st.dist = st.fit * 0.98;
  };

  return {
    setMap,
    setView(v) {
      if (!['real', 'clay', 'line', 'section', 'layers'].includes(v)) return;
      if (st.view === v) return;
      const prev = st.view;
      st.view = v;
      st.dirty = true;
      if (v === 'section') {
        aimSectionCamera();
        rebuildSection();
      } else if (v === 'layers') {
        st.yaw = 0.68; st.pitch = 0.40; st.dist = st.fit;
        updateStrataSep();
      } else if (prev === 'layers' || prev === 'section') {
        st.dist = st.fit;
        st.pitch = 0.58;
      }
      applyView();
      applyCam();
      o.onView && o.onView(st.view, st);
    },
    setCut(frac) {
      setCutInternal(frac);
      rebuildSection();
      st.dirty = true;
      o.onView && o.onView(st.view, st);
    },
    setAngle(deg) {
      setCutInternal(st.cut, deg);
      rebuildSection();
      if (st.view === 'section') aimSectionCamera();
      st.dirty = true;
      o.onView && o.onView(st.view, st);
    },
    setGap(frac) {
      st.gap = Math.max(0, Math.min(1, Number(frac) || 0));
      updateStrataSep();
      st.dirty = true;
      o.onView && o.onView(st.view, st);
    },
    setActive(v) {
      st.active = !!v;
      st.dirty = true;
      if (st.active) start(); else stop();
    },
    state: st,
    renderer, scene, cam, clipSection, cutScene, strataGroup, blockGroup,
    destroy() {
      st.alive = false;
      stop();
      ro.disconnect();
      clearWorld();
      disposeObject(scene);
      disposeObject(cutScene);
      try { hatchTex.dispose(); } catch (e) {}
      renderer.dispose();
      canvas.remove();
    }
  };
}
