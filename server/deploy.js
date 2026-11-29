// server/deploy.js —— 一键发布到 Cloudflare Pages（Direct Upload 项目）
//
// 用法（仓库根目录）：
//   node server/deploy.js            打包 + 上传（= 以前手动拖「发布」文件夹）
//   node server/deploy.js --check    只体检：验证 token / 项目 / 网络，不打包不上传
//   node server/deploy.js --no-pack  跳过打包，直接上传现有「发布」目录
//
// Token 从哪来（按优先级）：
//   1) 环境变量 CLOUDFLARE_API_TOKEN
//   2) 用户目录的 ~/.cloudflare.env            ← 推荐（不进仓库、不进 git）
//   3) 项目内 .workbuddy/cloudflare.env        ← 备选（.workbuddy 不会被镜像/上传）
//   文件格式（一行一个）：
//     CLOUDFLARE_API_TOKEN=xxxxxxxx
//     CLOUDFLARE_ACCOUNT_ID=xxxxxxxx        # 可选：账号有多个时需要
//
// 代理：国内直连 api.cloudflare.com 一般可用；需要走代理时设 CF_PROXY，
//   例如  CF_PROXY=http://127.0.0.1:10808 node server/deploy.js
//
// 说明：本项目是“Direct Upload”类型的 Pages 项目（不是 Git 集成），
//   所以只能用 wrangler 直传；Git 集成需要新建项目并迁移域名，见「部署说明.md」。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '发布');
const PROJECT = process.env.CF_PAGES_PROJECT || 'sky-duel';
const BRANCH = process.env.CF_PAGES_BRANCH || 'main';

const argv = process.argv.slice(2);
const CHECK_ONLY = argv.includes('--check');
const NO_PACK = argv.includes('--no-pack');

/* ---------- 1. 读凭据 ---------- */
function loadEnvFile(p) {
  if (!fs.existsSync(p)) return false;
  const txt = fs.readFileSync(p, 'utf8');
  let hit = false;
  for (const line of txt.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf('=');
    if (i < 0) continue;
    const k = s.slice(0, i).trim();
    let v = s.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (!k) continue;
    if (!process.env[k]) process.env[k] = v;
    if (k === 'CLOUDFLARE_API_TOKEN') hit = true;
  }
  return hit;
}

const envFiles = [path.join(os.homedir(), '.cloudflare.env'), path.join(ROOT, '.workbuddy', 'cloudflare.env')];
let tokenSource = process.env.CLOUDFLARE_API_TOKEN ? '环境变量 CLOUDFLARE_API_TOKEN' : null;
if (!tokenSource) {
  for (const f of envFiles) {
    if (loadEnvFile(f)) { tokenSource = f; break; }
  }
}
if (!process.env.CLOUDFLARE_API_TOKEN) {
  console.error('\n[deploy] 没有找到 CLOUDFLARE_API_TOKEN。');
  console.error('  一次性设置（约 2 分钟）：');
  console.error('   1) 打开 https://dash.cloudflare.com/profile/api-tokens');
  console.error('   2) Create Token → 用模板「Edit Cloudflare Workers」，或自定义：');
  console.error('      权限 Cloudflare Pages : Edit，Account Resources 选你的账号');
  console.error('   3) 复制生成的 token，存成 ' + envFiles[0]);
  console.error('      内容一行：CLOUDFLARE_API_TOKEN=你的token');
  console.error('  设置好后再跑 node server/deploy.js\n');
  process.exit(2);
}

/* ---------- 2. 代理（CF_PROXY 优先；其余沿用当前环境） ---------- */
if (process.env.CF_PROXY) {
  process.env.HTTPS_PROXY = process.env.CF_PROXY;
  process.env.HTTP_PROXY = process.env.CF_PROXY;
  process.env.https_proxy = process.env.CF_PROXY;
  process.env.http_proxy = process.env.CF_PROXY;
}
// 本机 localhost 永远不要走代理（wrangler 会起本地回调/健康检查）
process.env.NO_PROXY = [process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');

/* ---------- 3. 找 wrangler ---------- */
const WRANGLER = process.env.WRANGLER || 'wrangler';
function runWrangler(args, opts) {
  const r = spawnSync(WRANGLER + ' ' + args.join(' '), {
    cwd: ROOT, shell: true, stdio: opts && opts.quiet ? 'pipe' : 'inherit', encoding: 'utf8',
  });
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

/* ---------- 4. --check：只体检 ---------- */
if (CHECK_ONLY) {
    console.log('[deploy] token 来源：' + tokenSource);
    console.log('[deploy] 项目：' + PROJECT + '（分支 ' + BRANCH + '）');
    const v = runWrangler(['--version'], { quiet: true });
    console.log('[deploy] wrangler：' + (v.out.split('\n').pop() || '未找到'));
    console.log('[deploy] 正在验证 token / 项目 …');
    const r = runWrangler(['pages', 'project', 'list'], { quiet: true });
    if (r.code !== 0) {
      console.error('[deploy] 验证失败：\n' + r.out.split('\n').slice(-12).join('\n'));
      process.exit(1);
    }
    const found = r.out.includes(PROJECT);
    console.log('[deploy] 账号内项目列表：' + (found ? '已找到 ' + PROJECT : '未找到 ' + PROJECT));
    console.log(found ? '[deploy] 体检通过，可以直接 node server/deploy.js' : '[deploy] token 有效，但项目名不对（用 CF_PAGES_PROJECT=xxx 指定）');
    process.exit(found ? 0 : 1);
}

/* ---------- 5. 打包 ---------- */
if (!NO_PACK) {
  console.log('[deploy] 打包 → 发布/');
  const p = spawnSync('node "' + path.join(__dirname, 'pack.js') + '"', { cwd: ROOT, shell: true, stdio: 'inherit' });
  if (p.status !== 0) { console.error('[deploy] 打包失败，已中止'); process.exit(1); }
}
if (!fs.existsSync(path.join(OUT, 'index.html'))) {
  console.error('[deploy] 发布/index.html 不存在，先跑 node server/pack.js');
  process.exit(1);
}

/* ---------- 6. 上传 ---------- */
console.log('[deploy] 上传 发布/ → Cloudflare Pages 项目 ' + PROJECT + ' …');
const t0 = Date.now();
const r = runWrangler([
  'pages', 'deploy', '"' + OUT + '"',
  '--project-name', PROJECT,
  '--branch', BRANCH,
  '--commit-dirty=true',
]);

if (r.code !== 0) {
  console.error('\n[deploy] 上传失败（wrangler 退出码 ' + r.code + '）。常见原因：');
  console.error('  · token 过期/权限不够 → 重新生成（需要 Cloudflare Pages:Edit）');
  console.error('  · 网络不通 → 加代理：CF_PROXY=http://127.0.0.1:10808 node server/deploy.js');
  console.error('  · 项目名不对 → CF_PAGES_PROJECT=你的项目名 node server/deploy.js');
  process.exit(r.code || 1);
}
console.log('[deploy] 完成，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
