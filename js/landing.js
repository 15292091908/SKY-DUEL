/* ==========================================================================
   落地页 v5 交互
   1. 随机壁纸（首次访问随机，24h 内保持一致；右下角可手动换）
   2. 首屏大字逐字入场 / 顶栏进度 / 滚动位移 / 斜向跑马灯
   3. 分区入场方向各不相同（左 / 右 / 上 / 缩放），带冲过头回弹
   4. 图表：滚到视口时像函数作图一样从左往右描线
   5. 玩法卡片 → 浮层：共享元素飞行 + 内容错峰
   6. 进入战场：斜切幕转场
   ========================================================================== */

import { mountViewer, currentStage } from './vehicle3d.js?v=5';
import { WEAPONS, mountWeapon, setWeaponExplode, weaponParts, currentWeaponStage } from './landing-weapon3d.js?v=1';
import { posterCount, posterMeta, posterPreviewURL, downloadPoster, plateDefs, buildPosterPlates, downloadPlate } from './landing-posters.js?v=2';
import { mountWallpaper, saveWallpaper, wallpaperThemes, wallpaperLayers } from './landing-wallpapers.js?v=2';
import { installLandingSfx } from './landing-sfx.js?v=4';

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const NS = 'http://www.w3.org/2000/svg';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOut = (t) => 1 - Math.pow(1 - t, 3);

document.documentElement.classList.add('js');

/* ------------------------------------------------------------------ 1. 随机壁纸 */
const WALLS = ['img/bg-1.webp', 'img/bg-2.webp', 'img/bg-3.webp', 'img/bg-4.webp'];
const WALL_TTL = 24 * 3600 * 1000;
let curWall = -1;

function pickWallIndex(force) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('sd-wp') || 'null'); } catch (e) {}
  if (!force && saved && typeof saved.i === 'number' && Date.now() - saved.t < WALL_TTL) return saved.i;
  let n = Math.floor(Math.random() * WALLS.length);
  if (saved && n === saved.i && WALLS.length > 1) n = (n + 1) % WALLS.length;
  try { localStorage.setItem('sd-wp', JSON.stringify({ i: n, t: Date.now() })); } catch (e) {}
  return n;
}

function initWall() {
  const shot = $('#wallShot');
  const label = $('#wallLabel');
  if (!shot) return;

  const show = (idx, fade) => {
    curWall = idx;
    if (label) label.textContent = `BG ${String(idx + 1).padStart(2, '0')} / ${String(WALLS.length).padStart(2, '0')}`;
    const fill = $('#wallFill');
    const paint = () => {
      shot.style.backgroundImage = `url("${WALLS[idx]}")`;
      if (fill) fill.style.backgroundImage = `url("${WALLS[idx]}")`;
      requestAnimationFrame(() => shot.classList.add('on'));
    };
    if (!fade) paint();
    else { shot.classList.remove('on'); setTimeout(paint, 180); }
  };

  show(pickWallIndex(false), false);

  const btn = $('#wallSwitch');
  btn?.addEventListener('click', () => {
    const next = (curWall + 1) % WALLS.length;
    try { localStorage.setItem('sd-wp', JSON.stringify({ i: next, t: Date.now() })); } catch (e) {}
    show(next, true);
  });
  btn?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); btn.click(); }
  });
}

/* ------------------------------------------------------------------ 2. 首屏标题逐字 */
function initHero() {
  const t = $('#heroTitle');
  if (!t) return;
  const text = t.textContent.trim();
  t.textContent = '';
  Array.from(text).forEach((ch, i) => {
    const s = document.createElement('span');
    s.style.setProperty('--i', String(i));
    s.textContent = ch;
    t.appendChild(s);
  });
}

/* ------------------------------------------------------------------ 3. 顶栏 / 进度 / 滚动位移 */
function initScroll() {
  const nav = $('#nav');
  const prog = $('#prog');
  let queued = false;

  const frame = () => {
    queued = false;
    const y = window.scrollY || 0;
    const vh = window.innerHeight;
    const max = document.documentElement.scrollHeight - vh;

    nav?.classList.toggle('stuck', y > 8);
    if (prog) prog.style.transform = `scaleX(${max > 0 ? clamp(y / max, 0, 1) : 0})`;
    if (REDUCED) return;

    const mq = $('#marquee');
    if (mq) {
      const half = mq.scrollWidth / 2;
      if (half > 8) mq.style.transform = `translate3d(${-((y * 0.4) % half)}px,0,0)`;
    }

    for (const el of $$('[data-par]')) {
      const r = el.getBoundingClientRect();
      if (r.bottom < -240 || r.top > vh + 420) continue;
      const p = clamp((r.top + r.height / 2 - vh / 2) / vh, -1.5, 1.5);
      el.style.transform = `translate3d(${(+el.dataset.parX || 0) * p}px,${(+el.dataset.par || 0) * p}px,0)`;
    }
  };

  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(frame);
  };
  addEventListener('scroll', queue, { passive: true });
  addEventListener('resize', queue, { passive: true });
  frame();

  const links = $$('[data-spy]');
  const targets = links.map((a) => document.getElementById(a.dataset.spy)).filter(Boolean);
  if (targets.length) {
    const spy = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        links.forEach((a) => a.removeAttribute('aria-current'));
        links.find((a) => a.dataset.spy === e.target.id)?.setAttribute('aria-current', 'true');
      });
    }, { rootMargin: '-40% 0px -52% 0px' });
    targets.forEach((t) => spy.observe(t));
  }

  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      e.target.classList.add('in');
      io.unobserve(e.target);
    });
  }, { threshold: 0.06, rootMargin: '0px 0px -6% 0px' });
  $$('.rv').forEach((el) => io.observe(el));

  const countTo = (el, delay) => {
    const target = Number(el.dataset.num);
    if (!Number.isFinite(target)) return;
    const small = el.querySelector('small');
    const tail = small ? small.outerHTML : '';
    if (REDUCED) { el.innerHTML = String(target) + tail; return; }
    const dur = 1200;
    const start = performance.now() + delay;
    el.innerHTML = '0' + tail;
    const step = (now) => {
      if (now < start) return requestAnimationFrame(step);
      const k = clamp((now - start) / dur, 0, 1);
      let v = target * easeOut(k);
      if (k > 0.84) {
        const u = (k - 0.84) / 0.16;
        v = target + Math.sin(u * Math.PI) * target * 0.06 * (1 - u);
      }
      el.innerHTML = String(Math.max(0, Math.round(v))) + tail;
      if (k < 1) requestAnimationFrame(step);
      else el.innerHTML = String(target) + tail;
    };
    requestAnimationFrame(step);
  };
  const numIO = new IntersectionObserver((entries) => {
    entries.filter((e) => e.isIntersecting).forEach((e, i) => {
      numIO.unobserve(e.target);
      countTo(e.target, i * 90);
    });
  }, { threshold: 0.5 });
  $$('[data-num]').forEach((el) => numIO.observe(el));
}

/* ------------------------------------------------------------------ 4. 图表描线 */
const CH = { x0: 64, x1: 856, y0: 34, y1: 238 };
const CURVES = {
  speed: (t) => 1 - 0.32 * Math.pow(t, 0.72),
  enemy: (t) => 1 - 0.55 * Math.pow(t, 0.68),
  dmg: (t) => 1 - 0.30 * Math.pow(t, 1.05)
};

function buildPath(fn) {
  const pts = [];
  for (let i = 0; i <= 80; i++) {
    const t = i / 80;
    pts.push([CH.x0 + (CH.x1 - CH.x0) * t, CH.y1 - (CH.y1 - CH.y0) * fn(t)]);
  }
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

function initChart() {
  const chart = $('#chart');
  if (!chart) return;
  const pSpd = $('#pSpd'), pEne = $('#pEne'), pDmg = $('#pDmg'), pArea = $('#pArea');
  const caret = $('#caret'), pts = $('#pts'), areaRect = $('#areaRect');

  const list = [
    { el: pSpd, fn: CURVES.speed },
    { el: pDmg, fn: CURVES.dmg },
    { el: pEne, fn: CURVES.enemy }
  ];
  list.forEach((p) => {
    p.el.setAttribute('d', buildPath(p.fn));
    const len = p.el.getTotalLength();
    p.el.style.strokeDasharray = `${len}`;
    p.el.style.strokeDashoffset = `${len}`;
    p.len = len;
  });
  pArea.setAttribute('d', `${buildPath(CURVES.enemy)} L${CH.x1} ${CH.y1} L${CH.x0} ${CH.y1} Z`);

  const t600 = 600 / 800;
  const mx = CH.x0 + (CH.x1 - CH.x0) * t600;
  [
    { fn: CURVES.speed, color: '#0B1B3F', name: '存速', dy: -14, anchor: 'end', dx: -14 },
    { fn: CURVES.dmg, color: '#2E84E6', name: '伤害', dy: 16, anchor: 'start', dx: 14 },
    { fn: CURVES.enemy, color: '#FF6A1A', name: '动能', dy: 22, anchor: 'start', dx: 14 }
  ].forEach((l) => {
    const y = CH.y1 - (CH.y1 - CH.y0) * l.fn(t600);
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'pt');
    const c1 = document.createElementNS(NS, 'circle');
    c1.setAttribute('cx', mx); c1.setAttribute('cy', y); c1.setAttribute('r', 4); c1.setAttribute('fill', l.color);
    const c2 = document.createElementNS(NS, 'circle');
    c2.setAttribute('cx', mx); c2.setAttribute('cy', y); c2.setAttribute('r', 9);
    c2.setAttribute('fill', 'none'); c2.setAttribute('stroke', l.color); c2.setAttribute('stroke-opacity', '.32');
    const tx = document.createElementNS(NS, 'text');
    tx.setAttribute('x', mx + (l.dx || 15));
    tx.setAttribute('y', y + (l.dy || 4));
    tx.setAttribute('text-anchor', l.anchor || 'start');
    tx.setAttribute('fill', l.color);
    tx.setAttribute('font-weight', '600');
    tx.textContent = `${l.name} ${Math.round(l.fn(t600) * 100)}%`;
    g.append(c1, c2, tx);
    pts.appendChild(g);
  });

  const draw = () => {
    if (chart.classList.contains('drawn')) return;
    if (REDUCED) {
      list.forEach((p) => { p.el.style.strokeDashoffset = '0'; });
      areaRect.setAttribute('width', String(CH.x1 - CH.x0));
      chart.classList.add('drawn');
      return;
    }
    chart.classList.add('drawing');
    const total = 2100;
    const start = performance.now();
    const tick = (now) => {
      const k = clamp((now - start) / total, 0, 1);
      list.forEach((p, i) => {
        const seg = clamp((k - i * 0.13) / 0.74, 0, 1);
        p.el.style.strokeDashoffset = String(p.len * (1 - easeOut(seg)));
      });
      const seg = clamp((k - 0.26) / 0.74, 0, 1);
      const cx = CH.x0 + (CH.x1 - CH.x0) * easeOut(seg);
      areaRect.setAttribute('width', String(Math.max(0, cx - CH.x0)));
      caret.setAttribute('transform', `translate(${cx.toFixed(1)},0)`);
      if (k < 1) requestAnimationFrame(tick);
      else {
        chart.classList.add('drawn');
        chart.classList.remove('drawing');
      }
    };
    requestAnimationFrame(tick);
  };

  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      io.unobserve(chart);
      setTimeout(draw, 200);
    });
  }, { threshold: 0.3 });
  io.observe(chart);
}

/* ------------------------------------------------------------------ 5. 玩法浮层 */
const MODES = {
  air: {
    no: '01', en: 'Prop Fighter', title: '螺旋桨战斗机',
    role: '空战对决 · 飞机 vs 飞机（1v1 / 3v3 / 5v5）',
    map: '太平洋海岛 · 现代都市 · 军事基地',
    list: [
      ['视角领先操控', '机头以最大转向速率追随视角：小准星是视角，大准星是机头，两圈重合即对准航向。'],
      ['机炮与弹夹', '枪口初速 880 m/s，伤害随绝对弹速平方变化（满速 1.51×）；100 发弹夹、备弹 ∞，打空 5 秒自动装填。'],
      ['部位倍率', '驾驶舱 3×、发动机 2.5×、机翼 2×、机身 1×；任何命中都只掉血，血量归零统一爆炸。'],
      ['火箭与碰撞', '2 号武器火箭炮备弹 2 发；撞地撞海即毁，两机相撞不分敌我、同归于尽。']
    ],
    specs: [['初速', '880', 'm/s'], ['弹夹', '100', '发'], ['换弹', '5', 's'], ['火箭', '2', '发']]
  },
  aavs: {
    no: '02', en: 'AA Gun', title: '高射炮车',
    role: '防空车突袭 · 飞机 vs 防空车',
    map: '军事基地',
    list: [
      ['双管高射机枪', '300 发弹夹、18 发每秒、带轻微散布；备弹 ∞，打空 5 秒自动装填。'],
      ['火箭炮', '2 号武器备弹 2 发，对敌 10m 近炸，对队友需实碰。'],
      ['部位倍率', '弹药箱 2×（致命一发命中时殉爆并波及 16m）、炮塔 1.3×；车体 150 点。'],
      ['机动与碰撞', 'W/S 前后、A/D 转车体，预设 7 个炮位；飞机撞上即同归于尽。']
    ],
    specs: [['车体', '150', '点'], ['弹夹', '300', '发'], ['射速', '18', '/s'], ['火箭', '2', '发']]
  },
  heli: {
    no: '03', en: 'MH-6 · Bomb', title: 'MH-6 航空炸弹型',
    role: '直升机突袭 · 直升机 vs 防空车',
    map: '军事基地',
    list: [
      ['悬停与机动', 'W/S 前后、A/D 横移、Q/E 升降，松开即悬停；极速 108 m/s，机头缓慢追随视角。'],
      ['机枪与枪镜', '机腹机枪约 24 发每秒、100 发弹夹；按住右键进入机头枪镜。'],
      ['航空炸弹', '左右挂架各 1 枚、共 2 枚；按 2 切换后左键投弹，炸弹继承载机速度走抛物线。'],
      ['投弹视角', '选中炸弹自动进入俯视视角：落点投影 + 20m 致死环 / 40m 爆炸环；最后一枚投出后自动切回机枪。']
    ],
    specs: [['极速', '108', 'm/s'], ['炸弹', '2', '枚'], ['弹夹', '100', '发'], ['致死', '20', 'm']]
  },
  heli2: {
    no: '04', en: 'MH-6 · Shotgun', title: 'MH-6 双管霰弹型',
    role: '直升机对决 · MH-6 vs MH-6',
    map: '海上钻井平台',
    list: [
      ['同型对等', '两架相同的 MH-6 在五座海上平台之间对射；飞行按键与航空炸弹型一致（W/S/A/D/Q/E）。'],
      ['机腹机炮', '约 24 发每秒、600m 与准星汇合、100 发弹夹；按住右键进入机头枪镜。'],
      ['双管霰弹', '机身两侧各一具固定吊舱，只能平射；按 2 切换、左键齐射，一轮 8 颗弹丸、6 发弹夹、泵动间隔 0.9 秒。'],
      ['换弹与平台', '机炮与霰弹分仓独立、换弹互不打断；打爆海上平台会起火，火焰外缘灼伤、核心直接击毁。']
    ],
    specs: [['机炮', '24', '/s'], ['霰弹', '8×6', ''], ['极速', '108', 'm/s'], ['平台', '5', '座']]
  },
  tank: {
    no: '05', en: 'MBT', title: '主战坦克',
    role: '坦克对决 · 坦克 vs 坦克',
    map: '乡村',
    list: [
      ['倍率装甲', '主炮基础伤害 40。车体 0.70 / 炮塔 0.32 / 炮盾 0.60 / 履带 0.45 / 发动机 0.55 / 弹药箱 1.00。'],
      ['未击穿与跳弹', '炮塔正面 ±60° 未击穿；着角过大直接跳弹（炮塔 46°、车体 64°、履带 84°），打穿木墙后威力按残余动能衰减。'],
      ['瘫痪与殉爆', '击穿履带或发动机一炮瘫痪；打穿炮盾卡死炮塔；致命一发打中弹药箱殉爆并波及周围。'],
      ['穿甲与燃烧', '1 号主炮-穿甲弹（装填 3.6s，伤害随弹速衰减）；2 号主炮-燃烧弹（装填 5.2s，点燃车体并使其受热，装填变慢、瞄准晃动）。']
    ],
    specs: [['主炮', '40', '点'], ['装填', '3.6', 's'], ['车体', '100', '点'], ['木屋', '25', '座']]
  }
};

const ICONS = {
  air: { id: 'i-jet', w: 64, h: 64, rot: -26, s: 2.9 },
  aavs: { id: 'i-aa', w: 130, h: 72, rot: 0, s: 1.9 },
  heli: { id: 'i-heli', w: 140, h: 78, rot: 0, s: 1.8 },
  heli2: { id: 'i-heli', w: 140, h: 78, rot: 0, s: 1.8 },
  tank: { id: 'i-tank', w: 130, h: 72, rot: 0, s: 1.9 }
};

function artFor(key) {
  const ic = ICONS[key] || ICONS.air;
  const inner = ic.id === 'i-jet'
    ? `<g transform="rotate(${ic.rot} 160 130) scale(${ic.s}) translate(-32,-32)"><use href="#${ic.id}" width="${ic.w}" height="${ic.h}"/></g>`
    : `<g transform="translate(160 130) scale(${ic.s}) translate(-${ic.w / 2},-${ic.h / 2})"><use href="#${ic.id}" width="${ic.w}" height="${ic.h}"/></g>`;
  return `<svg viewBox="0 0 320 250" aria-hidden="true">
    <g stroke="rgba(11,27,63,.10)" stroke-width="1" fill="none">
      <path d="M0 84H320M0 168H320M80 0V250M160 0V250M240 0V250"/>
    </g>
    <circle cx="160" cy="130" r="84" fill="none" stroke="rgba(11,27,63,.18)" stroke-dasharray="2 8"/>
    <circle cx="160" cy="130" r="56" fill="none" stroke="rgba(11,27,63,.10)"/>
    <path d="M160 40V220M70 130H250" stroke="rgba(11,27,63,.14)" stroke-width="1"/>
    ${inner}
    <g font-family="Consolas,monospace" font-size="9" letter-spacing="1.6" fill="rgba(11,27,63,.45)">
      <text x="8" y="14">FIG.${key.toUpperCase()}</text>
      <text x="312" y="242" text-anchor="end">SCALE 1:64</text>
    </g>
  </svg>`;
}

function initSheet() {
  const sheet = $('#sheet');
  if (!sheet) return;
  const panel = $('.sheet-panel', sheet);
  const art = $('#sheetArt');
  const closeBtn = $('.sheet-close', sheet);
  let open = false;
  let lastFocus = null;

  const fill = (d) => {
    $('#sheetNo').textContent = d.no;
    $('#sheetEn').textContent = d.en;
    $('#sheetTitle').textContent = d.title;
    $('#sheetRole').textContent = d.role;
    $('#sheetMap').textContent = d.map;
    $('#sheetList').innerHTML = d.list
      .map(([h, t], i) => `<li style="--i:${i}"><b>${h}</b>：${t}</li>`).join('');
    $('#sheetSpecs').innerHTML = d.specs
      .map(([k, v, u]) => `<div><dt>${k}</dt><dd>${v}${u ? `<small>${u}</small>` : ''}</dd></div>`).join('');
  };

  const fly = (srcSvg, toRect) => {
    if (!srcSvg || REDUCED) return;
    const from = srcSvg.getBoundingClientRect();
    if (!from.width || !toRect.width) return;
    const clone = document.createElement('div');
    clone.className = 'fly';
    Object.assign(clone.style, {
      left: from.left + 'px', top: from.top + 'px',
      width: from.width + 'px', height: from.height + 'px',
      transformOrigin: '0 0',
      transition: 'transform .58s cubic-bezier(.2,.8,.2,1)'
    });
    const svg = srcSvg.cloneNode(true);
    svg.removeAttribute('style');
    clone.appendChild(svg);
    document.body.appendChild(clone);
    const sx = toRect.width / from.width;
    const sy = toRect.height / from.height;
    const dx = toRect.left - from.left;
    const dy = toRect.top - from.top;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      clone.style.transform = `translate(${dx}px,${dy}px) scale(${sx},${sy})`;
    }));
    setTimeout(() => {
      clone.remove();
      art.classList.add('in');
    }, 590);
  };

  const openSheet = (key, card) => {
    const d = MODES[key];
    if (!d || open) return;
    open = true;
    lastFocus = document.activeElement;
    fill(d);

    const srcSvg = card ? card.querySelector('.m-art svg') : null;
    art.classList.remove('in');
    if (srcSvg) srcSvg.style.opacity = '0';
    card?.classList.add('is-source');

    sheet.hidden = false;
    document.body.classList.add('noscroll');
    const gap = window.innerWidth - document.documentElement.clientWidth;
    if (gap > 0) document.body.style.paddingRight = gap + 'px';

    requestAnimationFrame(() => {
      sheet.classList.add('open');
      panel.scrollTop = 0;
      if (srcSvg) fly(srcSvg, art.getBoundingClientRect());
      /* 飞入落定后再把 3D 模型淡入，避免两者同时出现 */
      setTimeout(() => {
        try {
          const host = $('#veh3d');
          if (host && !host._mounted) {
            mountViewer(host, 'air');       // 先建舞台，下面再切具体载具
            host._mounted = true;
          }
          if (host) {
            const st = currentStage();
            if (st) st.mount(key);
          }
        } catch (err) {
          /* WebGL 不可用时退回手绘线条图 */
          if (!art.querySelector('svg')) art.innerHTML = artFor(key);
        }
        art.classList.add('in');
      }, REDUCED ? 0 : 300);
      closeBtn?.focus({ preventScroll: true });
      card?.blur();
    });
  };

  const close = () => {
    if (!open) return;
    open = false;
    sheet.classList.remove('open');
    document.body.classList.remove('noscroll');
    document.body.style.paddingRight = '';
    const src = $('.mode.is-source');
    if (src) {
      src.classList.remove('is-source');
      const s = src.querySelector('.m-art svg');
      if (s) s.style.opacity = '';
    }
    setTimeout(() => { if (!open) sheet.hidden = true; }, 520);
    lastFocus?.focus?.({ preventScroll: true });
  };

  $$('.mode').forEach((card) => card.addEventListener('click', () => openSheet(card.dataset.mode, card)));
  $$('[data-close]', sheet).forEach((el) => el.addEventListener('click', close));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
}

/* ------------------------------------------------------------------ 6. 战场切换 */
const MAPS = [
  [['Terrain', '三座主岛，岛间是毫无遮拦的海面。'], ['Cover', '中央主峰制高点，贴山飞行瞬间脱锁。'],
   ['Risk', '撞山即毁，出界持续掉血。'], ['Tactic', '被咬尾钻山沟，从山口另一侧等它。']],
  [['Terrain', '网格街区、退台天台、玻璃幕墙。'], ['Cover', '子弹被楼体挡住，绕楼追逐就是攻防转换。'],
   ['Risk', '贴楼飞行即毁，尖顶天线一样致命。'], ['Tactic', '运河是全图唯一长直走廊。']],
  [['Terrain', '环形要塞小岛，跑道横贯全岛。'], ['Cover', '7 个炮位：跑道两端、机库翼侧、雷达高地。'],
   ['Risk', '跑道中段毫无遮拦。'], ['Tactic', '超低空掠入，躲进射界盲区投弹。']],
  [['Terrain', '平台架在海上，甲板之间只有窄栈桥。'], ['Cover', '楼板与井架既挡弹道也挡视线。'],
   ['Risk', '掉进海里就是坠毁。'], ['Tactic', '贴甲板绕圈，占对角两座打交叉。']],
  [['Terrain', '起伏只有 ±1.2m，平射能打穿大半张图。'], ['Cover', '25 座木屋，塌了留瓦砾仍是实心掩体。'],
   ['Risk', '弹坑半径 3.8m，开进去退不出来。'], ['Tactic', '先用燃烧弹烤热，再绕侧打承重梁。']]
];

const MAP_IDS = ['island', 'city', 'base', 'oilrig', 'farm'];
const MAP_VIEW_NAME = { real: '实景', clay: '白模', line: '线稿', section: '剖面', layers: '分层' };

function initPager() {
  const art = $('#mapArt');
  const facts = $('#mapFacts');
  const tabs = $$('.map-tab');
  if (!art || !facts) return;
  let cur = 0, busy = false;
  let stage = null, curView = 'real', loadingWanted = false;

  const loadEl = $('#mapLoad');
  const seg = $('#mapViewSeg');
  const cutRow = $('#mapCutRow'), gapRow = $('#mapGapRow'), angleRow = $('#mapAngleRow');
  const cut = $('#mapCut'), gap = $('#mapGap'), angle = $('#mapAngle');
  const cutVal = $('#mapCutVal'), gapVal = $('#mapGapVal'), angleVal = $('#mapAngleVal');
  const badge = $('#mapBadge');

  const setLoad = (on, text) => {
    if (!loadEl) return;
    if (text) loadEl.textContent = text;
    loadEl.classList.toggle('off', !on);
  };
  const syncUi = (view, st) => {
    if (seg) $$('button', seg).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
    if (cutRow) cutRow.hidden = view !== 'section';
    if (angleRow) angleRow.hidden = view !== 'section';
    if (gapRow) gapRow.hidden = view !== 'layers';
    if (view === 'section' && st) {
      if (cut && document.activeElement !== cut) cut.value = String(Math.round(st.cut * 100));
      if (angle && document.activeElement !== angle) angle.value = String(Math.round(st.angleDeg || 0));
      if (cutVal) cutVal.textContent = (st.cutS >= 0 ? '+' : '') + Math.round(st.cutS) + ' m';
      if (angleVal) angleVal.textContent = Math.round(st.angleDeg || 0) + '°';
    }
    if (view === 'layers' && st) {
      if (gap && document.activeElement !== gap) gap.value = String(Math.round(st.gap * 100));
      if (gapVal) gapVal.textContent = Math.round(st.gap * 100) + '%';
    }
    if (badge) badge.textContent = '拖拽旋转 · 滚轮缩放 · ' + (MAP_VIEW_NAME[view] || '实景');
  };

  /* 只有滚到 02 附近才开始建 3D 场景（地图构建 100~300ms，避免首屏卡顿） */
  const ensure = () => {
    if (stage || loadingWanted) return;
    loadingWanted = true;
    import('./landing-map3d.js?v=2').then((M) => {
      if (stage) return;
      stage = M.createMapStage($('#map3d'), {
        onLoading: (on) => setLoad(on),
        onView: (view, st) => syncUi(view, st),
        onError: () => { setLoad(true, '3D 沙盘初始化失败（WebGL 不可用）'); if (loadEl) loadEl.classList.remove('off'); },
      });
      stage.setMap(MAP_IDS[cur]);
      stage.setView(curView);
      syncUi(curView, stage.state);
      window.__landingMap = stage;   // 自检/调试用
    }).catch((e) => {
      console.error('[landing] 地图 3D 加载失败', e);
      loadingWanted = false;
      setLoad(true, '3D 沙盘加载失败');
    });
  };

  const io3d = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (e.isIntersecting) { ensure(); if (stage) stage.setActive(true); }
      else if (stage) stage.setActive(false);
    });
  }, { rootMargin: '300px 0px' });
  io3d.observe(art);

  if (seg) {
    $$('button', seg).forEach((b) => {
      b.addEventListener('click', () => {
        curView = b.dataset.view || 'real';
        if (stage) stage.setView(curView);
        syncUi(curView, stage ? stage.state : null);
      });
    });
  }
  if (cut) cut.addEventListener('input', () => { if (stage) stage.setCut((Number(cut.value) || 0) / 100); });
  if (angle) angle.addEventListener('input', () => { if (stage) stage.setAngle(Number(angle.value) || 0); });
  if (gap) gap.addEventListener('input', () => { if (stage) stage.setGap((Number(gap.value) || 0) / 100); });

  const render = (rows) => {
    facts.innerHTML = rows.map(([h, p], i) => `<div class="f" style="--i:${i}"><h4>${h}</h4><p>${p}</p></div>`).join('');
  };

  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      facts.classList.add('in');
      io.unobserve(facts);
    });
  }, { threshold: 0.2 });
  io.observe(facts);

  const set = (i) => {
    if (i === cur || busy) return;
    cur = i;
    busy = true;
    tabs.forEach((t) => t.setAttribute('aria-selected', String(Number(t.dataset.map) === i)));
    facts.classList.remove('in');
    if (stage) stage.setMap(MAP_IDS[i]);
    const commit = () => {
      render(MAPS[i]);
      void facts.offsetWidth;
      facts.classList.add('in');
      busy = false;
    };
    if (REDUCED) commit();
    else setTimeout(commit, 190);
  };

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => set(Number(tab.dataset.map)));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const next = (Number(tab.dataset.map) + dir + MAPS.length) % MAPS.length;
      tabs[next].focus();
      set(next);
    });
  });
}

/* ------------------------------------------------------------------ 6b. 武器 3D 拆解台 */
function initWeapons() {
  const host = $('#weapon3d');
  const tabsEl = $('#weaponTabs');
  if (!host || !tabsEl) return;
  const nameEl = $('#weaponName'), roleEl = $('#weaponRole'), descEl = $('#weaponDesc');
  const partsEl = $('#weaponParts'), specsEl = $('#weaponSpecs'), labelEl = $('#weaponLabel');
  const slider = $('#weaponExplode'), out = $('#weaponExplodeVal'), btn = $('#weaponExplodeBtn');
  let cur = 0, stageReady = false, target = 0;
  const tabs = WEAPONS.map((w, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'weapon-tab'; b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(i === 0));
    b.innerHTML = `<span class="wn">${String(i + 1).padStart(2, '0')} · ${w.en}</span><span class="wt">${w.name}</span>`;
    b.addEventListener('click', () => select(i));
    tabsEl.appendChild(b);
    return b;
  });
  const renderParts = (list) => {
    if (!partsEl) return;
    partsEl.innerHTML = list.map((p) => `<li><i style="background:${p.color}"></i><div><b>${p.name}</b><span>${p.note}</span></div></li>`).join('');
  };
  const applyExplode = (v, immediate) => {
    target = clamp(v, 0, 1);
    if (slider) slider.value = String(Math.round(target * 100));
    if (out) out.textContent = Math.round(target * 100) + '%';
    if (btn) btn.setAttribute('aria-pressed', String(target > 0.5));
    setWeaponExplode(target, immediate);
  };
  const select = (i) => {
    cur = i; const w = WEAPONS[i];
    tabs.forEach((t, k) => t.setAttribute('aria-selected', String(k === i)));
    if (nameEl) nameEl.textContent = w.name;
    if (roleEl) roleEl.textContent = w.role;
    if (descEl) descEl.textContent = w.desc;
    if (labelEl) labelEl.textContent = 'WEAPON ' + String(i + 1).padStart(2, '0') + ' / ' + String(WEAPONS.length).padStart(2, '0');
    if (specsEl) specsEl.innerHTML = w.specs.map(([k, v, u]) => `<div><dt>${k}</dt><dd>${v}${u ? `<small>${u}</small>` : ''}</dd></div>`).join('');
    renderParts(weaponParts(w.key));
    applyExplode(0, true);
    if (stageReady) mountWeapon(host, w.key);
  };
  select(0);
  if (slider) slider.addEventListener('input', () => { applyExplode((Number(slider.value) || 0) / 100, false); });
  if (btn) btn.addEventListener('click', () => { applyExplode(target > 0.5 ? 0 : 1, false); });
  const sec = $('#weapons');
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      try {
        mountWeapon(host, WEAPONS[cur].key);
        stageReady = true;
        window.__landingWeapon = currentWeaponStage();   // 自检/调试用
        applyExplode(target, true);
        const wio = new IntersectionObserver((es) => { es.forEach((ev) => { const s = currentWeaponStage(); if (s) s.setActive(ev.isIntersecting); }); }, { rootMargin: '120px 0px' });
        wio.observe(sec);
      } catch (err) { console.error('[landing] 武器 3D 初始化失败', err); }
    });
  }, { rootMargin: '400px 0px' });
  if (sec) io.observe(sec);
}

/* ------------------------------------------------------------------ 6c. 海报卡组 */
function initPosters() {
  const deck = $('#posterDeck');
  if (!deck) return;
  const N = posterCount();
  const noEl = $('#posterNo'), titleEl = $('#posterTitle'), subEl = $('#posterSub');
  const box = $('#posterBox'), boxImg = $('#pboxImg'), boxNo = $('#pboxNo'), boxEn = $('#pboxEn'), boxName = $('#pboxName'), boxSub = $('#pboxSub');
  const cards = [];
  const order = Array.from({ length: N }, (_, i) => i);
  let flipping = false, built = false, viewIdx = 0;
  /* v3.62 印刷拆版状态 */
  const plateToggle = $('#pboxPlateToggle'), plateChipsEl = $('#pboxPlates'), plateDl = $('#pboxPlateDl');
  const plateCanvas = $('#pboxPlateCanvas'), plateTag = $('#pboxPlateTag');
  const PDEFS = plateDefs();
  let plateOn = false, plateKey = 'c', plates = null, platesIdx = -1;
  const ensurePlates = () => {
    if (!plates || platesIdx !== viewIdx) { plates = buildPosterPlates(viewIdx); platesIdx = viewIdx; }
    return plates;
  };
  const drawPlate = () => {
    if (!plateCanvas) return;
    let ps;
    try { ps = ensurePlates(); } catch (e) { console.error('[landing] 拆版失败', e); return; }
    const cv = ps[plateKey] || ps.all;
    if (plateCanvas.width !== cv.width) plateCanvas.width = cv.width;
    if (plateCanvas.height !== cv.height) plateCanvas.height = cv.height;
    const g = plateCanvas.getContext('2d');
    g.clearRect(0, 0, plateCanvas.width, plateCanvas.height);
    g.drawImage(cv, 0, 0);
    const def = PDEFS.find((p) => p.key === plateKey) || PDEFS[PDEFS.length - 1];
    if (plateTag) { plateTag.hidden = false; plateTag.textContent = def.en + ' · ' + def.name; }
    if (plateChipsEl) $$('.plate-chip', plateChipsEl).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.key === plateKey)));
    if (plateDl) { plateDl.hidden = false; plateDl.textContent = '下载' + def.name + ' PNG'; }
  };
  const setPlateOn = (on) => {
    plateOn = !!on;
    if (plateToggle) { plateToggle.setAttribute('aria-pressed', String(plateOn)); plateToggle.textContent = plateOn ? '看原图' : '拆版'; }
    if (boxImg) boxImg.hidden = plateOn;
    if (plateCanvas) plateCanvas.hidden = !plateOn;
    if (plateTag) plateTag.hidden = !plateOn;
    if (plateDl) plateDl.hidden = !plateOn;
    if (plateChipsEl) plateChipsEl.hidden = false;
    if (plateOn) drawPlate();
  };
  if (plateChipsEl) {
    PDEFS.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'plate-chip'; b.dataset.key = p.key;
      b.setAttribute('aria-pressed', 'false');
      b.innerHTML = '<i style="--ink:' + (p.ink || 'linear-gradient(135deg,#1B8FD8 0 25%,#D83A78 0 50%,#F0BC2A 0 75%,#17233F 0)') + '"></i>' + p.name;
      b.addEventListener('click', () => {
        plateKey = p.key;
        if (!plateOn) setPlateOn(true);
        else drawPlate();
      });
      plateChipsEl.appendChild(b);
    });
  }
  if (plateToggle) plateToggle.addEventListener('click', () => setPlateOn(!plateOn));
  if (plateDl) plateDl.addEventListener('click', async () => {
    const old = plateDl.textContent;
    plateDl.disabled = true; plateDl.textContent = '正在导出…';
    try { await downloadPlate(viewIdx, plateKey); plateDl.textContent = '已下载 PNG'; }
    catch (e) { console.error(e); plateDl.textContent = '导出失败'; }
    setTimeout(() => { plateDl.disabled = false; plateDl.textContent = old; }, 1400);
  });

  const layout = () => {
    order.forEach((idx, d) => {
      const el = cards[idx];
      el.style.zIndex = String(N - d);
      el.style.pointerEvents = d === 0 ? 'auto' : 'none';
      if (d === 0) {
        el.style.transform = 'translate(-50%,-50%) rotate(-1.6deg)';
        el.style.opacity = '1';
      } else {
        const k = Math.min(d, 4);
        const dx = (d % 2 ? 1 : -1) * (10 + k * 4);
        const dy = 12 + k * 13;
        const rot = (d % 2 ? 1 : -1) * (1.5 + k * 0.55);
        const sc = 1 - Math.min(d, 5) * 0.035;
        el.style.transform = `translate(-50%,-50%) translate(${dx}px,${dy}px) rotate(${rot}deg) scale(${sc})`;
        el.style.opacity = d > 4 ? '0' : '1';
      }
    });
    const top = order[0];
    const m = posterMeta(top);
    if (noEl) noEl.textContent = String(top + 1).padStart(2, '0') + ' / ' + String(N).padStart(2, '0');
    if (titleEl) titleEl.textContent = m.title;
    if (subEl) subEl.textContent = m.sub;
  };

  const build = () => {
    if (built) return;
    built = true;
    for (let i = 0; i < N; i++) {
      const el = document.createElement('div');
      el.className = 'pcard';
      el.dataset.idx = String(i);
      const img = document.createElement('img');
      img.alt = '苍穹对决海报 ' + (i + 1);
      img.draggable = false;
      img.src = posterPreviewURL(i);
      el.appendChild(img);
      deck.appendChild(el);
      cards.push(el);
    }
    layout();
  };

  /* v3.63：卡组只向"后"翻 —— 向左拖 → 顶张向左翻出；向右拖 → 顶张向右翻出；
     两个方向都是把顶张插回最底下（没有"上一张/卡片回来"机制）。dir: -1 左, +1 右 */
  const flipCard = (dir) => {
    if (flipping || !built) return;
    flipping = true;
    const idx = order[0], el = cards[idx];
    el.classList.remove('dragging');
    el.classList.add(dir < 0 ? 'out-l' : 'out-r');
    setTimeout(() => {
      order.push(order.shift());
      el.classList.add('noanim');
      el.classList.remove('out-l', 'out-r');
      layout();
      void el.offsetWidth;
      el.classList.remove('noanim');
      flipping = false;
    }, 430);
  };

  const fillBox = () => {
    const m = posterMeta(viewIdx);
    if (boxImg) { boxImg.src = posterPreviewURL(viewIdx); boxImg.alt = m.title + ' 海报'; }
    if (boxNo) boxNo.textContent = String(viewIdx + 1).padStart(2, '0');
    if (boxEn) boxEn.textContent = m.en;
    if (boxName) boxName.textContent = m.title;
    if (boxSub) boxSub.textContent = m.sub;
    if (plateOn) { plates = null; platesIdx = -1; drawPlate(); }
  };
  const openBox = (i) => {
    if (!box) return;
    viewIdx = ((i % N) + N) % N;
    setPlateOn(false);
    fillBox();
    box.hidden = false;
    document.body.classList.add('noscroll');
    requestAnimationFrame(() => box.classList.add('open'));
  };
  const closeBox = () => {
    if (!box || box.hidden) return;
    box.classList.remove('open');
    document.body.classList.remove('noscroll');
    setTimeout(() => { if (!box.classList.contains('open')) box.hidden = true; }, 320);
  };

  const nextBtn = $('#posterNext'), zoomBtn = $('#posterZoom'), dlBtn = $('#posterDownload');
  if (nextBtn) nextBtn.addEventListener('click', () => flipCard(-1));
  if (zoomBtn) zoomBtn.addEventListener('click', () => openBox(order[0]));
  if (dlBtn) dlBtn.addEventListener('click', () => downloadPoster(order[0]));
  const pboxDl = $('#pboxDownload'), pboxPrev = $('#pboxPrev'), pboxNext = $('#pboxNext');
  if (pboxDl) pboxDl.addEventListener('click', () => downloadPoster(viewIdx));
  if (pboxPrev) pboxPrev.addEventListener('click', () => { viewIdx = (viewIdx - 1 + N) % N; fillBox(); });
  if (pboxNext) pboxNext.addEventListener('click', () => { viewIdx = (viewIdx + 1) % N; fillBox(); });
  if (box) $$('[data-pclose]', box).forEach((el) => el.addEventListener('click', closeBox));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeBox(); return; }
    if (!box || box.hidden) return;
    if (e.key === 'ArrowLeft') { viewIdx = (viewIdx - 1 + N) % N; fillBox(); }
    if (e.key === 'ArrowRight') { viewIdx = (viewIdx + 1) % N; fillBox(); }
  });

  /* 卡组：左右拖动让顶张跟手位移，松手超过阈值 → 朝该方向翻出并压回最底；轻点顶张 → 放大观看 */
  let downX = null, downY = null, moved = false, dragEl = null, dragId = null, downCard = null;
  const endDrag = (snapBack) => {
    if (downX === null) return;
    downX = null; dragId = null; downCard = null;
    if (dragEl) {
      dragEl.classList.remove('dragging');
      if (snapBack) layout();
      dragEl = null;
    }
  };
  deck.addEventListener('pointerdown', (e) => {
    if (!built || flipping) return;
    downX = e.clientX; downY = e.clientY; moved = false; dragId = e.pointerId;
    dragEl = cards[order[0]] || null;
    /* 指针捕获后 pointerup 的 target 会变成 deck 本身 → 必须在按下时记住点的是不是顶张 */
    downCard = e.target && e.target.closest ? e.target.closest('.pcard') : null;
    try { deck.setPointerCapture(e.pointerId); } catch (err) {}
  });
  deck.addEventListener('pointermove', (e) => {
    if (downX === null || !dragEl) return;
    const dx = e.clientX - downX, dy = e.clientY - downY;
    if (!moved && Math.abs(dx) > 6) { moved = true; dragEl.classList.add('dragging'); }
    if (!moved) return;
    if (Math.abs(dx) <= Math.abs(dy)) return;      // 纵向滑动不跟手（避免页面滚动时卡片乱晃）
    dragEl.style.transform = 'translate(-50%,-50%) translateX(' + dx.toFixed(1) + 'px) rotate(' + (-1.6 + dx * 0.035).toFixed(2) + 'deg) rotateY(' + (-dx * 0.05).toFixed(2) + 'deg)';
  });
  const finishDrag = (e) => {
    if (downX === null) return;
    const dx = e.clientX - downX, dy = e.clientY - downY;
    const wasMoved = moved;
    if (wasMoved && Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy)) {
      downX = null; dragId = null; dragEl = null;     // flipCard 接管顶张（先移除 dragging 再上翻出动画）
      const el = cards[order[0]];
      if (el) el.classList.remove('dragging');
      flipCard(dx < 0 ? -1 : 1);
      return;
    }
    const tapCard = downCard;
    endDrag(true);
    if (!wasMoved && Math.abs(dx) < 8 && Math.abs(dy) < 8) {
      if (tapCard && tapCard.dataset.idx === String(order[0])) openBox(order[0]);
    }
  };
  deck.addEventListener('pointerup', finishDrag);
  deck.addEventListener('pointercancel', () => endDrag(true));

  /* 进入视口附近再生成 6 张海报（每张 1200×1680 绘制 + 编码约 40~80ms） */
  const sec = $('#posters');
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => { if (!e.isIntersecting) return; io.disconnect(); setTimeout(build, 30); });
  }, { rootMargin: '500px 0px' });
  if (sec) io.observe(sec); else build();
}

/* ------------------------------------------------------------------ 6d. 壁纸（景深 / 剪影） */
function initWallpapers() {
  const sec = $('#wallpapers');
  const canvas = $('#wallCanvas');
  const stageEl = $('#wallStage');
  if (!sec || !canvas || !stageEl) return;
  const themes = wallpaperThemes();
  const layers = wallpaperLayers();
  const themesEl = $('#wallThemes'), sil = $('#wallSil'), silVal = $('#wallSilVal');
  const layersEl = $('#wallLayers'), layerNameEl = $('#wallLayerName');
  const nameEl = $('#wallName'), modeEl = $('#wallMode'), saveBtn = $('#wallSave'), resetBtn = $('#wallReset');
  let stage = null, theme = 0, silV = 0, layer = 0, built = false;

  const syncMode = () => {
    if (modeEl) modeEl.textContent = layer > 0 ? '拆层 · ' + (layers[layer] || '') : (silV > 0.85 ? '剪影' : (silV > 0.08 ? '混合' : '彩色'));
    if (silVal) silVal.textContent = Math.round(silV * 100) + '%';
    if (layerNameEl) layerNameEl.textContent = layers[layer] || '全景';
  };
  const setLayer = (n) => {
    layer = clamp(n | 0, 0, layers.length - 1);
    if (layersEl) $$('.wall-layer', layersEl).forEach((b, k) => b.setAttribute('aria-pressed', String(k === layer)));
    syncMode();
    if (stage) stage.setLayer(layer);
  };
  const build = () => {
    if (built) return;
    built = true;
    try { stage = mountWallpaper(canvas); window.__landingWall = stage; } catch (e) { console.error('[landing] 壁纸初始化失败', e); }
    if (themesEl) {
      themes.forEach((t, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'wall-th'; b.setAttribute('aria-pressed', String(i === 0));
        b.innerHTML = `<b>${t.name}</b><span>${t.en}</span>`;
        b.addEventListener('click', () => {
          theme = i;
          $$('button', themesEl).forEach((x, k) => x.setAttribute('aria-pressed', String(k === i)));
          if (nameEl) nameEl.textContent = t.name;
          if (stage) stage.setTheme(i);
        });
        themesEl.appendChild(b);
      });
    }
    if (layersEl) {
      layers.forEach((name, k) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'wall-layer';
        b.setAttribute('aria-pressed', String(k === 0));
        b.textContent = name;
        b.addEventListener('click', () => setLayer(k));
        layersEl.appendChild(b);
      });
    }
    syncMode();
    if (stage) stage.setTheme(theme);
  };
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (stage && stage.setActive) stage.setActive(e.isIntersecting);
      if (!e.isIntersecting || built) return;
      build();
    });
  }, { rootMargin: '400px 0px' });
  io.observe(sec);

  stageEl.addEventListener('pointermove', (e) => {
    if (!stage) return;
    const r = stageEl.getBoundingClientRect();
    if (!r.width || !r.height) return;
    stage.setParallax(((e.clientX - r.left) / r.width - 0.5) * 2, ((e.clientY - r.top) / r.height - 0.5) * 2);
  });
  stageEl.addEventListener('pointerleave', () => { if (stage) stage.resetParallax(); });
  if (sil) sil.addEventListener('input', () => {
    silV = clamp((Number(sil.value) || 0) / 100, 0, 1);
    syncMode();
    if (stage) stage.setSil(silV);
  });
  if (resetBtn) resetBtn.addEventListener('click', () => {
    if (sil) sil.value = '0';
    silV = 0;
    setLayer(0);
    if (stage) { stage.setSil(0); stage.setLayer(0); stage.resetParallax(); }
  });
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    const old = saveBtn.textContent;
    saveBtn.disabled = true; saveBtn.textContent = '正在生成…';
    try { await saveWallpaper(theme, silV); saveBtn.textContent = '已保存 PNG'; }
    catch (e) { console.error(e); saveBtn.textContent = '保存失败'; }
    setTimeout(() => { saveBtn.disabled = false; saveBtn.textContent = old; }, 1600);
  });
}

/* ------------------------------------------------------------------ 7. 手册切换 */
function initGuide() {
  const tabs = $$('.tab');
  const sets = $$('.specset');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      sets.forEach((s) => s.classList.toggle('on', s.dataset.v === tab.dataset.v));
    });
  });
}

/* ------------------------------------------------------------------ 8. 进入战场 */
function initEnter() {
  const curtain = $('#curtain');
  let leaving = false;
  $$('.js-enter').forEach((link) => {
    link.addEventListener('click', (e) => {
      const href = link.getAttribute('href');
      if (!href || REDUCED) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      if (leaving) return;
      leaving = true;
      curtain?.classList.add('run');
      setTimeout(() => { window.location.href = href; }, 660);
    });
  });
}

/* ------------------------------------------------------------------ 启动 */
function boot() {
  installLandingSfx();
  initWall();
  initHero();
  initScroll();
  initChart();
  initSheet();
  initPager();
  initWeapons();
  initPosters();
  initWallpapers();
  initGuide();
  initEnter();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
