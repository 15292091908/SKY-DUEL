// 生成匹配服发布清单 server/match/manifest.json（计算各文件 sha256 供安装与自动更新校验）
// 用法（仓库根目录）：node server/match/gen-manifest.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const FILES = ['match-server.js', 'common.js', 'cli.js', 'admin.html', 'updater.sh', 'uninstall.sh', 'domain.sh'];

// 强制 Unix LF 行尾（Windows 上改完脚本再生成哈希，防止 CRLF 导致 Linux bash 报错）
for (const f of FILES) {
  const p = path.join(DIR, f);
  let text = fs.readFileSync(p, 'utf8');
  if (text.includes('\r\n')) { text = text.replace(/\r\n/g, '\n'); fs.writeFileSync(p, text, 'utf8'); }
}

const src = fs.readFileSync(path.join(DIR, 'match-server.js'), 'utf8');
const m = src.match(/const SERVER_VERSION = '([^']+)'/);
const version = m ? m[1] : '1.0.0';

const out = { version, files: {} };
for (const f of FILES) {
  const buf = fs.readFileSync(path.join(DIR, f));
  out.files[f] = crypto.createHash('sha256').update(buf).digest('hex');
}
fs.writeFileSync(path.join(DIR, 'manifest.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log('manifest.json 已生成: version=' + version + ', 文件数=' + FILES.length);
