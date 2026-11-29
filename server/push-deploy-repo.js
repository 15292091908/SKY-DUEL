// server/push-deploy-repo.js —— 把「发布/」同步到私有部署仓库（Cloudflare Pages 的 Git 源）
//
// 用法（仓库根目录）：node server/push-deploy-repo.js
//
// 做什么：
//   1. 把 发布/ 的内容镜像到 .workbuddy/deploy-repo/（多删少补，保证和发布目录一致）
//   2. 在该目录里 git commit（有变化才提交）
//   3. push 到私有仓库 15292091908/SKY-DUEL-CLOUDFLARE 的 main
//
// 为什么单独一个仓库：
//   Cloudflare Pages 的 Git 集成会把**仓库根目录**当站点根目录发布。公开仓库里有
//   server/、docs/、README、部署说明.md，这些不该出现在线上站点里，所以另建一个
//   只含「发布」内容的私有仓库当部署源。
//
// 环境变量：
//   DEPLOY_REPO_URL  覆盖远端地址（默认 https://github.com/15292091908/SKY-DUEL-CLOUDFLARE.git）
//   GIT_PROXY        覆盖代理（默认 socks5h://127.0.0.1:10808；设 none 表示不用代理）

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, '发布');
const REPO = path.join(ROOT, '.workbuddy', 'deploy-repo');
const URL = process.env.DEPLOY_REPO_URL || 'https://github.com/15292091908/SKY-DUEL-CLOUDFLARE.git';
const PROXY = process.env.GIT_PROXY === undefined ? 'socks5h://127.0.0.1:10808' : process.env.GIT_PROXY;

function sh(cmd, opts) {
  const r = spawnSync(cmd, { cwd: opts && opts.cwd || ROOT, shell: true, encoding: 'utf8' });
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

if (!fs.existsSync(path.join(SRC, 'index.html'))) {
  console.error('[deploy-repo] 发布/index.html 不存在，先跑 node server/pack.js');
  process.exit(1);
}

/* ---------- 1. 镜像 发布/ → .workbuddy/deploy-repo/ ---------- */
let copied = 0, removed = 0;
function mirror(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const names = new Set(fs.readdirSync(src));
  for (const n of names) {
    const s = path.join(src, n), d = path.join(dst, n);
    if (fs.statSync(s).isDirectory()) mirror(s, d);
    else { fs.copyFileSync(s, d); copied++; }
  }
  for (const n of fs.readdirSync(dst)) {          // 源里没有的（且不是 .git）→ 删
    if (n === '.git') continue;
    if (names.has(n)) continue;
    fs.rmSync(path.join(dst, n), { recursive: true, force: true });
    removed++;
  }
}
mirror(SRC, REPO);
console.log('[deploy-repo] 同步完成：写入 ' + copied + ' 个文件，清除 ' + removed + ' 个残留');

/* ---------- 2. git 仓库准备 ---------- */
const git = (args, quiet) => sh('git ' + args + (quiet ? '' : ''));
const proxyArgs = PROXY && PROXY !== 'none'
  ? '-c http.proxy=' + PROXY + ' -c http.schannelCheckRevoke=false '
  : '';
const g = (args) => sh('git ' + (args.startsWith('push') ? proxyArgs : '') + args, { cwd: REPO });

if (!fs.existsSync(path.join(REPO, '.git'))) {
  console.log('[deploy-repo] 初始化仓库 → ' + URL);
  if (g('init -b main').code !== 0) { console.error('[deploy-repo] git init 失败'); process.exit(1); }
  g('remote add origin ' + URL);
  // 私有仓库第一次推送用 main
}
const remotes = g('remote -v').out;
if (!remotes.includes(URL)) {
  g('remote set-url origin ' + URL);
}

/* ---------- 3. 提交 ---------- */
const stamp = (() => {
  try {
    const cfg = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
    const m = cfg.match(/GAME_VERSION\s*=\s*'([^']+)'/);
    return m ? m[1] : '';
  } catch (e) { return ''; }
})();
g('add -A');
const status = g('status --porcelain').out;
if (!status) {
  console.log('[deploy-repo] 内容没有变化，跳过提交');
} else {
  const msg = (stamp ? stamp + ' · ' : '') + 'deploy snapshot ' + new Date().toISOString().slice(0, 16).replace('T', ' ');
  const c = g('commit -m "' + msg + '"');
  if (c.code !== 0) { console.error('[deploy-repo] 提交失败：\n' + c.out); process.exit(1); }
  console.log('[deploy-repo] 已提交：' + msg);
}

/* ---------- 4. 推送 ---------- */
console.log('[deploy-repo] 推送 → ' + URL);
const p = g('push -u origin main');
if (p.code !== 0) {
  console.error('[deploy-repo] 推送失败：\n' + p.out.split('\n').slice(-8).join('\n'));
  console.error('  网络问题可试 GIT_PROXY=socks5h://127.0.0.1:10808 node server/push-deploy-repo.js');
  process.exit(p.code || 1);
}
console.log('[deploy-repo] 完成。Cloudflare Pages 会在 1 分钟左右自动构建发布。');
