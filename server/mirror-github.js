// server/mirror-github.js —— 把当前代码镜像到 github/ 仓库目录
//
// 用法（仓库根目录）：node server/mirror-github.js
//
// 做的事：
//   1. 覆盖复制 网页（index.html / play / js / vendor / articles / server / docs / 部署说明.md）
//   2. 删除 github/ 里源中已不存在的文件与文件夹（旧代码痕迹一并清除）
//   3. 保留 github/README.md 与 github/.gitignore（不覆盖）
// 注：v3.34 起安卓版下线，不再镜像 安卓版/。
//
// README 单独维护：github/README.md 是全项目唯一的说明文档（通信/联机架构优先）。
const fs = require('fs');
const path = require('path');

// 镜像前重算匹配服 manifest.json 的 sha256 并把 .sh 统一为 LF（一键部署/自动更新直接从 GitHub 拉这些文件）
const ROOT = path.join(__dirname, '..');
const DST = path.join(ROOT, 'github');

require('./match/gen-manifest.js');
fs.writeFileSync(path.join(DST, '.gitattributes'), '*.sh text eol=lf\n', 'utf8');
const SKIP_DIRS = new Set(['.gradle', 'build', '.idea', 'native-backup', 'node_modules']);
const SKIP_FILES = new Set(['local.properties', 'README.md']);
const TOP_FILES = ['index.html', 'favicon.svg', 'robots.txt', 'sitemap.xml', 'host-mini-world-arch.html', '部署说明.md', 'LICENSE'];
const TOP_DIRS = ['play', 'js', 'vendor', 'articles', 'server', 'docs'];

function mirror(src, dst, isRoot) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  const names = new Set(fs.readdirSync(src));
  for (const n of names) {
    const s = path.join(src, n), d = path.join(dst, n);
    if (fs.statSync(s).isDirectory()) {
      if (SKIP_DIRS.has(n)) continue;
      mirror(s, d, false);
    } else {
      // 根目录 README.md 由 github/README.md 单独维护不覆盖；子目录 README（如 server/match/README.md）正常镜像
      if (n === 'local.properties' || (isRoot && n === 'README.md')) continue;
      fs.copyFileSync(s, d);
    }
  }
  for (const n of fs.readdirSync(dst)) {
    if (names.has(n)) continue;
    const p = path.join(dst, n);
    if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true });
    else fs.unlinkSync(p);
  }
}

for (const f of TOP_FILES) {
  const s = path.join(ROOT, f);
  if (fs.existsSync(s)) fs.copyFileSync(s, path.join(DST, f));
}
/* 已从项目里移除、但镜像目录里可能还留着的顶层文件夹（v3.32.7 安卓版下线） */
const PURGE_DIRS = ['安卓版'];
for (const d of PURGE_DIRS) {
  const p2 = path.join(DST, d);
  if (fs.existsSync(p2)) { fs.rmSync(p2, { recursive: true, force: true }); console.log('  移除旧目录: ' + d); }
}

for (const d of TOP_DIRS) mirror(path.join(ROOT, d), path.join(DST, d), false);

console.log('github/ 已镜像到当前代码（README 与 .gitignore 保留不动）');
