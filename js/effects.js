import * as THREE from 'three';
import { SPEED_OF_SOUND, SHOCK_MAX_DIST } from './config.js?v=1616';

/* 镜头震屏参数：shakeAmp = 1 时最大偏角（度）。
   v3.63：用户反馈「开枪和爆炸的视角抖动太小了，感受不到」—— 0.9° 上限太保守（≈11px），
   调到 2.6°（≈32px）；同时把开火 / 爆炸的注入幅度同步加大（见 combat.js / tank / explosion）。 */
const SHAKE_DEG = 2.6;
const _shE = new THREE.Euler(0, 0, 0, 'YXZ');
const _shQ = new THREE.Quaternion();

/* ================= 水花几何（v3.57，全实例共用一份） ================= */
const _splashRingGeo = new THREE.RingGeometry(0.62, 1.0, 28);
_splashRingGeo.rotateX(-Math.PI / 2);
const _splashSpoutGeo = new THREE.CylinderGeometry(0.55, 0.16, 1.0, 12, 1, true);

/* ================= 抛壳（v3.45）=================
   所有载具的机枪/炮弹打完都会抛一枚弹壳出去：
     · mg        飞机 / 防空车 / 直升机共用的机枪弹壳（黄铜）
     · he        飞机高爆子弹的弹壳 —— 同一颗，只是偏红（玩家一眼分得出打的是哪种弹）
     · tank_ap   坦克穿甲弹的大弹壳（亮黄铜）
     · tank_heat 坦克燃烧弹的大弹壳（铜红）
     · drum      直升机对决的霰弹弹巢 —— 6 发打空后整个抛下来（霰弹本身不抛单壳）
   物理只做三件事：初速（侧向 + 向上 + 载具速度的 55%）、重力、落地即停。
   v3.58：落地后保留 1 秒再消失（不再"飞 1.2s 离开镜头就截断"）；落海会溅小水花并下沉；
   还会被自己或别人飞机的尾流 / 直升机旋翼下洗气流吹走（纯本地风场，effects.casingWinds）。
   刻意**不做**建筑碰撞检测 —— 弹壳直径只有 5cm，落在屋顶或墙后本来就看不出区别。
   池子按种类预建，满了就丢新的（最坏情况是"这一发看不到弹壳"，不会掉帧）。 */
/* port = 抛壳窗相对**炮口**的偏移（沿弹道方向取负 = 向后，side = 右，up = 上）。
   v3.49：以前所有弹壳都从炮口（pos 就是枪口/炮口）生成，等于"子弹和弹壳同一个孔往外冒"。
   现在按载具给出抛壳窗：机枪/机炮 = 枪机侧面（退后 0.55m、右侧 0.4m）；
   坦克 = 炮塔尾舱（退后 1.35m、右侧 0.55m）；霰弹巢 = 机炮下方直接掉。 */
const CASING_KINDS = {
  mg:        { r: 0.052, h: 0.24, color: 0xc9a441, metalness: 0.78, roughness: 0.40, v: 3.4, up: 2.7, spin: 15, cap: 96, port: { back: 1.15, side: 0.34, up: -0.04 } },
  he:        { r: 0.052, h: 0.24, color: 0xd4532a, metalness: 0.55, roughness: 0.50, v: 3.4, up: 2.7, spin: 15, cap: 56, port: { back: 1.15, side: 0.34, up: -0.04 } },
  tank_ap:   { r: 0.095, h: 0.44, color: 0xd9b451, metalness: 0.72, roughness: 0.44, v: 4.2, up: 3.3, spin: 9,  cap: 24, port: { back: 2.90, side: 0.55, up: 0.05 } },
  tank_heat: { r: 0.095, h: 0.44, color: 0xb04a22, metalness: 0.48, roughness: 0.55, v: 4.2, up: 3.3, spin: 9,  cap: 24, port: { back: 2.90, side: 0.55, up: 0.05 } },
  drum:      { r: 0.155, h: 0.30, color: 0x8f959b, metalness: 0.85, roughness: 0.34, v: 1.7, up: 1.1, spin: 7,  cap: 12, port: { back: 0.30, side: 0.0, up: -0.30 } },
};
const CASING_CULL_SQ = 110 * 110;   // 110m 外的弹壳是亚像素，直接不生成（也避免池子被远处占满）
const CASING_LAND_LIFE = 1.0;       // 落地/落海后存活秒数（用户指定 1s）
const _csUp = new THREE.Vector3(0, 1, 0);
const _csRight = new THREE.Vector3();
const _csTmp = new THREE.Vector3();


// 发光贴图（用于冲击波/枪口闪光 Sprite）
function makeGlowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(32, 32, 2, 32, 32, 32);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.35, 'rgba(255,220,150,0.7)');
  grd.addColorStop(1, 'rgba(255,180,60,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}

export class Effects {
  constructor(scene, camera) {
    this.scene = scene;
    this.camera = camera || null;      // 抛壳的距离剔除要用相机位置（core.js 传入）
    this.groundFn = null;              // 地形高度（loop.js 在换图时注入；没有地形时按海平面 0）
    this.waterAt = null;               // v3.58：水面判定（loop.js 换图时注入）—— 弹壳落水要溅水花并下沉
    this.waterYAt = null;              // 水面高度
    this.casingWinds = [];             // v3.58：纯本地弹壳风场（飞机尾流 / 直升机旋翼下洗气流）
    this.casingWindN = 0;
    this._groundWorld = undefined;
    this.bursts = [];   // 粒子组
    this.sprites = [];  // 冲击波 / 枪口闪光
    this.splashes = []; // 水花环 / 水柱（v3.57）
    this.lastSplash = null;   // 最近一次水花（调试 / 自动化测试）
    this.splashCount = 0;
    this._casings = Object.create(null);   // 抛壳池（按种类懒建）
    this.shakeAmp = 0;
    this.shakeT = 0;              // 震屏相位（只由 applyShake 累加，见 methods）
    this.shocks = [];             // v3.62：在途冲击波（爆炸震屏按声速/爆速延迟到达）
    this._shockTmp = new THREE.Vector3();
    this.glowTex = makeGlowTexture();
    this.flashLight = new THREE.PointLight(0xffa040, 0, 90, 2);
    scene.add(this.flashLight);
  }

  /* 震屏强度（v3.32.8）：a 是"这一次事件有多猛"，累加后统一交给 applyShake。
     上限从 1.4 收到 1.0、增益 0.75 —— 用户反馈整体抖动太大。 */
  shake(a) { this.shakeAmp = Math.min(1.6, this.shakeAmp + a * 0.75); }

  /* v3.62：爆炸震屏按冲击波传播延迟（不再"不管多远爆炸瞬间都抖"）。
     现实参考：空气中冲击波/声波传播速度约 343 m/s（15℃）—— 100m 外约 0.29s 后才晃到，
     500m 外约 1.46s。这里按"以爆心为球心、343 m/s 膨胀的球面扫到相机才触发"处理：
     玩家高速飞行时迎面撞上波前更早、背向飞离更晚；幅度按球面扩散衰减
     （≈35/(35+d)，900m 外截断为 0）。 */
  shakeAt(pos, amp) {
    if (!pos || !(amp > 0)) return;
    const cam = this.camera;
    if (cam) {
      const d0 = Math.hypot(pos.x - cam.position.x, pos.y - cam.position.y, pos.z - cam.position.z);
      if (d0 > SHOCK_MAX_DIST) return;
    }
    if (this.shocks.length > 24) this.shocks.shift();
    this.shocks.push({ x: pos.x, y: pos.y, z: pos.z, t0: performance.now(), amp });
  }
  _updateShocks() {
    if (!this.shocks.length) return;
    const now = performance.now();
    const cam = this.camera ? this.camera.position : null;
    for (let i = this.shocks.length - 1; i >= 0; i--) {
      const s = this.shocks[i];
      const age = Math.max(0, (now - s.t0) / 1000);
      const r = age * SPEED_OF_SOUND;
      let d;
      if (cam) d = Math.hypot(s.x - cam.x, s.y - cam.y, s.z - cam.z);
      else d = r;   // 无相机（单测）按原点距离 0 立即到达
      if (d <= r) {
        const att = Math.pow(35 / (35 + d), 1.15);                     // 球面扩散衰减
        const fade = d < SHOCK_MAX_DIST ? Math.min(1, (SHOCK_MAX_DIST - d) / 150) : 0;
        const a = s.amp * att * Math.max(0, fade);
        if (a > 0.002) this.shake(a);
        this.shocks.splice(i, 1);
      } else if (r > SHOCK_MAX_DIST + 200 || age > 10) {
        this.shocks.splice(i, 1);                                      // 波前已越过最远可感距离
      }
    }
  }

  /* ================= 镜头震屏（v3.32.8 重写）=================
     旧版：camera.position += (random-0.5) * shakeAmp * 0.9（三个轴各自独立）。
     三个致命问题 ——
       ① 每帧独立取随机数 = 60Hz 白噪声：画面上"所有载具在抖、准星纹丝不动"，
          看起来不像镜头在抖，而像模型在自己抽搐；
       ② 平移的是**视点**：开镜时相机本来就在机身/炮盾内部（飞机座舱、直升机机头枪镜、
          坦克车长镜、高炮指挥镜），一平移就钻进几何里 → 离谱的穿模；
       ③ 幅度太大：shakeAmp 1.4 时单轴 ±0.63m，14m 外的机身能抖出 30px。
     现在：**只转镜头、绝不动视点**，按时间连续的低频摆动（两个正弦叠加，不会像单正弦那样
     变成规律点头）。视点钉在原位 → 任何开镜视角都不可能穿模；镜头与世界一起摆 →
     "视角和载具同频"；偏角 = SHAKE_DEG × shakeAmp（度）。 */
  applyShake(cam, dt) {
    const a = this.shakeAmp;
    if (a <= 0.004) return;
    this.shakeT += dt || 0.016;
    const t = this.shakeT;
    const k = a * SHAKE_DEG * Math.PI / 180;
    _shE.set(
      k * (Math.sin(t * 97) * 0.6 + Math.sin(t * 57) * 0.4),          // 俯仰
      k * (Math.sin(t * 87 + 1.7) * 0.6 + Math.sin(t * 49) * 0.4),    // 偏航
      k * 0.45 * Math.sin(t * 67 + 0.9),                              // 轻微横滚
      'YXZ'
    );
    _shQ.setFromEuler(_shE);
    cam.quaternion.multiply(_shQ);    // 相机本地轴旋转：位置不变，只有朝向摆
  }

  _spawnParticles(pos, opts) {
    const {
      count = 40, color = 0xffaa33, size = 2.2, speed = 26,
      life = 1.2, gravity = 9, drag = 1.2, additive = true, up = 0
    } = opts;
    const geo = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const vel = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const th = Math.random() * Math.PI * 2;
      const ph = Math.acos(2 * Math.random() - 1);
      const sp = speed * (0.35 + Math.random() * 0.85);
      vel[i * 3]     = Math.sin(ph) * Math.cos(th) * sp;
      vel[i * 3 + 1] = Math.cos(ph) * sp + up * sp;
      vel[i * 3 + 2] = Math.sin(ph) * Math.sin(th) * sp;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color, size, map: this.glowTex,          // 加发光贴图：否则是纯方块，近距离放大后是一大片灰方块
      transparent: true, opacity: 1, depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending
    });
    const points = new THREE.Points(geo, mat);
    points.position.copy(pos);
    this.scene.add(points);
    this.bursts.push({ points, vel, life: 0, max: life, gravity, drag });
  }

  _spawnSprite(pos, opts) {
    const { color = 0xffd9a0, from = 2, to = 26, life = 0.45, opacity = 0.95 } = opts;
    const mat = new THREE.SpriteMaterial({
      map: this.glowTex, color, transparent: true, opacity,
      depthWrite: false, blending: THREE.AdditiveBlending
    });
    const spr = new THREE.Sprite(mat);
    spr.position.copy(pos);
    spr.scale.set(from, from, 1);
    this.scene.add(spr);
    this.sprites.push({ spr, life: 0, max: life, from, to, opacity });
  }

  // 枪口火光（scale：机头枪镜里相机贴着枪口，必须缩小，否则整个屏幕一片白）
  muzzle(pos, scale = 1) {
    const k = Math.max(0.05, scale);
    this._spawnSprite(pos, { color: 0xffe6a8, from: 1.2 * k, to: 2.6 * k, life: 0.055 });
    this.flashLight.position.copy(pos);
    this.flashLight.intensity = 4 * k;
  }

  // 命中火花
  sparks(pos, color = 0xffe08a) {
    this._spawnParticles(pos, { count: 18, color, size: 1.4, speed: 20, life: 0.4, gravity: 14, drag: 1.5 });
  }

  /* ================= 抛壳 ================= */

  _casingPool(kind) {
    let s = this._casings[kind];
    if (s) return s;
    const K = CASING_KINDS[kind] || CASING_KINDS.mg;
    /* 6 段圆柱 + 收口（底比口小 8%），远看就是一枚带锥度的弹壳 */
    const geo = new THREE.CylinderGeometry(K.r, K.r * 0.92, K.h, 6, 1);
    const mat = new THREE.MeshStandardMaterial({ color: K.color, metalness: K.metalness, roughness: K.roughness });
    const list = [];
    for (let i = 0; i < K.cap; i++) {
      const m = new THREE.Mesh(geo, mat);
      m.visible = false;
      m.castShadow = false; m.receiveShadow = false;
      m.matrixAutoUpdate = true;
      this.scene.add(m);
      list.push({ mesh: m, active: false, vel: new THREE.Vector3(), spin: new THREE.Vector3(), landed: false, landT: 0, t: 0, half: K.h * 0.5 });
    }
    s = this._casings[kind] = { list, K };
    return s;
  }

  /* 抛一枚弹壳。
     pos  = 枪口/炮口世界坐标（内部会沿弹道后方 + 右侧挪到"抛壳窗"的位置）
     dir  = 弹道方向（单位向量）
     kind = 'mg' | 'he' | 'tank_ap' | 'tank_heat' | 'drum'
     iv   = 载具速度（可选，弹壳会带走 55%，飞机高速时弹壳才不会"停在原地"） */
  casing(pos, dir, kind, iv) {
    const K = CASING_KINDS[kind] || CASING_KINDS.mg;
    if (this.camera && this.camera.position.distanceToSquared(pos) > CASING_CULL_SQ) return;
    const s = this._casingPool(kind in CASING_KINDS ? kind : 'mg');
    let c = null, oldest = null, oldestT = -1;
    for (let i = 0; i < s.list.length; i++) {
      const q = s.list[i];
      if (!q.active) { c = q; break; }
      if (q.t > oldestT) { oldestT = q.t; oldest = q; }
    }
    /* v3.58：池满时回收最老的一枚（不再丢新弹壳）—— 弹壳现在会一路飞到落地/落水 */
    if (!c) c = oldest || s.list[0];
    if (!c) return;

    /* 右侧 = dir × up。近乎垂直发射时叉积退化 → 退回世界 X 轴，保证弹壳仍朝侧面飞 */
    _csRight.copy(dir).cross(_csUp);
    if (_csRight.lengthSq() < 0.02) _csRight.set(1, 0, 0); else _csRight.normalize();

    /* 抛壳窗位置：从炮口沿弹轴后退 + 向右侧偏 + 上下微调（偏移量见 CASING_KINDS[x].port） */
    const _pt = K.port || { back: 0.28, side: 0.22, up: 0 };
    const m = c.mesh;
    m.position.copy(pos)
      .addScaledVector(dir, -_pt.back)
      .addScaledVector(_csRight, _pt.side);
    m.position.y += (_pt.up || 0);
    m.quaternion.setFromEuler(new THREE.Euler(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28));
    m.visible = true;

    /* 初速：向右侧 + 向上 + 一点随机，再带走载具速度的一半 ——
       飞机 150m/s 时弹壳会拉着一条弧线往后飘，不会被"甩在原地" */
    c.vel.copy(_csRight).multiplyScalar(K.v * (0.65 + Math.random() * 0.7));
    c.vel.y += K.up * (0.55 + Math.random() * 0.85);
    c.vel.addScaledVector(dir, -(0.4 + Math.random() * 0.9));
    if (iv && iv.lengthSq) c.vel.addScaledVector(iv, 0.55);
    c.vel.x += (Math.random() - 0.5) * 0.7;
    c.vel.z += (Math.random() - 0.5) * 0.7;

    c.spin.set((Math.random() - 0.5) * K.spin, (Math.random() - 0.5) * K.spin, (Math.random() - 0.5) * K.spin);
    c.landed = false; c.landT = 0; c.t = 0; c.active = true;
    c.inWater = false; c.inWaterT = 0; c.waterY = 0;

    /* 弹巢是"整块掉下去"：初速小、不怎么转，落地时平躺更自然 */
    if (kind === 'drum') { c.vel.multiplyScalar(0.55); c.spin.multiplyScalar(0.35); }
  }

  _groundAt(x, z) {
    if (this.groundFn) { const g = this.groundFn(x, z); return (typeof g === 'number' && isFinite(g)) ? g : 0; }
    return 0;   // 海面
  }

  _updateCasings(dt) {
    const winds = this.casingWinds;
    const windN = this.casingWindN | 0;
    for (const kind in this._casings) {
      const list = this._casings[kind].list;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c.active) continue;
        c.t += dt;
        const m = c.mesh;

        /* ---- v3.58 弹壳风场（纯本地）：自己 / 别人的飞机尾流与直升机旋翼下洗气流 ----
           飞机：沿机尾方向的吹洗气流（从机头吹向机尾 + 略向下），半径内的弹壳被吹着走；
           直升机：旋翼下方圆柱形下洗气流（向下 + 贴地向外扩散），能把地面上的弹壳吹起来。 */
        if (windN > 0 && !c.inWater) {
          const px = m.position.x, py = m.position.y, pz = m.position.z;
          let wx = 0, wy = 0, wz = 0;
          for (let w = 0; w < windN; w++) {
            const s = winds[w];
            if (s.type === 1) {   // 直升机旋翼下洗
              const dx = px - s.x, dz = pz - s.z;
              const hd = Math.hypot(dx, dz);
              if (hd >= s.r || py > s.y + 5 || py < s.y - 56) continue;
              const f = 1 - hd / s.r;
              const k = s.power * (0.3 + 0.7 * f);
              if (hd > 0.05) { wx += (dx / hd) * k * 0.55; wz += (dz / hd) * k * 0.55; }
              wy -= k * 0.9;
            } else {              // 固定翼：机尾吹洗气流
              const dx = px - s.x, dy = py - s.y, dz = pz - s.z;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 >= s.r * s.r) continue;
              const f = 1 - Math.sqrt(d2) / s.r;
              const k = s.power * f * f;
              wx += s.dx * k; wy += s.dy * k; wz += s.dz * k;
            }
          }
          const wm = Math.hypot(wx, wy, wz);
          if (wm > 0.05) {
            if (c.landed) {
              if (wm > 14) {   // 停在地面的弹壳被强风（低空掠过 / 旋翼下洗）吹起来
                c.landed = false; c.landT = 0;
                c.vel.set(wx * 0.22, Math.max(1.2, Math.abs(wy) * 0.12 + 1.2), wz * 0.22);
                c.spin.set((Math.random() - 0.5) * 16, (Math.random() - 0.5) * 16, (Math.random() - 0.5) * 16);
              }
            } else {
              c.vel.x += wx * dt; c.vel.y += wy * dt; c.vel.z += wz * dt;
            }
          }
        }

        /* ---- v3.58 落水：不再浮在水面 —— 溅小水花 + 水阻下沉，短暂沉没后消失 ---- */
        if (c.inWater) {
          c.inWaterT += dt;
          c.vel.x *= Math.exp(-6 * dt); c.vel.z *= Math.exp(-6 * dt);
          c.vel.y += (-1.0 - c.vel.y) * Math.min(1, dt * 4);
          m.position.addScaledVector(c.vel, dt);
          m.rotation.x += c.spin.x * dt * 0.25;
          m.rotation.y += c.spin.y * dt * 0.25;
          m.rotation.z += c.spin.z * dt * 0.25;
          if (c.inWaterT > 1.1 || m.position.y < c.waterY - 1.3) { c.active = false; m.visible = false; }
          continue;
        }

        if (!c.landed) {
          c.vel.y -= 9.8 * dt;
          c.vel.multiplyScalar(Math.max(0, 1 - 0.25 * dt));
          m.position.addScaledVector(c.vel, dt);
          m.rotation.x += c.spin.x * dt;
          m.rotation.y += c.spin.y * dt;
          m.rotation.z += c.spin.z * dt;
          const x = m.position.x, z = m.position.z;
          const water = !!(this.waterAt && this.waterAt(x, z));
          const g = water ? (this.waterYAt ? this.waterYAt(x, z) : 0) : this._groundAt(x, z);
          if (m.position.y - c.half <= g) {
            if (water) {
              m.position.y = g + 0.02;
              this.waterSplash(new THREE.Vector3(x, g + 0.06, z), 'small');
              c.inWater = true; c.inWaterT = 0; c.waterY = g;
              c.vel.multiplyScalar(0.12);
              c.vel.y = -0.7 - Math.random() * 0.5;
              c.spin.multiplyScalar(0.3);
            } else {
              m.position.y = g + c.half;
              /* 一次很小的回弹（0.28 的垂直恢复 + 强烈水平摩擦）后立刻停住 ——
                 完全硬停看起来像"弹壳冻住了"，弹两下才有重量感 */
              /* v3.58：高空落下的弹壳不再大幅弹起（封顶 3.2 m/s ≈ 半米）—— 落地后很快静止，1s 后消失 */
              c.vel.y = Math.min(-c.vel.y * 0.28, 3.2);
              c.vel.x *= 0.3; c.vel.z *= 0.3;
              c.spin.multiplyScalar(0.25);
              if (c.vel.y < 0.6) { c.vel.y = 0; c.landed = true; c.vel.set(0, 0, 0); c.spin.set(0, 0, 0); }
            }
          }
          /* v3.58：删除旧版「飞 1.2s 离镜头 40m 就消失」「6s 强制算落地」的截断 ——
             用户要求弹壳一直存在到落地/落水：落地后保留 1 秒（CASING_LAND_LIFE）再消失，落水则沉没后消失。 */
          if (c.t > 40) { c.active = false; m.visible = false; }   // 极端异常兜底
        } else {
          c.landT += dt;
          if (c.landT >= CASING_LAND_LIFE) { c.active = false; m.visible = false; }
        }
      }
    }
  }

  // 爆炸：火球 + 浓烟 + 冲击波 + 闪光
  explosion(pos, scale = 1) {
    this._spawnParticles(pos, { count: 130, color: 0xffa53d, size: 2.6 * scale, speed: 42 * scale, life: 1.5, gravity: 11, drag: 1.4 });
    this._spawnParticles(pos, { count: 70,  color: 0xffe27a, size: 1.8 * scale, speed: 60 * scale, life: 0.8, gravity: 4,  drag: 1.2 });
    this._spawnParticles(pos, { count: 60,  color: 0x4a4a4a, size: 4.2 * scale, speed: 16 * scale, life: 2.6, gravity: -2, drag: 1.0, additive: false });
    this._spawnSprite(pos, { color: 0xffd9a0, from: 3 * scale, to: 46 * scale, life: 0.5 });
    this._spawnSprite(pos, { color: 0xffffff, from: 2 * scale, to: 20 * scale, life: 0.22 });
    this.flashLight.position.copy(pos);
    this.flashLight.intensity = 12;
    /* v3.62：震屏不再立即触发 —— 交给冲击波队列，按距离/声速延迟到达并按距离衰减。
       基础幅度随爆炸规模 scale 增长（0.45 小爆 ≈0.39，2.4 火箭 ≈1.02，4.4 殉爆 ≈1.66）。 */
    /* v3.63：基础幅度抬高（贴脸火箭 ≈1.8 → 约 3.5° 偏角；小爆炸 ≈0.75 → 约 1.5°） */
    this.shakeAt(pos, Math.min(2.8, 0.55 + 0.55 * scale));
  }

  /* ================= 水花（v3.57） =================
     pos 必须是水面上的点（y 已由调用方按地图水位设好）
     size: 'small'（子弹） / 'medium'（火箭弹、炸弹） / 'large'（飞机、残骸） */
  waterSplash(pos, size) {
    const kind = (size === 'medium' || size === 'large') ? size : 'small';
    const C = kind === 'small'
      ? { p: 10, psz: 0.42, psp: 6.5, plife: 0.45, r0: 0.28, r1: 1.7, rlife: 0.5, spout: 0, col: 0xe8f6ff }
      : kind === 'medium'
        ? { p: 26, psz: 0.85, psp: 14, plife: 0.85, r0: 0.5, r1: 4.4, rlife: 0.95, spout: 4.6, col: 0xe4f4ff }
        : { p: 72, psz: 1.65, psp: 27, plife: 1.45, r0: 0.9, r1: 12.5, rlife: 1.5, spout: 11.5, col: 0xecf8ff };
    const x = pos.x, y = pos.y, z = pos.z;
    /* 水珠：向上偏置的球形喷溅（additive=false → 白色水花在亮天空下不发白） */
    this._spawnParticles(new THREE.Vector3(x, y + 0.15, z), {
      count: C.p, color: C.col, size: C.psz, speed: C.psp, life: C.plife,
      gravity: 15, drag: 1.05, additive: false, up: 0.55,
    });
    if (kind !== 'small') {
      this._spawnParticles(new THREE.Vector3(x, y + 0.3, z), {
        count: kind === 'large' ? 26 : 10, color: 0xffffff, size: C.psz * 1.5, speed: C.psp * 0.45,
        life: C.plife * 1.25, gravity: 3.5, drag: 1.4, additive: false, up: 0.8,
      });
    }
    /* 扩散水环 */
    const ringMat = new THREE.MeshBasicMaterial({
      color: C.col, transparent: true, opacity: 0.62, depthWrite: false, side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(_splashRingGeo, ringMat);
    ring.position.set(x, y + 0.05, z);
    ring.scale.set(C.r0, 1, C.r0);
    this.scene.add(ring);
    /* 水柱（中 / 大） */
    let spout = null, spoutMat = null;
    if (C.spout > 0) {
      spoutMat = new THREE.MeshBasicMaterial({
        color: 0xf5fbff, transparent: true, opacity: 0.62, depthWrite: false, side: THREE.DoubleSide,
      });
      spout = new THREE.Mesh(_splashSpoutGeo, spoutMat);
      spout.position.set(x, y, z);
      spout.scale.set(C.spout * 0.2, 0.1, C.spout * 0.2);
      this.scene.add(spout);
    }
    this.splashes.push({ ring, ringMat, spout, spoutMat, baseY: y, t: 0, max: C.rlife, r0: C.r0, r1: C.r1, h: C.spout, op: 0.62 });
    while (this.splashes.length > 44) this._dropSplash(0);
    this.splashCount++;
    this.lastSplash = { size: kind, x, y, z, t: typeof performance !== 'undefined' ? performance.now() : 0 };
  }

  _dropSplash(i) {
    const sp = this.splashes[i];
    if (!sp) return;
    this.scene.remove(sp.ring);
    sp.ringMat.dispose();
    if (sp.spout) { this.scene.remove(sp.spout); sp.spoutMat.dispose(); }
    this.splashes.splice(i, 1);
  }

  update(dt) {
    // 水花环 / 水柱
    for (let i = this.splashes.length - 1; i >= 0; i--) {
      const sp = this.splashes[i];
      sp.t += dt;
      const k = Math.min(1, sp.t / sp.max);
      const r = sp.r0 + (sp.r1 - sp.r0) * Math.sqrt(k);
      sp.ring.scale.set(r, 1, r);
      sp.ringMat.opacity = sp.op * (1 - k) * (1 - k * 0.25);
      if (sp.spout) {
        const sk = Math.min(1, sp.t / (sp.max * 0.55));
        const h = sp.h * (0.28 + 0.72 * Math.sqrt(sk)) * (1 - k * k * k);
        const rr = sp.h * 0.2 * (0.45 + 0.55 * sk);
        sp.spout.scale.set(rr, Math.max(0.05, h), rr);
        sp.spout.position.y = sp.baseY + Math.max(0.05, h) * 0.5;
        sp.spoutMat.opacity = 0.62 * Math.pow(1 - k, 1.4);
      }
      if (sp.t >= sp.max) this._dropSplash(i);
    }
    // 粒子
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const b = this.bursts[i];
      b.life += dt;
      const p = b.points.geometry.attributes.position.array;
      const dragK = Math.max(0, 1 - b.drag * dt);
      for (let j = 0; j < p.length; j += 3) {
        b.vel[j] *= dragK;
        b.vel[j + 1] = b.vel[j + 1] * dragK - b.gravity * dt;
        b.vel[j + 2] *= dragK;
        p[j] += b.vel[j] * dt;
        p[j + 1] += b.vel[j + 1] * dt;
        p[j + 2] += b.vel[j + 2] * dt;
      }
      b.points.geometry.attributes.position.needsUpdate = true;
      b.points.material.opacity = Math.max(0, 1 - b.life / b.max);
      if (b.life >= b.max) {
        this.scene.remove(b.points);
        b.points.geometry.dispose();
        b.points.material.dispose();
        this.bursts.splice(i, 1);
      }
    }
    // Sprite 冲击波
    for (let i = this.sprites.length - 1; i >= 0; i--) {
      const s = this.sprites[i];
      s.life += dt;
      const k = Math.min(1, s.life / s.max);
      const sc = s.from + (s.to - s.from) * k;
      s.spr.scale.set(sc, sc, 1);
      s.spr.material.opacity = s.opacity * (1 - k);
      if (s.life >= s.max) {
        this.scene.remove(s.spr);
        s.spr.material.dispose();
        this.sprites.splice(i, 1);
      }
    }
    // 闪光衰减
    this.flashLight.intensity = Math.max(0, this.flashLight.intensity - dt * 40);
    // 冲击波到达判定（v3.62：到达后才注入震屏）
    this._updateShocks();
    // 震屏衰减
    this.shakeAmp = Math.max(0, this.shakeAmp - dt * 2.2);
    // 抛壳
    this._updateCasings(dt);
  }
}
