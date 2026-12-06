// js/post.js — 后期处理管线（v3.46）
//
// 画面链路：场景 → HDR 半浮点渲染目标（MSAA）→ 高光提取 → 双重滤波模糊金字塔 → 合成
// 合成阶段做：泛光叠加 + 暗角 + 饱和度/对比度微调 + 统一色调映射（ACES）+ sRGB + 抖动。
//
// ★ 为什么统一在合成阶段做色调映射：
//   three r160 在「渲染到渲染目标」时不会应用 toneMapping / outputColorSpace，
//   所以场景进 RT 时是线性 HDR，合成 pass 再走和直出完全相同的 tonemapping 片段 ——
//   开/关后期两种模式的整体观感一致，只是多了泛光与暗角。
//
// 关掉后期（GFX.post=false，或设备不支持半浮点 RT）时 render() 直接走 renderer.render，
// 行为与 v3.45 完全一致。
import * as THREE from 'three';

const VERT = `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

// 降采样：4 邻角 + 中心（双重滤波）。uPre=1 时顺带做软阈值高光提取。
const DOWN = `
varying vec2 vUv;
uniform sampler2D tMap; uniform vec2 uTexel; uniform float uPre; uniform float uThreshold;
void main() {
  vec3 s = texture2D(tMap, vUv).rgb * 4.0;
  s += texture2D(tMap, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  s += texture2D(tMap, vUv + uTexel * vec2( 1.0, -1.0)).rgb;
  s += texture2D(tMap, vUv + uTexel * vec2(-1.0,  1.0)).rgb;
  s += texture2D(tMap, vUv + uTexel * vec2( 1.0,  1.0)).rgb;
  s *= 0.125;
  if (uPre > 0.5) {
    float l = max(s.r, max(s.g, s.b));
    float knee = uThreshold * 0.5;
    float soft = clamp(l - uThreshold + knee, 0.0, 2.0 * knee);
    soft = soft * soft / (4.0 * knee + 1e-4);
    s *= max(soft, l - uThreshold) / max(l, 1e-4);
    s = min(s, vec3(16.0));            // 太阳盘这种超亮像素别把泛光炸成一整片白
  }
  gl_FragColor = vec4(s, 1.0);
}`;

// 升采样：8 抽头帐篷滤波，再与同级的降采样结果相加（逐级把大光晕叠回来）
const UP = `
varying vec2 vUv;
uniform sampler2D tMap; uniform sampler2D tAdd; uniform vec2 uTexel;
void main() {
  vec3 s = texture2D(tMap, vUv + uTexel * vec2(-1.0, 0.0)).rgb
         + texture2D(tMap, vUv + uTexel * vec2( 1.0, 0.0)).rgb
         + texture2D(tMap, vUv + uTexel * vec2(0.0, -1.0)).rgb
         + texture2D(tMap, vUv + uTexel * vec2(0.0,  1.0)).rgb;
  s += (texture2D(tMap, vUv + uTexel * vec2(-1.0, -1.0)).rgb
      + texture2D(tMap, vUv + uTexel * vec2( 1.0, -1.0)).rgb
      + texture2D(tMap, vUv + uTexel * vec2(-1.0,  1.0)).rgb
      + texture2D(tMap, vUv + uTexel * vec2( 1.0,  1.0)).rgb) * 0.5;
  s /= 6.0;
  gl_FragColor = vec4(s + texture2D(tAdd, vUv).rgb, 1.0);
}`;

// 合成：场景 + 泛光 → 暗角 → 色调映射 → 色彩微调 → sRGB → 抖动
const FINAL = `
varying vec2 vUv;
uniform sampler2D tScene; uniform sampler2D tBloom;
uniform float uBloom; uniform float uVignette; uniform float uSat; uniform float uContrast;
void main() {
  vec3 c = texture2D(tScene, vUv).rgb + texture2D(tBloom, vUv).rgb * uBloom;
  vec2 q = (vUv - 0.5) * vec2(1.0, 0.92);
  c *= mix(1.0 - uVignette, 1.0, smoothstep(0.86, 0.28, length(q)));
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  float l = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  gl_FragColor.rgb = mix(vec3(l), gl_FragColor.rgb, uSat);
  gl_FragColor.rgb = (gl_FragColor.rgb - 0.5) * uContrast + 0.5;
  // 抖动：消除天空大面积渐变在 8bit 下的色带
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  gl_FragColor.rgb += (n - 0.5) / 255.0;
}`;

const LEVELS = 5;

export class PostFX {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {object} opt { enabled, samples, bloom, vignette, saturation, contrast, threshold }
   */
  constructor(renderer, opt) {
    const o = opt || {};
    this.renderer = renderer;
    this.samples = o.samples === undefined ? 4 : o.samples;
    this.enabled = !!o.enabled && this._supported();
    this.bloom = o.bloom === undefined ? 0.55 : o.bloom;
    this.threshold = o.threshold === undefined ? 1.05 : o.threshold;
    this.vignette = o.vignette === undefined ? 0.26 : o.vignette;
    this.saturation = o.saturation === undefined ? 1.08 : o.saturation;
    this.contrast = o.contrast === undefined ? 1.04 : o.contrast;

    this._quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), null);
    this._quad.frustumCulled = false;
    this._qScene = new THREE.Scene();
    this._qScene.add(this._quad);
    this._qCam = new THREE.Camera();

    const mk = (frag, uniforms) => new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: frag, uniforms,
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    this._mDown = mk(DOWN, {
      tMap: { value: null }, uTexel: { value: new THREE.Vector2() },
      uPre: { value: 0 }, uThreshold: { value: this.threshold },
    });
    this._mUp = mk(UP, {
      tMap: { value: null }, tAdd: { value: null }, uTexel: { value: new THREE.Vector2() },
    });
    // 合成 pass 要走 toneMapping（toneMapped: true + 渲染到屏幕）
    this._mFinal = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FINAL,
      uniforms: {
        tScene: { value: null }, tBloom: { value: null },
        uBloom: { value: this.bloom }, uVignette: { value: this.vignette },
        uSat: { value: this.saturation }, uContrast: { value: this.contrast },
      },
      depthTest: false, depthWrite: false,
    });

    this._rtScene = null;
    this._down = [];
    this._up = [];
    this._w = 0; this._h = 0;
  }

  /* 半浮点渲染目标（WebGL2 + EXT_color_buffer_float/half_float）不可用时整体退化为直出 */
  _supported() {
    const r = this.renderer;
    if (!r.capabilities || !r.capabilities.isWebGL2) return false;
    const gl = r.getContext();
    return !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
  }

  _alloc(w, h) {
    if (w === this._w && h === this._h && this._rtScene) return;
    this._dispose();
    this._w = w; this._h = h;
    const half = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
    this._rtScene = new THREE.WebGLRenderTarget(w, h, Object.assign({}, half, {
      depthBuffer: true, samples: this.samples,
    }));
    let cw = w, ch = h;
    for (let i = 0; i < LEVELS; i++) {
      cw = Math.max(2, Math.round(cw / 2)); ch = Math.max(2, Math.round(ch / 2));
      this._down.push(new THREE.WebGLRenderTarget(cw, ch, half));
      if (i < LEVELS - 1) this._up.push(new THREE.WebGLRenderTarget(cw, ch, half));
    }
  }

  _dispose() {
    if (this._rtScene) this._rtScene.dispose();
    for (const t of this._down) t.dispose();
    for (const t of this._up) t.dispose();
    this._rtScene = null; this._down = []; this._up = [];
  }

  _pass(mat, target) {
    this._quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this._qScene, this._qCam);
  }

  render(scene, camera) {
    if (!this.enabled) { this.renderer.render(scene, camera); return; }
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    this._alloc(size.x, size.y);

    // 1) 场景 → HDR 目标（这一遍没有 toneMapping，输出线性 HDR）
    r.setRenderTarget(this._rtScene);
    r.render(scene, camera);

    // 2) 降采样金字塔（第一级带高光提取）
    let src = this._rtScene;
    for (let i = 0; i < LEVELS; i++) {
      const dst = this._down[i];
      this._mDown.uniforms.tMap.value = src.texture;
      this._mDown.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
      this._mDown.uniforms.uPre.value = i === 0 ? 1 : 0;
      this._mDown.uniforms.uThreshold.value = this.threshold;
      this._pass(this._mDown, dst);
      src = dst;
    }

    // 3) 逐级升采样并叠加
    let cur = this._down[LEVELS - 1];
    for (let i = LEVELS - 2; i >= 0; i--) {
      const dst = this._up[i];
      this._mUp.uniforms.tMap.value = cur.texture;
      this._mUp.uniforms.tAdd.value = this._down[i].texture;
      this._mUp.uniforms.uTexel.value.set(1 / cur.width, 1 / cur.height);
      this._pass(this._mUp, dst);
      cur = dst;
    }

    // 4) 合成到屏幕（toneMapping + sRGB 在这里统一做）
    this._mFinal.uniforms.tScene.value = this._rtScene.texture;
    this._mFinal.uniforms.tBloom.value = cur.texture;
    this._mFinal.uniforms.uBloom.value = this.bloom;
    this._mFinal.uniforms.uVignette.value = this.vignette;
    this._mFinal.uniforms.uSat.value = this.saturation;
    this._mFinal.uniforms.uContrast.value = this.contrast;
    this._pass(this._mFinal, null);
  }

  dispose() { this._dispose(); }
}
