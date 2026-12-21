/* ==========================================================================
   落地页 07 壁纸 · 程序化场景 + 视差景深 + 剪影模式（v3.61 新增）
   - 4 套主题：海岛黄昏 / 都市夜航 / 基地清晨 / 乡村暮色
   - 鼠标移动 → 多层景深视差（远层位移小、近层位移大）
   - 剪影强度 0~100%：天空压成高对比渐变，景物渐变为纯剪影
   - 保存 PNG：以 2560×1440 重新绘制（不带视差偏移，静止构图）
   ========================================================================== */

const BASE_W = 1920, BASE_H = 1080;
const F_BLOCK = '"Arial Black","Arial Rounded MT Bold","Microsoft YaHei","PingFang SC",sans-serif';
const F_DISP = '"Bahnschrift","DIN Alternate","Microsoft YaHei","PingFang SC",sans-serif';
const F_MONO = '"Consolas","Cascadia Mono","Courier New",monospace';

function hex2rgb(h) {
  const s = String(h).replace('#', '');
  const v = s.length === 3 ? s.split('').map((c) => c + c).join('') : s;
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
function parseColor(c) {
  const s = String(c).trim();
  if (s.startsWith('rgb')) {
    const m = s.match(/[\d.]+/g) || [0, 0, 0];
    return [Number(m[0]) || 0, Number(m[1]) || 0, Number(m[2]) || 0, m[3] === undefined ? 1 : Number(m[3])];
  }
  const h = hex2rgb(s);
  return [h[0], h[1], h[2], 1];
}
function mix(a, b, t) {
  const A = parseColor(a), B = parseColor(b);
  const c = A.map((v, i) => v + (B[i] - v) * t);
  return `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${c[3].toFixed(3)})`;
}
function mixHex(a, b, t) {
  const A = hex2rgb(a), B = hex2rgb(b);
  const c = A.map((v, i) => Math.round(v + (B[i] - v) * t));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function jetPath() {
  return new Path2D('M32 9 C34 16 35 21 36 26 L53 39 L53 44 L36 37 L36 46 L43 51 L43 55 L32 51.5 L21 55 L21 51 L28 46 L28 37 L11 44 L11 39 L28 26 C29 21 30 16 32 9 Z');
}
function heliPath() {
  const p = new Path2D();
  p.moveTo(40, 43); p.bezierCurveTo(40, 32, 48, 27, 60, 27);
  p.lineTo(92, 27); p.bezierCurveTo(104, 27, 108, 32, 108, 38);
  p.lineTo(108, 46); p.lineTo(104, 47); p.lineTo(104, 53);
  p.lineTo(44, 53); p.bezierCurveTo(40, 50, 40, 47, 40, 43);
  p.closePath();
  return p;
}
const JET = jetPath(), HELI = heliPath();
function jet(ctx, cx, cy, size, rot, color) {
  ctx.save(); ctx.translate(cx, cy); ctx.rotate(rot); const s = size / 64; ctx.scale(s, s); ctx.translate(-32, -32);
  ctx.fillStyle = color; ctx.fill(JET); ctx.restore();
}
function heli(ctx, cx, cy, size, color, rotor) {
  ctx.save(); ctx.translate(cx, cy); const s = size / 140; ctx.scale(s, s); ctx.translate(-70, -39);
  ctx.fillStyle = color; ctx.fill(HELI);
  ctx.beginPath(); ctx.moveTo(108, 34); ctx.lineTo(136, 31); ctx.lineTo(136, 39); ctx.lineTo(108, 41); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(126, 31); ctx.lineTo(138, 21); ctx.lineTo(134, 30); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = rotor || color; ctx.lineCap = 'round';
  ctx.lineWidth = 3.4; ctx.beginPath(); ctx.moveTo(18, 13); ctx.lineTo(120, 13); ctx.stroke();
  ctx.lineWidth = 2.6; ctx.beginPath(); ctx.moveTo(68, 13); ctx.lineTo(68, 27); ctx.stroke();
  ctx.lineWidth = 3.6; ctx.beginPath(); ctx.moveTo(60, 53); ctx.lineTo(60, 62); ctx.moveTo(96, 53); ctx.lineTo(96, 62); ctx.moveTo(50, 62); ctx.lineTo(104, 62); ctx.stroke();
  ctx.restore();
}
function tank(ctx, cx, cy, size, color, accent) {
  ctx.save(); ctx.translate(cx, cy); const s = size / 130; ctx.scale(s, s); ctx.translate(-65, -36);
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.roundRect(8, 44, 110, 20, 10); ctx.fill();
  ctx.beginPath(); ctx.moveTo(18, 44); ctx.lineTo(28, 28); ctx.lineTo(92, 28); ctx.lineTo(102, 44); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(44, 28); ctx.lineTo(52, 16); ctx.lineTo(86, 16); ctx.lineTo(94, 28); ctx.closePath(); ctx.fill();
  ctx.fillRect(94, 17.5, 32, 4.5);
  if (accent) { ctx.fillStyle = accent; ctx.fillRect(56, 19, 10, 6); }
  ctx.restore();
}
function grad(ctx, x0, y0, x1, y1, stops) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  stops.forEach(([p, c]) => g.addColorStop(p, c));
  return g;
}
function stars(ctx, n, seed, color, maxY) {
  const r = rng(seed);
  ctx.fillStyle = color;
  for (let i = 0; i < n; i++) {
    const x = r() * BASE_W, y = r() * (maxY || 520), s = 0.8 + r() * 1.8;
    ctx.globalAlpha = 0.35 + r() * 0.65;
    ctx.beginPath(); ctx.arc(x, y, s, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/* ==========================================================================
   主题绘制：坐标基于 1920×1080；px/py ∈ [-1,1] 为视差；sil ∈ [0,1] 剪影强度
   ========================================================================== */
const THEMES = [
  {
    key: 'island', name: '海岛黄昏', en: 'Island Dusk',
    draw(ctx, px, py, sil, only) {
      const on = (n) => !only || only === n;
      const L = (n) => mixHex(n, '#071021', sil);
      let sx = 0;
      if (on(1)) {
        /* 天幕：天空 / 太阳 / 云带 / 海面 / 倒影 */
        ctx.fillStyle = grad(ctx, 0, 0, 0, 700, [
          [0, mix('#101E46', '#120A2E', sil)], [0.48, mix('#4B4A80', '#5B2450', sil)], [0.82, mix('#D9764A', '#C43E55', sil)], [1, mix('#F6B46B', '#FF7A3C', sil)],
        ]);
        ctx.fillRect(0, 0, BASE_W, 700);
        sx = 1320 + px * 8;
        const sy = 520 + py * 5;
        const sunC = mix('#FFD58A', '#FFB347', sil);
        const glow = ctx.createRadialGradient(sx, sy, 10, sx, sy, 300);
        glow.addColorStop(0, mix('rgba(255,214,140,.55)', 'rgba(255,150,80,.55)', sil));
        glow.addColorStop(1, 'rgba(255,180,110,0)');
        ctx.fillStyle = glow; ctx.fillRect(sx - 320, sy - 320, 640, 640);
        ctx.fillStyle = sunC; ctx.beginPath(); ctx.arc(sx, sy, 88, 0, Math.PI * 2); ctx.fill();
        ctx.save(); ctx.translate(px * 16, py * 5);
        const cc = mix('rgba(255,196,150,.38)', 'rgba(255,120,90,.30)', sil);
        ctx.fillStyle = cc;
        for (const [x, y, w, h] of [[180, 260, 420, 26], [520, 200, 300, 18], [1080, 330, 520, 30], [1480, 230, 360, 22], [80, 420, 360, 20]]) {
          ctx.beginPath(); ctx.roundRect(x, y, w, h, h / 2); ctx.fill();
        }
        ctx.restore();
        ctx.fillStyle = grad(ctx, 0, 640, 0, 1080, [
          [0, mix('#C9764F', '#7A2B4A', sil)], [0.35, mix('#3F4C76', '#1B1638', sil)], [1, mix('#101F42', '#070D1E', sil)],
        ]);
        ctx.fillRect(0, 640, BASE_W, 440);
        ctx.save(); ctx.globalAlpha = 1 - sil * 0.45;
        for (let i = 0; i < 16; i++) {
          const w = 150 - i * 5 + Math.sin(i * 1.7) * 26;
          ctx.fillStyle = mix('rgba(255,196,120,.55)', 'rgba(255,130,80,.5)', sil);
          ctx.beginPath(); ctx.roundRect(sx - w / 2 + Math.sin(i * 2.1) * 16, 670 + i * 20, w, 6, 3); ctx.fill();
        }
        ctx.restore();
      }
      if (on(2)) {
        /* 中景：远岛 */
        ctx.save(); ctx.translate(px * 22, py * 6);
        ctx.fillStyle = L('#15213D');
        for (const [cx, w, h] of [[330, 360, 130], [700, 220, 70], [1680, 300, 100]]) {
          ctx.beginPath(); ctx.moveTo(cx - w / 2, 646);
          ctx.bezierCurveTo(cx - w * 0.28, 646 - h * 0.55, cx - w * 0.12, 646 - h, cx, 646 - h);
          ctx.bezierCurveTo(cx + w * 0.16, 646 - h * 0.9, cx + w * 0.3, 646 - h * 0.4, cx + w / 2, 646);
          ctx.closePath(); ctx.fill();
        }
        ctx.restore();
      }
      if (on(3)) {
        /* 主体：机群 */
        ctx.save(); ctx.translate(px * 70, py * 16);
        const jc = L('#0D1730');
        const ex = mix('rgba(255,170,90,.75)', 'rgba(255,120,60,.65)', sil);
        ctx.strokeStyle = ex; ctx.lineWidth = 6; ctx.lineCap = 'round';
        for (const [x, y, s] of [[560, 360, 170], [770, 280, 140], [950, 350, 120]]) {
          ctx.beginPath(); ctx.moveTo(x - 40, y + 60); ctx.lineTo(x - 210, y + 190); ctx.stroke();
          jet(ctx, x, y, s, -0.62, jc);
        }
        ctx.restore();
      }
      if (on(4)) {
        /* 前景：云层 */
        ctx.save(); ctx.translate(px * 110, py * 20);
        ctx.fillStyle = mix('rgba(20,32,60,.55)', 'rgba(7,14,30,.75)', sil);
        ctx.beginPath(); ctx.roundRect(-80, 1010, 620, 70, 35); ctx.fill();
        ctx.beginPath(); ctx.roundRect(1380, 980, 640, 80, 40); ctx.fill();
        ctx.restore();
      }
    },
  },
  {
    key: 'city', name: '都市夜航', en: 'City Night',
    draw(ctx, px, py, sil, only) {
      const on = (n) => !only || only === n;
      const L = (n) => mixHex(n, '#060C1A', sil);
      if (on(1)) {
        /* 天幕：夜空 / 星 / 月 / 河面 / 倒影 */
        ctx.fillStyle = grad(ctx, 0, 0, 0, 760, [
          [0, mix('#050B1E', '#0A0A24', sil)], [0.55, mix('#10244C', '#241448', sil)], [1, mix('#284C7E', '#7A2E5A', sil)],
        ]);
        ctx.fillRect(0, 0, BASE_W, 760);
        stars(ctx, 120, 77, mix('#DCE9FF', '#FFD9B0', sil), 520);
        const mx = 1480 + px * 6, my = 220 + py * 4;
        const moonC = mix('#EAF2FF', '#FFE0A8', sil);
        const mg = ctx.createRadialGradient(mx, my, 8, mx, my, 220);
        mg.addColorStop(0, mix('rgba(200,220,255,.35)', 'rgba(255,190,120,.4)', sil)); mg.addColorStop(1, 'rgba(120,150,220,0)');
        ctx.fillStyle = mg; ctx.fillRect(mx - 240, my - 240, 480, 480);
        ctx.fillStyle = moonC; ctx.beginPath(); ctx.arc(mx, my, 62, 0, Math.PI * 2); ctx.fill();
      }
      if (on(2)) {
        /* 中景：远天际线 + 中景楼群 + 窗灯 */
        ctx.save(); ctx.translate(px * 18, py * 5);
        ctx.fillStyle = L('#0A142B');
        const r1 = rng(11);
        for (let x = -40; x < BASE_W + 40;) { const w = 46 + r1() * 70, h = 90 + r1() * 190; ctx.fillRect(x, 740 - h, w, h + 40); x += w + 8; }
        ctx.restore();
        ctx.save(); ctx.translate(px * 44, py * 10);
        ctx.fillStyle = L('#0C1832');
        const r2 = rng(29);
        const wins = [];
        for (let x = -30; x < BASE_W + 30;) {
          const w = 80 + r2() * 110, h = 180 + r2() * 330;
          ctx.fillStyle = L('#0C1832'); ctx.fillRect(x, 800 - h, w, h + 60);
          if (r2() < 0.5) { ctx.fillStyle = mix('#FF6A1A', '#FF7A3C', sil); ctx.fillRect(x + w * 0.5 - 3, 800 - h - 12, 6, 12); }
          const cols = Math.max(2, Math.floor(w / 26)), rows = Math.max(3, Math.floor(h / 30));
          for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) if (r2() < 0.34) wins.push([x + 10 + c * 24, 800 - h + 16 + r * 28]);
          x += w + 14;
        }
        ctx.restore();
        if (sil < 0.98) {
          ctx.save(); ctx.translate(px * 44, py * 10);
          ctx.fillStyle = mixHex('#FFD27A', '#FFB060', sil);
          ctx.globalAlpha = (1 - sil) * 0.85;
          for (const [x, y] of wins) ctx.fillRect(x, y, 11, 13);
          ctx.restore();
        }
      }
      if (on(1)) {
        /* 河面 + 月光/灯光倒影（仍属天幕层，按原顺序盖在楼群底部） */
        ctx.fillStyle = grad(ctx, 0, 760, 0, 1080, [
          [0, mix('#16335C', '#2A1646', sil)], [1, mix('#070F22', '#060A18', sil)],
        ]);
        ctx.fillRect(0, 760, BASE_W, 320);
        ctx.save(); ctx.globalAlpha = 1 - sil * 0.5;
        const r3 = rng(5);
        for (let i = 0; i < 46; i++) {
          const x = r3() * BASE_W, y = 780 + r3() * 260, w = 20 + r3() * 70;
          ctx.fillStyle = r3() < 0.25 ? mix('rgba(255,150,80,.45)', 'rgba(255,120,70,.4)', sil) : mix('rgba(140,190,255,.28)', 'rgba(200,140,220,.25)', sil);
          ctx.fillRect(x, y, w, 4);
        }
        ctx.restore();
      }
      if (on(3)) {
        /* 主体：直升机编队 */
        ctx.save(); ctx.translate(px * 84, py * 18);
        const hc = L('#0A1226');
        heli(ctx, 620, 340, 430, hc, hc);
        heli(ctx, 1010, 250, 240, hc, hc);
        ctx.fillStyle = mix('#FF6A1A', '#FF8A45', sil);
        ctx.beginPath(); ctx.arc(600, 300, 6, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(996, 226, 4, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
      if (on(4)) {
        /* 前景：屋顶 */
        ctx.save(); ctx.translate(px * 120, py * 22);
        ctx.fillStyle = L('#040913');
        ctx.fillRect(-60, 980, 420, 160); ctx.fillRect(1520, 1010, 460, 120);
        ctx.fillRect(120, 900, 10, 90); ctx.fillRect(90, 892, 70, 8);
        ctx.restore();
      }
    },
  },
  {
    key: 'base', name: '基地清晨', en: 'Base Dawn',
    draw(ctx, px, py, sil, only) {
      const on = (n) => !only || only === n;
      const L = (n) => mixHex(n, '#081326', sil);
      if (on(1)) {
        /* 天幕：清晨天空 / 太阳 / 云带 */
        ctx.fillStyle = grad(ctx, 0, 0, 0, 680, [
          [0, mix('#17345C', '#141B44', sil)], [0.5, mix('#6E8DAE', '#6A3A62', sil)], [0.85, mix('#EDB37C', '#E0604A', sil)], [1, mix('#F7D9A8', '#FF8A45', sil)],
        ]);
        ctx.fillRect(0, 0, BASE_W, 680);
        const sx = 380 + px * 8, sy = 580 + py * 4;
        const sg = ctx.createRadialGradient(sx, sy, 10, sx, sy, 320);
        sg.addColorStop(0, mix('rgba(255,232,190,.6)', 'rgba(255,170,100,.55)', sil)); sg.addColorStop(1, 'rgba(255,200,150,0)');
        ctx.fillStyle = sg; ctx.fillRect(sx - 340, sy - 340, 680, 680);
        ctx.fillStyle = mix('#FFE6B8', '#FFC46B', sil); ctx.beginPath(); ctx.arc(sx, sy, 80, 0, Math.PI * 2); ctx.fill();
        ctx.save(); ctx.translate(px * 14, py * 4);
        ctx.fillStyle = mix('rgba(255,220,190,.36)', 'rgba(255,140,110,.3)', sil);
        for (const [x, y, w, h] of [[160, 250, 380, 24], [720, 190, 300, 18], [1180, 320, 460, 28], [1540, 240, 300, 20]]) {
          ctx.beginPath(); ctx.roundRect(x, y, w, h, h / 2); ctx.fill();
        }
        ctx.restore();
      }
      if (on(2)) {
        /* 中景：远山 */
        ctx.save(); ctx.translate(px * 22, py * 6);
        ctx.fillStyle = L('#1A2C48');
        ctx.beginPath(); ctx.moveTo(0, 680);
        for (let i = 0; i <= 24; i++) { const x = i / 24 * BASE_W; const y = 620 - Math.sin(i * 0.55) * 46 - Math.sin(i * 1.3 + 2) * 22; ctx.lineTo(x, y); }
        ctx.lineTo(BASE_W, 680); ctx.closePath(); ctx.fill();
        ctx.restore();
      }
      if (on(1)) {
        /* 地面 + 跑道 + 边灯（天幕层下半部） */
        ctx.fillStyle = grad(ctx, 0, 660, 0, 1080, [[0, L('#3A4A55')], [1, L('#1A2433')]]);
        ctx.fillRect(0, 660, BASE_W, 420);
        ctx.save(); ctx.translate(px * 40, py * 8);
        ctx.fillStyle = L('#2B3849');
        ctx.beginPath(); ctx.moveTo(900, 664); ctx.lineTo(1020, 664); ctx.lineTo(1560, 1080); ctx.lineTo(360, 1080); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = mix('rgba(240,226,196,.8)', 'rgba(255,170,100,.55)', sil); ctx.lineWidth = 8; ctx.setLineDash([34, 30]);
        ctx.beginPath(); ctx.moveTo(960, 668); ctx.lineTo(960, 1080); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = mix('#FFB347', '#FF7A3C', sil);
        for (let i = 0; i < 9; i++) {
          const t = i / 8, y = 680 + t * t * 390, w = 60 + t * 560;
          ctx.beginPath(); ctx.arc(960 - w, y, 4 + t * 5, 0, Math.PI * 2); ctx.fill();
          ctx.beginPath(); ctx.arc(960 + w, y, 4 + t * 5, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
      if (on(2)) {
        /* 中景：塔台 / 机库 */
        ctx.save(); ctx.translate(px * 58, py * 12);
        ctx.fillStyle = L('#111D32');
        ctx.fillRect(250, 470, 40, 200); ctx.fillRect(214, 430, 112, 54);
        ctx.fillRect(226, 418, 88, 14); ctx.fillRect(300, 380, 6, 40);
        for (const x of [1450, 1640]) {
          ctx.beginPath(); ctx.moveTo(x, 670); ctx.lineTo(x, 560); ctx.quadraticCurveTo(x + 80, 490, x + 160, 560); ctx.lineTo(x + 160, 670); ctx.closePath(); ctx.fill();
        }
        ctx.restore();
      }
      if (on(3)) {
        /* 主体：起飞的战机 */
        ctx.save(); ctx.translate(px * 76, py * 16);
        const jc = L('#0B1528');
        ctx.strokeStyle = mix('rgba(255,170,90,.7)', 'rgba(255,120,60,.6)', sil); ctx.lineWidth = 8; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(1060, 430); ctx.quadraticCurveTo(880, 560, 780, 760); ctx.stroke();
        jet(ctx, 1100, 390, 250, -0.42, jc);
        ctx.restore();
      }
      if (on(4)) {
        /* 前景：草地 */
        ctx.save(); ctx.translate(px * 110, py * 20);
        ctx.fillStyle = L('#0C1626');
        ctx.beginPath(); ctx.moveTo(0, 1080); ctx.lineTo(0, 1010);
        for (let i = 0; i <= 40; i++) { const x = i / 40 * BASE_W; ctx.lineTo(x, 1010 - Math.sin(i * 1.9) * 14 - (i % 3) * 6); }
        ctx.lineTo(BASE_W, 1080); ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    },
  },
  {
    key: 'farm', name: '乡村暮色', en: 'Farm Dusk',
    draw(ctx, px, py, sil, only) {
      const on = (n) => !only || only === n;
      const L = (n) => mixHex(n, '#0A1020', sil);
      if (on(1)) {
        /* 天幕：暮色天空 / 太阳 / 远丘 / 田地 */
        ctx.fillStyle = grad(ctx, 0, 0, 0, 640, [
          [0, mix('#243761', '#1A1140', sil)], [0.5, mix('#9A6A5E', '#7A2C52', sil)], [0.85, mix('#E8A66C', '#D8544A', sil)], [1, mix('#F8CE8E', '#FF8A45', sil)],
        ]);
        ctx.fillRect(0, 0, BASE_W, 640);
        const sx = 1500 + px * 8, sy = 520 + py * 5;
        const sg = ctx.createRadialGradient(sx, sy, 10, sx, sy, 300);
        sg.addColorStop(0, mix('rgba(255,224,170,.55)', 'rgba(255,160,90,.55)', sil)); sg.addColorStop(1, 'rgba(255,190,130,0)');
        ctx.fillStyle = sg; ctx.fillRect(sx - 320, sy - 320, 640, 640);
        ctx.fillStyle = mix('#FFE3A6', '#FFB65C', sil); ctx.beginPath(); ctx.arc(sx, sy, 96, 0, Math.PI * 2); ctx.fill();
        ctx.save(); ctx.translate(px * 20, py * 6);
        ctx.fillStyle = L('#2A3550');
        ctx.beginPath(); ctx.moveTo(0, 640);
        for (let i = 0; i <= 30; i++) { const x = i / 30 * BASE_W; ctx.lineTo(x, 600 - Math.sin(i * 0.42 + 1) * 38 - Math.sin(i * 0.9) * 16); }
        ctx.lineTo(BASE_W, 640); ctx.closePath(); ctx.fill();
        ctx.fillStyle = L('#1B2438');
        ctx.beginPath(); ctx.moveTo(0, 650);
        for (let i = 0; i <= 30; i++) { const x = i / 30 * BASE_W; ctx.lineTo(x, 626 - Math.sin(i * 0.55 + 3) * 22); }
        ctx.lineTo(BASE_W, 650); ctx.closePath(); ctx.fill();
        ctx.restore();
        ctx.fillStyle = grad(ctx, 0, 630, 0, 1080, [[0, L('#7A6238')], [0.5, L('#5A4A30')], [1, L('#2A2630')]]);
        ctx.fillRect(0, 630, BASE_W, 450);
        ctx.save(); ctx.translate(px * 42, py * 10);
        ctx.strokeStyle = mix('rgba(20,16,12,.30)', 'rgba(6,10,20,.35)', sil); ctx.lineWidth = 5;
        for (let i = 0; i < 14; i++) {
          const y = 660 + i * 30 + i * i * 0.5;
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(BASE_W, y + Math.sin(i) * 14); ctx.stroke();
        }
        ctx.restore();
      }
      if (on(2)) {
        /* 中景：谷仓与农舍 */
        ctx.save(); ctx.translate(px * 56, py * 12);
        ctx.fillStyle = L('#101A2C');
        ctx.fillRect(360, 520, 190, 130);
        ctx.beginPath(); ctx.moveTo(340, 522); ctx.lineTo(455, 440); ctx.lineTo(570, 522); ctx.closePath(); ctx.fill();
        ctx.fillRect(530, 470, 46, 180);
        ctx.beginPath(); ctx.moveTo(524, 472); ctx.quadraticCurveTo(553, 420, 582, 472); ctx.closePath(); ctx.fill();
        for (const [x, w, h] of [[720, 120, 66], [870, 96, 54], [1000, 130, 72], [1180, 90, 50]]) {
          ctx.fillRect(x, 640 - h, w, h);
          ctx.beginPath(); ctx.moveTo(x - 12, 640 - h); ctx.lineTo(x + w / 2, 640 - h - 46); ctx.lineTo(x + w + 12, 640 - h); ctx.closePath(); ctx.fill();
        }
        ctx.fillRect(250, 648, 620, 5); ctx.fillRect(250, 664, 620, 5);
        for (let x = 260; x <= 870; x += 52) ctx.fillRect(x, 636, 7, 40);
        ctx.restore();
      }
      if (on(3)) {
        /* 主体：坦克 */
        ctx.save(); ctx.translate(px * 82, py * 18);
        const tc = L('#0D1526');
        ctx.fillStyle = mix('rgba(240,200,140,.22)', 'rgba(255,140,90,.2)', sil);
        for (let i = 0; i < 4; i++) { ctx.beginPath(); ctx.ellipse(1380 + i * 78, 830 + i * 6, 40 + i * 14, 16 + i * 4, 0, 0, Math.PI * 2); ctx.fill(); }
        tank(ctx, 1280, 760, 420, tc, mix('#FF6A1A', '#FF8A45', sil));
        ctx.restore();
      }
      if (on(4)) {
        /* 前景：麦穗 */
        ctx.save(); ctx.translate(px * 120, py * 22);
        ctx.strokeStyle = L('#080E1C'); ctx.lineWidth = 5; ctx.lineCap = 'round';
        const r = rng(9);
        for (let i = 0; i < 26; i++) {
          const x = i * 78 + r() * 30, h = 70 + r() * 90;
          ctx.beginPath(); ctx.moveTo(x, 1080); ctx.quadraticCurveTo(x + 12, 1080 - h * 0.6, x + 26, 1080 - h); ctx.stroke();
          ctx.fillStyle = L('#080E1C');
          ctx.beginPath(); ctx.ellipse(x + 28, 1080 - h - 6, 6, 16, 0.4, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
      }
    },
  },
];

/* ==========================================================================
   绘制入口
   ========================================================================== */
/* layer：0 = 全景；1 天幕 / 2 中景 / 3 主体 / 4 前景（v3.62 拆层底片） */
export function drawWallpaper(ctx, W, H, themeIdx, px, py, sil, layer) {
  const th = THEMES[((themeIdx % THEMES.length) + THEMES.length) % THEMES.length];
  const u = W / BASE_W;
  const only = layer | 0;
  ctx.save();
  ctx.setTransform(u, 0, 0, u, 0, 0);
  ctx.clearRect(0, 0, BASE_W, BASE_H);
  if (only > 0) {
    /* 拆层模式：纸面底 + 极淡网格，只画选中的那一层 */
    ctx.fillStyle = '#EDF3FB';
    ctx.fillRect(0, 0, BASE_W, BASE_H);
    ctx.strokeStyle = 'rgba(11,27,63,.06)';
    ctx.lineWidth = 1.5;
    for (let x = 0; x <= BASE_W; x += 80) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, BASE_H); ctx.stroke(); }
    for (let y = 0; y <= BASE_H; y += 80) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(BASE_W, y); ctx.stroke(); }
  }
  th.draw(ctx, px || 0, py || 0, Math.max(0, Math.min(1, sil || 0)), only);
  if (only === 0) {
    /* 画面四角暗角（剪影模式更重一点） */
    const vg = ctx.createRadialGradient(BASE_W / 2, BASE_H * 0.48, BASE_H * 0.35, BASE_W / 2, BASE_H * 0.5, BASE_H * 1.05);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, `rgba(4,8,20,${0.34 + sil * 0.2})`);
    ctx.fillStyle = vg; ctx.fillRect(0, 0, BASE_W, BASE_H);
  }
  ctx.restore();
}

export function wallpaperLayers() {
  return ['全景', '天幕', '中景', '主体', '前景'];
}

export function wallpaperThemes() { return THEMES.map((t) => ({ key: t.key, name: t.name, en: t.en })); }

/* 舞台：canvas 自适应尺寸 + 视差缓动 + 重绘节流 */
export function mountWallpaper(canvas) {
  const ctx = canvas.getContext('2d');
  const st = { theme: 0, sil: 0, layer: 0, tx: 0, ty: 0, x: 0, y: 0, w: 0, h: 0, raf: 0, alive: true, active: true };

  const fit = () => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.6);
    const w = Math.max(320, Math.round(r.width * dpr));
    const h = Math.round(w * BASE_H / BASE_W);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    st.w = w; st.h = h;
    redraw();
  };
  const redraw = () => {
    if (!st.w) return;
    drawWallpaper(ctx, st.w, st.h, st.theme, st.x, st.y, st.sil, st.layer);
  };
  let lastT = 0;
  const tick = (now) => {
    if (!st.alive || !st.active) { st.raf = 0; return; }
    st.raf = requestAnimationFrame(tick);
    const t = now || performance.now();
    const dt = Math.min(0.4, lastT ? (t - lastT) / 1000 : 0.016);
    lastT = t;
    const dx = st.tx - st.x, dy = st.ty - st.y;
    if (Math.abs(dx) < 0.002 && Math.abs(dy) < 0.002) { if (st.x !== st.tx || st.y !== st.ty) { st.x = st.tx; st.y = st.ty; redraw(); } return; }
    const k = 1 - Math.exp(-dt * 8);   // 按时间缓动：低帧率也跟手
    st.x += dx * k; st.y += dy * k;
    redraw();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(canvas);
  fit();
  st.raf = requestAnimationFrame(tick);

  return {
    setTheme(i) { st.theme = ((i % THEMES.length) + THEMES.length) % THEMES.length; redraw(); },
    setSil(v) { st.sil = Math.max(0, Math.min(1, Number(v) || 0)); redraw(); },
    setLayer(n) { st.layer = Math.max(0, Math.min(4, n | 0)); redraw(); },
    setParallax(nx, ny) { st.tx = Math.max(-1, Math.min(1, nx)); st.ty = Math.max(-1, Math.min(1, ny)); },
    resetParallax() { st.tx = 0; st.ty = 0; },
    setActive(v) { st.active = !!v; if (st.active && !st.raf) { lastT = 0; st.raf = requestAnimationFrame(tick); } },
    redraw,
    state: st,
    destroy() { st.alive = false; cancelAnimationFrame(st.raf); ro.disconnect(); },
  };
}

/* 保存 2560×1440 PNG（不带视差偏移） */
export function saveWallpaper(themeIdx, sil) {
  const W = 2560, H = 1440;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  drawWallpaper(ctx, W, H, themeIdx, 0, 0, sil);
  const th = THEMES[((themeIdx % THEMES.length) + THEMES.length) % THEMES.length];
  const name = `skyduel-wallpaper-${String(themeIdx + 1).padStart(2, '0')}-${th.key}${sil > 0.5 ? '-silhouette' : ''}.png`;
  return new Promise((resolve) => {
    const save = (url, revoke) => {
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(url), 5000);
      resolve(name);
    };
    if (c.toBlob) c.toBlob((blob) => { if (blob) save(URL.createObjectURL(blob), true); else save(c.toDataURL('image/png'), false); }, 'image/png');
    else save(c.toDataURL('image/png'), false);
  });
}
