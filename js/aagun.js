import * as THREE from 'three';
import { ensureScopeSkin } from './hud.js?v=1593';   // 开镜外框皮肤（四台载具共用，v3.32.6）

// 防空车：履带底盘 + 旋转炮塔 + 双管高射机枪（精细版）
// 机头方向 -Z；turretYaw 控制炮塔水平旋转，turretPitch 控制枪管俯仰，bodyYaw 车体朝向
export function buildAAGun(color) {
  const group = new THREE.Group();   // 位置（地面）+ 车体朝向（bodyYaw）
  const matBody = new THREE.MeshStandardMaterial({ color, metalness: 0.35, roughness: 0.55, envMapIntensity: 0.85 });
  const matArmor = new THREE.MeshStandardMaterial({ color: 0x3d4a3a, metalness: 0.3, roughness: 0.65, envMapIntensity: 0.85 });  // 装甲绿
  const matDark = new THREE.MeshStandardMaterial({ color: 0x2a2f35, metalness: 0.5, roughness: 0.55 });
  const matTrack = new THREE.MeshStandardMaterial({ color: 0x1a1d20, roughness: 0.95 });
  const matTire = new THREE.MeshStandardMaterial({ color: 0x33363b, roughness: 0.9 });

  // ===== 车体 =====
  // 底盘
  const hull = new THREE.Mesh(new THREE.BoxGeometry(3.3, 0.85, 4.9), matBody);
  hull.position.y = 1.0;
  group.add(hull);
  // 上层结构
  const upper = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.75, 4.0), matBody);
  upper.position.y = 1.8;
  group.add(upper);
  // 前倾斜甲板
  const glacis = new THREE.Mesh(new THREE.BoxGeometry(3.1, 1.1, 0.22), matBody);
  glacis.position.set(0, 1.5, -2.45);
  glacis.rotation.x = 0.62;
  group.add(glacis);
  // 侧裙板
  const skirtGeo = new THREE.BoxGeometry(0.16, 0.72, 4.7);
  const skL = new THREE.Mesh(skirtGeo, matArmor); skL.position.set(-1.86, 1.15, 0); group.add(skL);
  const skR = new THREE.Mesh(skirtGeo, matArmor); skR.position.set(1.86, 1.15, 0); group.add(skR);

  // ===== 履带 + 负重轮 =====
  const trackGeo = new THREE.BoxGeometry(1.05, 0.85, 5.1);
  const tL = new THREE.Mesh(trackGeo, matTrack); tL.position.set(-1.95, 0.72, 0); group.add(tL);
  const tR = new THREE.Mesh(trackGeo, matTrack); tR.position.set(1.95, 0.72, 0); group.add(tR);
  const wheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 10);
  wheelGeo.rotateZ(Math.PI / 2);
  for (let i = 0; i < 5; i++) {
    const wz = -1.85 + i * 0.92;
    const wL = new THREE.Mesh(wheelGeo, matTire); wL.position.set(-1.95, 0.42, wz); group.add(wL);
    const wR = new THREE.Mesh(wheelGeo, matTire); wR.position.set(1.95, 0.42, wz); group.add(wR);
  }

  // ===== 炮塔组（yaw 旋转） =====
  const turret = new THREE.Group();
  turret.position.y = 2.2;
  group.add(turret);
  // 炮塔底座
  const tBase = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.32, 0.85, 10), matBody);
  tBase.position.y = 0.42;
  turret.add(tBase);
  // 塔顶收窄段
  const tTop = new THREE.Mesh(new THREE.CylinderGeometry(0.88, 1.05, 0.42, 10), matBody);
  tTop.position.y = 1.02;
  turret.add(tTop);
  // 舱盖
  const hatch = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.16, 8), matDark);
  hatch.position.set(0, 1.3, 0.45);
  turret.add(hatch);
  // 后部储物篮
  const basket = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.55, 0.75), matArmor);
  basket.position.set(0, 0.55, 1.15);
  turret.add(basket);
  // 烟雾弹发射器（4联装）
  const smokeGeo = new THREE.CylinderGeometry(0.09, 0.09, 0.55, 6);
  for (let i = 0; i < 4; i++) {
    const sm = new THREE.Mesh(smokeGeo, matDark);
    sm.rotation.x = Math.PI / 2 - 0.5;
    sm.position.set(-0.45 + (i % 2) * 0.32, 0.95, 0.72 + Math.floor(i / 2) * 0.3);
    turret.add(sm);
  }

  // ===== 机枪组（pitch 俯仰） =====
  const guns = new THREE.Group();
  turret.add(guns);
  // 双管机枪
  const gunGeo = new THREE.CylinderGeometry(0.09, 0.12, 3.2, 8);
  const gL = new THREE.Mesh(gunGeo, matDark); gL.rotation.x = Math.PI / 2; gL.position.set(-0.3, 0.78, -1.35); guns.add(gL);
  const gR = new THREE.Mesh(gunGeo, matDark); gR.rotation.x = Math.PI / 2; gR.position.set(0.3, 0.78, -1.35); guns.add(gR);
  // 枪口消焰器
  const mzGeo = new THREE.CylinderGeometry(0.14, 0.17, 0.5, 8);
  const mzL = new THREE.Mesh(mzGeo, matDark); mzL.rotation.x = Math.PI / 2; mzL.position.set(-0.3, 0.78, -2.9); guns.add(mzL);
  const mzR = new THREE.Mesh(mzGeo, matDark); mzR.rotation.x = Math.PI / 2; mzR.position.set(0.3, 0.78, -2.9); guns.add(mzR);
  // 枪盾
  const shield = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.75, 0.1), matArmor);
  shield.position.set(0, 0.85, -0.55);
  guns.add(shield);
  // 两侧弹链箱
  const ammoGeo = new THREE.BoxGeometry(0.52, 0.42, 0.65);
  const amL = new THREE.Mesh(ammoGeo, matDark); amL.position.set(-0.62, 0.55, 0.1); guns.add(amL);
  const amR = new THREE.Mesh(ammoGeo, matDark); amR.position.set(0.62, 0.55, 0.1); guns.add(amR);
  // 火控雷达天线（小圆盘+杆）
  const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.0, 6), matDark);
  rod.position.set(0, 1.55, -0.55);
  turret.add(rod);
  const dish = new THREE.Mesh(new THREE.CylinderGeometry(0.52, 0.52, 0.07, 10), matBody);
  dish.rotation.x = Math.PI / 2;
  dish.position.set(0, 2.1, -0.55);
  turret.add(dish);
  // 通信天线
  const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 2.0, 5), matDark);
  ant.position.set(-0.8, 1.9, 0.9);
  ant.rotation.z = 0.12;
  turret.add(ant);

  // ===== 精修细节 =====
  // 炮管散热环（每管 3 道，punch 型高射机枪特征）
  const coolGeo = new THREE.TorusGeometry(0.135, 0.028, 6, 10);
  for (const gx of [-0.3, 0.3]) {
    for (let i = 0; i < 3; i++) {
      const ring = new THREE.Mesh(coolGeo, matDark);
      ring.position.set(gx, 0.78, -1.6 - i * 0.38);
      guns.add(ring);
    }
  }
  // 车体前部备用履带板（战地储备件）
  const linkGeo = new THREE.BoxGeometry(0.5, 0.1, 0.42);
  for (let i = 0; i < 3; i++) {
    const link = new THREE.Mesh(linkGeo, matTrack);
    link.position.set(-0.62 + i * 0.62, 2.12, -2.2);
    link.rotation.x = 0.62;
    group.add(link);
  }
  // 车尾备用油桶 + 拖钩
  const jerry = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.5, 0.2), matArmor);
  jerry.position.set(1.2, 1.95, 2.1);
  group.add(jerry);
  const hitch = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.18, 0.3), matDark);
  hitch.position.set(0, 0.8, 2.6);
  group.add(hitch);
  // 炮塔侧检修舱门（圆形凸起）
  const sideHatch = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.06, 10), matArmor);
  sideHatch.rotation.z = Math.PI / 2;
  sideHatch.position.set(1.08, 0.6, 0.2);
  turret.add(sideHatch);

  // 炮塔两侧火箭发射巢 ×2（v3.10.5：2 号武器火箭炮的视觉挂载，随炮塔俯仰）
  // 位置：枪盾 (±0.65) 外侧、弹链箱前方，2×2 管口面板朝前
  const rktPodGeo = new THREE.BoxGeometry(0.46, 0.46, 1.35);
  const rktFaceGeo = new THREE.BoxGeometry(0.4, 0.4, 0.05);
  const rktPortGeo = new THREE.CylinderGeometry(0.08, 0.08, 0.06, 8);
  for (const s of [-1, 1]) {
    const pod = new THREE.Mesh(rktPodGeo, matArmor);
    pod.position.set(s * 1.05, 0.72, -0.75);
    guns.add(pod);
    const face = new THREE.Mesh(rktFaceGeo, matDark);
    face.position.set(s * 1.05, 0.72, -1.45);
    guns.add(face);
    for (const [ox, oy] of [[-0.105, 0.105], [0.105, 0.105], [-0.105, -0.105], [0.105, -0.105]]) {
      const port = new THREE.Mesh(rktPortGeo, matDark);
      port.rotation.x = Math.PI / 2;
      port.position.set(s * 1.05 + ox, 0.72 + oy, -1.48);
      guns.add(port);
    }
  }

  // 全部实体件投影/接收阴影（触屏端渲染器关闭阴影映射时无额外开销）
  group.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

  // ===== 弱点判定球（车体静止；炮塔弱点跟随炮塔旋转） =====
  /* v3.31：判定球只负责几何；伤害倍率由各模式文件夹的 damage.js 决定
     （防空车：弹药箱 2× / 炮塔 1.3× / 车体 1×）。
     弹药箱只在**这一发会清空血量**时才殉爆，平时打弹药箱只是普通倍率伤害。 */
  const weakPoints = [
    { name: '弹药箱', part: 'ammo',   offset: new THREE.Vector3(0, 3.60, 0.0),  r: 1.10, onTurret: true, _w: new THREE.Vector3() },
    { name: '炮塔',   part: 'turret', offset: new THREE.Vector3(0, 2.6, -0.2),  r: 1.55, onTurret: true, _w: new THREE.Vector3() },
    { name: '车体',   part: 'body',   offset: new THREE.Vector3(0, 1.35, 0),    r: 2.65, fallback: true, _w: new THREE.Vector3() }
  ];
  // 枪口（相对 guns 机枪组坐标系）
  const gunMuzzles = [new THREE.Vector3(-0.3, 0.78, -3.1), new THREE.Vector3(0.3, 0.78, -3.1)];
  /* 火箭巢口（v3.17.1）：炮塔左右各一个发射巢，每侧取上方内管作为出膛点，
     两发备弹按 左 → 右 交替（旧版固定 [0]，两发都从左边飞出来）。 */
  const rocketMuzzles = [
    new THREE.Vector3(-0.945, 0.825, -1.48),   // 左巢
    new THREE.Vector3(0.945, 0.825, -1.48),    // 右巢
  ];

  return { group, turret, guns, weakPoints, gunMuzzles, rocketMuzzles };
}

// 构造防空车实体
export function makeAAGun(aagun) {
  return {
    aagun, bodyYaw: 0, turretYaw: 0, turretPitch: 0.35,
    speed: 0, targetSpeed: 0,
    hp: 120, alive: true, gunSide: false, rocketSide: 0
  };
}

// 炮塔朝向（yaw/pitch → 方向向量）
const _e = new THREE.Euler();
export function forwardOfTurret(ag, out) {
  out = out || new THREE.Vector3();
  _e.set(ag.turretPitch, ag.turretYaw, 0, 'YXZ');
  return out.set(0, 0, -1).applyEuler(_e);
}

// 车体朝向（bodyYaw → 移动方向，坦克式前进后退）
export function forwardOfBody(ag, out) {
  out = out || new THREE.Vector3();
  return out.set(-Math.sin(ag.bodyYaw), 0, -Math.cos(ag.bodyYaw));
}

// 将车体朝向 + 炮塔角度应用到模型
export function applyAAGun(ag) {
  ag.aagun.group.rotation.y = ag.bodyYaw;
  ag.aagun.turret.rotation.y = ag.turretYaw - ag.bodyYaw;
  ag.aagun.guns.rotation.x = ag.turretPitch;
}

// 防空车弱点世界坐标（炮塔弱点跟随炮塔旋转；兼容容器 {aagun, ent} 与实体 {aagun, turretYaw}）
export function updateWeakAAGun(ag) {
  const ent = ag.ent || ag;
  const model = ag.aagun;
  model.group.updateMatrixWorld(true);
  const rot = (ent.turretYaw || 0) - (ent.bodyYaw || 0);
  const c = Math.cos(rot), s = Math.sin(rot);
  for (const wp of model.weakPoints) {
    if (wp.onTurret) {
      /* v3.31：绕**炮塔枢轴**旋转，而不是绕车体原点 —— 炮盾/弹药箱这类偏出枢轴的点
         绕原点转会偏 0.3m，精确判定点（炮盾 r=0.30）会因此错位。 */
      const px = model.turret ? (model.turret.position.x || 0) : 0;
      const pz = model.turret ? (model.turret.position.z || 0) : 0;
      const ox = wp.offset.x - px, oz = wp.offset.z - pz;
      wp._w.set(px + ox * c + oz * s, wp.offset.y, pz - ox * s + oz * c);
    } else {
      wp._w.copy(wp.offset);
    }
    wp._w.applyMatrix4(model.group.matrixWorld);
  }
}

/* ================= 高炮指挥镜（v3.32.6 右键开镜） =================
   和飞机机炮镜（plane.js）、直升机枪镜（heli.js）、坦克观察窗（模式包）同一归属：
   开镜视角跟着载具走，外框皮肤由 js/hud.js 的 ensureScopeSkin() 统一提供。
   顺序：高射炮车 · 高炮指挥镜 / AA DIRECTOR SIGHT，军绿配色。
   分划：外环 36 齿密位方位刻度 + 三圈提前量环 + 十字（中心留缺口）+ 下方密位梯尺。 */

const SC_C = 400;

function scRingTicks(cx, r, n, longEvery) {
  let d = '';
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const long = longEvery > 1 && i % longEvery === 0;
    const r1 = r - (long ? 26 : 14);
    const s = Math.sin(a), c = Math.cos(a);
    d += 'M' + (cx + s * r).toFixed(1) + ' ' + (cx - c * r).toFixed(1)
      + 'L' + (cx + s * r1).toFixed(1) + ' ' + (cx - c * r1).toFixed(1);
  }
  return d;
}

function scLadder(cx, y0, n, step, w0) {
  let path = '', texts = '';
  for (let i = 0; i < n; i++) {
    const y = y0 + i * step;
    const w = Math.max(8, w0 - i * 5);
    path += 'M' + (cx - w) + ' ' + y + 'H' + (cx + w);
    if (i % 2 === 1) texts += '<text x="' + (cx + w + 8) + '" y="' + (y + 4) + '">' + (i + 1) * 2 + '</text>';
  }
  return { path, texts };
}

function aaSightSvg() {
  const C = SC_C;
  const lad = scLadder(C, C + 96, 5, 40, 22);
  return `
      <g fill="none" stroke="currentColor">
        <circle cx="${C}" cy="${C}" r="300" stroke-opacity=".48" stroke-width="1.8"/>
        <circle cx="${C}" cy="${C}" r="216" stroke-opacity=".18" stroke-width="1.3" stroke-dasharray="3 10"/>
        <circle cx="${C}" cy="${C}" r="124" stroke-opacity=".44" stroke-width="1.6"/>
        <circle cx="${C}" cy="${C}" r="54" stroke-opacity=".64" stroke-width="1.7"/>
        <path stroke-opacity=".44" stroke-width="1.7"
          d="M${C} ${C - 58}V104M${C} ${C + 58}V696M${C - 58} ${C}H104M${C + 58} ${C}H696"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".52" stroke-width="1.5">
        <path d="${scRingTicks(C, 300, 36, 3)}"/>
      </g>
      <g fill="none" stroke="currentColor" stroke-opacity=".58" stroke-width="1.5">
        <path d="${lad.path}"/>
      </g>
      <g fill="currentColor" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="11" opacity=".48">
        ${lad.texts}
      </g>
      <g fill="currentColor" opacity=".55">
        <rect x="${C - 2.5}" y="${C - 26}" width="5" height="5"/>
        <rect x="${C - 2.5}" y="${C + 21}" width="5" height="5"/>
        <rect x="${C - 26}" y="${C - 2.5}" width="5" height="5"/>
        <rect x="${C + 21}" y="${C - 2.5}" width="5" height="5"/>
      </g>
      <circle cx="${C}" cy="${C}" r="2.6" fill="currentColor"/>`;
}

let aaScopeEl = null;
function ensureAAGunScope() {
  if (aaScopeEl) return aaScopeEl;
  ensureScopeSkin();
  const d = document.createElement('div');
  d.id = 'aaScope';
  d.className = 'asBox';
  d.style.setProperty('--sc', '#dff3d8');
  d.innerHTML = `
    <div class="asVig"></div>
    <div class="asGlare"></div>
    <div class="asRing"><svg viewBox="0 0 800 800" aria-hidden="true">${aaSightSvg()}</svg></div>
    <div class="asTop"><b>高射炮车</b> · 高炮指挥镜<em>AA DIRECTOR SIGHT</em></div>
    <div class="asStat"><i></i>火控雷达 · 提前量解算</div>
    <div class="asData">
      <div class="c"><em class="lb">仰角</em><b><span id="aaElev">0</span><i>°</i></b></div>
      <div class="c"><em class="lb">方位</em><b><span id="aaAz">000</span><i>°</i></b></div>
    </div>
    <div class="asAmmo"><span id="aaWp">高射机枪</span><b id="aaAmmo">300</b><i id="aaRes">/ ∞</i></div>
    <div class="asReload"><i></i></div>
    <div class="asHint">右键 收起瞄准镜 · 左键 开火</div>`;
  document.body.appendChild(d);
  d.__ref = {
    a: d.querySelector('#aaElev'), b: d.querySelector('#aaAz'),
    wp: d.querySelector('#aaWp'), ammo: d.querySelector('#aaAmmo'), res: d.querySelector('#aaRes'),
    rl: d.querySelector('.asReload'), rlf: d.querySelector('.asReload > i'),
  };
  aaScopeEl = d;
  return d;
}

function aaText(el, v) {
  if (!el) return;
  const s = String(v);
  if (el.__v !== s) { el.__v = s; el.textContent = s; }
}

/**
 * 每帧由 js/loop.js 调用。
 * @param {boolean} on 是否开镜
 * @param {object}  d  { elev, az, weapon, ammo, res, reload }
 */
export function updateAAGunScope(on, d) {
  const el = ensureAAGunScope();
  if (!on) {
    if (el.classList.contains('on')) el.classList.remove('on');
    document.body.classList.remove('aimScope');
    return;
  }
  if (!el.classList.contains('on')) el.classList.add('on');
  document.body.classList.add('aimScope');
  const R = el.__ref, i = d || {};
  aaText(R.a, Math.round(i.elev || 0));
  const az = Math.round(i.az || 0) % 360;
  aaText(R.b, (az < 0 ? az + 360 : az).toString().padStart(3, '0'));
  aaText(R.wp, i.weapon || '');
  aaText(R.ammo, i.ammo == null ? '—' : i.ammo);
  aaText(R.res, '/ ' + (i.res == null ? '∞' : i.res));
  const p = (typeof i.reload === 'number' && i.reload >= 0) ? Math.min(1, i.reload) : -1;
  if (p >= 0) {
    if (!R.rl.classList.contains('on')) R.rl.classList.add('on');
    R.rlf.style.width = (p * 100).toFixed(1) + '%';
    if (!el.classList.contains('reloading')) el.classList.add('reloading');
  } else {
    if (R.rl.classList.contains('on')) R.rl.classList.remove('on');
    if (el.classList.contains('reloading')) el.classList.remove('reloading');
  }
}

/** 回大厅 / 切模式时收起（js/reset.js 调用） */
export function hideAAGunScope() {
  if (typeof document === 'undefined') return;
  if (aaScopeEl) aaScopeEl.classList.remove('on');
  document.body.classList.remove('aimScope');
}
