// js/wreck.js — 统一残骸系统（v3.57）
//
// 从坦克模式抽出来的残骸系统，现在覆盖全部五种载具：
//   · 地面载具（坦克 / 防空车）：原地留一具烧黑的车壳 + 持续冒烟 + 实心碰撞盒（挡车挡弹；
//       v3.59 起防空车残骸也有碰撞，同类残骸各限 12 具，超出清最旧的）
//   · 飞行载具（飞机 / 直升机）：被击毁后**解体** —— 按机体部位把模型三角面拆成几块
//       （机翼左右 / 尾段 / 机身 / 螺旋桨或旋翼 ……），每块继承载具速度 + 爆炸冲量，
//       之后只受重力、空气阻力和转动惯量控制（纯物理积分，没有脚本动画）；
//       残骸砸到其它存活单位会造成伤害（房主 / 练习本地权威结算）；
//       落入水中溅起大水花并下沉，不爆炸。
//   · 飞机 / 直升机落水（撞海）：不爆炸、不解体 —— 整架飞机带着速度冲进水里溅大水花，
//       然后在水下减速下沉，能看到它完整入水的过程（SINKERS）。
//
// 本模块不 import combat.js：残骸伤害通过 updateWreckSystem(dt, api) 的 api 回调结算，
// 避免 combat ↔ wreck 循环依赖（api 由 loop.js 构造，内部用 hostSettleHit / applyMeDamage 等）。

import * as THREE from 'three';
import { scene, effects } from './core.js?v=1618';
import {
  STATE, planes, aaguns, me, myPlane, myAAGun, meAAGun, meIsAAGun, world, mode, iAmHost, myPeerId,
} from './state.js?v=1618';
import { modeField } from './mode.js?v=1618';

const GRAVITY = 9.8;
const AIR_DRAG = 1.4e-4;       // 二次阻力基准（1/m）
const SPIN_AIR_DAMP = 0.18;    // 自旋角速度的空气阻力矩衰减（1/s）：高空翻滚逐渐变慢
const WATER_DRAG = 3.2;        // 入水后的线性阻力（1/s）
const SINK_SPEED = -2.4;       // 水中下沉终速（m/s）：金属残骸缓慢下沉
const WRECK_HIT_MIN_SPEED = 12;   // 低于这个速度的碎片不造成伤害（落地滚动的碎片不该杀人）
const WRECK_HIT_R = 3.3;       // 单位受击半径（近似包围球）
const GROUND_WRECK_MAX = 12;   // v3.59：坦克 / 防空车残骸各自的上限（超过就移除同类最旧的一具，与旧坦克一致）
const DEBRIS_MAX = 40;
const SINKER_MAX = 8;

const GROUND_WRECKS = [];      // 烧黑的地面/坦克残骸
const DEBRIS = [];             // 空中解体碎片（物理掉落）
const SINKERS = [];            // 完整入水下沉的飞机 / 直升机
const deathMark = new Set();   // 已经生成过残骸的实体 id（复活后清除）
const deathSeq = Object.create(null);   // 每个实体第几次死亡（决定碎片随机种子）

const _v1 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _m1 = new THREE.Matrix4();

/* ================= 随机（确定性：同一实体第 n 次死亡在各端生成同样形状/冲量的碎片） ================= */
function hashId(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function rng32(seed) {
  let a = (seed >>> 0) || 1;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ================= 水面 / 地表辅助 ================= */
export function isWaterEntryAt(pos, ent) {
  if (ent && ent.__waterEntry) return true;
  if (!pos || pos.y > 4.2) return false;
  if (!world || typeof world.isWaterAt !== 'function') return false;
  return world.isWaterAt(pos.x, pos.z);
}
function waterYAt(x, z) {
  return (world && typeof world.waterYAt === 'function') ? world.waterYAt(x, z) : 0;
}

/* 残骸落点的支撑面：建筑屋顶/平台甲板（只认从上方落下来的）→ 水面 → 地形。
   返回 { water, y }。 */
function supportAt(x, z, yFrom) {
  let top = -Infinity;
  if (world && world.colliders) {
    for (let i = 0; i < world.colliders.length; i++) {
      const c = world.colliders[i];
      if (c.s === 1) {
        if (Math.abs(x - c.x) <= c.hx && Math.abs(z - c.z) <= c.hz && yFrom >= c.h - 0.6 && c.h > top) top = c.h;
      } else if (c.s === 2) {
        if (Math.abs(x - c.x) <= c.hx && Math.abs(z - c.z) <= c.hz && yFrom >= c.y1 - 0.6 && c.y1 > top) top = c.y1;
      }
    }
  }
  if (top > -Infinity) return { water: false, y: top };
  if (world && typeof world.isWaterAt === 'function' && world.isWaterAt(x, z)) {
    return { water: true, y: waterYAt(x, z) };
  }
  let y = (world && typeof world.groundAt === 'function') ? world.groundAt(x, z)
    : ((world && typeof world.groundY === 'function') ? world.groundY(x, z) : 0);
  if (!Number.isFinite(y) || y < 0) y = 0;
  return { water: false, y };
}

/* ================= 飞行载具速度（解体冲量 / 入水惯性用） ================= */
export function aircraftVelocity(ent, model) {
  if (ent && ent.vel && ent.vel.isVector3) return ent.vel.clone();
  if (ent && ent.estVel && ent.estVel.isVector3) return ent.estVel.clone();
  const sp = Number(ent && (ent.speed !== undefined ? ent.speed : (ent.bot && ent.bot.speed))) || 0;
  const q = (model && model.group) ? model.group.quaternion : (ent && ent.plane ? ent.plane.group.quaternion : _q1.identity());
  return new THREE.Vector3(0, 0, -1).applyQuaternion(q).multiplyScalar(sp);
}

/* ================= 死亡入口 ================= */
export function onGroundDeath(id, opts) {
  const o = opts || {};
  if (!id || deathMark.has(id)) return;
  const group = o.group;
  if (!group) return;
  deathMark.add(id);
  spawnCharred(id, group, o.pos || group.position, !!o.isTank);
}

export function onAircraftDeath(id, opts) {
  const o = opts || {};
  if (!id || deathMark.has(id)) return;
  const group = o.group || (o.model && o.model.group);
  if (!group) return;
  deathMark.add(id);
  const pos = (o.pos ? o.pos.clone() : group.position.clone());
  const quat = (o.quat ? o.quat.clone() : group.quaternion.clone());
  const vel = (o.vel ? o.vel.clone() : aircraftVelocity(o.ent || null, o.model || { group }));
  const waterEntry = (o.waterEntry !== undefined) ? !!o.waterEntry : isWaterEntryAt(pos, o.ent);
  if (waterEntry) addSinker(group, pos, quat, vel);
  else spawnDebris(id, group, pos, quat, vel);
}

function refreshAlive() {
  if ((me && me.alive) || (meAAGun && meAAGun.alive)) deathMark.delete(myPeerId);
  for (const id in planes) if (planes[id] && planes[id].alive) deathMark.delete(id);
  for (const id in aaguns) if (aaguns[id] && aaguns[id].alive) deathMark.delete(id);
}

/* ================= 地面载具：烧黑残骸（原坦克残骸搬过来） ================= */
const BURNT = [
  new THREE.MeshStandardMaterial({ color: 0x1c1a17, metalness: 0.24, roughness: 0.90 }),
  new THREE.MeshStandardMaterial({ color: 0x2c2823, metalness: 0.32, roughness: 0.84 }),
  new THREE.MeshStandardMaterial({ color: 0x100f0d, metalness: 0.12, roughness: 0.96 }),
];
const _smokeGeo = new THREE.SphereGeometry(1.15, 7, 5);

function spawnCharred(id, model, pos, isTank) {
  const src = model.group || model;
  const g = src.clone(true);
  g.position.copy(src.position);
  g.quaternion.copy(src.quaternion);
  g.scale.copy(src.scale);
  g.visible = true;
  let k = 0;
  g.traverse((o) => {
    if (!o.isMesh) return;
    o.material = BURNT[k++ % 3];
    o.castShadow = true; o.receiveShadow = true;
  });
  /* 坦克：炮塔歪掉 / 炮管下垂（原逻辑保留）；防空车只变黑，保持轮廓 */
  if (isTank) {
    const tu = g.getObjectByName('turret');
    if (tu) { tu.rotation.y += (Math.random() - 0.5) * 1.5; tu.rotation.z = 0.05 + Math.random() * 0.06; }
    const gu = g.getObjectByName('guns');
    if (gu) gu.rotation.x = -0.10 - Math.random() * 0.08;
  }
  scene.add(g);

  const smoke = new THREE.Mesh(_smokeGeo, new THREE.MeshBasicMaterial({
    color: 0x24272b, transparent: true, opacity: 0.34, depthWrite: false,
  }));
  smoke.position.set(pos.x, pos.y + 3.6, pos.z);
  scene.add(smoke);

  /* 实心碰撞盒（挡车、挡子弹/炮弹，s:1）。
     v3.59：**防空车残骸也加碰撞**（用户要求，之前只做视觉）。
     占空间的问题改由「全岛随机复活」解决（见 units.js）：地图不再有固定炮位，
     重生时在全岛挑没残骸、没队友的空位；同类残骸超过 GROUND_WRECK_MAX 具就清掉最旧的。 */
  const hx = isTank ? 2.15 : 1.75;
  const hz = isTank ? 3.35 : 2.35;
  const hh = isTank ? 3.05 : 2.65;
  const col = { s: 1, x: pos.x, z: pos.z, hx, hz, h: pos.y + hh, __wreck: id };
  if (world && world.colliders) world.colliders.push(col);

  GROUND_WRECKS.push({ id, g, col, solid: true, smoke, t: Math.random() * 4, pos: pos.clone(), isTank });
  /* 按种类限数：坦克与防空车各算各的，超过上限就移除同类最旧的一具（连同碰撞盒） */
  const same = GROUND_WRECKS.filter((w) => w.isTank === isTank);
  while (same.length > GROUND_WRECK_MAX) {
    const w = same.shift();
    const idx = GROUND_WRECKS.indexOf(w);
    if (idx >= 0) GROUND_WRECKS.splice(idx, 1);
    if (w.g.parent) w.g.parent.remove(w.g);
    if (w.smoke.parent) w.smoke.parent.remove(w.smoke);
    if (w.col && world && world.colliders) { const i = world.colliders.indexOf(w.col); if (i >= 0) world.colliders.splice(i, 1); }
  }
}

function updateGroundWrecks(dt) {
  for (let i = 0; i < GROUND_WRECKS.length; i++) {
    const w = GROUND_WRECKS[i];
    w.t += dt;
    const ph = w.t % 5.5;
    w.smoke.position.y = w.pos.y + 3.4 + ph * 1.5;
    w.smoke.scale.setScalar(0.8 + ph * 0.28);
    w.smoke.material.opacity = Math.max(0, 0.36 - ph * 0.062);
    w.smoke.position.x = w.g.position.x + Math.sin(w.t * 0.6) * 0.7;
    w.smoke.position.z = w.g.position.z + Math.cos(w.t * 0.5) * 0.7;
  }
}

/* ================= 飞行载具：解体碎片 ================= */
/* 把一个已合批的载具模型按三角面质心拆成若干部位：
   每个部位 = 一个 Group（含若干个子 Mesh，几何顶点相对部位中心，便于绕自身重心旋转）。 */
function classifyRegion(cx, cy, cz, meshName, isHeli) {
  if (isHeli) {
    if (meshName === 'heli-rotor') return 'rotor';
    if (meshName === 'heli-tail' || meshName === 'heli-tailrotor') return 'tail';
    if (meshName === 'heli-gun') return 'core';
    if (meshName === 'heli-shotpod') return cx < 0 ? 'left' : 'right';
    if (cz > 1.25) return 'tail';
    if (cx < -0.78 && cz < 1.5) return 'left';
    if (cx > 0.78 && cz < 1.5) return 'right';
    return 'core';
  }
  if (meshName === 'plane-prop') return 'prop';
  if (cz > 2.15) return 'tail';
  if (cx < -1.15) return 'wingL';
  if (cx > 1.15) return 'wingR';
  return 'core';
}

function splitModel(root, isHeli) {
  root.updateMatrixWorld(true);
  const inv = _m1.copy(root.matrixWorld).invert().clone();
  const regions = new Map();
  root.traverse((o) => {
    if (!o.isMesh || !o.visible) return;
    const g = o.geometry;
    if (!g || !g.attributes || !g.attributes.position) return;
    const mat = o.material;
    if (!mat || Array.isArray(mat)) return;
    const posA = g.attributes.position, norA = g.attributes.normal, uvA = g.attributes.uv;
    const m = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
    const nm = new THREE.Matrix3().getNormalMatrix(m);
    const n = posA.count;
    const lp = new Float32Array(n * 3), ln = norA ? new Float32Array(n * 3) : null, luv = uvA ? new Float32Array(n * 2) : null;
    for (let i = 0; i < n; i++) {
      _v1.fromBufferAttribute(posA, i).applyMatrix4(m);
      lp[i * 3] = _v1.x; lp[i * 3 + 1] = _v1.y; lp[i * 3 + 2] = _v1.z;
      if (norA) {
        _v1.fromBufferAttribute(norA, i).applyMatrix3(nm).normalize();
        ln[i * 3] = _v1.x; ln[i * 3 + 1] = _v1.y; ln[i * 3 + 2] = _v1.z;
      }
      if (uvA) { luv[i * 2] = uvA.getX(i); luv[i * 2 + 1] = uvA.getY(i); }
    }
    const idx = g.index ? g.index.array : null;
    const triN = idx ? ((idx.length / 3) | 0) : ((n / 3) | 0);
    const name = o.name || '';
    for (let t = 0; t < triN; t++) {
      const i0 = idx ? idx[t * 3] : t * 3;
      const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
      const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      const cx = (lp[i0 * 3] + lp[i1 * 3] + lp[i2 * 3]) / 3;
      const cy = (lp[i0 * 3 + 1] + lp[i1 * 3 + 1] + lp[i2 * 3 + 1]) / 3;
      const cz = (lp[i0 * 3 + 2] + lp[i1 * 3 + 2] + lp[i2 * 3 + 2]) / 3;
      const key = classifyRegion(cx, cy, cz, name, isHeli);
      let reg = regions.get(key);
      if (!reg) { reg = { mats: new Map(), tri: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }; regions.set(key, reg); }
      reg.tri++;
      for (const ii of [i0, i1, i2]) {
        const x = lp[ii * 3], y = lp[ii * 3 + 1], z = lp[ii * 3 + 2];
        if (x < reg.min[0]) reg.min[0] = x; if (y < reg.min[1]) reg.min[1] = y; if (z < reg.min[2]) reg.min[2] = z;
        if (x > reg.max[0]) reg.max[0] = x; if (y > reg.max[1]) reg.max[1] = y; if (z > reg.max[2]) reg.max[2] = z;
      }
      let bk = reg.mats.get(mat);
      if (!bk) { bk = { pos: [], nor: [], uv: [] }; reg.mats.set(mat, bk); }
      for (const ii of [i0, i1, i2]) {
        bk.pos.push(lp[ii * 3], lp[ii * 3 + 1], lp[ii * 3 + 2]);
        if (ln) bk.nor.push(ln[ii * 3], ln[ii * 3 + 1], ln[ii * 3 + 2]);
        if (luv) bk.uv.push(luv[ii * 2], luv[ii * 2 + 1]);
      }
    }
  });

  const out = [];
  for (const [key, reg] of regions) {
    if (reg.tri < 6) continue;
    const cx = (reg.min[0] + reg.max[0]) / 2;
    const cy = (reg.min[1] + reg.max[1]) / 2;
    const cz = (reg.min[2] + reg.max[2]) / 2;
    let maxR2 = 0;
    for (const [, bk] of reg.mats) {
      const p = bk.pos;
      for (let i = 0; i < p.length; i += 3) {
        const dx = p[i] - cx, dy = p[i + 1] - cy, dz = p[i + 2] - cz;
        const dd = dx * dx + dy * dy + dz * dz;
        if (dd > maxR2) maxR2 = dd;
      }
    }
    const grp = new THREE.Group();
    for (const [mat, bk] of reg.mats) {
      const nv = bk.pos.length / 3;
      const pa = new Float32Array(bk.pos.length);
      for (let i = 0; i < bk.pos.length; i += 3) {
        pa[i] = bk.pos[i] - cx; pa[i + 1] = bk.pos[i + 1] - cy; pa[i + 2] = bk.pos[i + 2] - cz;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pa, 3));
      if (bk.nor.length === bk.pos.length) geo.setAttribute('normal', new THREE.Float32BufferAttribute(bk.nor, 3));
      else geo.computeVertexNormals();
      if (bk.uv.length === nv * 2) geo.setAttribute('uv', new THREE.Float32BufferAttribute(bk.uv, 2));
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true; mesh.receiveShadow = false;
      grp.add(mesh);
    }
    out.push({ key, grp, center: new THREE.Vector3(cx, cy, cz), radius: Math.sqrt(maxR2) });
  }
  return out;
}

function spawnDebris(id, group, pos, quat, vel) {
  const isHeli = !!(group.userData && group.userData.__heli);
  /* 模型没有显式标记时按几何/名字判断：直升机有 'heli-*' 网格名或 propAxis='y' */
  let heli = isHeli;
  if (!heli) {
    group.traverse((o) => { if (o.isMesh && typeof o.name === 'string' && o.name.indexOf('heli-') === 0) heli = true; });
  }
  let parts = [];
  try { parts = splitModel(group, heli); } catch (e) { parts = []; }
  if (!parts.length && group.parent) {
    /* 极端兜底：模型不可拆时用整机克隆当一块残骸 */
    const g = group.clone(true); g.visible = true;
    parts = [{ key: 'core', grp: g, center: new THREE.Vector3(), radius: 2.2 }];
  }
  const seq = (deathSeq[id] = (deathSeq[id] || 0) + 1);
  const rand = rng32((hashId(String(id)) ^ Math.imul(seq, 0x9e3779b1) ^ Math.imul((STATE.roundNum || 0) + 1, 7919)) >>> 0);
  let added = 0;
  for (const part of parts) {
    const local = part.center;
    const worldCenter = local.clone().applyQuaternion(quat).add(pos);
    const obj = part.grp;
    obj.position.copy(worldCenter);
    obj.quaternion.copy(quat);
    scene.add(obj);
    /* 冲量：载具原有动量 + 沿"离开机体中心"方向的爆炸冲量 + 少量随机 */
    const outDir = local.lengthSq() > 0.04 ? local.clone().normalize().applyQuaternion(quat) : new THREE.Vector3(rand() - 0.5, rand() * 0.5, rand() - 0.5).normalize();
    const outSpeed = 5 + rand() * 9 + (part.radius < 0.9 ? 4 : 0);
    const v = vel.clone().multiplyScalar(0.94 + rand() * 0.08);
    v.addScaledVector(outDir, outSpeed);
    v.y += 1.5 + rand() * 5;
    v.x += (rand() - 0.5) * 3;
    v.z += (rand() - 0.5) * 3;
    const axis = new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5);
    if (axis.lengthSq() < 1e-4) axis.set(1, 0.3, 0.2);
    axis.normalize();
    const spin = 1.2 + rand() * 3.6;
    DEBRIS.push({
      obj, pos: worldCenter.clone(), prev: worldCenter.clone(), vel: v,
      axis, spin, spinAngle: rand() * 6.283, r: Math.max(0.45, Math.min(3.0, part.radius)),
      ownerId: id, age: 0, settled: false, inWater: false, waterT: 0, hitSet: new Set(), cls: part.key,
    });
    added++;
  }
  if (!added) return;
  while (DEBRIS.length > DEBRIS_MAX) {
    let idx = DEBRIS.findIndex((c) => c.settled || c.inWater);
    if (idx < 0) idx = 0;
    removeDebris(idx);
  }
}

function removeDebris(i) {
  const c = DEBRIS[i];
  if (!c) return;
  if (c.obj.parent) c.obj.parent.remove(c.obj);
  /* 只销毁自己新建的几何（材质是原模型的共享材质，不能 dispose） */
  c.obj.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
  DEBRIS.splice(i, 1);
}

function segDistToPoint(ax, ay, az, bx, by, bz, px, py, pz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const l2 = dx * dx + dy * dy + dz * dz || 1e-6;
  let t = ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / l2;
  t = t < 0 ? 0 : (t > 1 ? 1 : t);
  const qx = ax + dx * t, qy = ay + dy * t, qz = az + dz * t;
  return Math.hypot(px - qx, py - qy, pz - qz);
}

function collectVictims() {
  const out = [];
  if (meIsAAGun) {
    if (meAAGun && meAAGun.alive && myAAGun) { const p = myAAGun.group.position; out.push({ id: myPeerId, x: p.x, y: p.y + 1.4, z: p.z, r: WRECK_HIT_R }); }
  } else if (me && me.alive && myPlane) {
    const p = myPlane.group.position; out.push({ id: myPeerId, x: p.x, y: p.y, z: p.z, r: WRECK_HIT_R + 0.4 });
  }
  for (const id in planes) {
    const pl = planes[id];
    if (!pl || !pl.alive || !pl.plane) continue;
    const p = pl.plane.group.position; out.push({ id, x: p.x, y: p.y, z: p.z, r: WRECK_HIT_R + 0.4 });
  }
  for (const id in aaguns) {
    const ag = aaguns[id];
    if (!ag || !ag.alive || !ag.aagun) continue;
    const p = ag.aagun.group.position; out.push({ id, x: p.x, y: p.y + 1.4, z: p.z, r: WRECK_HIT_R });
  }
  return out;
}

function updateDebris(dt, api) {
  const authority = !!(api && api.authority);
  const n = DEBRIS.length;
  let victims = null;
  for (let i = n - 1; i >= 0; i--) {
    const c = DEBRIS[i];
    if (!c) continue;
    c.age += dt;
    if (c.inWater) {
      /* 入水后：水阻线性减速 + 缓慢下沉（重力 ≈ 浮力 + 阻力） */
      c.waterT += dt;
      const k = Math.exp(-WATER_DRAG * dt);
      c.vel.x *= k; c.vel.z *= k;
      c.vel.y += (SINK_SPEED - c.vel.y) * Math.min(1, dt * 2.4);
      c.pos.addScaledVector(c.vel, dt);
      if (c.spin > 0.01) { _q1.setFromAxisAngle(c.axis, c.spin * 0.25 * dt); c.obj.quaternion.premultiply(_q1); }
      c.obj.position.copy(c.pos);
      const wy = waterYAt(c.pos.x, c.pos.z);
      if (c.waterT > 3.4 || c.pos.y < wy - 9 - c.r) removeDebris(i);
      continue;
    }
    if (c.settled) continue;

    /* 空中（v3.64 气动姿态）：重力 + 二次空气阻力；不规则碎块翻滚时迎风面积随转角周期变化，
       阻力在 0.5~1.29 倍间脉动（均值 0.5 + 0.7854·(2/π) ≈ 1.0，平均轨迹与原版一致、与帧率解耦）；
       自旋角速度受空气阻力矩阻尼缓慢衰减，而不是无限恒速自旋。 */
    c.prev.copy(c.pos);
    const sp0 = c.vel.length();
    c.spinAngle = (c.spinAngle || 0) + c.spin * dt;
    if (sp0 > 0.01) {
      const kAir = AIR_DRAG * (0.5 + 0.7854 * Math.abs(Math.sin(c.spinAngle)));
      c.vel.multiplyScalar(1 / (1 + kAir * sp0 * dt));
    }
    c.vel.y -= GRAVITY * dt;
    c.pos.addScaledVector(c.vel, dt);
    if (c.spin > 0.01) {
      if (sp0 > 0.2) { _q1.setFromAxisAngle(c.axis, c.spin * dt); c.obj.quaternion.premultiply(_q1); }
      c.spin *= Math.exp(-SPIN_AIR_DAMP * dt);
    }

    /* 砸中其它存活单位（只由权威端结算：房主 / 练习本地） */
    if (authority && c.age > 0.02 && sp > WRECK_HIT_MIN_SPEED && c.hitSet.size < 4) {
      if (!victims) victims = collectVictims();
      for (let vi = 0; vi < victims.length; vi++) {
        const v = victims[vi];
        if (v.id === c.ownerId || c.hitSet.has(v.id)) continue;
        const d = segDistToPoint(c.prev.x, c.prev.y, c.prev.z, c.pos.x, c.pos.y, c.pos.z, v.x, v.y, v.z);
        if (d > v.r + c.r * 0.55) continue;
        c.hitSet.add(v.id);
        const dmg = Math.max(4, Math.min(26, Math.round(4 + sp * 0.09 + c.r * 2.4)));
        c.vel.multiplyScalar(0.74);   // 一部分动能传给被砸目标
        if (api && api.settleWreckHit) api.settleWreckHit(c.ownerId || '', v.id, dmg, c.pos);
        break;
      }
    }

    /* 支撑面：高空建筑屋顶 / 平台甲板 / 水面 / 地面 */
    const info = supportAt(c.pos.x, c.pos.z, c.prev.y);
    if (info.water) {
      if (c.pos.y <= info.y + c.r * 0.25) {
        c.pos.y = info.y + 0.04;
        c.inWater = true;
        c.waterT = 0;
        c.prev.copy(c.pos);
        effects.waterSplash(_v1.set(c.pos.x, info.y + 0.06, c.pos.z), 'large');
        if (c.spin > 0.01) { _q1.setFromAxisAngle(c.axis, c.spin * 0.1 * dt); c.obj.quaternion.premultiply(_q1); }
      }
    } else if (c.pos.y - c.r * 0.35 <= info.y) {
      /* 落地：停住并留在原地（直到回合结束 / 超出数量上限被回收） */
      c.pos.y = info.y + Math.max(0.12, c.r * 0.28);
      c.vel.set(0, 0, 0);
      c.settled = true;
    }
    c.obj.position.copy(c.pos);
  }
}

/* ================= 飞机 / 直升机落水：整机入水下沉（不爆炸） ================= */
function addSinker(group, pos, quat, vel) {
  const obj = group.clone(true);
  obj.visible = true;
  obj.position.copy(pos);
  obj.quaternion.copy(quat);
  scene.add(obj);
  const v = vel.clone();
  if (v.y > -7) v.y = -8 - Math.random() * 3;   // 入水瞬间有向下的冲势
  const s = {
    obj, pos: pos.clone(), prev: pos.clone(), vel: v,
    axis: new THREE.Vector3(1, 0, 0), spin: 0.18 + Math.random() * 0.22,
    entered: false, age: 0, underT: 0, waterY: 0,
  };
  const wy = waterYAt(pos.x, pos.z);
  if (pos.y <= wy + 0.25) {
    s.entered = true; s.waterY = wy; s.pos.y = wy + 0.04;
    obj.position.copy(s.pos);
    effects.waterSplash(_v1.set(pos.x, wy + 0.06, pos.z), 'large');
  }
  SINKERS.push(s);
  while (SINKERS.length > SINKER_MAX) {
    const old = SINKERS.shift();
    if (old.obj.parent) old.obj.parent.remove(old.obj);
  }
}

function updateSinkers(dt) {
  for (let i = SINKERS.length - 1; i >= 0; i--) {
    const s = SINKERS[i];
    s.age += dt;
    if (!s.entered) {
      s.vel.y -= GRAVITY * dt;
      const sp = s.vel.length();
      if (sp > 0.01) s.vel.multiplyScalar(1 / (1 + 1.2e-4 * sp * dt));
      s.pos.addScaledVector(s.vel, dt);
      const wy = waterYAt(s.pos.x, s.pos.z);
      if (s.pos.y <= wy + 0.18) {
        s.entered = true; s.underT = 0; s.waterY = wy;
        s.pos.y = wy + 0.02;
        effects.waterSplash(_v1.set(s.pos.x, wy + 0.06, s.pos.z), 'large');
        /* 入水：水平速度被水阻吃掉大半，垂直速度保留向下 */
        s.vel.x *= 0.38; s.vel.z *= 0.38; s.vel.y = Math.min(s.vel.y, -3.2);
      }
      if (Math.abs(s.spin) > 0.01) { _q1.setFromAxisAngle(s.axis, s.spin * dt); s.obj.quaternion.premultiply(_q1); }
    } else {
      s.underT += dt;
      const k = Math.exp(-3.0 * dt);
      s.vel.x *= k; s.vel.z *= k;
      s.vel.y += (SINK_SPEED - s.vel.y) * Math.min(1, dt * 2.2);
      s.pos.addScaledVector(s.vel, dt);
      if (Math.abs(s.spin) > 0.01) { _q1.setFromAxisAngle(s.axis, s.spin * 0.35 * dt); s.obj.quaternion.premultiply(_q1); }
      if (s.underT > 4.2 || s.pos.y < s.waterY - 13) {
        if (s.obj.parent) s.obj.parent.remove(s.obj);
        SINKERS.splice(i, 1);
        continue;
      }
    }
    s.obj.position.copy(s.pos);
  }
}

/* ================= 每帧更新 / 清理 / 查询 ================= */
export function updateWreckSystem(dt, api) {
  const step = Math.min(Math.max(dt || 0.016, 0), 0.05);
  refreshAlive();
  updateGroundWrecks(step);
  updateDebris(step, api);
  updateSinkers(step);
}

export function clearWrecks() {
  for (const w of GROUND_WRECKS) {
    if (w.g.parent) w.g.parent.remove(w.g);
    if (w.smoke.parent) w.smoke.parent.remove(w.smoke);
    if (w.col && world && world.colliders) { const i = world.colliders.indexOf(w.col); if (i >= 0) world.colliders.splice(i, 1); }
  }
  GROUND_WRECKS.length = 0;
  while (DEBRIS.length) removeDebris(DEBRIS.length - 1);
  for (const s of SINKERS) if (s.obj.parent) s.obj.parent.remove(s.obj);
  SINKERS.length = 0;
  deathMark.clear();
  for (const k in deathSeq) delete deathSeq[k];
}

export function wreckCount() { return GROUND_WRECKS.length + DEBRIS.length + SINKERS.length; }

/* 地面重生避让：查询某点附近是否有烧黑残骸（坦克 / 防空车残骸都有碰撞盒） */
export function wreckNear(x, z, r) {
  for (let i = 0; i < GROUND_WRECKS.length; i++) {
    const w = GROUND_WRECKS[i];
    const p = w.pos;
    if (Math.hypot(p.x - x, p.z - z) < r) return true;
  }
  return false;
}

/* 调试 / 自动化测试用 */
export function wreckDebug() {
  return {
    ground: GROUND_WRECKS.length,
    debris: DEBRIS.length,
    debrisAir: DEBRIS.filter((c) => !c.settled && !c.inWater).length,
    debrisWater: DEBRIS.filter((c) => c.inWater).length,
    debrisSettled: DEBRIS.filter((c) => c.settled).length,
    sinkers: SINKERS.length,
    sinkerSample: SINKERS.slice(0, 3).map((s) => ({
      x: +s.pos.x.toFixed(1), y: +s.pos.y.toFixed(1), z: +s.pos.z.toFixed(1), entered: s.entered, underT: +s.underT.toFixed(2),
    })),
    debrisSample: DEBRIS.slice(0, 6).map((c) => ({
      x: +c.pos.x.toFixed(1), y: +c.pos.y.toFixed(1), z: +c.pos.z.toFixed(1),
      vy: +c.vel.y.toFixed(1), sp: +c.vel.length().toFixed(1), settled: c.settled, water: c.inWater, r: +c.r.toFixed(2), cls: c.cls,
    })),
  };
}
