/* ==========================================================================
   落地页 06 海报 · 程序化海报生成（v3.61 新增）
   - 6 张 1200×1680 竖版海报，纯 Canvas 2D 绘制（无外部图片）
   - 页面用 dataURL 预览；下载时重新以原始分辨率导出 PNG
   ========================================================================== */

const PW = 1200, PH = 1680;
const NAVY = '#0B1B3F', INK = '#101417', ORANGE = '#FF6A1A', CREAM = '#F1EDE2', PAPER = '#F6F9FE', BLUE = '#2E84E6';
const F_BLOCK = '"Arial Black","Arial Rounded MT Bold","Microsoft YaHei","PingFang SC",sans-serif';
const F_DISP = '"Bahnschrift","DIN Alternate","Microsoft YaHei","PingFang SC",sans-serif';
const F_MONO = '"Consolas","Cascadia Mono","Courier New",monospace';

/* ---------------- 剪影路径 ---------------- */
function jetPath() {
  return new Path2D('M32 9 C34 16 35 21 36 26 L53 39 L53 44 L36 37 L36 46 L43 51 L43 55 L32 51.5 L21 55 L21 51 L28 46 L28 37 L11 44 L11 39 L28 26 C29 21 30 16 32 9 Z');
}
function paintJet(ctx, cx, cy, size, rot, color) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot || 0);
  const s = size / 64;
  ctx.scale(s, s);
  ctx.translate(-32, -32);
  ctx.fillStyle = color;
  ctx.fill(jetPath());
  ctx.restore();
}
function paintHeli(ctx, cx, cy, size, color, accent) {
  /* 140×78 侧视 MH-6：机身 / 尾梁 / 主旋翼 / 尾桨 / 滑橇 */
  ctx.save();
  ctx.translate(cx, cy);
  const s = size / 140;
  ctx.scale(s, s);
  ctx.translate(-70, -39);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(40, 43); ctx.bezierCurveTo(40, 32, 48, 27, 60, 27);
  ctx.lineTo(92, 27); ctx.bezierCurveTo(104, 27, 108, 32, 108, 38);
  ctx.lineTo(108, 46); ctx.lineTo(104, 47); ctx.lineTo(104, 53);
  ctx.lineTo(44, 53); ctx.bezierCurveTo(40, 50, 40, 47, 40, 43);
  ctx.closePath(); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(108, 34); ctx.lineTo(136, 31); ctx.lineTo(136, 39); ctx.lineTo(108, 41);
  ctx.closePath(); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(126, 31); ctx.lineTo(138, 21); ctx.lineTo(134, 30); ctx.closePath(); ctx.fill();
  /* 主旋翼 */
  ctx.strokeStyle = color; ctx.lineCap = 'round';
  ctx.lineWidth = 3.2;
  ctx.beginPath(); ctx.moveTo(20, 13); ctx.lineTo(118, 13); ctx.stroke();
  ctx.lineWidth = 2.4;
  ctx.beginPath(); ctx.moveTo(68, 13); ctx.lineTo(68, 27); ctx.stroke();
  /* 滑橇 */
  ctx.lineWidth = 3.4;
  ctx.beginPath(); ctx.moveTo(60, 53); ctx.lineTo(60, 62); ctx.moveTo(96, 53); ctx.lineTo(96, 62); ctx.moveTo(50, 62); ctx.lineTo(104, 62); ctx.stroke();
  if (accent) {
    ctx.fillStyle = accent;
    ctx.beginPath(); ctx.arc(64, 36, 4.2, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}
function paintTank(ctx, cx, cy, size, color, accent) {
  /* 130×72 侧视主战坦克 */
  ctx.save();
  ctx.translate(cx, cy);
  const s = size / 130;
  ctx.scale(s, s);
  ctx.translate(-65, -36);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(8, 44, 110, 20, 10); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(18, 44); ctx.lineTo(28, 28); ctx.lineTo(92, 28); ctx.lineTo(102, 44);
  ctx.closePath(); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(44, 28); ctx.lineTo(52, 16); ctx.lineTo(86, 16); ctx.lineTo(94, 28);
  ctx.closePath(); ctx.fill();
  ctx.fillRect(94, 17.5, 32, 4.5);
  ctx.fillRect(110, 14.5, 3, 10);
  /* 负重轮镂空 */
  ctx.globalCompositeOperation = 'destination-out';
  for (const x of [24, 46, 68, 90, 108]) { ctx.beginPath(); ctx.arc(x, 54, 5, 0, Math.PI * 2); ctx.fill(); }
  ctx.globalCompositeOperation = 'source-over';
  if (accent) { ctx.fillStyle = accent; ctx.fillRect(56, 19, 10, 6); }
  ctx.restore();
}
function paintAA(ctx, cx, cy, size, color) {
  ctx.save();
  ctx.translate(cx, cy);
  const s = size / 130;
  ctx.scale(s, s);
  ctx.translate(-65, -36);
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.moveTo(6, 52); ctx.lineTo(14, 38); ctx.lineTo(96, 38); ctx.lineTo(112, 46); ctx.lineTo(112, 52); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(40, 38); ctx.lineTo(46, 24); ctx.lineTo(90, 24); ctx.lineTo(96, 38); ctx.closePath(); ctx.fill();
  ctx.save(); ctx.translate(64, 26); ctx.rotate(-0.55);
  ctx.fillRect(0, -2, 46, 3.4); ctx.fillRect(0, 2, 46, 3.4);
  ctx.restore();
  ctx.globalCompositeOperation = 'destination-out';
  for (const x of [22, 46, 70, 94]) { ctx.beginPath(); ctx.arc(x, 54, 6, 0, Math.PI * 2); ctx.fill(); }
  ctx.globalCompositeOperation = 'source-over';
  ctx.restore();
}

/* ---------------- 排版小工具 ---------------- */
function text(ctx, str, x, y, font, color, opt) {
  const o = opt || {};
  ctx.save();
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textAlign = o.align || 'left';
  ctx.textBaseline = o.base || 'alphabetic';
  if (o.ls) { try { ctx.letterSpacing = o.ls; } catch (e) {} }
  ctx.fillText(str, x, y);
  ctx.restore();
}
function vText(ctx, str, x, y, font, color, gap) {
  ctx.save();
  ctx.font = font; ctx.fillStyle = color; ctx.textAlign = 'center';
  for (let i = 0; i < str.length; i++) ctx.fillText(str[i], x, y + i * gap);
  ctx.restore();
}
function grid(ctx, color, step, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha === undefined ? 0.08 : alpha;
  ctx.strokeStyle = color; ctx.lineWidth = 1.5;
  for (let x = 0; x <= PW; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, PH); ctx.stroke(); }
  for (let y = 0; y <= PH; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(PW, y); ctx.stroke(); }
  ctx.restore();
}
function frame(ctx, dark, no, tag) {
  const c = dark ? 'rgba(255,255,255,.55)' : 'rgba(11,27,63,.5)';
  text(ctx, 'SKY DUEL — POSTER SERIES', 72, 78, `600 21px ${F_MONO}`, c, { ls: '4px' });
  text(ctx, no + ' / 06', PW - 72, 78, `600 21px ${F_MONO}`, c, { align: 'right', ls: '3px' });
  ctx.save(); ctx.strokeStyle = dark ? 'rgba(255,255,255,.28)' : 'rgba(11,27,63,.28)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(72, 104); ctx.lineTo(PW - 72, 104); ctx.stroke(); ctx.restore();
  ctx.save(); ctx.strokeStyle = dark ? 'rgba(255,255,255,.28)' : 'rgba(11,27,63,.28)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(72, PH - 104); ctx.lineTo(PW - 72, PH - 104); ctx.stroke(); ctx.restore();
  text(ctx, 'game.4365754.xyz', 72, PH - 66, `600 21px ${F_MONO}`, c, { ls: '3px' });
  text(ctx, tag || 'FREE · NO INSTALL', PW - 72, PH - 66, `600 21px ${F_MONO}`, c, { align: 'right', ls: '3px' });
}
function cornerMarks(ctx, color) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = 3;
  const m = 42, L = 26;
  for (const [x, y, sx, sy] of [[m, m, 1, 1], [PW - m, m, -1, 1], [m, PH - m, 1, -1], [PW - m, PH - m, -1, -1]]) {
    ctx.beginPath(); ctx.moveTo(x + L * sx, y); ctx.lineTo(x, y); ctx.lineTo(x, y + L * sy); ctx.stroke();
  }
  ctx.restore();
}

/* ==========================================================================
   6 张海报
   ========================================================================== */
const POSTERS = [
  {
    key: 'hero', title: '苍穹对决', sub: '五种载具 · 一套物理 · 打开浏览器即战', en: 'SKY DUEL', tag: 'NO INSTALL · 3D',
    draw(ctx) {
      ctx.fillStyle = CREAM; ctx.fillRect(0, 0, PW, PH);
      grid(ctx, NAVY, 60, 0.05);
      /* 橙色日轮 + 同心测距环 */
      ctx.save();
      ctx.fillStyle = ORANGE; ctx.beginPath(); ctx.arc(860, 560, 330, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(11,27,63,.35)'; ctx.lineWidth = 2.5;
      for (const r of [410, 500, 600]) { ctx.beginPath(); ctx.arc(860, 560, r, 0, Math.PI * 2); ctx.stroke(); }
      ctx.restore();
      /* 飞机：大号俯视剪影 + 尾迹 */
      ctx.save(); ctx.strokeStyle = 'rgba(11,27,63,.45)'; ctx.lineWidth = 3; ctx.setLineDash([14, 12]);
      for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.moveTo(40, 900 + i * 34); ctx.lineTo(420, 520 + i * 34); ctx.stroke(); }
      ctx.restore();
      paintJet(ctx, 700, 640, 780, -0.62, NAVY);
      /* 大标题 */
      text(ctx, '苍穹对决', 68, 1320, `900 208px ${F_BLOCK}`, NAVY, { ls: '-6px' });
      ctx.fillStyle = ORANGE; ctx.fillRect(72, 1360, 240, 12);
      text(ctx, 'SKY DUEL', 72, 1432, `600 58px ${F_DISP}`, NAVY, { ls: '16px' });
      text(ctx, '五种载具 · 一套弹道 · 五张战场', 72, 1506, `600 34px ${F_DISP}`, '#3C4654', { ls: '2px' });
      vText(ctx, 'AERIAL COMBAT', PW - 96, 240, `600 22px ${F_MONO}`, 'rgba(11,27,63,.5)', 30);
      frame(ctx, false, '01', 'FREE · NO INSTALL');
      cornerMarks(ctx, NAVY);
    },
  },
  {
    key: 'dogfight', title: 'DOGFIGHT', sub: '机炮狗斗 · 880 m/s · 五局三胜', en: '机炮狗斗', tag: 'AIR vs AIR',
    draw(ctx) {
      ctx.fillStyle = NAVY; ctx.fillRect(0, 0, PW, PH);
      grid(ctx, '#FFFFFF', 80, 0.05);
      /* 准星 */
      ctx.save(); ctx.strokeStyle = ORANGE; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(600, 650, 400, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 3; ctx.setLineDash([22, 18]);
      ctx.beginPath(); ctx.arc(600, 650, 300, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(600, 150); ctx.lineTo(600, 340); ctx.moveTo(600, 960); ctx.lineTo(600, 1150);
      ctx.moveTo(100, 650); ctx.lineTo(300, 650); ctx.moveTo(900, 650); ctx.lineTo(1100, 650); ctx.stroke();
      ctx.restore();
      /* 速度线 */
      ctx.save(); ctx.strokeStyle = 'rgba(255,106,26,.6)'; ctx.lineWidth = 4;
      for (let i = 0; i < 7; i++) { ctx.beginPath(); ctx.moveTo(80 + i * 46, 1080 - i * 14); ctx.lineTo(330 + i * 46, 860 - i * 14); ctx.stroke(); }
      ctx.restore();
      paintJet(ctx, 600, 650, 860, -0.42, CREAM);
      paintJet(ctx, 870, 360, 300, -0.42, ORANGE);
      text(ctx, 'DOGFIGHT', 68, 1280, `900 172px ${F_BLOCK}`, CREAM, { ls: '-5px' });
      ctx.fillStyle = ORANGE; ctx.fillRect(72, 1318, 180, 10);
      text(ctx, '机炮狗斗 · 880 m/s', 72, 1392, `600 44px ${F_DISP}`, ORANGE, { ls: '4px' });
      text(ctx, '机头限速追随视角 · 座舱 3× / 发动机 2.5× / 机翼 2×', 72, 1460, `500 28px ${F_DISP}`, 'rgba(255,255,255,.7)', { ls: '1px' });
      frame(ctx, true, '02', 'AIR vs AIR');
      cornerMarks(ctx, 'rgba(255,255,255,.5)');
    },
  },
  {
    key: 'heli', title: '低空压制', sub: 'MH-6 · 航空炸弹 / 双管霰弹', en: 'LOW PASS', tag: 'MH-6 · LOW ALTITUDE',
    draw(ctx) {
      ctx.fillStyle = PAPER; ctx.fillRect(0, 0, PW, PH);
      /* 底部深蓝斜切块 */
      ctx.save(); ctx.fillStyle = NAVY; ctx.beginPath(); ctx.moveTo(0, 1120); ctx.lineTo(PW, 980); ctx.lineTo(PW, PH); ctx.lineTo(0, PH); ctx.closePath(); ctx.fill(); ctx.restore();
      grid(ctx, NAVY, 60, 0.05);
      ctx.save(); ctx.fillStyle = ORANGE; ctx.beginPath(); ctx.arc(900, 380, 210, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      /* 高度刻度 */
      ctx.save(); ctx.strokeStyle = 'rgba(11,27,63,.28)'; ctx.lineWidth = 2;
      for (let i = 0; i < 9; i++) { const y = 220 + i * 80; ctx.beginPath(); ctx.moveTo(72, y); ctx.lineTo(i % 2 ? 110 : 138, y); ctx.stroke(); }
      ctx.restore();
      /* 投弹弧线 */
      ctx.save(); ctx.strokeStyle = ORANGE; ctx.lineWidth = 4; ctx.setLineDash([10, 12]);
      ctx.beginPath(); ctx.moveTo(720, 520); ctx.quadraticCurveTo(980, 620, 1010, 940); ctx.stroke(); ctx.restore();
      ctx.save(); ctx.fillStyle = NAVY; ctx.beginPath(); ctx.ellipse(1010, 950, 46, 16, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      paintHeli(ctx, 520, 560, 860, NAVY, ORANGE);
      text(ctx, '低空压制', 68, 1330, `900 188px ${F_BLOCK}`, CREAM, { ls: '-6px' });
      ctx.fillStyle = ORANGE; ctx.fillRect(72, 1368, 200, 10);
      text(ctx, 'MH-6 · 航空炸弹 / 双管霰弹', 72, 1444, `600 42px ${F_DISP}`, ORANGE, { ls: '3px' });
      text(ctx, 'W/S/A/D/Q/E 悬停机动 · 右键机头枪镜', 72, 1512, `500 28px ${F_DISP}`, 'rgba(255,255,255,.72)');
      frame(ctx, false, '03', 'MH-6 · LOW ALTITUDE');
      cornerMarks(ctx, NAVY);
    },
  },
  {
    key: 'tank', title: '钢铁对撞', sub: '主战坦克 · 穿甲 / 燃烧', en: 'STEEL', tag: 'MBT · AP / HEAT',
    draw(ctx) {
      ctx.fillStyle = NAVY; ctx.fillRect(0, 0, PW, PH);
      ctx.fillStyle = ORANGE; ctx.fillRect(0, 1040, PW, 150);
      grid(ctx, '#FFFFFF', 80, 0.05);
      /* 测距刻度 */
      ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.moveTo(72, 880); ctx.lineTo(PW - 72, 880); ctx.stroke();
      for (let i = 0; i <= 20; i++) { const x = 72 + (PW - 144) * i / 20; ctx.beginPath(); ctx.moveTo(x, 880); ctx.lineTo(x, 880 - (i % 5 === 0 ? 34 : 16)); ctx.stroke(); }
      ctx.restore();
      paintTank(ctx, 590, 620, 1020, CREAM, ORANGE);
      text(ctx, 'STEEL', 68, 300, `900 190px ${F_BLOCK}`, CREAM, { ls: '-6px' });
      text(ctx, '钢铁对撞', 72, 420, `900 96px ${F_BLOCK}`, ORANGE, { ls: '4px' });
      text(ctx, '主战坦克', 72, 1150, `900 150px ${F_BLOCK}`, NAVY, { ls: '-4px' });
      text(ctx, '穿甲 3.6s · 燃烧 5.2s · 车体 100 点', 72, 1320, `600 44px ${F_DISP}`, CREAM, { ls: '3px' });
      text(ctx, '炮塔正面 ±60° 未击穿 · 着角过大跳弹 · 弹药箱殉爆', 72, 1396, `500 28px ${F_DISP}`, 'rgba(255,255,255,.68)');
      frame(ctx, true, '04', 'MBT · AP / HEAT');
      cornerMarks(ctx, 'rgba(255,255,255,.5)');
    },
  },
  {
    key: 'maps', title: '五张战场', sub: '海岛 / 都市 / 基地 / 钻井平台 / 乡村', en: 'FIVE MAPS', tag: 'TERRAIN IS COVER',
    draw(ctx) {
      ctx.fillStyle = '#DCEBFF'; ctx.fillRect(0, 0, PW, PH);
      /* 等高线 */
      ctx.save(); ctx.strokeStyle = 'rgba(11,27,63,.16)'; ctx.lineWidth = 2.5;
      for (let k = 0; k < 7; k++) {
        ctx.beginPath();
        for (let i = 0; i <= 60; i++) {
          const t = i / 60, x = 60 + t * (PW - 120);
          const y = 560 + Math.sin(t * 5.2 + k * 0.7) * (60 + k * 16) + Math.cos(t * 11 + k) * 18;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();
      /* 五个圆形图章 */
      const items = [
        { x: 230, y: 360, n: '01', name: '海岛', draw: (x, y) => paintJet(ctx, x, y, 190, -0.5, NAVY) },
        { x: 600, y: 300, n: '02', name: '都市', draw: (x, y) => { ctx.save(); ctx.fillStyle = NAVY; const hs = [70, 120, 90, 150, 64]; hs.forEach((h, i) => ctx.fillRect(x - 85 + i * 36, y + 40 - h, 26, h)); ctx.restore(); } },
        { x: 960, y: 380, n: '03', name: '基地', draw: (x, y) => paintAA(ctx, x, y + 6, 170, NAVY) },
        { x: 380, y: 740, n: '04', name: '平台', draw: (x, y) => { ctx.save(); ctx.strokeStyle = NAVY; ctx.lineWidth = 8; ctx.beginPath(); ctx.moveTo(x - 70, y + 40); ctx.lineTo(x - 20, y - 30); ctx.lineTo(x + 20, y + 40); ctx.moveTo(x + 70, y + 40); ctx.lineTo(x + 20, y - 30); ctx.stroke(); ctx.fillStyle = ORANGE; ctx.fillRect(x - 26, y - 44, 52, 26); ctx.restore(); } },
        { x: 800, y: 720, n: '05', name: '乡村', draw: (x, y) => { ctx.save(); ctx.fillStyle = NAVY; ctx.fillRect(x - 80, y + 10, 160, 34); ctx.beginPath(); ctx.moveTo(x - 90, y + 10); ctx.lineTo(x, y - 56); ctx.lineTo(x + 90, y + 10); ctx.closePath(); ctx.fill(); ctx.fillStyle = ORANGE; ctx.fillRect(x - 16, y - 2, 32, 46); ctx.restore(); } },
      ];
      for (const it of items) {
        ctx.save();
        ctx.fillStyle = 'rgba(255,255,255,.72)'; ctx.strokeStyle = NAVY; ctx.lineWidth = 4;
        ctx.beginPath(); ctx.arc(it.x, it.y, 150, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.restore();
        it.draw(it.x, it.y);
        text(ctx, it.n, it.x - 150, it.y - 150, `900 44px ${F_BLOCK}`, ORANGE);
        text(ctx, it.name, it.x, it.y + 186, `900 38px ${F_BLOCK}`, NAVY, { align: 'center', ls: '4px' });
      }
      text(ctx, '五张战场', 68, 1250, `900 190px ${F_BLOCK}`, NAVY, { ls: '-6px' });
      ctx.fillStyle = ORANGE; ctx.fillRect(72, 1288, 220, 10);
      text(ctx, 'FIVE MAPS · TERRAIN IS COVER', 72, 1362, `600 40px ${F_DISP}`, NAVY, { ls: '8px' });
      text(ctx, '建筑是实心碰撞体，山挡弹道，木屋塌成瓦砾', 72, 1432, `500 30px ${F_DISP}`, '#3C4654', { ls: '2px' });
      frame(ctx, false, '05', 'TERRAIN IS COVER');
      cornerMarks(ctx, NAVY);
    },
  },
  {
    key: 'host', title: '房主小世界', sub: '星型拓扑 · 本地先判 · 房主终裁', en: 'HOST WORLD', tag: 'WEBRTC · NO SERVER',
    draw(ctx) {
      ctx.fillStyle = CREAM; ctx.fillRect(0, 0, PW, PH);
      grid(ctx, NAVY, 60, 0.05);
      /* 星型拓扑 */
      const cx = 600, cy = 610;
      const nodes = [[230, 330], [980, 330], [170, 720], [1030, 720], [600, 1010]];
      ctx.save();
      ctx.strokeStyle = NAVY; ctx.lineWidth = 4;
      for (const [x, y] of nodes) {
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke();
        ctx.fillStyle = 'rgba(11,27,63,.08)';
        for (let k = 1; k < 5; k++) { ctx.beginPath(); ctx.arc(cx + (x - cx) * k / 5, cy + (y - cy) * k / 5, 7, 0, Math.PI * 2); ctx.fill(); }
      }
      ctx.restore();
      ctx.save(); ctx.fillStyle = ORANGE; ctx.beginPath(); ctx.arc(cx, cy, 112, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      text(ctx, 'HOST', cx, cy + 14, `900 46px ${F_BLOCK}`, CREAM, { align: 'center', ls: '3px' });
      for (const [x, y] of nodes) {
        ctx.save(); ctx.fillStyle = NAVY; ctx.beginPath(); ctx.arc(x, y, 48, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = ORANGE; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(x, y, 62, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
      }
      paintJet(ctx, 600, 1010, 84, 0, CREAM);
      text(ctx, '房主小世界', 68, 1290, `900 190px ${F_BLOCK}`, NAVY, { ls: '-6px' });
      ctx.fillStyle = ORANGE; ctx.fillRect(72, 1328, 220, 10);
      text(ctx, 'HOST WORLD · WEBRTC', 72, 1402, `600 42px ${F_DISP}`, NAVY, { ls: '10px' });
      text(ctx, '本地先判 · 房主终裁 · 40m 容差 · 20Hz 快照', 72, 1470, `500 30px ${F_DISP}`, '#3C4654', { ls: '2px' });
      frame(ctx, false, '06', 'WEBRTC · NO SERVER');
      cornerMarks(ctx, NAVY);
    },
  },
];

const cache = new Map();

export function posterCount() { return POSTERS.length; }
export function posterMeta(i) { const p = POSTERS[i % POSTERS.length]; return { key: p.key, title: p.title, sub: p.sub, en: p.en }; }

export function renderPosterCanvas(i) {
  const def = POSTERS[i % POSTERS.length];
  const c = document.createElement('canvas');
  c.width = PW; c.height = PH;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  def.draw(ctx);
  return c;
}

/* 页面预览用（JPEG 体积小，缓存） */
export function posterPreviewURL(i) {
  const k = i % POSTERS.length;
  if (!cache.has(k)) {
    try { cache.set(k, renderPosterCanvas(k).toDataURL('image/jpeg', 0.9)); }
    catch (e) { cache.set(k, ''); }
  }
  return cache.get(k);
}

/* 下载 PNG（原始 1200×1680） */
export function downloadPoster(i) {
  const k = i % POSTERS.length;
  const def = POSTERS[k];
  const c = renderPosterCanvas(k);
  const name = 'skyduel-poster-' + String(k + 1).padStart(2, '0') + '-' + def.key + '.png';
  return new Promise((resolve) => {
    const save = (url, revoke) => {
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(url), 4000);
      resolve(name);
    };
    if (c.toBlob) c.toBlob((blob) => { if (blob) save(URL.createObjectURL(blob), true); else save(c.toDataURL('image/png'), false); }, 'image/png');
    else save(c.toDataURL('image/png'), false);
  });
}

/* ==========================================================================
   v3.62 印刷拆版（灵感来自 YHMX 的套色印版工具）
   把任意一张海报按像素拆成 青 C / 品红 M / 黄 Y / 墨 K 四块印版：
   - 低分辨率采样 → RGB→CMYK → 4px 网点（halftone）逐格画圆点；
   - “四版叠印”按真实印刷顺序叠放（轻微套印偏移），可对照原图；
   - 每块印版都能单独导出 PNG。
   ========================================================================== */
const PLATE_DEFS = [
  { key: 'c', name: '青版', en: 'CYAN', ink: '#1B8FD8' },
  { key: 'm', name: '品红版', en: 'MAGENTA', ink: '#D83A78' },
  { key: 'y', name: '黄版', en: 'YELLOW', ink: '#F0BC2A' },
  { key: 'k', name: '墨版', en: 'KEY', ink: '#17233F' },
  { key: 'all', name: '四版叠印', en: 'OVERPRINT', ink: '' },
];
const PLATE_PAPER = '#F4F1E8';
const PLATE_W = 480, PLATE_H = 672, PLATE_CELL = 4;
const plateCache = new Map();

export function plateDefs() { return PLATE_DEFS.map((p) => ({ key: p.key, name: p.name, en: p.en, ink: p.ink })); }
export function platePaper() { return PLATE_PAPER; }

export function buildPosterPlates(i) {
  const k = ((i % POSTERS.length) + POSTERS.length) % POSTERS.length;
  if (plateCache.has(k)) return plateCache.get(k);
  const src = renderPosterCanvas(k);
  const small = document.createElement('canvas');
  small.width = PLATE_W; small.height = PLATE_H;
  const sctx = small.getContext('2d');
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(src, 0, 0, PLATE_W, PLATE_H);
  const data = sctx.getImageData(0, 0, PLATE_W, PLATE_H).data;

  const cols = Math.ceil(PLATE_W / PLATE_CELL), rows = Math.ceil(PLATE_H / PLATE_CELL);
  const dens = { c: new Float32Array(cols * rows), m: new Float32Array(cols * rows), y: new Float32Array(cols * rows), k: new Float32Array(cols * rows) };
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const px = Math.min(PLATE_W - 1, cx * PLATE_CELL + (PLATE_CELL >> 1));
      const py = Math.min(PLATE_H - 1, cy * PLATE_CELL + (PLATE_CELL >> 1));
      const o = (py * PLATE_W + px) * 4;
      const r = data[o] / 255, g = data[o + 1] / 255, b = data[o + 2] / 255;
      const kk = 1 - Math.max(r, g, b);
      const inv = 1 - kk || 1e-6;
      const idx = cy * cols + cx;
      dens.c[idx] = Math.max(0, Math.min(1, (1 - r - kk) / inv));
      dens.m[idx] = Math.max(0, Math.min(1, (1 - g - kk) / inv));
      dens.y[idx] = Math.max(0, Math.min(1, (1 - b - kk) / inv));
      dens.k[idx] = Math.max(0, Math.min(1, kk));
    }
  }

  const out = { w: PLATE_W, h: PLATE_H };
  for (const def of PLATE_DEFS) {
    if (def.key === 'all') continue;
    const cv = document.createElement('canvas');
    cv.width = PLATE_W; cv.height = PLATE_H;
    const g = cv.getContext('2d');
    g.fillStyle = PLATE_PAPER; g.fillRect(0, 0, PLATE_W, PLATE_H);
    g.fillStyle = def.ink;
    const arr = dens[def.key];
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const d = arr[cy * cols + cx];
        if (d < 0.035) continue;
        const rad = PLATE_CELL * 0.68 * Math.sqrt(Math.min(1, d));
        g.beginPath();
        g.arc(cx * PLATE_CELL + PLATE_CELL / 2, cy * PLATE_CELL + PLATE_CELL / 2, rad, 0, Math.PI * 2);
        g.fill();
      }
    }
    out[def.key] = cv;
  }
  /* 四版叠印：轻微套印偏移（青 -1.2/0.8、品红 1.0/-0.6、黄 0.6/1.1、墨 0/0） */
  const comp = document.createElement('canvas');
  comp.width = PLATE_W; comp.height = PLATE_H;
  const cg = comp.getContext('2d');
  cg.fillStyle = PLATE_PAPER; cg.fillRect(0, 0, PLATE_W, PLATE_H);
  cg.globalCompositeOperation = 'multiply';
  const offs = { c: [-1.2, 0.8], m: [1.0, -0.6], y: [0.6, 1.1], k: [0, 0] };
  for (const key of ['y', 'm', 'c', 'k']) cg.drawImage(out[key], offs[key][0], offs[key][1]);
  cg.globalCompositeOperation = 'source-over';
  out.all = comp;

  if (plateCache.size >= 2) plateCache.delete(plateCache.keys().next().value);
  plateCache.set(k, out);
  return out;
}

export function downloadPlate(i, plateKey) {
  const k = ((i % POSTERS.length) + POSTERS.length) % POSTERS.length;
  const def = POSTERS[k];
  const plates = buildPosterPlates(k);
  const cv = plates[plateKey] || plates.all;
  const name = 'skyduel-poster-' + String(k + 1).padStart(2, '0') + '-' + def.key + '-plate-' + (plateKey || 'all') + '.png';
  return new Promise((resolve) => {
    const save = (url, revoke) => {
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(url), 4000);
      resolve(name);
    };
    if (cv.toBlob) cv.toBlob((blob) => { if (blob) save(URL.createObjectURL(blob), true); else save(cv.toDataURL('image/png'), false); }, 'image/png');
    else save(cv.toDataURL('image/png'), false);
  });
}
