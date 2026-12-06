// js/core.js — 3D 与音频基础设施（v3.4 从 main.js 抽出）
// 版本标签 / 设备检测 / WebGL 渲染器 / 场景 / 相机 / 特效 / 音频（全局单例）
import * as THREE from 'three';
import { Effects } from './effects.js?v=1595';
import { AudioEngine } from './audio.js?v=1595';
import { GAME_VERSION } from './config.js?v=1595';
import { PostFX } from './post.js?v=1595';

/* ================= 版本号（部署识别；每次发版递增） ================= */
// 注意：不能在此处使用 $（它在文件下部用 const 声明，TDZ 会抛 ReferenceError 导致整个模块崩溃）
const _verTag = document.getElementById('verTag');
if (_verTag) _verTag.textContent = GAME_VERSION;
const _verTagPause = document.getElementById('verTagPause');
if (_verTagPause) _verTagPause.textContent = GAME_VERSION;

/* ================= 设备检测 ================= */
/* v3.32.7：安卓版已下线，网页是唯一版本 —— 不再区分"安卓 App / 手机浏览器"。
   这里只保留 isTouch 一个用途：**弱设备自动降画质**（关阴影、限制像素比），
   手机/平板外接鼠标键盘照样能玩（操作全键鼠，见 play 页与落地页说明）。 */
export const isTouch = (window.matchMedia && window.matchMedia('(pointer:coarse)').matches) ||
  (('ontouchstart' in window) && navigator.maxTouchPoints > 0 && !window.matchMedia('(pointer:fine)').matches);

/* ================= 基础场景 ================= */
export const canvas = document.getElementById('c');
export const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
// 画质档位：桌面全开（软阴影 + 高像素比 + 环境反射），触屏自动降级保帧率
export const GFX = {
  shadows: !isTouch,
  shadowSize: 2048,
  pixelCap: isTouch ? 1.25 : 2,
  /* 后期处理（泛光 + 暗角 + 统一色调映射）。触屏默认关；?post=0 可强制关闭（排查画面问题用） */
  post: !isTouch && !/[?&]post=0/.test(location.search)
};
renderer.setPixelRatio(Math.min(window.devicePixelRatio, GFX.pixelCap));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;   // 电影级色调映射（高光滚降，画面更真实）
renderer.toneMappingExposure = 0.88;
renderer.shadowMap.enabled = GFX.shadows;             // PCFSoft 软阴影
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
if (renderer.outputColorSpace !== undefined) renderer.outputColorSpace = THREE.SRGBColorSpace;

export const scene = new THREE.Scene();
export const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 12000);   // far 必须 > 穹顶半径 + 相机离原点最大距离，否则天空被裁洞
/* 后期处理（v3.46）：唯一渲染入口在 loop.js —— 走 post.render(scene, camera)。
   不支持半浮点 RT 的设备会自动退化成直出，不需要额外判断。 */
export const post = new PostFX(renderer, { enabled: GFX.post, samples: isTouch ? 0 : 4 });
export const effects = new Effects(scene, camera);   // 抛壳的距离剔除要用相机位置（v3.45）
export const audio = new AudioEngine();

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});
