// js/modes/heli/maps/base.js —— 直升机模式的独立副本（与 aavs/maps/base.js 同源；改地形时两处一起改） — 军事基地小岛（防空车玩法地图，紧凑型）
import * as THREE from 'three';
import { rand, setupSun, makeOcean, makeGroundTexture, worldUV, prng, withSeed, hashStr, burn } from '../../../world/common.js?v=1616';
import { mergeGeos } from '../../../modelkit.js?v=1616';

// 真实机场跑道贴图：边线/中线虚线/跑道号码/接地带标线/瞄准点/橡胶痕迹
function makeRunwayTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 2048;
  const g = c.getContext('2d');
  // 沥青底色 + 颗粒噪点
  g.fillStyle = '#3d3f43';
  g.fillRect(0, 0, 256, 2048);
  for (let i = 0; i < 900; i++) {
    g.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.06)';
    g.fillRect(Math.random() * 256, Math.random() * 2048, 3, 3);
  }
  // 两端着陆橡胶痕迹（黑色渐变）
  for (const [sy, dir] of [[340, 1], [1708, -1]]) {
    const grd = g.createLinearGradient(0, sy, 0, sy + dir * 300);
    grd.addColorStop(0, 'rgba(15,15,17,0.5)');
    grd.addColorStop(1, 'rgba(15,15,17,0)');
    g.fillStyle = grd;
    g.fillRect(55, dir > 0 ? sy : sy - 300, 146, 300);
  }
  const W = '#e8e8e0';
  // 左右边线
  g.fillStyle = W;
  g.fillRect(24, 0, 7, 2048);
  g.fillRect(225, 0, 7, 2048);
  // 中线虚线
  for (let y = 130; y < 1930; y += 92) g.fillRect(122, y, 12, 52);
  // 跑道号码（36 北端 / 18 南端，两端倒置）
  g.font = 'bold 100px "Arial Black", Arial, sans-serif';
  g.textAlign = 'center';
  g.fillText('36', 128, 245);
  g.save();
  g.translate(128, 1808); g.rotate(Math.PI);
  g.fillText('18', 0, -10);
  g.restore();
  // 接地带标线（每侧3组，1/2/3条渐进）
  for (const side of [62, 176]) {
    for (let gi = 1; gi <= 3; gi++) {
      const y = 420 + (gi - 1) * 170;
      for (let k = 0; k < gi; k++) {
        const off = (k - (gi - 1) / 2) * 18;
        g.fillRect(side - 5 + off, y, 9, 66);
      }
    }
    // 对称南端
    for (let gi = 1; gi <= 3; gi++) {
      const y = 1628 - (gi - 1) * 170;
      for (let k = 0; k < gi; k++) {
        const off = (k - (gi - 1) / 2) * 18;
        g.fillRect(side - 5 + off, y - 66, 9, 66);
      }
    }
  }
  // 瞄准点（两侧大白块）
  g.fillRect(58, 940, 46, 110);
  g.fillRect(152, 940, 46, 110);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}

// 防空车点位（7 个）——main.js 的 aagunSpawnPos 按此布置防空车阵营
export const AAGUN_SPAWNS = [
  { x: -90, z: -60 },    // 1 跑道西侧
  { x: 90, z: -60 },     // 2 跑道东侧
  { x: -90, z: 210 },    // 3
  { x: 90, z: 210 },     // 4
  { x: -90, z: -280 },   // 5
  { x: 90, z: -280 },    // 6
  { x: 0, z: 385 }       // 7 北端
];

function buildBase(root, colliders, dynamic, sunDir, quality) {
  root.add(new THREE.HemisphereLight(0xd6e6ff, 0x8a947c, 1.6));   // 背光面靠它托底，太低会在 ACES 下压成死黑
  root.add(setupSun(sunDir, {
    color: 0xfff0d8, intensity: 2.1, dist: 900,
    shadows: quality && quality.shadows, mapSize: quality ? quality.shadowSize : 0, half: 480
  }));

  // 小岛（紧凑：约两艘航母级面积）
  const ground = new THREE.Mesh(
    new THREE.CircleGeometry(420, 48),
    new THREE.MeshStandardMaterial({ color: 0x7a8a5a, roughness: 0.95 })
  );
  ground.rotation.x = -Math.PI / 2;
  root.add(ground);

  // 水域环绕（PBR 低粗糙度反射天空）
  const water = new THREE.Mesh(
    new THREE.RingGeometry(420, 3200, 48),
    new THREE.MeshStandardMaterial({ color: 0x1a4a6a, roughness: 0.16, metalness: 0.05, envMapIntensity: 0.85 })
  );
  water.rotation.x = -Math.PI / 2;
  water.position.y = -1.5;
  root.add(water);

  // 混凝土场坪（基地主体）
  const padMat = new THREE.MeshStandardMaterial({ color: 0x8a8a86, roughness: 0.9 });
  const pad = new THREE.Mesh(new THREE.CircleGeometry(385, 40), padMat);
  pad.rotation.x = -Math.PI / 2;
  pad.position.y = 0.18;
  root.add(pad);

  // ===== 跑道（铺满大半张地图，真实机场标线贴图） =====
  const runway = new THREE.Mesh(
    new THREE.PlaneGeometry(46, 680),
    new THREE.MeshStandardMaterial({ map: makeRunwayTexture(), roughness: 0.92 })
  );
  runway.rotation.x = -Math.PI / 2;
  runway.position.set(0, 0.26, 0);
  root.add(runway);
  // 跑道两侧滑行道边线（黄色）
  const taxiMat = new THREE.MeshBasicMaterial({ color: 0xd8b83a });
  for (const tx of [-33, 33]) {
    const taxi = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.02, 620), taxiMat);
    taxi.position.set(tx, 0.24, 0);
    root.add(taxi);
  }
  // 滑行道（跑道两侧混凝土带）
  const taxiways = [];
  for (const tx of [-68, 68]) {
    const taxiway = new THREE.Mesh(new THREE.PlaneGeometry(40, 620), padMat);
    taxiway.rotation.x = -Math.PI / 2;
    taxiway.position.set(tx, 0.2, 0);
    root.add(taxiway);
    taxiways.push(taxiway);
  }

  // 材质（机库双面：拱形壳与挡板从任何角度都可见，避免"只剩一半"的透明感）
  const conMat = new THREE.MeshStandardMaterial({ color: 0x9a9a92, roughness: 0.85 });
  const hangarMat = new THREE.MeshStandardMaterial({ color: 0xb4b4aa, roughness: 0.85, side: THREE.DoubleSide });   // 原来 0x6f6f68 在背光面几乎全黑
  const greenMat = new THREE.MeshStandardMaterial({ color: 0x4a5a3a, roughness: 0.9 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0x5c5f66, metalness: 0.6, roughness: 0.5 });
  const tankMat = new THREE.MeshStandardMaterial({ color: 0x8a989e, metalness: 0.25, roughness: 0.55 });
  const treeMat = new THREE.MeshStandardMaterial({ color: 0x3a5a3a, roughness: 0.9 });

  // 机库（横放完整圆柱 ×2，滑行道外侧；下半圆柱埋入地面，避免"只剩一半"）
  // 机库断面：两侧直墙到 11m + 半圆拱（原来是整根圆柱，下半截鼓出来像尖底）
  const archShape = (r) => {
    const sh = new THREE.Shape();
    sh.moveTo(-r, 0); sh.lineTo(r, 0); sh.lineTo(r, 11);
    sh.absarc(0, 11, r, 0, Math.PI, false);
    sh.lineTo(-r, 0);
    return sh;
  };
  const hangarGeo = new THREE.ExtrudeGeometry(archShape(11), { depth: 24, bevelEnabled: false, curveSegments: 24 });
  hangarGeo.rotateY(Math.PI / 2); hangarGeo.translate(-12, 0, 0);   // 沿 X 轴放 24m，底边贴地
  for (const [hx, hz] of [[-135, -170], [135, -170]]) {
    const hang = new THREE.Mesh(hangarGeo, hangarMat);   // 几何已摆好：沿 X 24m、底边贴地、拱心在 11m
    hang.position.set(hx, 0, hz);
    root.add(hang);
    // 两端由门板封口（下面建），无需额外挡板
    colliders.push({ s: 1, x: hx, z: hz, hx: 14, hz: 16, h: 14 });
  }

  // 塔台（跑道南端，高层建筑）
  const towerBase = new THREE.Mesh(new THREE.BoxGeometry(10, 20, 10), conMat);
  towerBase.position.set(85, 10, -390);
  root.add(towerBase);
  const towerTop = new THREE.Mesh(new THREE.BoxGeometry(13, 5, 13), metalMat);
  towerTop.position.set(85, 23, -390);
  root.add(towerTop);
  const towerRoof = new THREE.Mesh(new THREE.BoxGeometry(14, 0.8, 14), conMat);
  towerRoof.position.set(85, 26, -390);
  root.add(towerRoof);
  colliders.push({ s: 1, x: 85, z: -390, hx: 7, hz: 7, h: 26 });

  // 雷达站（西北角）
  const radTower = new THREE.Mesh(new THREE.CylinderGeometry(2, 3.2, 30, 8), conMat);
  radTower.position.set(-170, 15, 340);
  root.add(radTower);
  const radDish = new THREE.Mesh(new THREE.CylinderGeometry(7, 7, 1.2, 12), metalMat);
  radDish.rotation.x = Math.PI / 2 - 0.35;
  radDish.position.set(-170, 31, 340);
  root.add(radDish);
  colliders.push({ s: 0, v: new THREE.Vector3(-170, 8, 340), r: 5 });

  // 油罐区（东侧 ×3）
  for (const [tx, tz] of [[155, 215], [155, 265], [155, 315]]) {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(9, 9, 17, 12), tankMat);
    tank.position.set(tx, 8.5, tz);
    root.add(tank);
    const lid = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, 0.8, 8), metalMat);
    lid.position.set(tx, 17.4, tz);
    root.add(lid);
    colliders.push({ s: 0, v: new THREE.Vector3(tx, 8, tz), r: 10 });
  }

  // 碉堡（对角 ×2）
  for (const [bx, bz] of [[-280, 280], [280, -280]]) {
    const bunker = new THREE.Mesh(new THREE.BoxGeometry(20, 6, 16), conMat);
    bunker.position.set(bx, 3, bz);
    root.add(bunker);
    colliders.push({ s: 1, x: bx, z: bz, hx: 11, hz: 9, h: 6 });
  }

  // 直升机停机坪（西侧）
  const heliPad = new THREE.Mesh(new THREE.CircleGeometry(13, 20), padMat);
  heliPad.rotation.x = -Math.PI / 2;
  heliPad.position.set(-150, 0.22, 80);
  root.add(heliPad);
  const heli = new THREE.Mesh(new THREE.CylinderGeometry(4.5, 4.5, 2.2, 8), greenMat);
  heli.position.set(-150, 2.4, 80);
  root.add(heli);
  const heliRotor = new THREE.Mesh(new THREE.BoxGeometry(11, 0.18, 1.0), metalMat);
  heliRotor.position.set(-150, 3.8, 80);
  root.add(heliRotor);
  // 直升机碰撞
  colliders.push({ s: 0, v: new THREE.Vector3(-150, 2.5, 80), r: 5 });

  // 旗杆 + 旗帜（塔台旁）
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x8a8f96, metalness: 0.6, roughness: 0.4 });
  const flagMat = new THREE.MeshStandardMaterial({ color: 0x2e7d4f, roughness: 0.7 });
  for (const [px, pz] of [[60, -390], [110, -390]]) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.35, 14, 6), poleMat);
    pole.position.set(px, 7, pz);
    root.add(pole);
    const flag = new THREE.Mesh(new THREE.BoxGeometry(4, 2, 0.18), flagMat);
    flag.position.set(px + 2, 12.2, pz);
    root.add(flag);
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.5, 6, 6), poleMat);
    ball.position.set(px, 14, pz);
    root.add(ball);
    colliders.push({ s: 0, v: new THREE.Vector3(px, 5, pz), r: 2 });
  }

  // 军车（卡车 + 吉普，滑行道旁）
  const truckMat = new THREE.MeshStandardMaterial({ color: 0x5a5f4a, roughness: 0.85 });
  const truck = new THREE.Mesh(new THREE.BoxGeometry(3.5, 2.4, 7), truckMat);
  truck.position.set(-90, 1.8, 330);
  root.add(truck);
  const truckCab = new THREE.Mesh(new THREE.BoxGeometry(3.5, 2, 2.6), greenMat);
  truckCab.position.set(-90, 2.4, 326.5);
  root.add(truckCab);
  const jeep = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.5, 4.4), greenMat);
  jeep.position.set(90, 1.1, 330);
  root.add(jeep);
  // 军车碰撞
  colliders.push({ s: 1, x: -90, z: 330, hx: 2.6, hz: 4.5, h: 3.5 });
  colliders.push({ s: 1, x: 90, z: 330, hx: 2, hz: 3, h: 2.5 });

  // 沙袋掩体（跑道两端侧，带碰撞）
  for (const [sx, sz] of [[-45, -320], [45, -320], [-45, 310], [45, 310]]) {
    const bag = new THREE.Mesh(new THREE.BoxGeometry(4.5, 2, 2.6), greenMat);
    bag.position.set(sx, 1, sz);
    root.add(bag);
    colliders.push({ s: 1, x: sx, z: sz, hx: 2.5, hz: 1.8, h: 2.2 });
  }

  // 树木点缀（围栏内边缘环带，带碰撞）
  /* ★ 树的位置取决于「到这里为止种子序列被抽了多少次」，而原版前面建了多少 three 对象（uuid 也吃随机数）
     是写死在代码里的。v3.46 改了机库 / 油罐等外观后对象数变了，所以这里直接把序列复位到本图种子、
     再补上原版实测的 3284 次消耗（与阴影开关无关）→ 树的位置与碰撞球和 v3.45 逐棵一致，
     前面随便怎么改外观都不会再挪动它们。见 world/common.js 的 unseeded / burn。 */
  withSeed(hashStr('base'), () => { burn(3284);
  for (let i = 0; i < 22; i++) {
    // 随机尝试多次：避开跑道 + 避开所有防空车刷新点位（防止刷出时穿模卡树）
    let tx = 0, tz = 0, placed = false;
    for (let tries = 0; tries < 8 && !placed; tries++) {
      const a = Math.random() * Math.PI * 2, r = rand(330, 380);
      tx = Math.cos(a) * r; tz = Math.sin(a) * r;
      if (Math.abs(tx) < 100 && Math.abs(tz) < 360) continue;   // 避开跑道
      if (AAGUN_SPAWNS.every(s => Math.hypot(tx - s.x, tz - s.z) > 28)) placed = true;   // 避开防空车点位
    }
    if (!placed) continue;
    const tree = new THREE.Mesh(new THREE.ConeGeometry(rand(4, 7), rand(9, 15), 6), treeMat);
    tree.position.set(tx, 7, tz);
    root.add(tree);
    colliders.push({ s: 0, v: new THREE.Vector3(tx, 3, tz), r: 2.4 });
  }
  });

  // 掩体设施群（防空车躲藏处，跑道两侧 + 点位附近，均有碰撞）
  const sandMat = new THREE.MeshStandardMaterial({ color: 0x8a8f78, roughness: 0.9 });
  // 沙袋阵地 ×8（每组 3 个沙袋 L 形，可隐蔽防空车）
  for (const [bx, bz] of [[-90, -130], [90, -130], [-90, 70], [90, 70], [-90, 180], [90, 180], [-60, 250], [60, 250]]) {
    for (let k = 0; k < 3; k++) {
      const bag = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.6, 1.4), sandMat);
      bag.position.set(bx + (k % 2) * 3.5, 0.8, bz + Math.floor(k / 2) * 3.4);
      root.add(bag);
    }
    colliders.push({ s: 1, x: bx + 1.8, z: bz + 1.7, hx: 3.4, hz: 3.2, h: 1.8 });
  }
  // 水泥掩体墙 ×6（低矮防爆墙，防空车可躲其后）
  for (const [wx, wz] of [[-90, -10], [90, -10], [-90, 110], [90, 110], [-135, 250], [135, 250]]) {
    const wall = new THREE.Mesh(new THREE.BoxGeometry(7, 2.4, 1.2), conMat);
    wall.position.set(wx, 1.2, wz);
    root.add(wall);
    colliders.push({ s: 1, x: wx, z: wz, hx: 3.7, hz: 1, h: 2.6 });
  }
  // 弹药箱堆 ×4
  const crateGeo2 = new THREE.BoxGeometry(2.2, 2.2, 2.2);
  for (const [cx, cz] of [[-60, -60], [60, -60], [-60, 220], [60, 220]]) {
    for (let k = 0; k < 3; k++) {
      const crate = new THREE.Mesh(crateGeo2, sandMat);
      crate.position.set(cx + (k % 2) * 2.6, 1.1 + Math.floor(k / 2) * 2.3, cz + Math.floor(k / 2) * 0.6);
      root.add(crate);
    }
    colliders.push({ s: 1, x: cx, z: cz, hx: 3.2, hz: 2.6, h: 3.5 });
  }
  // 瞭望塔 ×2（岛西侧，塔台之外的观察点）
  for (const [ox, oz] of [[-150, -330], [150, -330]]) {
    const towerLeg = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 3.2, 12, 8), conMat);
    towerLeg.position.set(ox, 6, oz);
    root.add(towerLeg);
    const towerTop = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.2, 3, 8), metalMat);
    towerTop.position.set(ox, 13.5, oz);
    root.add(towerTop);
    colliders.push({ s: 0, v: new THREE.Vector3(ox, 6, oz), r: 4 });
  }

  // 基地防撞护栏（岛边缘一圈，防空车防止开出基地）
  // 连续白色混凝土矮墙 + 顶部深色横杆 + 立柱——比细铁丝网显眼得多，一眼可见
  const fenceMat = new THREE.MeshStandardMaterial({ color: 0xc9cdd2, roughness: 0.8 });   // 浅灰混凝土
  const railMat = new THREE.MeshStandardMaterial({ color: 0x3a3f45, metalness: 0.5, roughness: 0.5 }); // 深色金属
  const FENCE_R = 400, FENCE_SEGS = 28;
  for (let i = 0; i < FENCE_SEGS; i++) {
    const a0 = (i / FENCE_SEGS) * Math.PI * 2;
    const a1 = ((i + 1) / FENCE_SEGS) * Math.PI * 2;
    const x0 = Math.cos(a0) * FENCE_R, z0 = Math.sin(a0) * FENCE_R;
    const x1 = Math.cos(a1) * FENCE_R, z1 = Math.sin(a1) * FENCE_R;
    const midX = (x0 + x1) / 2, midZ = (z0 + z1) / 2;
    const segLen = Math.hypot(x1 - x0, z1 - z0);
    // 连续矮墙（防撞护栏主体）
    const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1.5, 1), fenceMat);
    wall.scale.set(segLen + 0.4, 1, 1);
    wall.position.set(midX, 0.75, midZ);
    wall.rotation.y = -a0 - Math.PI / 2;
    root.add(wall);
    // 顶部金属横杆
    const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 1, 5), railMat);
    rail.scale.y = segLen + 0.4;
    rail.position.set(midX, 2.2, midZ);
    rail.rotation.y = -a0 - Math.PI / 2;
    root.add(rail);
    // 立柱（墙外侧，每段两端）
    const postGeo = new THREE.CylinderGeometry(0.3, 0.3, 3, 6);
    for (const [px, pz] of [[x0, z0], [x1, z1]]) {
      const post = new THREE.Mesh(postGeo, railMat);
      post.position.set(px, 1.5, pz);
      root.add(post);
    }
    // 碰撞：沿段分布的球（贴合弧形围栏朝向；轴对齐盒无法贴合弧段、形同虚设）
    for (let k = 0; k < 3; k++) {
      const t = 0.25 + k * 0.25;
      const bx = x0 + (x1 - x0) * t, bz = z0 + (z1 - z0) * t;
      colliders.push({ s: 0, v: new THREE.Vector3(bx, 1, bz), r: segLen / 6 + 2 });
    }
  }

  /* ================= v3.46 观感升级 =================
     ★ 全部追加在函数最后：three.js 每 new 一个对象都会调 4 次 Math.random()（生成 uuid），
       而本图的树木位置依赖 withSeed 的确定性序列 —— 放在后面就不会挪动任何碰撞体。
     ★ 新增装饰一律没有碰撞，且都放在载具够不到的地方（屋顶 / 塔顶 / 围栏外的岸边 / 地面贴花）。 */
  const deco = prng(4242);

  // 1) 海面：动态波浪着色器（每帧由 world.update 写 time）
  const oceanMat = makeOcean({
    sunDir, sunTint: 0xfff0d8,
    deep: 0x0b3550, shallow: 0x1d6c8a, horizon: 0xd4ebfa, top: 0x1e63c8, waveScale: 0.85,
  });
  dynamic.waters.push(oceanMat);
  water.material = oceanMat;
  water.position.y = -1.2;
  // 岛缘浪花带
  {
    const seg = 72, pos = [], col = [], idx = [];
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      const k = 1 + 0.012 * Math.sin(a * 5) + 0.008 * Math.sin(a * 11 + 1.3);
      const cs = Math.cos(a), sn = Math.sin(a);
      const r0 = 419 * k, r1 = 420 * k + 9;
      pos.push(cs * r0, 0, sn * r0, cs * (r0 + 6), 0, sn * (r0 + 6), cs * r1, 0, sn * r1);
      col.push(1, 1, 1, 0, 1, 1, 1, 0.8, 1, 1, 1, 0);
    }
    for (let i = 0; i < seg; i++) {
      const a = i * 3, b = a + 3;
      idx.push(a, a + 1, b + 1, a, b + 1, b, a + 1, a + 2, b + 2, a + 1, b + 2, b + 1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    g.setIndex(idx);
    const foam = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
      color: 0xffffff, vertexColors: true, transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide,
    }));
    foam.position.y = -1.1;
    root.add(foam);
  }

  // 2) 地面贴图（草地 / 混凝土场坪 / 滑行道），带法线
  const gGrass = makeGroundTexture('grass', 11), gConc = makeGroundTexture('concrete', 5);
  worldUV(ground.geometry, 14, 1, 1, 'xy');
  ground.material.map = gGrass.map; ground.material.normalMap = gGrass.normalMap;
  ground.material.color.set(0xffffff);        // 贴图自带颜色，原来的纯色会把它再乘暗一次
  ground.material.normalScale = new THREE.Vector2(0.8, 0.8); ground.material.needsUpdate = true;
  worldUV(pad.geometry, 30, 1, 1, 'xy');
  pad.material.map = gConc.map; pad.material.normalMap = gConc.normalMap;
  pad.material.color.set(0xffffff);
  pad.material.normalScale = new THREE.Vector2(0.6, 0.6); pad.material.needsUpdate = true;
  for (const tw of taxiways) {
    worldUV(tw.geometry, 30, 1, 1, 'xy');
    tw.material = pad.material;
  }

  // 3) 跑道边灯（实例化小灯柱，暖白自发光）
  {
    const n = 34;
    const lamp = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(0.22, 0.28, 0.5, 6),
      new THREE.MeshStandardMaterial({ color: 0xffe9b0, emissive: 0xffd27a, emissiveIntensity: 2.2, roughness: 0.4 }),
      n
    );
    const m4 = new THREE.Matrix4();
    for (let i = 0; i < n; i++) {
      const z = -330 + (i >> 1) * 40;
      m4.makeTranslation((i & 1) ? 26 : -26, 0.5, z);
      lamp.setMatrixAt(i, m4);
    }
    lamp.instanceMatrix.needsUpdate = true;
    root.add(lamp);
  }

  // 4) 停机坪 H 标记（地面贴花）
  {
    const white = new THREE.MeshBasicMaterial({ color: 0xe8e8e0, transparent: true, opacity: 0.85, depthWrite: false });
    const mk = (w, d, x, z) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.02, d), white);
      m.position.set(-150 + x, 0.3, 80 + z);
      root.add(m);
    };
    mk(1.2, 9, -3, 0); mk(1.2, 9, 3, 0); mk(6, 1.2, 0, 0);
    const ring = new THREE.Mesh(new THREE.RingGeometry(11.2, 12.2, 40), white);
    ring.rotation.x = -Math.PI / 2; ring.position.set(-150, 0.3, 80);
    root.add(ring);
  }

  // 5) 机库：拱肋 + 两端大门框（深色门洞 + 黄色门框）
  for (const [hx, hz] of [[-135, -170], [135, -170]]) {
    for (let i = -2; i <= 2; i++) {
      // 拱肋 = 半圆环 + 两段直墙上的竖肋（合并成一个几何体，仍是 1 个 Mesh）
      const rib = new THREE.Mesh(mergeGeos([
        new THREE.TorusGeometry(11.25, 0.28, 8, 24, Math.PI),
        new THREE.BoxGeometry(0.56, 11.3, 0.56).translate(-11.25, -5.55, 0),
        new THREE.BoxGeometry(0.56, 11.3, 0.56).translate(11.25, -5.55, 0),
      ]), hangarMat);
      rib.rotation.y = Math.PI / 2; rib.position.set(hx + i * 4.8, 11, hz);
      root.add(rib);
    }
    for (const s of [-1, 1]) {
      const frame = new THREE.Mesh(new THREE.ExtrudeGeometry(archShape(10.7), { depth: 0.25, bevelEnabled: false, curveSegments: 24 }),
        new THREE.MeshStandardMaterial({ color: 0xd8b83a, roughness: 0.6 }));
      frame.rotation.y = s > 0 ? Math.PI / 2 : -Math.PI / 2;
      frame.position.set(hx + s * 12.0, 0, hz);
      root.add(frame);
      // 门：两扇对开的钢门（中缝 + 竖向门板纹）
      const doorMat = new THREE.MeshStandardMaterial({ color: 0x2c3238, roughness: 0.8, metalness: 0.2 });
      const door = new THREE.Mesh(new THREE.ExtrudeGeometry(archShape(10.2), { depth: 0.3, bevelEnabled: false, curveSegments: 24 }), doorMat);
      door.rotation.copy(frame.rotation);
      door.position.set(hx + s * 12.25, 0, hz);          // 叠在门框外侧，露出 0.5m 宽的黄边
      root.add(door);
    }
    // 屋顶通风器
    for (const dx of [-5, 5]) {
      const vent = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.1, 1.2, 8), metalMat);
      vent.position.set(hx + dx, 22.4, hz);
      root.add(vent);
    }
  }

  // 6) 塔台：玻璃窗带 + 屋顶设备 + 航标灯
  {
    const glass = new THREE.MeshStandardMaterial({ color: 0x1c2a36, roughness: 0.12, metalness: 0.7, envMapIntensity: 1.2 });
    const band = new THREE.Mesh(new THREE.BoxGeometry(13.2, 2.6, 13.2), glass);
    band.position.set(85, 23.4, -390);
    root.add(band);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const mull = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.0, 0.35), metalMat);
      mull.position.set(85 + Math.cos(a) * 9.2, 23.4, -390 + Math.sin(a) * 9.2);
      root.add(mull);
    }
    const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.2, 9, 6), poleMat);
    ant.position.set(88, 30.5, -387);
    root.add(ant);
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.45, 8, 6),
      new THREE.MeshStandardMaterial({ color: 0xff5a3a, emissive: 0xff3a1a, emissiveIntensity: 2.5 }));
    beacon.position.set(88, 35.2, -387);
    root.add(beacon);
    const ac = new THREE.Mesh(new THREE.BoxGeometry(3, 1.4, 2), conMat);
    ac.position.set(82, 27.1, -392);
    root.add(ac);
  }

  // 7) 油罐区：护栏 + 管道 + 爬梯
  for (const [tx, tz] of [[155, 215], [155, 265], [155, 315]]) {
    const rail = new THREE.Mesh(new THREE.TorusGeometry(8.9, 0.12, 5, 28), metalMat);
    rail.rotation.x = Math.PI / 2; rail.position.set(tx, 18.3, tz);
    root.add(rail);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 1.3, 5), metalMat);
      post.position.set(tx + Math.cos(a) * 8.9, 17.7, tz + Math.sin(a) * 8.9);
      root.add(post);
    }
    const ladder = new THREE.Mesh(new THREE.BoxGeometry(0.7, 17, 0.15), metalMat);
    ladder.position.set(tx - 9.15, 8.5, tz);
    root.add(ladder);
  }
  {
    const pipeMat = new THREE.MeshStandardMaterial({ color: 0x8a6a3a, metalness: 0.5, roughness: 0.5 });
    const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 110, 8), pipeMat);
    pipe.rotation.x = Math.PI / 2; pipe.position.set(143, 1.2, 265);
    root.add(pipe);
    for (let i = 0; i < 6; i++) {
      const sup = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.0, 0.5), conMat);
      sup.position.set(143, 0.5, 215 + i * 20);
      root.add(sup);
    }
  }

  // 8) 雷达站：天线罩 + 支撑桁架
  {
    const radome = new THREE.Mesh(new THREE.SphereGeometry(4.2, 14, 10), new THREE.MeshStandardMaterial({ color: 0xdadcd8, roughness: 0.7 }));
    radome.position.set(-170, 34.5, 340);
    root.add(radome);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.9, 6, 6), metalMat);
    mast.position.set(-170, 30, 340);
    root.add(mast);
  }

  // 8b) 树：把原来的单锥体换成三层塔松（同一批 Mesh，只换几何体 → 不新增对象、不动碰撞）
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.geometry.type !== 'ConeGeometry') return;
    const pr = o.geometry.parameters;
    if (pr.radialSegments !== 6) return;
    const R = pr.radius, H = pr.height, parts = [];
    for (let i = 0; i < 3; i++) {
      const k = 1 - i * 0.27;
      const c = new THREE.ConeGeometry(R * k, H * 0.46, 9);
      c.translate(0, -H / 2 + H * 0.23 + i * H * 0.25, 0);
      parts.push(c);
    }
    const g = mergeGeos(parts);
    g.computeVertexNormals();
    o.geometry.dispose();
    o.geometry = g;
  });

  // 9) 围栏外的岸边：礁石 + 灌木（载具到不了，纯远景）
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x6f7468, roughness: 0.92, flatShading: true });
  const bushMat = new THREE.MeshStandardMaterial({ color: 0x3f6f38, roughness: 0.95, flatShading: true });
  const rockGeo = new THREE.IcosahedronGeometry(1, 1);
  for (let i = 0; i < 46; i++) {
    const a = deco() * Math.PI * 2, r = 404 + deco() * 14;
    const m = new THREE.Mesh(rockGeo, deco() < 0.6 ? rockMat : bushMat);
    const s = 1.2 + deco() * 2.6;
    m.scale.set(s * (1 + deco() * 0.6), s * (0.5 + deco() * 0.5), s * (1 + deco() * 0.6));
    m.position.set(Math.cos(a) * r, -0.6 + s * 0.2, Math.sin(a) * r);
    m.rotation.y = deco() * 6.28;
    m.castShadow = true; m.receiveShadow = true;
    root.add(m);
  }
}

export const MAP = {
  id: 'base',
  name: '军事基地',
  desc: '机场跑道 · 防空阵地',
  sky: {
    top: 0x1c5cc2, mid: 0x5c9fe4, horizon: 0xd6e9f6,
    elevation: 40, azimuth: 105,
    sunTint: 0xfff0d2, cloudColor: 0xffffff, cloudShade: 0xa3b6c8, clouds: 0.42,
  },
  background: 0x8fb8d8,
  fog: [0xa9c6dc, 700, 3000],
  bounds: { warn: 780, hurt: 980, ceiling: 620 },
  aaSpawns: AAGUN_SPAWNS,
  /* v3.57 水面判定：基地图陆地是半径 420 的圆，圆外是海（海面网格 y=-1.2） */
  isWater: (x, z) => Math.hypot(x, z) > 420,
  waterY: -1.2,
  build(root, colliders, dynamic, ctx) {
    buildBase(root, colliders, dynamic, ctx.sunDir, ctx.quality);
  }
};
