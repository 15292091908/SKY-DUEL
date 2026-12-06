// js/modelkit.js —— 载具建模工具箱（v3.46）
//
// 四个载具（飞机 / 直升机 / 防空车 / 坦克）共用的一套「程序化建模」基础设施：
//   · Batch        按材质合批：几十上百个零件 → 每个材质一个 Mesh（draw call 从 60+ 降到 6~10）
//   · loft         机身放样：任意超椭圆截面沿轴向放样（不再是「旋成体 + 一堆方块」）
//   · wing         真实翼型（NACA 厚度分布）沿展向放样，带后掠 / 上反 / 圆翼尖
//   · profile      侧视轮廓拉伸成装甲车体（带倒角，棱线会吃到高光）
//   · 程序化 PBR 贴图：蒙皮接缝 + 铆钉 + 污渍的 albedo / normal / roughness（全部 canvas 生成，零外部资源）
//
// 约定：本文件只依赖 three，不碰 DOM 之外的任何全局状态；所有贴图按 key 缓存，
// 同一台载具的 10 个实例共用一份贴图，不会重复生成。
import * as THREE from 'three';

/* ================= 确定性随机 ================= */
export function mulberry(seed) {
  let a = (seed >>> 0) || 1;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ================= 变换矩阵小工具 ================= */
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler();
const _p = new THREE.Vector3(), _s = new THREE.Vector3();
/** tf([x,y,z], [rx,ry,rz], [sx,sy,sz] | number) → Matrix4（新的实例，可安全复用给多个零件） */
export function tf(p, r, s) {
  _p.set(p ? p[0] : 0, p ? p[1] : 0, p ? p[2] : 0);
  _e.set(r ? r[0] : 0, r ? r[1] : 0, r ? r[2] : 0, 'XYZ');
  _q.setFromEuler(_e);
  if (typeof s === 'number') _s.set(s, s, s);
  else _s.set(s ? s[0] : 1, s ? s[1] : 1, s ? s[2] : 1);
  return new THREE.Matrix4().compose(_p, _q, _s);
}

const _UP = new THREE.Vector3(0, 1, 0);
/** 两点之间的一根圆管（端点即几何端点，斜撑不会穿模）。沿任意方向，长度精确。 */
export function rodGeo(p0, p1, r0, r1, seg = 8, capped = true) {
  const a = new THREE.Vector3().fromArray(p0), b = new THREE.Vector3().fromArray(p1);
  const d = new THREE.Vector3().subVectors(b, a);
  const len = d.length();
  const g = new THREE.CylinderGeometry(r1 === undefined ? r0 : r1, r0, len, seg, 1, !capped);
  // CylinderGeometry: radiusTop 在 +Y 端 → 我们要 p1 端半径 = r1
  const q = new THREE.Quaternion().setFromUnitVectors(_UP, d.clone().normalize());
  g.applyQuaternion(q);
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return g;
}

/** 沿 Z 轴的圆筒（机炮管 / 炮管 / 整流罩）：z0 → z1，r0（z0 端）→ r1（z1 端） */
export function zCyl(z0, z1, r0, r1, seg = 10, open = false) {
  const g = new THREE.CylinderGeometry(r1, r0, Math.abs(z1 - z0), seg, 1, open);
  g.rotateX(Math.PI / 2);            // +Y → +Z
  g.translate(0, 0, (z0 + z1) / 2);
  return g;
}

/* ================= 合批（按材质合并几何） ================= */
export class Batch {
  constructor() { this.b = new Map(); }

  /**
   * @param mat   材质（作为合批 key）
   * @param geo   几何体（不会被修改，内部克隆后变换）
   * @param m4    Matrix4 | null
   * @param uv    'keep' = 保留几何自带 UV；数字 = 按世界坐标做盒式投影，数字是「每多少米贴图重复一次」
   */
  add(mat, geo, m4, uv) {
    const g = geo.clone();
    if (m4) g.applyMatrix4(m4);
    if (!g.attributes.normal) g.computeVertexNormals();
    let e = this.b.get(mat);
    if (!e) { e = { pos: [], nor: [], uv: [], idx: [], n: 0 }; this.b.set(mat, e); }
    const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv;
    const box = uv !== 'keep';
    const sc = box ? (typeof uv === 'number' ? uv : 2.0) : 1;
    for (let i = 0; i < P.count; i++) {
      const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
      e.pos.push(x, y, z);
      const nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
      e.nor.push(nx, ny, nz);
      if (box) {
        const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
        if (ax >= ay && ax >= az) e.uv.push(z / sc, y / sc);
        else if (ay >= az) e.uv.push(x / sc, z / sc);
        else e.uv.push(x / sc, y / sc);
      } else if (U) e.uv.push(U.getX(i), U.getY(i));
      else e.uv.push(0, 0);
    }
    if (g.index) { const a = g.index.array; for (let i = 0; i < a.length; i++) e.idx.push(a[i] + e.n); }
    else for (let i = 0; i < P.count; i++) e.idx.push(i + e.n);
    e.n += P.count;
    g.dispose();
    return this;
  }

  /** 常用简写：位置 + 欧拉角 + 缩放 */
  put(mat, geo, p, r, s, uv) { return this.add(mat, geo, tf(p, r, s), uv); }

  /** 生成合并后的 Mesh 并挂到 parent。返回 Mesh 数组。 */
  build(parent, opt) {
    const o = opt || {};
    const out = [];
    for (const [mat, e] of this.b) {
      if (!e.n) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(e.pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(e.nor, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(e.uv, 2));
      g.setIndex(e.idx);
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, mat);
      m.castShadow = o.cast !== false;
      m.receiveShadow = o.receive !== false;
      if (o.name) m.name = o.name;
      if (parent) parent.add(m);
      out.push(m);
    }
    this.b.clear();
    return out;
  }
}

/* ================= 放样：机身 / 整流罩 / 炮塔 ================= */
/**
 * 沿 Z 轴放样。sections: [{ z, w, h, y?, x?, n? }]
 *   w / h  = 截面宽 / 高；y = 截面中心高度；n = 超椭圆指数（2 = 椭圆，4+ = 圆角矩形）
 *   也可给 top / bot 代替 h：分别表示中心线以上 / 以下的高度（机背隆起、腹部收平）
 * 返回带平滑法线与 (环向, 轴向) UV 的 BufferGeometry；首尾默认封口。
 */
export function loft(sections, opt) {
  const o = opt || {};
  const segs = o.segs || 20;
  const uvU = o.uvU || 1, uvV = o.uvV || 1;
  const pos = [], uv = [], idx = [];
  const z0 = sections[0].z, z1 = sections[sections.length - 1].z;
  const zr = Math.max(1e-6, z1 - z0);
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const n = s.n || o.n || 2;
    const ex = 2 / n;
    const cx = s.x || 0, cy = s.y || 0;
    const hw = s.w / 2;
    const top = s.top !== undefined ? s.top : (s.h !== undefined ? s.h / 2 : hw);
    const bot = s.bot !== undefined ? s.bot : (s.h !== undefined ? s.h / 2 : hw);
    for (let j = 0; j <= segs; j++) {
      const a = (j / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const x = cx + hw * Math.sign(ca) * Math.pow(Math.abs(ca), ex);
      const y = cy + (sa >= 0 ? top : bot) * Math.sign(sa) * Math.pow(Math.abs(sa), ex);
      pos.push(x, y, s.z);
      uv.push((j / segs) * uvU, ((s.z - z0) / zr) * uvV);
    }
  }
  const ring = segs + 1;
  for (let i = 0; i < sections.length - 1; i++) {
    for (let j = 0; j < segs; j++) {
      const a = i * ring + j, b = a + 1, c = a + ring + 1, d = a + ring;
      idx.push(a, b, c, a, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  autoOrient(g, sections[0], sections[sections.length - 1]);
  // 封口（独立几何：与筒身不共享顶点，边缘是硬棱）
  const parts = [g];
  for (const end of [0, sections.length - 1]) {
    if (o.capStart === false && end === 0) continue;
    if (o.capEnd === false && end === sections.length - 1) continue;
    const s = sections[end];
    const c = new THREE.BufferGeometry();
    const cp = [], cn = [], ci = [];
    const nz = end === 0 ? -1 : 1;
    cp.push(s.x || 0, s.y || 0, s.z); cn.push(0, 0, nz);
    for (let j = 0; j <= segs; j++) {
      const k = (end * ring + j) * 3;
      cp.push(pos[k], pos[k + 1], pos[k + 2]); cn.push(0, 0, nz);
    }
    for (let j = 1; j <= segs; j++) {
      if (nz > 0) ci.push(0, j, j + 1); else ci.push(0, j + 1, j);
    }
    c.setAttribute('position', new THREE.Float32BufferAttribute(cp, 3));
    c.setAttribute('normal', new THREE.Float32BufferAttribute(cn, 3));
    c.setAttribute('uv', new THREE.Float32BufferAttribute(new Array(cp.length / 3 * 2).fill(0), 2));
    c.setIndex(ci);
    parts.push(c);
  }
  return parts.length === 1 ? g : mergeGeos(parts);
}

/** 放样体的朝向自检：若法线整体朝内就翻转三角形绕向（避免手推绕向出错） */
function autoOrient(g, s0, s1) {
  const P = g.attributes.position, N = g.attributes.normal;
  let cx = 0, cy = 0, cz = 0;
  const n = P.count;
  for (let i = 0; i < n; i++) { cx += P.getX(i); cy += P.getY(i); cz += P.getZ(i); }
  cx /= n; cy /= n; cz /= n;
  let dot = 0;
  for (let i = 0; i < n; i++) {
    dot += N.getX(i) * (P.getX(i) - cx) + N.getY(i) * (P.getY(i) - cy) + N.getZ(i) * (P.getZ(i) - cz);
  }
  if (dot < 0) {
    const idx = g.index.array;
    for (let i = 0; i < idx.length; i += 3) { const t = idx[i]; idx[i] = idx[i + 1]; idx[i + 1] = t; }
    g.index.needsUpdate = true;
    g.computeVertexNormals();
  }
}

/** 合并若干几何体（position/normal/uv/index），用于把封口、翼尖等拼进主体 */
export function mergeGeos(list) {
  const pos = [], nor = [], uv = [], idx = [];
  let base = 0;
  for (const g0 of list) {
    const g = g0.index ? g0 : g0;
    const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv;
    for (let i = 0; i < P.count; i++) {
      pos.push(P.getX(i), P.getY(i), P.getZ(i));
      nor.push(N ? N.getX(i) : 0, N ? N.getY(i) : 1, N ? N.getZ(i) : 0);
      uv.push(U ? U.getX(i) : 0, U ? U.getY(i) : 0);
    }
    if (g.index) { const a = g.index.array; for (let i = 0; i < a.length; i++) idx.push(a[i] + base); }
    else for (let i = 0; i < P.count; i++) idx.push(i + base);
    base += P.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  out.setIndex(idx);
  return out;
}

/* ================= 翼型放样：机翼 / 平尾 / 垂尾 / 桨叶 ================= */
/**
 * NACA 4 位厚度分布（封闭后缘），camber = 最大弯度（0.02~0.04 看起来就有弧面）
 * 返回一圈轮廓点 [chordFrac, yFrac]，顺序：前缘 → 上表面 → 后缘 → 下表面 → 前缘
 */
export function airfoilRing(t = 0.12, K = 9, camber = 0.02) {
  const yt = (x) => 5 * t * (0.2969 * Math.sqrt(x) - 0.1260 * x - 0.3516 * x * x + 0.2843 * x * x * x - 0.1036 * x * x * x * x);
  const yc = (x) => camber * 4 * x * (1 - x);
  const pts = [];
  for (let i = 0; i <= K; i++) {            // 上表面：前缘 → 后缘
    const x = 0.5 * (1 - Math.cos((i / K) * Math.PI));
    pts.push([x, yc(x) + yt(x)]);
  }
  for (let i = K - 1; i >= 1; i--) {        // 下表面：后缘 → 前缘
    const x = 0.5 * (1 - Math.cos((i / K) * Math.PI));
    pts.push([x, yc(x) - yt(x)]);
  }
  return pts;
}

/**
 * 沿展向放样翼面。stations: [{ x, y, z, c, t }]
 *   x = 展向坐标（右翼为正，左翼传负值即可，绕向会自动纠正）
 *   y = 该站位翼面中线高度；z = 前缘 Z；c = 弦长；t = 厚度比
 * 翼弦沿 +Z（机头朝 -Z）。opt.vertical = true 时把翼面立起来（垂尾：展向变成 +Y，厚度方向变成 X）
 */
export function wing(stations, opt) {
  const o = opt || {};
  const K = o.K || 8;
  const baseT = o.thick || 0.12;
  const ring = airfoilRing(baseT, K, o.camber === undefined ? 0.02 : o.camber);
  const R = ring.length;
  const pos = [], uv = [], idx = [];
  let spanAcc = 0;
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i];
    const sc = (s.t !== undefined ? s.t : baseT) / baseT;
    if (i > 0) spanAcc += Math.hypot(s.x - stations[i - 1].x, s.y - stations[i - 1].y);
    for (let j = 0; j < R; j++) {
      const ch = ring[j][0] * s.c;         // 弦向（+Z）
      const th = ring[j][1] * s.c * sc;    // 厚度方向
      if (o.vertical) pos.push(s.x + th, s.y, s.z + ch);   // 垂尾：展向是 Y，厚度在 X
      else pos.push(s.x, s.y + th, s.z + ch);
      uv.push(j / R * (o.uvU || 1), spanAcc / (o.uvV || 2));
    }
  }
  for (let i = 0; i < stations.length - 1; i++) {
    for (let j = 0; j < R; j++) {
      const a = i * R + j, b = i * R + (j + 1) % R, c = (i + 1) * R + (j + 1) % R, d = (i + 1) * R + j;
      idx.push(a, b, c, a, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  // 朝向自检：外法线应远离「各站位弦线中点」
  {
    const P = g.attributes.position, N = g.attributes.normal;
    let dot = 0;
    for (let i = 0; i < stations.length * R; i++) {
      const s = stations[Math.floor(i / R)];
      dot += N.getX(i) * (P.getX(i) - s.x) + N.getY(i) * (P.getY(i) - s.y) + N.getZ(i) * (P.getZ(i) - (s.z + s.c * 0.5));
    }
    if (dot < 0) flipWinding(g);
  }
  // 翼尖封口（两端各一个扇面，朝向各自外侧）
  const parts = [g];
  for (const si of [0, stations.length - 1]) {
    const other = stations[si === 0 ? 1 : stations.length - 2];
    const s = stations[si];
    const cp = [], ci = [];
    let cx = 0, cy = 0, cz = 0;
    for (let j = 0; j < R; j++) {
      const k = (si * R + j) * 3;
      cp.push(pos[k], pos[k + 1], pos[k + 2]);
      cx += pos[k]; cy += pos[k + 1]; cz += pos[k + 2];
    }
    cp.push(cx / R, cy / R, cz / R);
    for (let j = 0; j < R; j++) ci.push(R, j, (j + 1) % R);
    const c = new THREE.BufferGeometry();
    c.setAttribute('position', new THREE.Float32BufferAttribute(cp, 3));
    c.setAttribute('uv', new THREE.Float32BufferAttribute(new Array(R * 2 + 2).fill(0.5), 2));
    c.setIndex(ci);
    c.computeVertexNormals();
    // 期望朝向：从相邻站位指向本端
    const nn = new THREE.Vector3().fromArray(c.attributes.normal.array, 0);
    const out = new THREE.Vector3(s.x - other.x, s.y - other.y, 0);
    if (out.lengthSq() > 1e-9 && nn.dot(out) < 0) flipWinding(c);
    parts.push(c);
  }
  return mergeGeos(parts);
}

function flipWinding(g) {
  const a = g.index.array;
  for (let i = 0; i < a.length; i += 3) { const t = a[i]; a[i] = a[i + 1]; a[i + 1] = t; }
  g.index.needsUpdate = true;
  g.computeVertexNormals();
}

/**
 * 生成一串翼站位（直线后掠 + 上反 + 收窄 + 圆翼尖）
 * o: { span, rootC, tipC, rootZ, sweep, dihedral, y, thick, tipRound, n }
 */
export function wingStations(o) {
  const n = o.n || 5;
  const st = [];
  const half = o.span;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const c = o.rootC + (o.tipC - o.rootC) * t;
    st.push({
      x: half * t,
      y: (o.y || 0) + (o.dihedral || 0) * half * t,
      z: o.rootZ + (o.sweep || 0) * t,
      c, t: (o.thick || 0.12) * (1 - 0.25 * t),
    });
  }
  if (o.tipRound) {
    // 圆翼尖：再接两站，弦长迅速收小、前缘后移
    const last = st[st.length - 1];
    const r = o.tipRound;
    st.push({ x: half + r * 0.55, y: last.y + (o.dihedral || 0) * r * 0.55, z: last.z + last.c * 0.14, c: last.c * 0.78, t: last.t * 0.85 });
    st.push({ x: half + r * 0.92, y: last.y + (o.dihedral || 0) * r * 0.92, z: last.z + last.c * 0.34, c: last.c * 0.42, t: last.t * 0.6 });
  }
  return st;
}

/* ================= 轮廓拉伸：装甲车体 / 炮塔 / 板件 ================= */
/**
 * 侧视轮廓（[z, y] 点列，任意绕向）沿 X 拉伸成实体，宽度 width，自动居中。
 * bevel > 0 时四周倒角（装甲棱线会吃到高光，比裸 Box 真实得多）。
 */
export function profile(points, width, bevel) {
  const shape = new THREE.Shape();
  points.forEach(([z, y], i) => {
    const sx = -z;                       // rotateY(90°) 后 shape X → 世界 -Z
    if (i === 0) shape.moveTo(sx, y); else shape.lineTo(sx, y);
  });
  shape.closePath();
  const b = bevel || 0;
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.001, width - 2 * b),
    bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelSegments: 1, steps: 1, curveSegments: 4,
  });
  g.translate(0, 0, -(width - 2 * b) / 2);
  g.rotateY(Math.PI / 2);
  return g;
}

/** 倒角盒（w=沿X, h=沿Y, d=沿Z），中心在原点 */
export function cbox(w, h, d, bevel) {
  const b = Math.min(bevel === undefined ? 0.03 : bevel, Math.min(w, h, d) * 0.45);
  return profile([[-d / 2, -h / 2], [d / 2, -h / 2], [d / 2, h / 2], [-d / 2, h / 2]], w, b);
}

/* ================= 程序化 PBR 贴图 ================= */
const _texCache = new Map();
function cached(key, make) {
  let v = _texCache.get(key);
  if (!v) { v = make(); _texCache.set(key, v); }
  return v;
}

function canvas2d(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

/** 灰度高度图 → 切线空间法线贴图（sobel） */
export function heightToNormal(src, strength) {
  const w = src.width, h = src.height;
  const sd = src.getContext('2d').getImageData(0, 0, w, h).data;
  const out = canvas2d(w);
  const og = out.getContext('2d');
  const img = og.createImageData(w, h);
  const d = img.data;
  const H = (x, y) => sd[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;
  const k = strength === undefined ? 2.2 : strength;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (H(x + 1, y) - H(x - 1, y)) * k;
      const dy = (H(x, y + 1) - H(x, y - 1)) * k;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const i = (y * w + x) * 4;
      d[i] = (-dx * inv * 0.5 + 0.5) * 255;
      d[i + 1] = (dy * inv * 0.5 + 0.5) * 255;
      d[i + 2] = (inv * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

/** 可平铺的值噪声（周期 = period 个格子） */
function tileNoise(size, cells, rnd) {
  const g = new Float32Array(cells * cells);
  for (let i = 0; i < g.length; i++) g[i] = rnd();
  const out = new Float32Array(size * size);
  const s = cells / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = x * s, fy = y * s;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const a = g[(y0 % cells) * cells + (x0 % cells)];
      const b = g[(y0 % cells) * cells + ((x0 + 1) % cells)];
      const c = g[((y0 + 1) % cells) * cells + (x0 % cells)];
      const d = g[((y0 + 1) % cells) * cells + ((x0 + 1) % cells)];
      out[y * size + x] = a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
    }
  }
  return out;
}

function fbm(size, rnd, baseCells, octaves) {
  const out = new Float32Array(size * size);
  let amp = 1, tot = 0, cells = baseCells;
  for (let o = 0; o < octaves; o++) {
    const n = tileNoise(size, cells, rnd);
    for (let i = 0; i < out.length; i++) out[i] += n[i] * amp;
    tot += amp; amp *= 0.5; cells *= 2;
    if (cells > size) break;
  }
  for (let i = 0; i < out.length; i++) out[i] /= tot;
  return out;
}

function tex(canvas, srgb, repeat) {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (repeat) t.repeat.set(repeat, repeat);
  t.anisotropy = 4;
  return t;
}

/**
 * 涂装蒙皮贴图组：albedo + normal + roughness
 * o: { key, base, size, seed, panels:[nx,ny], rivets, grime, scratch, mottle, mottleColor, lineAlpha, rough }
 * 返回 { map, normalMap, roughnessMap }（同一 key 只生成一次）
 */
export function paintMaps(o) {
  const key = 'paint:' + JSON.stringify(o);
  return cached(key, () => {
    const size = o.size || 512;
    const rnd = mulberry(o.seed || 7);
    const [nx, ny] = o.panels || [4, 4];
    const cA = canvas2d(size), cH = canvas2d(size), cR = canvas2d(size);
    const a = cA.getContext('2d'), h = cH.getContext('2d'), r = cR.getContext('2d');
    // ---- 底色 ----
    a.fillStyle = o.base; a.fillRect(0, 0, size, size);
    h.fillStyle = '#808080'; h.fillRect(0, 0, size, size);
    const rough = o.rough === undefined ? 0.55 : o.rough;
    const rv = Math.round(rough * 255);
    r.fillStyle = `rgb(${rv},${rv},${rv})`; r.fillRect(0, 0, size, size);

    // ---- 大尺度明暗 + 迷彩斑 ----
    const n1 = fbm(size, rnd, 4, 4);
    const n2 = fbm(size, rnd, 8, 3);
    const img = a.getImageData(0, 0, size, size), d = img.data;
    const mc = o.mottleColor ? new THREE.Color(o.mottleColor) : null;
    const mr = mc ? mc.r * 255 : 0, mg = mc ? mc.g * 255 : 0, mb = mc ? mc.b * 255 : 0;
    const mot = o.mottle || 0;
    for (let i = 0; i < size * size; i++) {
      const v = (n1[i] - 0.5) * 0.22;                       // ±11% 明暗
      const k = 1 + v;
      let R = d[i * 4] * k, G = d[i * 4 + 1] * k, B = d[i * 4 + 2] * k;
      if (mot > 0) {
        const m = Math.max(0, (n2[i] - (1 - mot)) * 6);     // 阈值化出斑块，边缘略软
        const mm = Math.min(1, m);
        R += (mr - R) * mm; G += (mg - G) * mm; B += (mb - B) * mm;
      }
      d[i * 4] = R; d[i * 4 + 1] = G; d[i * 4 + 2] = B;
    }
    a.putImageData(img, 0, 0);
    // 高度：细颗粒
    const himg = h.getImageData(0, 0, size, size), hd = himg.data;
    const rimg = r.getImageData(0, 0, size, size), rd = rimg.data;
    for (let i = 0; i < size * size; i++) {
      const g = (n2[i] - 0.5) * 14;
      hd[i * 4] = hd[i * 4 + 1] = hd[i * 4 + 2] = 128 + g;
      const rr = rv + (n1[i] - 0.5) * 40;
      rd[i * 4] = rd[i * 4 + 1] = rd[i * 4 + 2] = rr;
    }
    h.putImageData(himg, 0, 0); r.putImageData(rimg, 0, 0);

    // ---- 蒙皮分块：每块轻微色差 + 接缝线 + 铆钉 ----
    const px = size / nx, py = size / ny;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const shade = (rnd() - 0.5) * 0.10;
        a.fillStyle = shade > 0 ? `rgba(255,255,255,${shade})` : `rgba(0,0,0,${-shade})`;
        a.fillRect(i * px, j * py, px, py);
      }
    }
    const lineA = o.lineAlpha === undefined ? 0.55 : o.lineAlpha;
    a.strokeStyle = `rgba(0,0,0,${lineA})`; a.lineWidth = Math.max(1, size / 340);
    h.strokeStyle = '#3a3a3a'; h.lineWidth = Math.max(1.5, size / 250);
    r.strokeStyle = 'rgba(210,210,210,0.8)'; r.lineWidth = Math.max(1, size / 340);
    for (const [ctx, lw] of [[a, 1], [h, 1], [r, 1]]) {
      ctx.lineWidth = lw === 1 ? Math.max(1, size / 340) : Math.max(1.5, size / 250);
      ctx.beginPath();
      for (let i = 0; i <= nx; i++) { ctx.moveTo(i * px, 0); ctx.lineTo(i * px, size); }
      for (let j = 0; j <= ny; j++) { ctx.moveTo(0, j * py); ctx.lineTo(size, j * py); }
      ctx.stroke();
    }
    if (o.rivets !== false) {
      const step = Math.max(6, size / 64);
      for (let j = 0; j <= ny; j++) {
        for (let x = step / 2; x < size; x += step) {
          for (const dy of [-3, 3]) {
            const y = j * py + dy;
            h.fillStyle = '#b8b8b8'; h.beginPath(); h.arc(x, y, 1.1, 0, 6.3); h.fill();
            a.fillStyle = 'rgba(0,0,0,0.28)'; a.beginPath(); a.arc(x, y, 1.0, 0, 6.3); a.fill();
          }
        }
      }
      for (let i = 0; i <= nx; i++) {
        for (let y = step / 2; y < size; y += step) {
          for (const dx of [-3, 3]) {
            const x = i * px + dx;
            h.fillStyle = '#b8b8b8'; h.beginPath(); h.arc(x, y, 1.1, 0, 6.3); h.fill();
            a.fillStyle = 'rgba(0,0,0,0.28)'; a.beginPath(); a.arc(x, y, 1.0, 0, 6.3); a.fill();
          }
        }
      }
    }
    // ---- 污渍：自上而下的流痕 + 边角积灰 ----
    const grime = o.grime === undefined ? 0.35 : o.grime;
    if (grime > 0) {
      for (let k = 0; k < 46; k++) {
        const x = rnd() * size, y = rnd() * size, len = size * (0.06 + rnd() * 0.22), w = 1 + rnd() * 3.5;
        const g = a.createLinearGradient(0, y, 0, y + len);
        g.addColorStop(0, `rgba(20,16,12,${0.30 * grime})`);
        g.addColorStop(1, 'rgba(20,16,12,0)');
        a.fillStyle = g; a.fillRect(x, y, w, len);
        r.fillStyle = `rgba(200,200,200,${0.5 * grime})`; r.fillRect(x, y, w, len);
      }
      const eg = a.createLinearGradient(0, 0, 0, size);
      eg.addColorStop(0, `rgba(15,12,10,${0.20 * grime})`);
      eg.addColorStop(0.25, 'rgba(15,12,10,0)');
      eg.addColorStop(0.8, 'rgba(15,12,10,0)');
      eg.addColorStop(1, `rgba(15,12,10,${0.16 * grime})`);
      a.fillStyle = eg; a.fillRect(0, 0, size, size);
    }
    // ---- 划痕 / 掉漆 ----
    const scr = o.scratch === undefined ? 0.25 : o.scratch;
    if (scr > 0) {
      for (let k = 0; k < 70; k++) {
        const x = rnd() * size, y = rnd() * size, len = size * (0.02 + rnd() * 0.09), ang = rnd() * Math.PI;
        a.strokeStyle = `rgba(225,228,232,${0.22 * scr + rnd() * 0.15 * scr})`;
        a.lineWidth = 0.8 + rnd() * 0.8;
        a.beginPath(); a.moveTo(x, y); a.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); a.stroke();
        r.strokeStyle = `rgba(90,90,90,${0.6 * scr})`; r.lineWidth = 1.2;
        r.beginPath(); r.moveTo(x, y); r.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len); r.stroke();
      }
      for (let k = 0; k < 26; k++) {     // 掉漆斑点（露出金属底）
        const x = rnd() * size, y = rnd() * size, rad = 1 + rnd() * 3;
        a.fillStyle = `rgba(190,196,202,${0.35 * scr})`;
        a.beginPath(); a.arc(x, y, rad, 0, 6.3); a.fill();
        h.fillStyle = '#707070'; h.beginPath(); h.arc(x, y, rad, 0, 6.3); h.fill();
      }
    }
    const normal = heightToNormal(cH, o.normalStrength === undefined ? 2.4 : o.normalStrength);
    return {
      map: tex(cA, true), normalMap: tex(normal, false), roughnessMap: tex(cR, false),
    };
  });
}

/** 履带贴图：一节一节的履带板 + 诱导齿（沿 V 方向重复） */
export function trackMaps() {
  return cached('track', () => {
    const W = 128, H = 256;
    const mk = () => { const c = document.createElement('canvas'); c.width = W; c.height = H; return c; };
    const cA = mk(), cH = mk();
    const a = cA.getContext('2d'), h = cH.getContext('2d');
    a.fillStyle = '#25272a'; a.fillRect(0, 0, W, H);
    h.fillStyle = '#505050'; h.fillRect(0, 0, W, H);
    const rnd = mulberry(31);
    const n = 8, ph = H / n;
    for (let i = 0; i < n; i++) {
      const y = i * ph;
      // 履带板主体
      a.fillStyle = '#34373b'; a.fillRect(4, y + 3, W - 8, ph - 7);
      h.fillStyle = '#b0b0b0'; h.fillRect(4, y + 3, W - 8, ph - 7);
      // 防滑纹
      a.fillStyle = '#1c1e20'; h.fillStyle = '#707070';
      for (const x of [22, 52, 76, 106]) { a.fillRect(x - 6, y + 8, 12, ph - 16); h.fillRect(x - 6, y + 8, 12, ph - 16); }
      // 中央诱导齿
      a.fillStyle = '#40444a'; a.fillRect(W / 2 - 7, y + ph * 0.28, 14, ph * 0.44);
      h.fillStyle = '#e0e0e0'; h.fillRect(W / 2 - 7, y + ph * 0.28, 14, ph * 0.44);
      // 销轴
      a.fillStyle = '#55595f';
      for (const x of [10, W - 10]) { a.beginPath(); a.arc(x, y + ph / 2, 3, 0, 6.3); a.fill(); }
    }
    for (let i = 0; i < 500; i++) {     // 泥沙
      const x = rnd() * W, y = rnd() * H;
      a.fillStyle = `rgba(120,105,82,${rnd() * 0.22})`;
      a.fillRect(x, y, 2 + rnd() * 4, 1 + rnd() * 3);
    }
    return { map: tex(cA, true), normalMap: tex(heightToNormal(cH, 2.6), false) };
  });
}

/** 橡胶 / 轮胎 / 负重轮胶圈 */
export function rubberMaps() {
  return cached('rubber', () => {
    const size = 128;
    const c = canvas2d(size), g = c.getContext('2d');
    g.fillStyle = '#1b1d20'; g.fillRect(0, 0, size, size);
    const rnd = mulberry(11);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = `rgba(255,255,255,${rnd() * 0.05})`;
      g.fillRect(rnd() * size, rnd() * size, 2, 2);
    }
    const h = canvas2d(size), hg = h.getContext('2d');
    hg.fillStyle = '#808080'; hg.fillRect(0, 0, size, size);
    for (let y = 0; y < size; y += 16) { hg.fillStyle = '#505050'; hg.fillRect(0, y, size, 5); }
    return { map: tex(c, true), normalMap: tex(heightToNormal(h, 1.6), false) };
  });
}

/* ================= 材质工厂 ================= */
export function stdMat(color, metalness, roughness, extra) {
  return new THREE.MeshStandardMaterial(Object.assign({
    color, metalness: metalness === undefined ? 0.25 : metalness, roughness: roughness === undefined ? 0.65 : roughness,
    envMapIntensity: 0.85,
  }, extra || {}));
}

/** 带蒙皮贴图的涂装材质（贴图 key 决定花纹，颜色由贴图决定 → 队伍色靠 base 传进来） */
export function paintMat(o) {
  const m = paintMaps(o);
  return new THREE.MeshStandardMaterial({
    map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap,
    metalness: o.metalness === undefined ? 0.25 : o.metalness,
    roughness: 1.0,                       // 乘在 roughnessMap 上
    envMapIntensity: 0.85,
  });
}

/* ================= 履带环（沿闭合路径的带状面） ================= */
/**
 * 履带 / 皮带：pts 为闭合路径的 [z, y] 点列（绕一圈），沿 X 展开成宽 width 的带。
 * UV 的 v 方向按弧长 / linkLen 重复，一节履带板正好一个贴图周期。
 */
export function beltGeo(pts, width, linkLen) {
  const n = pts.length;
  const pos = [], nor = [], uv = [], idx = [];
  let acc = 0;
  const total = (() => { let s = 0; for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; s += Math.hypot(b[0] - a[0], b[1] - a[1]); } return s; })();
  for (let i = 0; i <= n; i++) {
    const p = pts[i % n], q = pts[(i + 1) % n], o = pts[(i - 1 + n) % n];
    if (i > 0) acc += Math.hypot(p[0] - pts[(i - 1) % n][0], p[1] - pts[(i - 1) % n][1]);
    // 切向（z,y）→ 外法线
    let tz = q[0] - o[0], ty = q[1] - o[1];
    const tl = Math.hypot(tz, ty) || 1; tz /= tl; ty /= tl;
    const nz = ty, ny = -tz;
    pos.push(-width / 2, p[1], p[0], width / 2, p[1], p[0]);
    nor.push(0, ny, nz, 0, ny, nz);
    const v = acc / (linkLen || 1);
    uv.push(0, v, 1, v);
  }
  for (let i = 0; i < n; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    idx.push(a, b, c, b, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/**
 * 履带路径：底部接地段 + 后主动轮弧 + 顶部回程段 + 前诱导轮弧
 * o: { zF, zR（前后轮中心 z）, yC（轮心高度）, r（轮半径）, yB（接地高度）, n（弧分段） }
 */
export function trackLoop(o) {
  const n = o.n || 10;
  const pts = [];
  pts.push([o.zF + (o.run || 0.30), o.yB], [o.zR - (o.run || 0.30), o.yB]);
  for (let i = 0; i <= n; i++) {
    const a = -Math.PI / 2 + (i / n) * Math.PI;
    pts.push([o.zR + Math.cos(a) * o.r, o.yC + Math.sin(a) * o.r]);
  }
  for (let i = 0; i <= n; i++) {
    const a = Math.PI / 2 + (i / n) * Math.PI;
    pts.push([o.zF + Math.cos(a) * o.r, o.yC + Math.sin(a) * o.r]);
  }
  return pts;
}

/* ================= 小零件 ================= */
/** 圆盘（沿 X 轴的轮子）：r 半径，w 宽度 */
export function wheelX(r, w, seg) {
  const g = new THREE.CylinderGeometry(r, r, w, seg || 14);
  g.rotateZ(Math.PI / 2);
  return g;
}
/** 圆环（沿 X 轴） */
export function torusX(r, tube, seg, arc) {
  const g = new THREE.TorusGeometry(r, tube, 6, seg || 16, arc || Math.PI * 2);
  g.rotateY(Math.PI / 2);
  return g;
}
/** 沿 Z 的圆环（散热环 / 炮管箍） */
export function torusZ(r, tube, seg) {
  return new THREE.TorusGeometry(r, tube, 6, seg || 16);
}
/** 球 */
export function ball(r, ws, hs) { return new THREE.SphereGeometry(r, ws || 12, hs || 8); }
