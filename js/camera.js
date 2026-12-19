// js/camera.js — 第三人称相机（v3.4.1 从 main.js 抽出）
// 菜单轨道视角 / 防空车炮塔视角（准星=弹道）/ 飞机视角（视角领先 + 飞机追赶）/ 死亡观战轨道。
// 视角状态 aimYaw/aimPitch/zoom 存于 state.js（输入层写、本模块读）。
import * as THREE from 'three';
import { STATE, me, myPlane, myAAGun, meAAGun, meIsAAGun, aimYaw, aimPitch, zoom, planeWeapon, aagunWeapon } from './state.js?v=1613';
import { modeField, modeDef } from './mode.js?v=1613';
import { camera, effects } from './core.js?v=1613';
import { menuSceneType, menuCamOrbitYaw, menuCamOrbitPitch, menuCamDist } from './scene3d.js?v=1613';
import { spec, specTargetObj } from './spectate.js?v=1613';
import { deathPos } from './loop.js?v=1613';   // 坠机点（loop.js 持有）

const _camPos = new THREE.Vector3(), _look = new THREE.Vector3();
const _viewE = new THREE.Euler(), _viewDir = new THREE.Vector3();
const _tmpA = new THREE.Vector3();   // 兜底观战位置的临时向量（原 main.js 的 tmpA）
let menuCamT = 0;                    // 菜单相机计时（仅本模块自增）

export function updateCamera(dt) {
  if (!me || !me.alive) camera.up.set(0, 1, 0);   // 投弹俯视会临时改 up，死亡/观战必须还原
  if (!STATE.started) {
    // 菜单：轨道视角围绕主体（飞机/防空车），拖动旋转 + 滚轮缩放，始终对准主体不穿地
    menuCamT += dt;
    /* 取景中心：模式可以在 menu 里用 target + useTarget 显式指定（海上平台这种
       "主体不在原点"的地图必须能指定，否则相机永远对着空海面）。没指定的沿用旧默认值。 */
    const _M = (modeDef() && modeDef().menu) || null;
    const _useT = !!( _M && _M.useTarget && Array.isArray(_M.target));
    const tx = _useT ? _M.target[0] : 0;
    const ty = _useT ? _M.target[1] : (menuSceneType === 'aavs' ? 13 : 1.8);
    const tz = _useT ? _M.target[2] : (menuSceneType === 'aavs' ? 6 : -6);
    const cp = Math.cos(menuCamOrbitPitch), sp = Math.sin(menuCamOrbitPitch);
    const cy = Math.cos(menuCamOrbitYaw), sy = Math.sin(menuCamOrbitYaw);
    _camPos.set(tx + cp * sy * menuCamDist, ty + sp * menuCamDist, tz + cp * cy * menuCamDist);
    camera.position.lerp(_camPos, 1 - Math.exp(-6 * dt));
    camera.lookAt(tx, ty, tz);
    if (Math.abs(camera.fov - 55) > 0.5) { camera.fov += (55 - camera.fov) * Math.min(1, dt * 3); camera.updateProjectionMatrix(); }
    return;
  }
  // 模式自定义相机（直升机：机枪摄像头视角 / 炸弹俯视视角）
  if (!meIsAAGun && me && me.alive) {
    const _camFn = modeField('camera', null);
    if (_camFn && _camFn({ f: me, camera, dt, zoom, yaw: me.yaw, weapon: planeWeapon })) return;
  }
  if (meIsAAGun) {
    /* 模式自定义地面相机（坦克对决：观察窗开镜 / 第三人称跟炮塔）。
       单独一个钩子，不复用 'camera' —— 那个钩子是给空中载具的，被直升机占用。 */
    const _gc = modeField('groundCamera', null);
    if (meAAGun && meAAGun.alive && _gc && _gc({ f: meAAGun, camera, dt, zoom, weapon: aagunWeapon, isGround: true })) return;
    // 防空车视角：相机与视线目标做相同垂直偏移 → 视线与弹道方向完全平行，准星=实际弹道
    if (meAAGun.alive) {
      _viewE.set(meAAGun.turretPitch, meAAGun.turretYaw, 0, 'YXZ');
      _viewDir.set(0, 0, -1).applyEuler(_viewE);
      if (zoom) {
        /* v3.32.6：右键开镜 = 高炮指挥镜（和坦克观察窗同一类）。
           视点放在炮塔顶部光学镜位（雷达盘前方，避开天线与炮盾），
           朝炮塔方向看 260m —— 屏幕中心就是弹道，分划见 js/aagun.js 的 updateAAGunScope。 */
        myAAGun.group.updateMatrixWorld(true);
        const tr = myAAGun.turret;
        if (tr && tr.matrixWorld) _camPos.set(0, 1.72, -1.15).applyMatrix4(tr.matrixWorld);
        else _camPos.copy(myAAGun.group.position).setY(myAAGun.group.position.y + 3.9);
        camera.position.copy(_camPos);            // 镜内不做跟随缓动：抖动会让分划"漂"
        camera.up.set(0, 1, 0);
        _look.copy(_camPos).addScaledVector(_viewDir, 260);
        camera.lookAt(_look);
      } else {
        // 瞄准参考点：炮塔顶部（车中心上方 3m）
        _camPos.copy(myAAGun.group.position);
        _camPos.y += 3.0;
        const refY = _camPos.y;
        _camPos.addScaledVector(_viewDir, -16);
        _camPos.y = refY + 3.4;
        if (_camPos.y < 3.5) _camPos.y = 3.5;
        camera.position.lerp(_camPos, 1 - Math.exp(-8 * dt));
        _look.copy(myAAGun.group.position);
        _look.y = refY + 3.4;
        _look.addScaledVector(_viewDir, 70);
        camera.lookAt(_look);
      }
    } else {
      // 死亡：多人观战轨道跟随存活单位；无目标兜底坠机点固定视角
      const st = specTargetObj();
      if (st) {
        const cp2 = Math.cos(spec.pitch), sp2 = Math.sin(spec.pitch);
        const cy2 = Math.cos(spec.yaw), sy2 = Math.sin(spec.yaw);
        _camPos.set(st.position.x + cp2 * sy2 * spec.dist, st.position.y + sp2 * spec.dist, st.position.z + cp2 * cy2 * spec.dist);
        if (_camPos.y < 2.5) _camPos.y = 2.5;   // 防钻地
        camera.position.lerp(_camPos, 1 - Math.exp(-8 * dt));
        camera.lookAt(st.position);
      } else {
        _look.copy(deathPos);
        camera.position.lerp(_tmpA.copy(_look).add(new THREE.Vector3(0, 18, 42)), 1 - Math.exp(-3 * dt));
        camera.lookAt(_look);
      }
    }
  } else if (me.alive) {
    // 视角方向 = 飞机朝向 + aim偏移（鼠标快转时视角先转，飞机再追）
    _viewE.set(me.pitch + aimPitch, me.yaw + aimYaw, 0, 'YXZ');
    _viewDir.set(0, 0, -1).applyEuler(_viewE);
    if (zoom) {
      /* v3.32.6：右键开镜 = 机炮瞄准镜（座舱视点）。
         视线严格沿「机头 + 瞄准偏移」= 机炮弹道方向，屏幕中心即落点；
         视点压在座舱盖上方、机头之后 —— 画面下缘能看到机头，螺旋桨照常可见（用户要求保留，
         转起来反而更像真的趴在瞄准具后面）。
         不做位置缓动：镜内抖动会让分划和弹道看起来"贴不住"。 */
      myPlane.group.updateMatrixWorld(true);
      _camPos.set(0, 1.40, 1.45).applyMatrix4(myPlane.group.matrixWorld);
      camera.position.copy(_camPos);
      camera.up.set(0, 1, 0);
      _look.copy(_camPos).addScaledVector(_viewDir, 300);
      camera.lookAt(_look);
    } else {
      const dist = 13.5, h = 3.6;
      _camPos.copy(myPlane.group.position).addScaledVector(_viewDir, -dist); _camPos.y += h;
      camera.position.lerp(_camPos, 1 - Math.exp(-11 * dt));
      _look.copy(myPlane.group.position).addScaledVector(_viewDir, 42); _look.y += 2;
      camera.lookAt(_look);
    }
  } else {
    // 死亡：清掉直升机镜头 HUD（枪镜/投弹框 + 投弹视角的 HUD 收起类），进入观战
    const _hcu = document.getElementById('heliCamUi');
    if (_hcu) _hcu.classList.remove('on', 'bomb');
    document.body.classList.remove('bombView');
    // 死亡：多人观战轨道跟随存活单位；无目标兜底坠机点固定视角
    const st = specTargetObj();
    if (st) {
      // 死斗击杀镜头：贴得更近、俯角更小（看清击杀者），其余沿用歼灭观战的轨道参数
      const kc = spec.killcam;
      const dist = kc ? 24 : spec.dist;
      const pitch = kc ? 0.2 : spec.pitch;
      const cp2 = Math.cos(pitch), sp2 = Math.sin(pitch);
      const cy2 = Math.cos(spec.yaw), sy2 = Math.sin(spec.yaw);
      _camPos.set(st.position.x + cp2 * sy2 * dist, st.position.y + sp2 * dist, st.position.z + cp2 * cy2 * dist);
      if (_camPos.y < 2.5) _camPos.y = 2.5;   // 防钻地
      camera.position.lerp(_camPos, 1 - Math.exp(-8 * dt));
      camera.lookAt(st.position);
    } else {
      _look.copy(deathPos);
      camera.position.lerp(_tmpA.copy(_look).add(new THREE.Vector3(0, 14, 36)), 1 - Math.exp(-3 * dt));
      camera.lookAt(_look);
    }
  }
  /* 开镜视场：飞机（机炮瞄准镜）32°（与旧版开镜倍率一致）、防空车（高炮指挥镜）20° —— 都靠"望远镜效应"给足倍率，
     又不会窄到看不见目标机动。直升机 / 坦克有自己的 camera 钩子，在函数开头就 return 了，不走这里。 */
  const targetFov = !zoom ? 70 : (meIsAAGun ? 20 : 32);
  if (Math.abs(camera.fov - targetFov) > 0.1) { camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 10); camera.updateProjectionMatrix(); }
  /* 震屏（v3.32.8）：只转镜头不平移视点 —— 位置抖动会把镜内视点推进机身/炮盾里（穿模）。
     统一走 effects.applyShake，坦克/直升机那三个自建相机钩子用的是同一个函数。 */
  effects.applyShake(camera, dt);
}
