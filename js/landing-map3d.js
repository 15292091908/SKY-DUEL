/* ==========================================================================
   落地页 02 战场 · 3D 地图沙盘（v3.61 新增）
   - 直接复用游戏内真实地图构建器（js/modes/<dir>/maps.js 注册 → world.createWorld）
   - 通用后处理展示方式（不改地图源码）：
       real    实景：原材质 + 原地图灯光 + 动态海面
       clay    白模：全部网格换成统一素模材质
       line    线稿：全部网格换成线框材质（密集实例化植被自动隐藏）
       section 剖面：全局水平裁剪面 + 半透明剖切面（滑杆调高度）
       layers  分层：按高度切 4 层，多趟渲染 + 纵向偏移（滑杆调层间距）
   - 鼠标拖拽旋转、滚轮/双指缩放；进入视口才渲染，切走暂停
   ========================================================================== */

import * as THREE from 'three';
import { createWorld } from './world/index.js?v=1615';

const MAP_IDS = ['island', 'city', 'base', 'oilrig', 'farm'];
const LAYER_N = 4;

let mapsReady = null;
function ensureMaps() {
  if (!mapsReady) {
    mapsReady = Promise.all([
      import('./modes/air/maps.js?v=1615'),      // island / city（同时登记 base）
      import('./modes/heli2/maps.js?v=1615'),    // oilrig
      import('./modes/tank/maps.js?v=1615'),     // farm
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
  renderer.localClippingEnabled = true;   // 剖面 / 分层用全局裁剪面

  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(34, 1, 2, 60000);
  const pivot = new THREE.Group();
  scene.add(pivot);

  /* 白模专用棚灯（白模模式下隐藏地图自带灯光，避免半球光把明暗冲平） */
  const studio = new THREE.Group();
  studio.visible = false;
  studio.add(new THREE.HemisphereLight(0xffffff, 0x8798b3, 0.55));
  {
    const k1 = new THREE.DirectionalLight(0xffffff, 2.3); k1.position.set(-0.55, 1.15, 0.65); studio.add(k1);
    const k2 = new THREE.DirectionalLight(0xbcd2f2, 0.9); k2.position.set(0.85, 0.45, -0.7); studio.add(k2);
  }
  scene.add(studio);

  /* 通用材质 */
  const clayMat = new THREE.MeshStandardMaterial({ color: 0xf7f9fc, roughness: 0.9, metalness: 0.0 });
  const lineMat = new THREE.MeshBasicMaterial({ color: 0x17325f, wireframe: true, transparent: true, opacity: 0.27 });
  const sectionMat = new THREE.MeshBasicMaterial({ color: 0x2e84e6, transparent: true, opacity: 0.045, side: THREE.DoubleSide, depthWrite: false });
  const sectionMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sectionMat);
  sectionMesh.rotation.x = -Math.PI / 2;
  sectionMesh.visible = false;
  sectionMesh.renderOrder = 3;
  scene.add(sectionMesh);

  /* 全局裁剪面（剖面 1 个 / 分层 2 个） */
  const clipCut = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  const clipLo = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const clipHi = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);

  const st = {
    mapId: null, world: null, root: null, meshes: [], oceans: [], lights: [],
    view: 'real', cut: 0.42, gap: 0.5,
    yaw: 0.72, pitch: 0.58, dist: 1000, fit: 1000, yawV: 0,
    drag: false, auto: true, lastX: 0, lastY: 0,
    radius: 1000, yMin: -8, maxY: 60, clipCount: 0,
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
  const applyView = () => {
    restoreMeshes();
    if (!st.root) return;
    /* 全局裁剪面数量变化时材质必须重新编译（three 的 clippingPlanes 数量是着色器宏） */
    const clipCount = st.view === 'section' ? 1 : st.view === 'layers' ? 2 : 0;
    if (clipCount !== st.clipCount) {
      st.clipCount = clipCount;
      for (const it of st.meshes) {
        const ms = Array.isArray(it.mat) ? it.mat : [it.mat];
        for (const m of ms) if (m) m.needsUpdate = true;
      }
    }
    if (st.view === 'clay' || st.view === 'line') {
      const mat = st.view === 'clay' ? clayMat : lineMat;
      for (const it of st.meshes) {
        const m = it.mesh;
        if (!it.vis) continue;
        if (m.isInstancedMesh && m.count > 80) { m.visible = false; continue; }   // 麦田/树海等密集实例
        m.material = mat;
      }
      setOcean(false);
    } else if (st.view === 'section' || st.view === 'layers') {
      setOcean(false);
      if (st.view === 'layers') {
        for (const it of st.meshes) {
          if (it.vis && it.mesh.isInstancedMesh && it.mesh.count > 120) it.mesh.visible = false;
        }
      }
    }
    sectionMesh.visible = st.view === 'section';
    const clay = st.view === 'clay';
    for (const l of st.lights) l.visible = !clay;
    studio.visible = clay;
    if (st.world) {
      const map = st.world.map || {};
      const bg = st.view === 'real' ? (map.background || 0x87b5d9)
        : st.view === 'line' ? 0xf7fafe
          : st.view === 'clay' ? 0xd7e2f0
            : st.view === 'layers' ? 0xeef4fb
              : 0xedf3fb;
      scene.background = new THREE.Color(bg);
    }
  };

  /* ---------- 地图装载 ---------- */
  const clearWorld = () => {
    if (!st.root) return;
    pivot.remove(st.root);
    disposeObject(st.root);
    st.root = null; st.world = null; st.meshes = []; st.oceans = []; st.lights = [];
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
      /* 先构建到临时场景再摘出 root：createWorld 会顺手建天空穹顶/环境，沙盘不需要 */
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
      st.yMin = -8;
      st.maxY = Math.max(w.maxTop || 40, 24);
      const fov = cam.fov * Math.PI / 180;
      st.fit = st.radius / Math.sin(fov / 2) * 1.0;
      st.dist = st.fit;
      st.yaw = 0.72; st.pitch = 0.60; st.yawV = 0;
      st.cut = 0.34; st.gap = 0.55;
      st.dirty = true;
      sectionMesh.scale.set(st.radius * 2.9, st.radius * 2.9, 1);
      scene.fog = new THREE.Fog(scene.background, st.radius * 4.5, st.radius * 12);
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
  const layerGapY = () => st.gap * Math.max(st.maxY * 3.6, 60);
  const applyCam = () => {
    const stack = st.view === 'layers';
    const lookY = stack ? (st.yMin + st.maxY) * 0.5 : st.maxY * 0.08;
    let dist = st.dist;
    if (stack) {
      /* 分层爆炸视图：按层间距算总高度，保证整摞切片完整入画；滚轮缩放按比例作用在所需距离上 */
      const stackH = (st.maxY - st.yMin) + (LAYER_N - 1) * layerGapY();
      const fov = cam.fov * Math.PI / 180;
      const need = (stackH * 0.5) / Math.tan(fov / 2) * 1.32;
      const ratio = Math.max(0.45, Math.min(1.9, st.dist / st.fit));
      dist = Math.max(st.dist, need * ratio);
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
      renderer.setClearColor(st.view === 'line' ? 0xf7fafe : 0xedf3fb, 1);
      renderer.clippingPlanes = [];
      renderer.clear();
      renderer.render(scene, cam);
      return;
    }
    if (st.world && typeof st.world.update === 'function') st.world.update(0.016, st.t);
    if (st.view === 'layers') {
      const span = st.maxY - st.yMin;
      const step = span / LAYER_N;
      const gapY = layerGapY();
      const bg = scene.background || new THREE.Color(0xeef4fb);
      /* 多趟渲染：scene.background 若保留，每趟 render() 都会重新清屏把上一趟擦掉 → 暂时置空 */
      scene.background = null;
      renderer.setClearColor(bg, 1);
      renderer.autoClear = false;
      renderer.clear(true, true, true);
      renderer.clippingPlanes = [clipLo, clipHi];
      for (let i = 0; i < LAYER_N; i++) {
        const y0 = st.yMin + step * i;
        const y1 = y0 + step;
        const off = (i - (LAYER_N - 1) / 2) * gapY;
        /* 裁剪面在世界空间：根节点上移 off 后，裁剪区间也必须跟着上移，否则整层被裁空 */
        clipLo.constant = -(y0 + off);
        clipHi.constant = y1 + off;
        st.root.position.y = off;
        renderer.render(scene, cam);
      }
      st.root.position.y = 0;
      renderer.autoClear = true;
      renderer.clippingPlanes = [];
      scene.background = bg;
    } else if (st.view === 'section') {
      const cutY = st.yMin + (st.maxY - st.yMin) * st.cut;
      clipCut.constant = cutY;
      renderer.clippingPlanes = [clipCut];
      sectionMesh.position.y = cutY - Math.max(0.05, st.maxY * 0.003);
      renderer.render(scene, cam);
      renderer.clippingPlanes = [];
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
    /* 剖面 / 分层开销大（分层每帧 4 趟渲染）：静止时不重绘，交互/参数变化才标脏重画 */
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

  return {
    setMap,
    setView(v) {
      if (!['real', 'clay', 'line', 'section', 'layers'].includes(v)) return;
      if (st.view === v) return;
      const wasLayers = st.view === 'layers', nowLayers = v === 'layers';
      st.view = v;
      st.dirty = true;
      if (wasLayers !== nowLayers) st.dist = st.fit;
      applyView();
      applyCam();
      o.onView && o.onView(st.view, st);
    },
    setCut(frac) {
      st.cut = Math.max(0, Math.min(1, Number(frac) || 0));
      st.dirty = true;
      o.onView && o.onView(st.view, st);
    },
    setGap(frac) {
      st.gap = Math.max(0, Math.min(1, Number(frac) || 0));
      st.dirty = true;
      o.onView && o.onView(st.view, st);
    },
    setActive(v) {
      st.active = !!v;
      st.dirty = true;
      if (st.active) start(); else stop();
    },
    state: st,
    renderer, scene, cam, clipCut,   // 调试/自检用
    destroy() {
      st.alive = false;
      stop();
      ro.disconnect();
      clearWorld();
      disposeObject(scene);
      renderer.dispose();
      canvas.remove();
    }
  };
}
