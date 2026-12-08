// world/common.js — 各地图共享的基础设施：世界边界常量 / 工具函数 / 天空太阳 / 程序化贴图
// （2026-10 拆分自 world.js：每张地图一个独立文件，见 空战对决/ 与 防空车突袭/ 两个子文件夹）
import * as THREE from 'three';
import { heightToNormal, mergeGeos } from '../modelkit.js?v=1600';

// 世界边界（会被 createWorld 按当前地图的 bounds 覆写——main.js 直接引用本对象，保持单例）
export const WORLD = {
  BOUNDARY_WARN: 1700,
  BOUNDARY_HURT: 2100,
  CEILING: 780,
  SEA: 0
};

export const rand = (a, b) => a + Math.random() * (b - a);

/* ---------------- 确定性随机（v3.13.1）----------------
   地图是**程序化生成**的（城市楼群 / 树 / 车 / 商店招牌 / 贴图噪点），原先直接用 Math.random()：
   同一张图在每个客户端生成出来的楼位置、高度、材质都不一样 —— 联机时两边的世界完全不同，
   城市图尤其明显（我这边一栋楼、你那边空着），连"火箭撞楼"都各炸各的位置。
   createWorld 现在用「地图 id 当种子」把整段建世界过程切成确定性序列：
   同一 id 在任何机器、任何次数上生成**逐字节一致**的地形与碰撞体。 */
function hashStr(s) {              // FNV-1a 32bit
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function mulberry32(a) {           // 32bit 种子 PRNG：快、分布够用
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const _realRandom = Math.random;
/* 在 fn 执行期间把 Math.random 换成种子序列，结束（含抛错）立即还原。
   build() 是纯同步的几何构建，所以这样"整段地图代码"自动变确定性：
   连各地图文件里现存的 Math.random()/rand()、贴图噪声都不用逐个改，以后新加地图也不会漏。 */
let _seededRandom = null;      // 当前种子窗口里的随机函数（unseeded 用它还原）
export function withSeed(seed, fn) {
  const seeded = mulberry32((seed >>> 0) || 1);
  const prev = _seededRandom;
  _seededRandom = seeded;
  Math.random = seeded;
  try { return fn(); } finally { Math.random = _realRandom; _seededRandom = prev; }
}

/* ★ 地图布局与 v3.45 兼容的两个工具（v3.46）
   three.js 每 new 一个 Object3D / Material / Geometry / Texture 都会调 4 次 Math.random() 生成 uuid，
   而地图布局跑在 withSeed 的种子窗口里 —— 所以"在抽随机数的中间多建/少建一个 three 对象"会让后面
   所有布局整体挪位。原版代码就是这样把「建对象」和「抽随机数」混在一起写的。
   · unseeded(fn)：fn 里的 three 对象不吃种子序列（材质 / 贴图 / 灯光等初始化一律包在里面）
   · burn(n)：显式补回原版在同一位置消耗掉的 n 次调用（每个带 uuid 的对象 = 4 次） */
export function unseeded(fn) {
  if (!_seededRandom) return fn();
  Math.random = _realRandom;
  try { return fn(); } finally { Math.random = _seededRandom; }
}
export function burn(n) { for (let i = 0; i < n; i++) Math.random(); }
export { hashStr };

// 双方出生锚点（地图内物禁近：island 小岛 / city 郊区房子 / 商店都避开出生区）
export const SPAWNS = [{ x: 0, z: 850 }, { x: 0, z: -850 }];
export function nearSpawn(x, z, pad) {
  return SPAWNS.some((s) => Math.hypot(x - s.x, z - s.z) < pad);
}

/* ---------------- 天空 / 太阳 / 阴影（画质升级核心） ----------------
   自定义大气穹顶（ShaderMaterial）：
     · 三段式渐变（天顶 → 中空 → 地平线）+ 地平线薄雾带
     · 太阳盘 + 两层光晕（米氏散射近似）
     · 程序化云层（fbm 噪声投影到高空平面，朝太阳一侧受光更亮）
   + PMREM 环境贴图（PBR 材质自动获得蓝天反光）+ 方向光太阳（PCFSoft 软阴影，触屏自动关闭）
   v3.46：颜色全部走线性工作空间 + tonemapping/colorspace 片段，
   所以无论是否开后期（后期在合成阶段统一做色调映射）观感都一致。 */
export function setupSky(scene, renderer, preset) {
  // 跨图切换清理：上一张图的天空穹顶与环境贴图（它们挂在 scene 上，不在 root 里）
  if (setupSky._sky) {
    scene.remove(setupSky._sky);
    setupSky._sky.material.dispose();
    setupSky._sky.geometry.dispose();
    setupSky._sky = null;
  }
  if (setupSky._rt) { setupSky._rt.dispose(); setupSky._rt = null; }

  const sunDir = new THREE.Vector3().setFromSphericalCoords(
    1, THREE.MathUtils.degToRad(90 - preset.elevation), THREE.MathUtils.degToRad(preset.azimuth)
  );

  const top = new THREE.Color(preset.top || 0x1e63c8);
  const horizon = new THREE.Color(preset.horizon || 0xcfe8f8);
  // 中空色：默认取天顶与地平线的中间偏亮（比线性插值更通透）
  const mid = preset.mid
    ? new THREE.Color(preset.mid)
    : top.clone().lerp(horizon, 0.55);
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      topColor: { value: top },
      midColor: { value: mid },
      horizonColor: { value: horizon },
      sunDir: { value: sunDir.clone() },
      sunTint: { value: new THREE.Color(preset.sunTint || 0xfff0c8) },
      cloudColor: { value: new THREE.Color(preset.cloudColor || 0xffffff) },
      cloudShade: { value: new THREE.Color(preset.cloudShade || 0x9fb4c8) },
      cloudiness: { value: preset.clouds === undefined ? 0.45 : preset.clouds },
      time: { value: 0 },
    },
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec3 vDir;
      uniform vec3 topColor; uniform vec3 midColor; uniform vec3 horizonColor;
      uniform vec3 sunDir; uniform vec3 sunTint; uniform vec3 cloudColor; uniform vec3 cloudShade;
      uniform float cloudiness; uniform float time;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                   mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
      }
      float fbm(vec2 p) {
        float a = 0.5, s = 0.0;
        for (int i = 0; i < 5; i++) { s += a * noise(p); p = p * 2.03 + vec2(17.0, 9.0); a *= 0.5; }
        return s;
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = max(d.y, 0.0);
        vec3 col = mix(horizonColor, midColor, smoothstep(0.0, 0.24, h));
        col = mix(col, topColor, smoothstep(0.16, 0.9, h));
        col = mix(col, horizonColor * 1.06, exp(-h * 16.0) * 0.55);       // 地平线薄雾带
        float s = max(dot(d, normalize(sunDir)), 0.0);
        col += sunTint * pow(s, 1200.0) * 9.0;      // 太阳盘
        col += sunTint * pow(s, 90.0) * 0.42;       // 日晕
        col += sunTint * pow(s, 7.0) * 0.12;        // 大范围暖光
        if (d.y > 0.012 && cloudiness > 0.0) {
          vec2 uv = d.xz / (d.y + 0.14) * 1.25 + vec2(time * 0.006, time * 0.002);
          float n = fbm(uv);
          float lo = 1.0 - cloudiness;
          float c = smoothstep(lo, lo + 0.32, n);
          vec2 sd = normalize(sunDir.xz + vec2(1e-4));
          float lit = clamp(0.35 + 1.1 * (fbm(uv + sd * 0.10) - n) + 0.35 * (1.0 - c), 0.0, 1.0);
          vec3 cc = mix(cloudShade, cloudColor, lit);
          cc += sunTint * pow(s, 12.0) * 0.35;       // 太阳附近的云被照亮
          float fade = smoothstep(0.012, 0.20, d.y);
          col = mix(col, cc, c * fade * 0.94);
        }
        if (d.y < 0.0) col = mix(horizonColor, horizonColor * 0.62, min(1.0, -d.y * 5.0));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    side: THREE.BackSide, depthWrite: false, fog: false
  });
  // 半径 6000：必须满足「穹顶半径 + 相机离原点最大距离 < 相机 far」，
  // 否则穹顶会被远裁剪面切出一个洞，露出 scene.background —— 表现为天上一块淡色多边形（曾在出生点后方必现）
  const sky = new THREE.Mesh(new THREE.SphereGeometry(6000, 32, 15), skyMat);
  sky.renderOrder = -10;   // 最先绘制，纯背景
  scene.add(sky);
  setupSky._sky = sky;
  setupSky._mat = skyMat;

  // 用天空穹顶生成环境贴图：所有 MeshStandard 材质自动获得蓝天漫反射/高光
  if (renderer) {
    setupSky._renderer = renderer;   // 供云层纹理强制预上传（避免开局首帧无纹理的纯色块）
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      envScene.add(sky);              // 借到临时场景渲染（Mesh 单父节点，自动从主场景移除）
      const rt = pmrem.fromScene(envScene);
      scene.environment = rt.texture;
      setupSky._rt = rt;
      pmrem.dispose();
    } catch (e) { /* 环境生成失败不影响游戏 */ }
  }
  scene.add(sky);   // 归还主场景
  return sunDir;
}

/* ---------------- 海面：动态波浪着色器（v3.46） ----------------
   · 法线由 5 层不同方向 / 频率 / 速度的正弦波解析求导叠加（不依赖贴图，零外部资源）
   · 菲涅尔混合「水体色」与「天空反射色」，太阳方向有高光闪烁
   · 远处自动压平法线（避免摩尔纹），雾由 three 的 fog 片段统一处理
   返回的材质需要每帧更新 uTime：把它 push 进 dynamic.waters（world/index.js 的 update 会写）。 */
export function makeOcean(opt) {
  const o = opt || {};
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        time: { value: 0 },
        sunDir: { value: (o.sunDir || new THREE.Vector3(0.4, 0.7, 0.4)).clone() },
        sunTint: { value: new THREE.Color(o.sunTint || 0xfff0c8) },
        deepColor: { value: new THREE.Color(o.deep || 0x0b3a5c) },
        shallowColor: { value: new THREE.Color(o.shallow || 0x1f6f8f) },
        skyHorizon: { value: new THREE.Color(o.horizon || 0xcfe8f8) },
        skyTop: { value: new THREE.Color(o.top || 0x1e63c8) },
        waveScale: { value: o.waveScale === undefined ? 1 : o.waveScale },
      },
    ]),
    vertexShader: `
      varying vec3 vWorld;
      #include <fog_pars_vertex>
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        vec4 mvPosition = viewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: `
      varying vec3 vWorld;
      uniform float time; uniform float waveScale;
      uniform vec3 sunDir; uniform vec3 sunTint;
      uniform vec3 deepColor; uniform vec3 shallowColor; uniform vec3 skyHorizon; uniform vec3 skyTop;
      #include <fog_pars_fragment>
      float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
      }
      // 涌浪：垂直于 dir 的正弦波纹，相位被低频噪声扰动 → 波峰是连续的线、间距被揉乱
      //（纯值噪声每个格子只鼓一个包，远处看是规则的麻点网格）。解析求导，噪声梯度用有限差分。
      // amp 扰动越大波峰越弯曲；patch = 成片系数（低频噪声）：海面有的地方起浪、有的地方平静，
      // 否则连续的波峰线在低角度看会被透视压成一排排等距的横条纹。
      vec2 crestGrad(vec2 p, vec2 dir, float k, float warpAmp, float warpFreq, float amp, float sp, float patchFreq) {
        vec2 n = vec2(-dir.y, dir.x);
        vec2 q = p * warpFreq;
        float w0 = vnoise(q);
        vec2 gw = vec2(vnoise(q + vec2(0.35, 0.0)) - w0, vnoise(q + vec2(0.0, 0.35)) - w0) / 0.35 * warpFreq * warpAmp;
        float ph = (dot(n, p) + w0 * warpAmp) * k + time * sp;
        float mask = patchFreq > 0.0 ? mix(0.15, 1.0, smoothstep(0.30, 0.72, vnoise(p * patchFreq + w0 * 0.7))) : 1.0;
        return (n + gw) * (cos(ph) * k * amp * mask);
      }
      void main() {
        vec3 V = normalize(cameraPosition - vWorld);
        float dist = length(cameraPosition - vWorld);
        vec2 p = vWorld.xz;
        // 每一层按"波长 / 像素足迹"淡出：大浪远处保留色调、抹掉斜率，细浪近处才出现 —— 避免远处闪烁与摩尔纹
        float fSwell = 1.0 - smoothstep(1400.0, 4200.0, dist);
        float fChop  = 1.0 - smoothstep(260.0, 1000.0, dist);
        float fRip   = 1.0 - smoothstep(70.0, 240.0, dist);
        float fFine  = 1.0 - smoothstep(16.0, 70.0, dist);
        vec2 g = vec2(0.0);
        // 涌浪（两组方向 / 波长互不通约）
        g += crestGrad(p, normalize(vec2(1.0, 0.35)), 0.50, 21.0, 0.011, 0.040, 0.80, 0.0045) * fSwell;
        g += crestGrad(p, normalize(vec2(-0.30, 1.0)), 0.37, 13.0, 0.016, 0.026, 1.05, 0.0038) * fSwell;
        // 风浪碎波
        g += crestGrad(p, normalize(vec2(-0.55, 1.0)), 1.55, 3.2, 0.060, 0.060, 1.7, 0.012) * fChop;
        g += crestGrad(p, normalize(vec2(0.90, 0.6)), 2.30, 1.6, 0.090, 0.040, 2.3, 0.015) * fChop;
        // 近处的涟漪（全部用强扰动的波纹，纯正弦波等间距 → 必然成条纹）
        g += crestGrad(p, normalize(vec2(0.8, -0.9)), 0.47, 4.5, 0.070, 0.070, 2.4, 0.03) * fRip;
        g += crestGrad(p, normalize(vec2(-1.0, -0.3)), 0.95, 1.3, 0.160, 0.045, 3.2, 0.05) * fRip;
        g += crestGrad(p, normalize(vec2(0.3, 1.0)), 1.90, 0.6, 0.300, 0.030, 4.2, 0.09) * fFine;
        g += crestGrad(p, normalize(vec2(-0.7, -0.8)), 3.10, 0.35, 0.500, 0.020, 5.1, 0.13) * fFine;
        g *= waveScale;
        // 掠射角衰减：视线越平，波面坡度在视觉上被拉得越长（远处成排的条纹 / 编织纹）。
        // 真实海面在低角度看接近镜面，所以坡度按视线高度角压低；远处顺势变平静。
        float grazing = smoothstep(0.04, 0.32, V.y);
        vec2 gSpec = g * 0.55;                      // 高光专用：保留碎波 → 太阳光路上有闪烁的亮斑
        g *= mix(0.20, 1.0, grazing);
        vec3 N = normalize(vec3(-g.x, 1.0, -g.y));
        vec3 Ns = normalize(vec3(-gSpec.x, 1.0, -gSpec.y));
        float ndv = max(dot(N, V), 0.0);
        float fres = 0.03 + 0.97 * pow(1.0 - ndv, 5.0);
        vec3 R = reflect(-V, N);
        R.y = abs(R.y);
        vec3 sky = mix(skyHorizon, skyTop, pow(clamp(R.y, 0.0, 1.0), 0.55));
        vec3 body = mix(shallowColor, deepColor, pow(ndv, 1.4));
        vec3 col = mix(body, sky, fres);
        vec3 Rs = reflect(-V, Ns); Rs.y = abs(Rs.y);
        float sd = max(dot(Rs, normalize(sunDir)), 0.0);
        col += sunTint * (pow(sd, 260.0) * 2.6 + pow(sd, 28.0) * 0.22);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
    fog: true,
  });
  return mat;
}


export function setupSun(sunDir, opt) {
  const sun = new THREE.DirectionalLight(opt.color, opt.intensity);
  sun.position.copy(sunDir).multiplyScalar(opt.dist);
  if (opt.shadows) {
    sun.castShadow = true;
    sun.shadow.mapSize.set(opt.mapSize, opt.mapSize);
    const c = sun.shadow.camera;
    c.left = -opt.half; c.right = opt.half; c.top = opt.half; c.bottom = -opt.half;
    c.near = opt.dist * 0.3; c.far = opt.dist * 3;
    sun.shadow.bias = -0.00035;
    sun.shadow.normalBias = 2.2;
  }
  return sun;
}

/* ---------------- 程序化贴图 ---------------- */
// canvas 贴图必须显式声明 sRGB（three r152+ 默认按线性处理，漏了会让颜色发白）
export function srgbTex(c, repeat) {
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

// 可平铺的值噪声（周期 = cells 个格子），用于地面 / 墙面贴图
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
function fbmTile(size, rnd, cells, oct) {
  const out = new Float32Array(size * size);
  let amp = 1, tot = 0, c = cells;
  for (let o = 0; o < oct; o++) {
    const n = tileNoise(size, c, rnd);
    for (let i = 0; i < out.length; i++) out[i] += n[i] * amp;
    tot += amp; amp *= 0.5; c *= 2;
    if (c > size) break;
  }
  for (let i = 0; i < out.length; i++) out[i] /= tot;
  return out;
}
/* 独立种子的确定性随机数：给**新增的装饰**用。
   ★ 地图的碰撞体位置依赖 createWorld 的 withSeed 序列（Math.random）。
   新加任何装饰都不许调用 Math.random()，否则会把后面的随机序列整体挪位，
   楼/掩体/树的位置全变（联机两端仍一致，但和旧版本不兼容、测试基线全废）。 */
export function prng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * 地面贴图（可平铺）：kind = 'concrete' | 'asphalt' | 'grass' | 'sand' | 'dirt' | 'rock' | 'deck'
 * 返回 { map, normalMap }。同一 kind+seed 只生成一次。
 * repeat = 每多少米重复一次（把贴图设成 RepeatWrapping，UV 由调用方给或用 worldUV）。
 */
const _groundCache = new Map();
export function makeGroundTexture(kind, seed) {
  const key = kind + ':' + (seed || 1);
  if (_groundCache.has(key)) return _groundCache.get(key);
  const size = 512;
  const rnd = prng(seed || 7);
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const hc = document.createElement('canvas'); hc.width = hc.height = size;   // 高度图（→ 法线）
  const hg = hc.getContext('2d');
  const P = {
    concrete: { base: [156, 155, 150], n1: 9, n2: 12, speck: 2600, joints: 4, bump: 1.5 },
    asphalt:  { base: [58, 60, 64], n1: 18, n2: 14, speck: 5200, joints: 0, bump: 2.2 },
    grass:    { base: [86, 118, 62], n1: 46, n2: 40, speck: 9000, joints: 0, bump: 2.6 },
    sand:     { base: [206, 188, 146], n1: 22, n2: 18, speck: 5000, joints: 0, bump: 1.4 },
    dirt:     { base: [122, 100, 74], n1: 34, n2: 30, speck: 5200, joints: 0, bump: 2.4 },
    rock:     { base: [118, 116, 110], n1: 52, n2: 40, speck: 3000, joints: 0, bump: 3.2 },
    deck:     { base: [138, 134, 126], n1: 22, n2: 18, speck: 2400, joints: 6, bump: 2.0 },
  }[kind] || { base: [140, 140, 140], n1: 20, n2: 16, speck: 2000, joints: 0, bump: 1.5 };
  const n1 = fbmTile(size, rnd, 4, 4), n2 = fbmTile(size, rnd, 16, 3);
  const img = g.createImageData(size, size), d = img.data;
  const himg = hg.createImageData(size, size), hd = himg.data;
  for (let i = 0; i < size * size; i++) {
    const v = (n1[i] - 0.5) * P.n1 * 2 + (n2[i] - 0.5) * P.n2;
    d[i * 4] = Math.max(0, Math.min(255, P.base[0] + v));
    d[i * 4 + 1] = Math.max(0, Math.min(255, P.base[1] + v));
    d[i * 4 + 2] = Math.max(0, Math.min(255, P.base[2] + v * 0.9));
    d[i * 4 + 3] = 255;
    const hv = Math.max(0, Math.min(255, 128 + (n1[i] - 0.5) * 60 + (n2[i] - 0.5) * 120));
    hd[i * 4] = hd[i * 4 + 1] = hd[i * 4 + 2] = hv; hd[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  hg.putImageData(himg, 0, 0);
  for (let i = 0; i < P.speck; i++) {            // 颗粒 / 草叶 / 砂粒
    const x = rnd() * size, y = rnd() * size, w = 1 + rnd() * 2.5, h = kind === 'grass' ? 2 + rnd() * 5 : 1 + rnd() * 2;
    const dark = rnd() < 0.5;
    g.fillStyle = dark ? `rgba(0,0,0,${0.05 + rnd() * 0.10})` : `rgba(255,255,255,${0.04 + rnd() * 0.08})`;
    g.fillRect(x, y, w, h);
    hg.fillStyle = dark ? 'rgba(0,0,0,0.35)' : 'rgba(255,255,255,0.35)';
    hg.fillRect(x, y, w, h);
  }
  if (P.joints) {                                 // 混凝土 / 甲板的伸缩缝
    g.strokeStyle = 'rgba(0,0,0,0.30)'; g.lineWidth = 2;
    hg.strokeStyle = 'rgba(0,0,0,0.9)'; hg.lineWidth = 3;
    const st = size / P.joints;
    for (let i = 0; i <= P.joints; i++) {
      for (const cx of [g, hg]) {
        cx.beginPath(); cx.moveTo(i * st, 0); cx.lineTo(i * st, size); cx.stroke();
        cx.beginPath(); cx.moveTo(0, i * st); cx.lineTo(size, i * st); cx.stroke();
      }
    }
  }
  if (kind === 'deck') {                           // 钢板防滑纹
    g.strokeStyle = 'rgba(255,255,255,0.06)'; g.lineWidth = 1;
    hg.strokeStyle = 'rgba(255,255,255,0.5)'; hg.lineWidth = 1;
    for (let y = 0; y < size; y += 8) {
      for (const cx of [g, hg]) { cx.beginPath(); cx.moveTo(0, y); cx.lineTo(size, y + 8); cx.stroke(); }
    }
  }
  const map = srgbTex(c, true);
  const normalMap = new THREE.CanvasTexture(heightToNormal(hc, P.bump));
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.anisotropy = 4;
  const out = { map, normalMap };
  _groundCache.set(key, out);
  return out;
}

/** 便捷：直接拿一块带贴图 + 法线的地面材质（repeat = 贴图每多少米铺一次） */export function groundMat(kind, repeat, opt) {
  const t = makeGroundTexture(kind, (opt && opt.seed) || 7);
  const o = Object.assign({ roughness: 0.95, metalness: 0.0, envMapIntensity: 0.7 }, opt || {});
  delete o.seed;
  const m = new THREE.MeshStandardMaterial(Object.assign({ map: t.map, normalMap: t.normalMap }, o));
  m.userData.repeat = repeat;
  return m;
}

/**
 * 把网格的 UV 改成「按世界尺寸平铺」（每 repeat 米一个周期）。
 * 用于 CircleGeometry / RingGeometry / 自定义地形这类 UV 不是米制的面。
 */
export function worldUV(geo, repeat, sx, sz, axis) {
  const P = geo.attributes.position, U = geo.attributes.uv;
  if (!U) return geo;
  const k = 1 / (repeat || 8);
  const xy = axis === 'xy';      // 平面几何（CircleGeometry/PlaneGeometry，未烘焙旋转）用 xy
  for (let i = 0; i < P.count; i++) {
    U.setXY(i, P.getX(i) * k * (sx || 1), (xy ? P.getY(i) : P.getZ(i)) * k * (sz || 1));
  }
  U.needsUpdate = true;
  return geo;
}

/**
 * 中性细节贴图（灰度、均值接近白）：乘在顶点色 / 纯色材质上，
 * 只增加颗粒与微起伏，不改变主色 —— 地形这种「颜色靠顶点色」的网格用它补细节。
 */
const _detailCache = new Map();
export function makeDetailTexture(seed, strength) {
  const key = (seed || 3) + ':' + (strength || 1);
  if (_detailCache.has(key)) return _detailCache.get(key);
  const size = 256, rnd = prng(seed || 3), st = strength || 1;
  const n1 = fbmTile(size, rnd, 6, 5);
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const hc = document.createElement('canvas'); hc.width = hc.height = size;
  const hg = hc.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  const himg = hg.createImageData(size, size), hd = himg.data;
  for (let i = 0; i < size * size; i++) {
    const v = Math.max(120, Math.min(255, 226 + (n1[i] - 0.5) * 150 * st));
    d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    const hv = Math.max(0, Math.min(255, 128 + (n1[i] - 0.5) * 220));
    hd[i * 4] = hd[i * 4 + 1] = hd[i * 4 + 2] = hv; hd[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  hg.putImageData(himg, 0, 0);
  for (let i = 0; i < 2600; i++) {
    const x = rnd() * size, y = rnd() * size, dark = rnd() < 0.55;
    g.fillStyle = dark ? `rgba(0,0,0,${0.06 + rnd() * 0.10})` : `rgba(255,255,255,${0.05 + rnd() * 0.08})`;
    g.fillRect(x, y, 1 + rnd() * 2, 1 + rnd() * 3);
    hg.fillStyle = dark ? 'rgba(0,0,0,0.5)' : 'rgba(255,255,255,0.5)';
    hg.fillRect(x, y, 1 + rnd() * 2, 1 + rnd() * 3);
  }
  const map = srgbTex(c, true);
  const normalMap = new THREE.CanvasTexture(heightToNormal(hc, 2.4 * st));
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  const out = { map, normalMap };
  _detailCache.set(key, out);
  return out;
}

export function makeCloudTexture() {
  // 多个错位软圆叠出"棉花"感；最后用 destination-in 径向遮罩保证四角全透明——
  // 旧版单渐变在半径 55% 处仍有 0.45 亮度，方形 Sprite 轮廓直接可见（游戏里像一片片方形色块）
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d');
  const puffs = [
    [128, 132, 104], [94, 122, 70], [166, 120, 74],
    [120, 96, 62], [156, 152, 58], [98, 158, 54], [162, 88, 48],
  ];
  for (const [x, y, r] of puffs) {
    const grd = g.createRadialGradient(x, y, r * 0.12, x, y, r);
    grd.addColorStop(0, 'rgba(255,255,255,0.9)');
    grd.addColorStop(0.5, 'rgba(255,255,255,0.42)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  }
  const mask = g.createRadialGradient(128, 128, 66, 128, 128, 127);
  mask.addColorStop(0, 'rgba(0,0,0,0)');
  mask.addColorStop(0.82, 'rgba(0,0,0,0.12)');
  mask.addColorStop(1, 'rgba(0,0,0,1)');
  g.globalCompositeOperation = 'destination-in';
  g.fillStyle = mask;
  g.fillRect(0, 0, 256, 256);
  g.globalCompositeOperation = 'source-over';
  return srgbTex(c, false);
}

// 现代都市楼体贴图：墙体主色 + 竖向结构柱 + 14 层窗格（层间横梁/玻璃反光/亮灯）+ 底层商铺门面
export function makeBuildingTexture(base, win, band) {
  /* ★ 兼容 v3.45 的随机消耗（138 次/调用）：城市图先建 5 个楼体材质再开始布局，原版这个函数内部
     会抽 134 次 + 贴图 uuid 4 次。v3.46 加了污渍 / 窗框随机点，次数变了会把整张城的布局挪位，
     所以内部一律用独立种子，最后显式补回 138。 */
  const rnd = prng(hashStr(base + win + band));
  const BURN_BUILDING_TEX = 138;
  /* 白天的窗玻璃映着天光，比原版的深色玻璃亮得多 —— 原版整面墙 55% 被深蓝窗格占满，
     贴图按 sRGB 正确解码后整栋楼就是黑的。这里把窗色朝浅天蓝提亮。 */
  const mixHex = (h0, h1, t) => {
    const a0 = parseInt(h0.slice(1), 16), a1 = parseInt(h1.slice(1), 16);
    const ch = (sh) => Math.round(((a0 >> sh) & 255) * (1 - t) + ((a1 >> sh) & 255) * t);
    return '#' + [16, 8, 0].map((sh) => ch(sh).toString(16).padStart(2, '0')).join('');
  };
  const winDay = mixHex(win, '#bcd4e6', 0.58);
  const c = document.createElement('canvas');
  c.width = 256; c.height = 512;
  const g = c.getContext('2d');
  g.fillStyle = base;                               // 墙体主色
  g.fillRect(0, 0, 256, 512);
  // 墙面竖向的明暗渐变（顶部略亮，底部略暗）+ 随机污渍
  const grd = g.createLinearGradient(0, 0, 0, 512);
  grd.addColorStop(0, 'rgba(255,255,255,0.10)');
  grd.addColorStop(0.6, 'rgba(0,0,0,0.0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.12)');
  g.fillStyle = grd; g.fillRect(0, 0, 256, 512);
  for (let i = 0; i < 40; i++) {
    const x = rnd() * 256, y = rnd() * 512, len = 20 + rnd() * 70;
    const st = g.createLinearGradient(0, y, 0, y + len);
    st.addColorStop(0, 'rgba(20,18,16,0.16)'); st.addColorStop(1, 'rgba(20,18,16,0)');
    g.fillStyle = st; g.fillRect(x, y, 2 + rnd() * 5, len);
  }
  g.fillStyle = 'rgba(255,255,255,0.07)';           // 竖向结构分缝
  for (let x = 0; x < 256; x += 64) g.fillRect(x, 0, 6, 512);
  for (let row = 0; row < 13; row++) {
    const y = 8 + row * 36;
    g.fillStyle = band;                             // 层间横梁
    g.fillRect(0, y + 25, 256, 9);
    g.fillStyle = 'rgba(0,0,0,0.25)';               // 横梁下沿的阴影线
    g.fillRect(0, y + 33, 256, 2);
    for (let col = 0; col < 10; col++) {
      const x = 8 + col * 25;
      g.fillStyle = rnd() < 0.06 ? '#ffd98a' : winDay;  // 白天：玻璃反着天光，只有极少数窗亮灯
      g.fillRect(x, y, 18, 22);
      g.fillStyle = 'rgba(255,255,255,0.12)';       // 玻璃斜向反光
      g.beginPath(); g.moveTo(x, y + 22); g.lineTo(x + 9, y); g.lineTo(x + 15, y); g.lineTo(x + 5, y + 22); g.closePath(); g.fill();
      g.fillStyle = 'rgba(0,0,0,0.35)';             // 窗框
      g.fillRect(x - 1, y + 22, 20, 2);
    }
  }
  g.fillStyle = 'rgba(18,20,24,0.9)';               // 底层沿街商铺门面
  g.fillRect(0, 512 - 44, 256, 44);
  g.fillStyle = '#5a6470';                          // 商铺卷帘门/橱窗
  for (let x = 6; x < 256; x += 42) g.fillRect(x, 512 - 38, 30, 32);
  const tex = unseeded(() => srgbTex(c, false));
  burn(BURN_BUILDING_TEX);
  tex.wrapS = THREE.RepeatWrapping;
  return tex;
}

// 沥青路面贴图：深灰底 + 颗粒 + 中央黄虚线 + 两侧白边线（axis: 'x' 横向虚线 / 'z' 纵向）
export function makeRoadTexture(axis) {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#33363b';
  g.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 160; i++) {
    g.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.08)';
    g.fillRect(Math.random() * 128, Math.random() * 128, 3, 3);
  }
  g.fillStyle = '#e8e8e0';                          // 两侧边线
  g.fillRect(2, 0, 4, 128); g.fillRect(122, 0, 4, 128);
  g.fillStyle = '#e6c94f';                          // 中央黄虚线（两段）
  if (axis === 'x') { g.fillRect(20, 62, 34, 5); g.fillRect(74, 62, 34, 5); }
  else { g.fillRect(62, 20, 5, 34); g.fillRect(62, 74, 5, 34); }
  return srgbTex(c, true);
}

/* ---------------- 植被 / 岩石（v3.46 升级） ----------------
   树冠改成「多团低模叶簇」而不是单球：既有了层次，又靠 flatShading 得到干净的面片感；
   城市里上千棵树用 InstancedMesh 合批（原来每棵 2 个 Mesh = 上千次 draw call）。 */

/* 位置哈希：同一个几何位置永远得到同一个位移量 —— 二十面体的重复顶点不会裂开 */
function posHash(x, y, z, seed) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 0.137) * 43758.5453;
  return s - Math.floor(s);
}

/** 岩石：位移过的二十面体（已按 r 缩放，y 方向压扁），返回非索引几何（自带平面法线） */
export function makeRockGeo(seed, r, detail) {
  const rnd = prng(seed || 11);
  const g = new THREE.IcosahedronGeometry(1, detail === undefined ? 1 : detail);
  const P = g.attributes.position;
  const sy = 0.55 + rnd() * 0.35;
  const s2 = seed || 11;
  for (let i = 0; i < P.count; i++) {
    const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
    const k = 0.74 + posHash(x, y, z, s2) * 0.52;
    P.setXYZ(i, x * k * r, Math.max(y * k * r * sy, -r * 0.35), z * k * r);
  }
  g.computeVertexNormals();
  return g;
}

/* 一棵树 = 树干（锥台 + 两根枝杈）+ 若干团叶簇；返回 { trunk, crown } 两个合并几何 */
function buildTreeVariant(rnd, tall) {
  const trunkParts = [];
  const th = tall ? 4.6 : 3.4;
  const t0 = new THREE.CylinderGeometry(0.16, 0.36, th, 7, 1);
  t0.translate(0, th / 2, 0);
  trunkParts.push(t0);
  for (let i = 0; i < 2; i++) {                 // 两根斜出的枝杈
    const a = rnd() * Math.PI * 2, len = 1.2 + rnd() * 0.8;
    const b = new THREE.CylinderGeometry(0.06, 0.13, len, 5, 1);
    b.translate(0, len / 2, 0);
    b.rotateZ(0.75 + rnd() * 0.3);
    b.rotateY(a);
    b.translate(0, th * (0.55 + rnd() * 0.25), 0);
    trunkParts.push(b);
  }
  const crownParts = [];
  const n = 5 + Math.floor(rnd() * 3);
  for (let i = 0; i < n; i++) {
    const r = 1.05 + rnd() * 0.85;
    const g = new THREE.IcosahedronGeometry(r, 1);
    const P = g.attributes.position;
    for (let k = 0; k < P.count; k++) {         // 叶簇表面起伏
      const x = P.getX(k), y = P.getY(k), z = P.getZ(k);
      const s = 0.82 + posHash(x, y, z, i + 3) * 0.36;
      P.setXYZ(k, x * s, y * s * 0.82, z * s);
    }
    const a = rnd() * Math.PI * 2, d = i === 0 ? 0 : 0.5 + rnd() * 1.25;
    g.translate(Math.cos(a) * d, th + 0.5 + rnd() * (tall ? 2.4 : 1.7), Math.sin(a) * d);
    crownParts.push(g);
  }
  const crown = mergeGeos(crownParts);
  crown.computeVertexNormals();
  return { trunk: mergeGeos(trunkParts), crown };
}

/**
 * 批量种树（InstancedMesh）。用法：
 *   const tb = makeTreeBatch(seed); tb.add(x, y, z, scale, rotY); ... tb.build(parent);
 * 不用 Math.random（不会打乱地图的确定性序列）。
 */
export function makeTreeBatch(seed) {
  const rnd = prng(seed || 20260101);
  const variants = [buildTreeVariant(rnd, false), buildTreeVariant(rnd, true), buildTreeVariant(rnd, false)];
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6a4e34, roughness: 0.95, metalness: 0 });
  const crownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, flatShading: true });
  const items = [[], [], []];
  const tint = [0x3f7a44, 0x356b3c, 0x4b8a4a, 0x44743c, 0x5a8f45];
  const col = new THREE.Color();
  return {
    count: 0,
    add(x, y, z, s, rot) {
      const v = Math.floor(rnd() * 3) % 3;
      items[v].push({ x, y, z, s: s || 1, rot: rot || 0, c: tint[Math.floor(rnd() * tint.length) % tint.length] });
      this.count++;
    },
    build(parent) {
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3();
      for (let v = 0; v < 3; v++) {
        const list = items[v];
        if (!list.length) continue;
        const tm = new THREE.InstancedMesh(variants[v].trunk, trunkMat, list.length);
        const cm = new THREE.InstancedMesh(variants[v].crown, crownMat, list.length);
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          e.set(0, it.rot, 0); q.setFromEuler(e); p.set(it.x, it.y, it.z); sc.setScalar(it.s);
          m4.compose(p, q, sc);
          tm.setMatrixAt(i, m4); cm.setMatrixAt(i, m4);
          cm.setColorAt(i, col.setHex(it.c));
        }
        tm.castShadow = cm.castShadow = true;
        tm.receiveShadow = cm.receiveShadow = true;
        tm.instanceMatrix.needsUpdate = cm.instanceMatrix.needsUpdate = true;
        if (cm.instanceColor) cm.instanceColor.needsUpdate = true;
        parent.add(tm); parent.add(cm);
      }
    },
  };
}

/* 单棵版（保留旧接口：需要单独摆放/旋转时用） */
export function makeTreeFactory(seed) {
  const rnd = prng(seed || 20260101);
  /* ★ 兼容 v3.45 的随机消耗：原版工厂在这里建 2 个几何体 + 2 个材质（共 16 次调用），之后每棵树
     Group + 2 个 Mesh（12 次）。城市图的布局循环里穿插着建树，所以次数必须一模一样：
     新版的树几何在 unseeded 里建（不吃种子序列），再显式补回原版的 16 次。 */
  const v = unseeded(() => buildTreeVariant(rnd, false));
  const trunkMat = unseeded(() => new THREE.MeshStandardMaterial({ color: 0x6a4e34, roughness: 0.95 }));
  const crownMat = unseeded(() => new THREE.MeshStandardMaterial({ color: 0x3f7a44, roughness: 0.92, flatShading: true }));
  burn(16);
  return (s) => {
    const t = new THREE.Group();
    t.add(new THREE.Mesh(v.trunk, trunkMat));
    const crown = new THREE.Mesh(v.crown, crownMat);
    crown.scale.setScalar(s || 1);
    t.add(crown);
    return t;
  };
}

/* ---- 棕榈（海岛用）：弯曲树干 + 一圈下垂的羽状叶 ---- */
function palmTrunkGeo(rnd) {
  const h = 7 + rnd() * 3, lean = 0.6 + rnd() * 1.2, dir = rnd() * Math.PI * 2;
  const curve = new THREE.QuadraticBezierCurve3(
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(Math.cos(dir) * lean * 0.2, h * 0.55, Math.sin(dir) * lean * 0.2),
    new THREE.Vector3(Math.cos(dir) * lean, h, Math.sin(dir) * lean)
  );
  const g = new THREE.TubeGeometry(curve, 8, 0.26, 6, false);
  // 根部粗、顶部细
  const P = g.attributes.position;
  const c = new THREE.Vector3();
  for (let i = 0; i < P.count; i++) {
    const t = Math.min(1, Math.max(0, P.getY(i) / h));
    curve.getPoint(t, c);
    const k = 1.55 - 0.75 * t;
    P.setXYZ(i, c.x + (P.getX(i) - c.x) * k, P.getY(i), c.z + (P.getZ(i) - c.z) * k);
  }
  g.computeVertexNormals();
  return { geo: g, top: curve.getPoint(1), h };
}
function palmFrondGeo(L, W, e0, droop) {
  const rows = 8, pos = [], idx = [], uv = [];
  for (let r = 0; r <= rows; r++) {
    const t = r / rows;
    const th = e0 - droop * t;
    const z = L * (Math.sin(e0) - Math.sin(th)) / droop;
    const y = L * (Math.cos(th) - Math.cos(e0)) / droop;
    const w = W * (0.35 + 0.65 * Math.sin(Math.PI * Math.min(1, t * 1.25 + 0.08))) * (1 - t * 0.55);
    for (const s of [-1, 0, 1]) {
      pos.push(s * w, y - Math.abs(s) * w * 0.45, z);   // 中脉下凹成 V 形
      uv.push(s * 0.5 + 0.5, t);
    }
  }
  for (let r = 0; r < rows; r++) {
    const a = r * 3, b = a + 3;
    idx.push(a, a + 1, b + 1, a, b + 1, b, a + 1, a + 2, b + 2, a + 1, b + 2, b + 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
function buildPalmVariant(rnd) {
  const tr = palmTrunkGeo(rnd);
  const parts = [];
  const n = 9 + Math.floor(rnd() * 3);
  for (let i = 0; i < n; i++) {
    const f = palmFrondGeo(3.4 + rnd() * 1.4, 0.5 + rnd() * 0.2, 0.35 + rnd() * 0.5, 1.25 + rnd() * 0.5);
    f.rotateY((i / n) * Math.PI * 2 + rnd() * 0.3);
    f.translate(tr.top.x, tr.top.y, tr.top.z);
    parts.push(f);
  }
  return { trunk: tr.geo, crown: mergeGeos(parts) };
}

/** 批量种棕榈（海岛沙滩）。接口与 makeTreeBatch 相同。 */
export function makePalmBatch(seed) {
  const rnd = prng(seed || 77);
  const variants = [buildPalmVariant(rnd), buildPalmVariant(rnd)];
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x7a6248, roughness: 0.95, metalness: 0 });
  const crownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
  const items = [[], []];
  const tint = [0x3f8a3c, 0x4c9642, 0x357a38];
  const col = new THREE.Color();
  return {
    count: 0,
    add(x, y, z, s, rot) {
      const v = Math.floor(rnd() * 2) % 2;
      items[v].push({ x, y, z, s: s || 1, rot: rot || 0, c: tint[Math.floor(rnd() * tint.length) % tint.length] });
      this.count++;
    },
    build(parent) {
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), sc = new THREE.Vector3();
      for (let v = 0; v < 2; v++) {
        const list = items[v];
        if (!list.length) continue;
        const tm = new THREE.InstancedMesh(variants[v].trunk, trunkMat, list.length);
        const cm = new THREE.InstancedMesh(variants[v].crown, crownMat, list.length);
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          e.set(0, it.rot, 0); q.setFromEuler(e); p.set(it.x, it.y, it.z); sc.setScalar(it.s);
          m4.compose(p, q, sc);
          tm.setMatrixAt(i, m4); cm.setMatrixAt(i, m4);
          cm.setColorAt(i, col.setHex(it.c));
        }
        tm.castShadow = cm.castShadow = true;
        tm.receiveShadow = cm.receiveShadow = true;
        if (cm.instanceColor) cm.instanceColor.needsUpdate = true;
        parent.add(tm); parent.add(cm);
      }
    },
  };
}
