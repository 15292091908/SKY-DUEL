// 生成服务端发布清单 manifest.json 与托管模式游戏静态包 game-bundle.tar.gz
// 用法（仓库根目录或任意目录）：node server/match/gen-manifest.js
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const DIR = __dirname;
const ROOT = path.resolve(DIR, '..', '..');
const FILES = [
  'match-server.js', 'common.js', 'cli.js', 'admin.html', 'child-admin.html',
  'updater.sh', 'uninstall.sh', 'domain.sh', 'host-setup.sh',
  'wsutil.js', 'wsclient.js', 'acl.js', 'ddns.js', 'cluster.js', 'host-runner.js', 'datalog.js',
];

for (const f of FILES) {
  const p = path.join(DIR, f);
  if (!fs.existsSync(p)) throw new Error('缺少发布文件：' + f);
  let text = fs.readFileSync(p, 'utf8');
  if (text.includes('\r\n')) { text = text.replace(/\r\n/g, '\n'); fs.writeFileSync(p, text, 'utf8'); }
}

function octal(n, width) { return n.toString(8).padStart(width - 1, '0') + '\0'; }

function makeTarHeader(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  h.write(octal(0o644, 8), 100, 8);
  h.write(octal(0, 8), 108, 8);
  h.write(octal(0, 8), 116, 8);
  h.write(octal(size, 12), 124, 12);
  h.write(octal(0, 12), 136, 12);
  h.write('        ', 148, 8, 'utf8');
  h.write('0', 156, 1);
  h.write('ustar\0', 257, 6, 'utf8');
  h.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

function collectDirFiles(relDir, out) {
  const abs = path.join(ROOT, relDir);
  if (!fs.existsSync(abs)) return out;
  for (const n of fs.readdirSync(abs).sort()) {
    if (n === '.DS_Store' || n.startsWith('.')) continue;
    const p = path.join(abs, n);
    const st = fs.statSync(p);
    const r = relDir + '/' + n;
    if (st.isDirectory()) collectDirFiles(r, out);
    else if (st.isFile()) out.push(r);
  }
  return out;
}

function buildGameBundle() {
  const relFiles = ['play/index.html'];
  collectDirFiles('js', relFiles);
  collectDirFiles('vendor', relFiles);
  relFiles.sort();
  const chunks = [];
  for (const rel of relFiles) {
    const data = fs.readFileSync(path.join(ROOT, rel));
    chunks.push(makeTarHeader(rel, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tgz = zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
  fs.writeFileSync(path.join(DIR, 'game-bundle.tar.gz'), tgz);
  return { count: relFiles.length, size: tgz.length };
}

const bi = buildGameBundle();
const src = fs.readFileSync(path.join(DIR, 'match-server.js'), 'utf8');
const m = src.match(/const SERVER_VERSION = '([^']+)'/);
const version = m ? m[1] : '2.2.0';

const out = { version, files: {} };
for (const f of [...FILES, 'game-bundle.tar.gz']) {
  const buf = fs.readFileSync(path.join(DIR, f));
  out.files[f] = crypto.createHash('sha256').update(buf).digest('hex');
}
fs.writeFileSync(path.join(DIR, 'manifest.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log(`manifest.json 已生成: version=${version}, 文件数=${Object.keys(out.files).length}（含 game-bundle.tar.gz ${bi.count} 个源文件 / ${Math.round(bi.size / 1024)}KB）`);
