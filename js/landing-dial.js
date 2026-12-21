/* ==========================================================================
   落地页 08 作战转盘 · Sortie Dial（v3.62，灵感来自 YHMX 的机械转盘）
   - 8 个扇区对应 8 套「地图 × 载具 × 规则」随机出击配置
   - 拖拽旋转 / 滚轮微调 / 方向键逐格 / 点中心随机转动，松手带惯性并吸附到扇区
   - 每越过一个扇区发一声机械棘轮"嗒"（WebAudio 合成，首次交互后启用，可关）
   - 中心轮毂实时显示配置代号与方位角；右侧面板同步展示详情
   ========================================================================== */

const SECTORS = [
  { code: 'SD-01', short: '海岛制空', title: '海岛制空', map: '太平洋海岛', vehicle: '固定翼战机', rule: '1v1 歼灭 · 五局三胜', desc: '经典机炮狗斗。海面开阔、没有掩体，靠能量机动与航向预判拿下五局三胜。' },
  { code: 'SD-02', short: '都市火箭', title: '都市火箭', map: '空战都市', vehicle: '固定翼战机 · 机载火箭', rule: '1v1 歼灭 · 2 发火箭', desc: '楼群之间打近炸火箭：提前量、下坠与 10m 近炸引信，一发就能改写回合。' },
  { code: 'SD-03', short: '基地投弹', title: '基地投弹', map: '军事基地', vehicle: 'MH-6 直升机', rule: '直升机突袭 · 航空炸弹', desc: '带空气阻力的航空炸弹与顶部投弹视角，用落点环把炸弹送进 20m 致死区。' },
  { code: 'SD-04', short: '平台霰弹', title: '平台霰弹', map: '海上钻井平台', vehicle: 'MH-6 双管霰弹型', rule: '直升机对决 · 6 发弹巢', desc: '贴海悬停，双管霰弹一轮 8 颗弹丸；6 发打空后两侧弹巢一起抛壳重装。' },
  { code: 'SD-05', short: '乡村坦克', title: '乡村坦克', map: '乡村战区', vehicle: '主战坦克', rule: '坦克对决 · 单管装填', desc: '穿甲弹与燃烧弹共用一根炮管：算着装填节奏切弹种，打断履带或点燃麦田。' },
  { code: 'SD-06', short: '基地防空', title: '基地防空', map: '军事基地', vehicle: '防空车', rule: '防空拦截 · 机枪 + 火箭', desc: '飞机对防空车：300 发弹链压弹幕，两发近炸火箭留给低空掠过的目标。' },
  { code: 'SD-07', short: '高爆弹雨', title: '高爆弹雨', map: '太平洋海岛', vehicle: '固定翼战机 · 高爆弹', rule: '防空车突袭 · 同枪管换弹', desc: '机炮与高爆弹共用枪管：换弹中也能切弹种，新弹种排到下一个弹夹。' },
  { code: 'SD-08', short: '三三死斗', title: '三三死斗', map: '空战都市', vehicle: '固定翼战机', rule: '3v3 死斗 · 先到 20 杀', desc: '楼宇间 3v3 团队死斗：IFF 敌我识别、队友光柱、3 秒重生，先打满 20 个击杀。' },
];
const N = SECTORS.length;
const STEP = 360 / N;
const HALF = STEP / 2 - 1.15;
const R_OUT = 430, R_IN = 148, R_TXT = 348, R_SUB = 286;

const polar = (r, deg) => {
  const a = deg * Math.PI / 180;
  return [r * Math.sin(a), -r * Math.cos(a)];
};
const f1 = (v) => v.toFixed(1);

function bezelSvg() {
  let ticks = '';
  for (let a = 0; a < 360; a += 3) {
    const major = a % 15 === 0;
    const p0 = polar(major ? 432 : 448, a), p1 = polar(470, a);
    ticks += `<line x1="${f1(p0[0])}" y1="${f1(p0[1])}" x2="${f1(p1[0])}" y2="${f1(p1[1])}" stroke-width="${major ? 3 : 1.2}" opacity="${major ? 0.92 : 0.48}"/>`;
  }
  let labels = '';
  for (let a = 0; a < 360; a += 45) {
    const p = polar(402, a);
    labels += `<text x="${f1(p[0])}" y="${f1(p[1] + 7)}" text-anchor="middle">${String(a).padStart(3, '0')}</text>`;
  }
  return `<svg viewBox="-500 -500 1000 1000" aria-hidden="true">
    <g fill="none" stroke="#0B1B3F">
      <circle r="488" opacity=".26"/><circle r="474" opacity=".55"/>
      <circle r="424" opacity=".22" stroke-dasharray="2 9"/>
      <g>${ticks}</g>
    </g>
    <g font-family="Consolas,'Cascadia Mono',monospace" font-size="22" font-weight="600" fill="#3A4A66" opacity=".92">${labels}</g>
    <path d="M0 -430 L-15 -466 L15 -466 Z" fill="#FF6A1A"/>
  </svg>`;
}

function rotorSvg() {
  const p1 = polar(R_OUT, -HALF), p2 = polar(R_OUT, HALF);
  const p3 = polar(R_IN, HALF), p4 = polar(R_IN, -HALF);
  const d = `M${f1(p1[0])} ${f1(p1[1])} A${R_OUT} ${R_OUT} 0 0 1 ${f1(p2[0])} ${f1(p2[1])} L${f1(p3[0])} ${f1(p3[1])} A${R_IN} ${R_IN} 0 0 0 ${f1(p4[0])} ${f1(p4[1])} Z`;
  let sectors = '';
  for (let i = 0; i < N; i++) {
    const s = SECTORS[i];
    const a = i * STEP;
    const tick0 = polar(R_OUT - 14, -HALF + 3), tick1 = polar(R_OUT - 14, HALF - 3);
    sectors += `<g class="dial-sector" data-idx="${i}" transform="rotate(${a})">
      <path class="dial-plate" d="${d}"/>
      <line class="dial-edge" x1="${f1(tick0[0])}" y1="${f1(tick0[1])}" x2="${f1(tick1[0])}" y2="${f1(tick1[1])}"/>
      <text class="dial-no" x="0" y="${-R_TXT}" text-anchor="middle">${String(i + 1).padStart(2, '0')}</text>
      <text class="dial-name" x="0" y="${-R_SUB}" text-anchor="middle">${s.short}</text>
      <text class="dial-code" x="0" y="${-R_SUB + 30}" text-anchor="middle">${s.code}</text>
    </g>`;
  }
  return `<svg viewBox="-500 -500 1000 1000" aria-hidden="true">${sectors}</svg>`;
}

export function sectorCount() { return N; }
export function sectorMeta(i) { return { ...SECTORS[((i % N) + N) % N] }; }

export function mountDial(host) {
  if (!host) return null;
  const wrap = host.querySelector('.dial-wrap');
  const bezel = host.querySelector('#dialBezel');
  const rotor = host.querySelector('#dialRotor');
  const hub = host.querySelector('#dialHub');
  const hubCode = host.querySelector('#dialHubCode');
  const hubName = host.querySelector('#dialHubName');
  const hubDeg = host.querySelector('#dialHubDeg');
  const soundBtn = host.querySelector('#dialSoundBtn');
  if (!wrap || !bezel || !rotor || !hub) return null;

  bezel.innerHTML = bezelSvg();
  rotor.innerHTML = rotorSvg();
  const sectorEls = Array.from(rotor.querySelectorAll('.dial-sector'));

  const st = {
    rot: 0, vel: 0, mode: 'idle', target: 0, idx: 0,
    dragging: false, lastAng: 0, lastT: 0, dragVel: 0, moved: 0, downT: 0,
    sound: true, audio: null, lastTick: 0, alive: true, raf: 0, settleT: 0,
  };

  const normIdx = (r) => ((-Math.round(r / STEP)) % N + N) % N;
  const bearing = () => ((Math.round(st.rot) % 360) + 360) % 360;

  const syncPanel = () => {
    const s = SECTORS[st.idx];
    sectorEls.forEach((el, i) => el.classList.toggle('on', i === st.idx));
    if (hubCode) hubCode.textContent = s.code;
    if (hubName) hubName.textContent = s.short;
    const no = document.getElementById('dialNo');
    const title = document.getElementById('dialTitle');
    const desc = document.getElementById('dialDesc');
    const map = document.getElementById('dialMap');
    const vehicle = document.getElementById('dialVehicle');
    const rule = document.getElementById('dialRule');
    if (no) no.textContent = String(st.idx + 1).padStart(2, '0') + ' / ' + String(N).padStart(2, '0');
    if (title) title.textContent = s.title;
    if (desc) desc.textContent = s.desc;
    if (map) map.textContent = s.map;
    if (vehicle) vehicle.textContent = s.vehicle;
    if (rule) rule.textContent = s.rule;
    host.dispatchEvent(new CustomEvent('dialchange', { detail: { index: st.idx, sector: s } }));
  };

  const syncVisual = () => {
    rotor.style.transform = `rotate(${st.rot}deg)`;
    if (hubDeg) hubDeg.textContent = String(bearing()).padStart(3, '0') + '°';
  };

  /* ---- 机械棘轮声（WebAudio 合成，无外部资源） ---- */
  const ensureAudio = () => {
    if (st.audio) { if (st.audio.state === 'suspended') st.audio.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { st.audio = new AC(); } catch (e) { st.audio = null; }
  };
  const click = (freq, dur, gain) => {
    if (!st.sound || !st.audio) return;
    const t = st.audio.currentTime;
    const o = st.audio.createOscillator();
    const g = st.audio.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(freq, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(60, freq * 0.45), t + dur);
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(st.audio.destination);
    o.start(t); o.stop(t + dur + 0.02);
  };
  const tick = () => {
    const now = performance.now();
    if (now - st.lastTick < 26) return;
    st.lastTick = now;
    click(1250, 0.028, 0.035);
  };

  const setIdx = (i) => {
    if (i === st.idx) return;
    st.idx = i;
    syncPanel();
  };

  const nearestTarget = (rot, dir) => {
    const fl = Math.floor(rot / STEP) * STEP;
    if (dir > 0) return fl + STEP;
    if (dir < 0) return fl;
    return Math.round(rot / STEP) * STEP;
  };

  const startSnap = (target) => {
    st.target = target;
    st.mode = 'snap';
    st.settleT = 0;
  };

  const spin = (dir) => {
    ensureAudio();
    const d = dir || (Math.random() < 0.5 ? -1 : 1);
    st.vel = d * (760 + Math.random() * 620);
    st.mode = 'coast';
    st.dragging = false;
  };

  const goTo = (idx, animate) => {
    const base = -idx * STEP;
    const k = Math.round((st.rot - base) / 360);
    const target = base + k * 360;
    ensureAudio();
    if (animate === false) {
      st.rot = target; st.vel = 0; st.mode = 'idle';
      syncVisual(); setIdx(((idx % N) + N) % N);
      return;
    }
    st.vel = 0;
    startSnap(target);
  };

  /* ---- 指针拖拽 / 点击扇区 ---- */
  const centerOf = () => {
    const r = wrap.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const angOf = (e, c) => Math.atan2(e.clientY - c.y, e.clientX - c.x) * 180 / Math.PI;

  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    ensureAudio();
    const c = centerOf();
    st.dragging = true; st.moved = 0; st.downT = performance.now();
    st.lastAng = angOf(e, c); st.lastT = performance.now(); st.dragVel = 0;
    st.mode = 'drag'; st.vel = 0;
    try { wrap.setPointerCapture(e.pointerId); } catch (err) { /* 旧浏览器 */ }
    wrap.classList.add('drag');
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!st.dragging) return;
    const c = centerOf();
    const a = angOf(e, c);
    let d = a - st.lastAng;
    d = ((d + 180) % 360 + 360) % 360 - 180;
    const now = performance.now();
    const dt = Math.max(0.004, (now - st.lastT) / 1000);
    st.lastAng = a; st.lastT = now;
    st.rot += d;
    st.moved += Math.abs(d);
    st.dragVel = st.dragVel * 0.65 + (d / dt) * 0.35;
    syncVisual();
  });
  const endDrag = (e) => {
    if (!st.dragging) return;
    st.dragging = false;
    wrap.classList.remove('drag');
    try { wrap.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    const quick = performance.now() - st.downT < 260 && st.moved < 4;
    if (quick && e.type === 'pointerup') {
      /* 轻点：点哪个扇区就转到哪个扇区（点中心轮毂 = 随机转一次） */
      const r = wrap.getBoundingClientRect();
      const nx = (e.clientX - r.left) / r.width * 1000 - 500;
      const ny = (e.clientY - r.top) / r.height * 1000 - 500;
      const rad = Math.hypot(nx, ny);
      if (rad < R_IN) { spin(); return; }
      if (rad <= R_OUT + 14) {
        const a = Math.atan2(nx, -ny) * 180 / Math.PI;      // 0 = 正上方，顺时针
        const local = ((a - st.rot) % 360 + 360) % 360;
        goTo(Math.round(local / STEP) % N, true);
        return;
      }
    }
    if (Math.abs(st.dragVel) > 110) {
      st.vel = Math.max(-1500, Math.min(1500, st.dragVel));
      st.mode = 'coast';
    } else {
      startSnap(Math.round(st.rot / STEP) * STEP);
    }
  };
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);

  /* 滚轮：一格 1/6 扇区，停下后自动吸附 */
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    ensureAudio();
    st.mode = 'snap';
    st.rot += (e.deltaY > 0 ? 1 : -1) * STEP / 6;
    st.vel = 0;
    st.target = Math.round(st.rot / STEP) * STEP;
    st.settleT = 0;
    syncVisual();
  }, { passive: false });

  /* 键盘：左右方向键逐格旋转 */
  wrap.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    ensureAudio();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const cur = Math.round(st.rot / STEP);
    startSnap((cur + dir) * STEP);
  });

  hub.addEventListener('pointerdown', (e) => e.stopPropagation());
  hub.addEventListener('click', (e) => { e.stopPropagation(); spin(); });
  hub.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); spin(); }
  });

  const spinBtn = host.querySelector('#dialSpinBtn');
  if (spinBtn) spinBtn.addEventListener('click', () => spin());
  if (soundBtn) {
    soundBtn.addEventListener('click', () => {
      st.sound = !st.sound;
      soundBtn.textContent = st.sound ? '音效 开' : '音效 关';
      soundBtn.setAttribute('aria-pressed', String(st.sound));
      if (st.sound) { ensureAudio(); click(980, 0.03, 0.03); }
    });
  }

  /* ---- 物理循环 ---- */
  let last = 0;
  const loop = (now) => {
    if (!st.alive) return;
    st.raf = requestAnimationFrame(loop);
    const t = now || performance.now();
    const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
    last = t;
    if (st.mode === 'coast') {
      st.rot += st.vel * dt;
      st.vel *= Math.exp(-1.12 * dt);
      if (Math.abs(st.vel) < 62) {
        st.mode = 'snap';
        st.target = nearestTarget(st.rot, st.vel >= 0 ? 1 : -1);
        st.settleT = 0;
      }
    } else if (st.mode === 'snap') {
      const k = 92, c = 17;
      st.vel += (st.target - st.rot) * k * dt;
      st.vel *= Math.exp(-c * dt);
      st.rot += st.vel * dt;
      st.settleT += dt;
      if (Math.abs(st.target - st.rot) < 0.08 && Math.abs(st.vel) < 2.2) {
        st.rot = st.target; st.vel = 0; st.mode = 'idle';
        click(190, 0.07, 0.05);
      }
    }
    const idx = normIdx(st.rot);
    if (idx !== st.idx) {
      if (st.mode === 'coast' || st.mode === 'drag' || st.mode === 'snap') tick();
      setIdx(idx);
    }
    syncVisual();
  };

  syncPanel();
  syncVisual();
  st.raf = requestAnimationFrame(loop);

  const api = {
    state: st,
    spin,
    goTo,
    getIndex: () => st.idx,
    isSettled: () => st.mode === 'idle' && !st.dragging,
    sectorCount: () => N,
    destroy() { st.alive = false; cancelAnimationFrame(st.raf); },
  };
  window.__landingDial = api;
  return api;
}
