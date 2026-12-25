/* ==========================================================================
   载具 3D 预览（落地页「玩法详情」用）
   - 直接复用 js/ 里的真实建模：buildPlane / buildHeli / buildAAGun / buildTank
   - 支持拖拽旋转、滚轮/双指缩放、松手自动缓慢回转
   - 按需创建（打开浮层才初始化 three 场景），关闭即停 rAF
   ========================================================================== */

import * as THREE from 'three';
import { buildPlane } from './plane.js?v=1618';
import { buildHeli, buildBomb } from './heli.js?v=1618';
import { buildAAGun } from './aagun.js?v=1618';
import { buildTank } from './tank.js?v=1618';

/* 两个直升机模式共用 MH-6 机体，但挂载不同：
   · 直升机突袭 / 轰炸型 = 外挂长凳 + 左右挂架各一枚航空炸弹（与 makeHeli 默认挂弹同位置）
   · 直升机对决 / 霰弹型 = 机身两侧双管霰弹吊舱，无长凳无挂弹（与 heli2 的 buildAir 同参数） */
function buildHeliBomb(color) {
  const h = buildHeli(color);
  const l = buildBomb(); l.position.set(-1.18, -0.56, 0.45);
  const r = buildBomb(); r.position.set(1.18, -0.56, 0.45);
  h.mesh.add(l, r);
  h.bombRack = { left: l, right: r };
  return h;
}
const BUILDERS = {
  air: () => buildPlane(0x4a7fd4),
  heli: () => buildHeliBomb(0x4a7fd4),
  heli2: () => buildHeli(0xe08a3c, { shotgun: true, benches: false }),
  aavs: () => buildAAGun(0x4a7fd4),
  tank: () => buildTank(0x4a7fd4)
};

let stage = null;

function createStage(host) {
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;cursor:grab;touch-action:none';
  host.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();

  /* 环境：一张程序化渐变贴图当 IBL，金属漆才有反射 */
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const envGeo = new THREE.BoxGeometry(1, 1, 1);
  const envMat = new THREE.MeshBasicMaterial({ side: THREE.BackSide, color: 0xdfe9f7 });
  envScene.add(new THREE.Mesh(envGeo, envMat));
  const skyLight = new THREE.Mesh(
    new THREE.PlaneGeometry(3, 3),
    new THREE.MeshBasicMaterial({ color: 0xffffff })
  );
  skyLight.position.set(0.6, 1.4, 0.4);
  skyLight.rotation.x = -Math.PI / 2;
  envScene.add(skyLight);
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;

  scene.add(new THREE.HemisphereLight(0xffffff, 0xb9cbe4, 1.5));
  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(4, 6, 5);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x9cc4ff, 1.4);
  rim.position.set(-5, 2, -4);
  scene.add(rim);

  const cam = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
  const pivot = new THREE.Group();
  scene.add(pivot);

  /* 地面阴影盘 */
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(1, 48),
    new THREE.MeshBasicMaterial({ color: 0x0b1b3f, transparent: true, opacity: 0.13 })
  );
  shadow.rotation.x = -Math.PI / 2;
  scene.add(shadow);

  const state = {
    yaw: -0.5, pitch: 0.18, dist: 10,
    yawV: 0.0, drag: false, lastX: 0, lastY: 0,
    auto: true, model: null, raf: 0, alive: true, fit: 10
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

  /* 轨道相机：yaw 可无限环绕，pitch 限制在 -8° ~ +72°，永远能看见整机 */
  const apply = () => {
    const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
    const sy = Math.sin(state.yaw), cy = Math.cos(state.yaw);
    cam.position.set(
      state.dist * cp * sy,
      state.dist * sp,
      state.dist * cp * cy
    );
    cam.up.set(0, 1, 0);
    cam.lookAt(0, 0, 0);
  };

  /* 交互：拖拽 / 滚轮 / 双指 */
  const onDown = (e) => {
    state.drag = true;
    state.auto = false;
    state.lastX = e.clientX;
    state.lastY = e.clientY;
    canvas.style.cursor = 'grabbing';
    canvas.setPointerCapture?.(e.pointerId);
  };
  const PITCH_MIN = -0.14;   // 略低于水平，能看到机腹
  const PITCH_MAX = 1.25;    // 接近俯视
  const onMove = (e) => {
    if (!state.drag) return;
    const dx = e.clientX - state.lastX;
    const dy = e.clientY - state.lastY;
    state.lastX = e.clientX;
    state.lastY = e.clientY;
    state.yaw -= dx * 0.0075;
    state.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, state.pitch + dy * 0.006));
    state.yawV = -dx * 0.0008;
  };
  const onUp = () => {
    state.drag = false;
    canvas.style.cursor = 'grab';
    setTimeout(() => { if (!state.drag) state.auto = true; }, 1600);
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onUp);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    state.dist = Math.max(state.fit * 0.80, Math.min(state.fit * 1.9, state.dist + e.deltaY * 0.006));
  }, { passive: false });

  /* 双指缩放 */
  let pinch = 0;
  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2) return;
    const d = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    if (pinch) {
      state.dist = Math.max(state.fit * 0.80, Math.min(state.fit * 1.9, state.dist - (d - pinch) * 0.03));
    }
    pinch = d;
    e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('touchend', () => { pinch = 0; });

  const loop = () => {
    if (!state.alive) return;
    state.raf = requestAnimationFrame(loop);
    if (state.auto && !state.drag) state.yaw += 0.0035;
    state.yaw += state.yawV;
    state.yawV *= 0.94;
    apply();
    renderer.render(scene, cam);
  };

  resize();
  apply();
  loop();

  return {
    scene, pivot, cam, state, renderer,
    mount(key) {
      if (state.model) {
        pivot.remove(state.model);
        disposeTree(state.model);
        state.model = null;
      }
      const built = BUILDERS[key] ? BUILDERS[key]() : BUILDERS.air();
      const g = built.group || built.mesh || built;
      const root = new THREE.Group();
      root.add(g);
      pivot.add(root);
      state.model = root;

      /* 居中 + 自动取景：按包围盒把模型塞进画面 */
      root.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(root);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      g.position.sub(center);
      const radius = Math.max(size.length() * 0.5, 0.5);
      const fov = cam.fov * Math.PI / 180;
      const fit = radius / Math.sin(fov / 2) * 0.82;
      state.fit = fit;
      state.dist = fit;
      /* 两架 MH-6 的差别在机身两侧挂载（航弹 / 霰弹吊舱），默认视角给侧 3/4 略低机位，
         一眼能看见挂载，而不是正前方被机头挡住 */
      const side = key === 'heli' || key === 'heli2';
      state.pitch = side ? 0.13 : 0.30;
      state.yaw = side ? 0.95 : -0.75;

      shadow.position.y = -size.y * 0.56;
      shadow.scale.setScalar(radius * 0.95);
      resize();
      apply();
      return { radius, size };
    },
    destroy() {
      state.alive = false;
      cancelAnimationFrame(state.raf);
      ro.disconnect();
      disposeTree(scene);
      renderer.dispose();
      canvas.remove();
    }
  };
}

function disposeTree(obj) {
  obj.traverse((o) => {
    if (o.geometry) o.geometry.dispose?.();
    const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
    mats.forEach((m) => {
      if (!m) return;
      Object.values(m).forEach((v) => { if (v && v.isTexture) v.dispose?.(); });
      m.dispose?.();
    });
  });
}

/* 对外接口：把 3D 画布挂进某个宿主元素 */
export function mountViewer(host, key) {
  if (!stage) stage = createStage(host);
  return stage.mount(key);
}
export function currentStage() { return stage; }
