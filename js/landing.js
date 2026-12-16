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

function initPager() {
  const art = $('#mapArt');
  const facts = $('#mapFacts');
  const tabs = $$('.map-tab');
  if (!art || !facts) return;
  let cur = 0;
  let busy = false;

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
    $$('svg', art).forEach((s, k) => s.classList.toggle('on', k === i));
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
  initWall();
  initHero();
  initScroll();
  initChart();
  initSheet();
  initPager();
  initGuide();
  initEnter();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
