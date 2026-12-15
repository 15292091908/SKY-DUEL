// 打包"要上线的静态站点"到 发布/ 目录
//   node server/pack.js
// 只复制静态资源：不含服务器代码（server/）、不含 .workbuddy/ 记忆 —— 这些都不该上传到 Cloudflare Pages。
// v3.34 起安卓版已下线（网页是唯一版本），打包不再生成 APK / version.json，也不再改写下载链接。
// 版本号只有一个来源：js/config.js 的 GAME_VERSION（页面右下 / 暂停面板显示的就是它）。
//
// 注意 1：Cloudflare Pages 拒收 wrangler.toml（保留文件名），所以 server/ 不进发布目录。
// 注意 2：不要用"先删光再复制"的重建方式 —— 本机删除会被安全删除机制（回收站助手）接管，
//         偶发超时会让打包中途失败、留下残缺目录（实测踩过）。这里改成覆盖式复制：
//         每次把清单内文件全部覆盖写入，再尽力清掉清单外的残留（清不掉只提示，不报错）。

const fs = require('fs');
const path = require('path');
const { scan: scanModes } = require('./scan-modes.js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '发布');
const FILES = ['index.html', 'favicon.svg', 'robots.txt', 'sitemap.xml', 'host-mini-world-arch.html', 'LICENSE'];
const DIRS = ['play', 'js', 'vendor', 'articles', 'img'];
const SKIP = new Set(['node_modules', '.git', '__pycache__']);

// 打包前重扫模式清单（新增/删除 js/modes/* 文件夹 → 这里自动更新 js/modes.json）
const _scan = scanModes({ write: true });
console.log('[pack] 模式清单：' + _scan.modes.map((m) => m.id + '(' + m.dir + ')').join(' / '));

function copyDir(src, dst, manifest) {          // 手写递归复制：不依赖 fs.cpSync / readdirSync 的递归选项
  let n = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (SKIP.has(name)) continue;
    const s = path.join(src, name), d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) n += copyDir(s, d, manifest);
    else { fs.copyFileSync(s, d); manifest.push(path.relative(OUT, d)); n++; }
  }
  return n;
}

function safeRm(p) { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch (e) { return false; } }

try {
  fs.mkdirSync(OUT, { recursive: true });
  const manifest = [];
  let n = 0;
  for (const f of FILES) {
    const src = path.join(ROOT, f);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(OUT, f)); manifest.push(f); n++; }
  }
  for (const d of DIRS) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src)) n += copyDir(src, path.join(OUT, d), manifest);
  }

  // 清理清单外的残留文件（上次打包后被删掉的源文件、临时文件等）；清不掉只提示
  const inManifest = new Set(manifest.map(p => p.toLowerCase()));
  const stale = [];
  for (const entry of fs.readdirSync(OUT, { recursive: true })) {
    const rel = path.relative(OUT, path.join(OUT, entry));
    if (fs.statSync(path.join(OUT, entry)).isFile() && !inManifest.has(rel.toLowerCase())) stale.push(rel);
  }
  const notRemoved = [];
  for (const s of stale) if (!safeRm(path.join(OUT, s))) notRemoved.push(s);

  // 清理空目录（源里删掉的文件夹会在发布目录留下空壳，如旧的 js/ingame、js/world/空战对决）
  function pruneEmpty(dir) {
    let empty = true;
    for (const n of fs.readdirSync(dir)) {
      const p = path.join(dir, n);
      if (fs.statSync(p).isDirectory()) { if (pruneEmpty(p)) fs.rmdirSync(p); else empty = false; }
      else empty = false;
    }
    return empty;
  }
  try { pruneEmpty(OUT); } catch (e) {}

  console.log('已更新发布目录：' + OUT);
  console.log('本次写入 ' + n + ' 个文件');
  console.log('版本见 js/config.js 的 GAME_VERSION（网页内右下角显示的即此值）');
  if (notRemoved.length) {
    console.log('⚠ 以下残留文件删除失败（可能被占用），请手动删除后再上传：');
    for (const s of notRemoved) console.log('  - ' + s);
  }
  console.log('');
  console.log('上传：把「发布」文件夹整体拖进 Cloudflare Pages（站点根目录 = index.html 所在目录）。');
  console.log('不要上传：server/（含保留名 wrangler.toml）、.workbuddy/');
} catch (e) {
  console.error('打包失败：' + (e && e.message));
  process.exitCode = 1;
}
