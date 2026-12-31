#!/usr/bin/env node
// 苍穹对决 · 匹配服务器命令行管理工具（安装后软链为 /usr/local/bin/skyduel-match）
// 后台网页（/admin）能修改的配置、账号、端口、域名绑定，本命令行全部能改；两者共用同一份配置文件。

'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const readline = require('readline');
const C = require(path.join(__dirname, 'common.js'));

const APP_DIR = process.env.MM_APP_DIR || '/opt/skyduel-match';
const SERVICE = 'skyduel-match.service';

function out(s) { process.stdout.write(String(s) + '\n'); }
function die(msg) { process.stderr.write('错误：' + msg + '\n'); process.exit(1); }

function loadCfg() {
  let cfg = C.readConfigFromDisk();
  if (!cfg) {
    cfg = C.normalizeConfig({});
    cfg.adminPassHash = C.hashPassword('admin');
  }
  return cfg;
}
function persist(patch) {
  const cur = loadCfg();
  const next = C.normalizeConfig(Object.assign({}, cur, patch), cur);
  C.writeConfigToDisk(next);
  return next;
}

// 端口是否可绑定（空闲）
function portFree(p) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(p, '0.0.0.0', () => { s.close(() => resolve(true)); });
    setTimeout(() => resolve(false), 2000);
  });
}

function httpJson(port, pathName, method, body, timeoutMs) {
  return new Promise((resolve) => {
    const opt = { host: '127.0.0.1', port, path: pathName, method: method || 'GET', timeout: timeoutMs || 3000, headers: {} };
    let payload = null;
    if (body !== undefined) { payload = Buffer.from(JSON.stringify(body)); opt.headers['content-type'] = 'application/json'; opt.headers['content-length'] = payload.length; }
    const req = http.request(opt, (res) => {
      let b = ''; res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (payload) req.write(payload);
    req.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function suggestFreePort(base) {
  const cands = [];
  for (let p = base + 1; p <= base + 100 && p <= 65535; p++) cands.push(p);
  for (const p of [8788, 8789, 8790, 8848, 9000, 9001]) if (!cands.includes(p)) cands.push(p);
  for (const p of cands) { if (await portFree(p)) return p; }
  return 0;
}

// 检测端口占用：占用时若对应的是本程序自己的健康端口则放行，否则给出建议空闲端口
async function ensurePortUsable(p, label, ownRole) {
  if (await portFree(p)) return true;
  const h = await httpJson(p, '/healthz', 'GET', undefined, 1500);
  if (h && h.app === 'skyduel-match') {
    if (ownRole && h.role && h.role !== ownRole) {
      die(label + ' ' + p + ' 当前被' + (h.role === 'admin' ? '后台管理' : '匹配服务') + '端口使用，请换一个端口');
    }
    return true;   // 已是本程序对应角色的端口
  }
  const sug = await suggestFreePort(p);
  die(label + ' ' + p + ' 已被占用！请切换其它端口重试' + (sug ? '（建议空闲端口：' + sug + '）' : ''));
  return false;
}

function printHelp() {
  out('苍穹对决 · 匹配服务器命令行管理工具');
  out('用法：sudo skyduel-match <命令> [参数]');
  out('');
  out('  status                            查看运行状态、端口与域名绑定情况');
  out('  config                            查看全部配置与可修改键名');
  out('  set <键名> <值>                    修改配置（热生效；改端口会检测占用）');
  out('  domain <域名> [--https-port 端口]   测试域名可用性并绑定（默认 HTTPS 端口 443，可自定义如 8443）');
  out('  domain check <域名> [--https-port] 只测试域名可用性（DNS、80/HTTPS 端口），不改配置');
  out('  domain off                        解绑域名，恢复绑定前 Caddy 配置');
  out('  set-admin <新用户名>               修改后台用户名');
  out('  set-password [新密码]              修改后台密码（不带参数时隐藏输入；所有旧会话失效）');
  out('  update [--force]                  立即检查并更新代码');
  out('  restart                           重启匹配服务');
  out('  logs                              查看最近 60 行运行日志');
  out('  uninstall                         卸载匹配服务器');
  out('');
  out('set 可修改的键名：');
  for (const k in C.CONFIG_META) {
    const m = C.CONFIG_META[k];
    let range = '';
    if (m.type === 'int') range = m.min + '~' + m.max;
    else if (m.type === 'bool') range = 'on/off';
    else if (m.type === 'time') range = 'HH:MM';
    out('  ' + k.padEnd(22) + m.label + '（' + range + '；别名: ' + m.aliases.join(', ') + '）');
  }
}

function showStatus() {
  const cfg = loadCfg();
  httpJson(cfg.port, '/healthz', 'GET', undefined, 2000).then((h) => {
    out('服务状态：' + (h ? '运行中' : '未响应 /healthz（请用 sudo skyduel-match logs 查看日志）'));
    if (h) {
      out('  版本：' + h.ver + '   备注：' + (h.note || '无'));
      out('  在线连接：' + h.online + '   排队人数：' + h.queued + '   成组中：' + h.groups + (h.draining ? '   [维护窗口：暂停新接入]' : ''));
    }
    out('匹配服务端口：' + cfg.port + '（WS 路径 /match）');
    out('后台管理端口：' + cfg.adminPort + '（访问 http://服务器IP:' + cfg.adminPort + '/admin）');
    if (cfg.domain) {
      const suffix = cfg.httpsPort && cfg.httpsPort !== 443 ? ':' + cfg.httpsPort : '';
      out('绑定域名：' + cfg.domain + suffix + '   玩家在匹配模式填：' + cfg.domain + suffix + '   后台：https://' + cfg.domain + suffix + '/admin');
    } else {
      out('绑定域名：未绑定（执行 sudo skyduel-match domain <域名> 绑定）');
    }
    out('管理员账号：' + cfg.adminUser);
    out('自动更新：' + (cfg.autoUpdate ? '开' : '关') + '   更新时间：每天 ' + cfg.updateTime + (cfg.maintenanceEnabled ? '（前 5 分钟停新接入）' : ''));
  });
}

function showConfig() {
  const cfg = loadCfg();
  const disp = Object.assign({}, cfg, { adminPassHash: cfg.adminPassHash ? 'scrypt（已加密）' : '(空)' });
  out(JSON.stringify(disp, null, 2));
}

async function setConfig(keyInput, valInput) {
  if (keyInput === undefined || valInput === undefined) die('用法：skyduel-match set <键名> <值>');
  const key = C.resolveConfigKey(keyInput);
  if (!key) die('未知配置键「' + keyInput + '」，运行 skyduel-match config 查看全部键名');
  let val;
  try { val = C.parseConfigValue(key, valInput); } catch (e) { die(e.message); }
  const cur = loadCfg();
  if (key === 'port' || key === 'adminPort') {
    const nextPort = key === 'port' ? val : cur.port;
    const nextAdm = key === 'adminPort' ? val : cur.adminPort;
    if (nextPort === nextAdm) die('服务端口与后台端口不能相同，请换一个端口');
    if (val !== (key === 'port' ? cur.port : cur.adminPort)) {
      await ensurePortUsable(val, key === 'port' ? '服务端口' : '后台端口', key === 'port' ? 'service' : 'admin');
    }
  }
  persist({ [key]: val });
  out('已写入 ' + key + ' = ' + (typeof val === 'boolean' ? (val ? 'on' : 'off') : val));

  if (key === 'port' || key === 'adminPort') {
    // 等服务端热加载并实测端口切换结果
    await sleep(900);
    const next = loadCfg();
    const sh = await httpJson(next.port, '/healthz', 'GET', undefined, 2000);
    const ah = await httpJson(next.adminPort, '/healthz', 'GET', undefined, 2000);
    if (sh && sh.role === 'service' && ah && ah.role === 'admin' && next.port !== next.adminPort) {
      out('端口已热生效：服务端口 ' + next.port + '，后台端口 ' + next.adminPort);
      if (key === 'adminPort') out('新后台地址：http://服务器IP:' + next.adminPort + '/admin');
    } else {
      const sug = await suggestFreePort(val);
      die('端口未能切换（可能刚被占用），请检查 sudo skyduel-match status 并换端口重试' + (sug ? '（建议：' + sug + '）' : ''));
    }
  } else {
    out('已热生效（无需重启）');
  }
}

function parseHttpsPortArg(argv) {
  const i = argv.indexOf('--https-port');
  if (i < 0) return null;
  const v = parseInt(argv[i + 1], 10);
  if (!Number.isFinite(v) || v < 1 || v > 65535) die('--https-port 必须是 1~65535 的数字');
  return v;
}

function runDomainScript(args) {
  const script = path.join(APP_DIR, 'domain.sh');
  if (!fs.existsSync(script)) die('未找到 ' + script + '，请确认已通过 install.sh 安装');
  const cfg = loadCfg();
  const r = spawnSync('bash', [script].concat(args).concat(['--json']), {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    env: Object.assign({}, process.env, { SVC_PORT: String(cfg.port), ADMIN_PORT: String(cfg.adminPort) }),
  });
  const txt = ((r.stdout || '') + '').trim();
  const lines = txt.split('\n').filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i--) { try { parsed = JSON.parse(lines[i]); break; } catch (e) {} }
  if (!parsed) { process.stderr.write((r.stderr || '') + '\n' + txt + '\n'); die('domain.sh 执行失败'); }
  return { code: r.status || 0, data: parsed };
}

function printDomainResult(d) {
  for (const s of (d.steps || [])) out((s.ok ? '  ✓ ' : '  ✗ ') + s.name + '：' + s.detail);
  out(d.msg || '');
}

function doDomain(argv) {
  const sub = argv[0] || '';
  if (!sub) die('用法：skyduel-match domain <域名> [--https-port 端口]  |  domain check <域名>  |  domain off');
  if (sub === 'off' || sub === 'unbind') {
    const { data } = runDomainScript(['unbind']);
    if (!data.ok) die(data.msg || '解绑失败');
    persist({ domain: '' });
    printDomainResult(data);
    out('已解绑。后台仍可访问：http://服务器IP:' + loadCfg().adminPort + '/admin');
    return;
  }
  if (sub === 'check') {
    const d = argv[1];
    if (!d) die('请指定要测试的域名：skyduel-match domain check <域名>');
    const hp = parseHttpsPortArg(argv);
    const args = ['check', d];
    if (hp) args.push('--https-port', String(hp));
    const { data } = runDomainScript(args);
    printDomainResult(data);
    process.exit(data.ok ? 0 : 2);
    return;
  }
  const hp = parseHttpsPortArg(argv) || loadCfg().httpsPort || 443;
  const args = ['bind', sub, '--https-port', String(hp)];
  out('正在测试域名可用性并配置绑定...');
  const { data } = runDomainScript(args);
  printDomainResult(data);
  if (!data.ok) process.exit(data.code || 1);
  persist({ domain: data.domain || sub, httpsPort: data.httpsPort || hp });
  const host = data.playerHost || ((data.httpsPort || hp) === 443 ? data.domain : data.domain + ':' + (data.httpsPort || hp));
  out('绑定完成！玩家在「匹配模式」填写：' + host + ' 或 https://' + host);
}

function setAdmin(nameInput) {
  const name = String(nameInput || '').trim().slice(0, 32);
  if (!name) die('用户名不能为空，且不超过 32 个字符');
  if (/[\s/\\]/.test(name)) die('用户名不能包含空格、斜杠或反斜杠');
  persist({ adminUser: name });
  out('后台用户名已修改为：' + name);
}

function applyPassword(pass) {
  if (!pass || String(pass).length < 6) die('密码长度至少 6 位');
  const cfg = loadCfg();
  persist({ adminPassHash: C.hashPassword(String(pass)), authEpoch: cfg.authEpoch + 1 });
  out('后台密码已修改，所有旧登录会话已失效。');
}

function promptPassword(cb) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const origWrite = rl._writeToOutput.bind(rl);
  let first = true;
  rl._writeToOutput = function (str) {
    if (first || String(str).indexOf('\n') >= 0 || String(str).indexOf('\r') >= 0) origWrite(str);
  };
  rl.question('请输入新密码（输入不回显，至少 6 位）：', (ans) => { rl.close(); cb(ans); });
}

function main() {
  const cmd = process.argv[2] || 'help';
  const a1 = process.argv[3], a2 = process.argv.slice(4).join(' ');
  switch (cmd) {
    case 'help': case '-h': case '--help': printHelp(); break;
    case 'status': showStatus(); break;
    case 'config': showConfig(); break;
    case 'set': setConfig(a1, a2).catch((e) => die(e.message)); break;
    case 'domain': doDomain(process.argv.slice(3)); break;
    case 'set-admin': setAdmin(a1); break;
    case 'set-password': if (a1) applyPassword(a1); else promptPassword(applyPassword); break;
    case 'update': {
      const script = path.join(APP_DIR, 'updater.sh');
      if (!fs.existsSync(script)) die('未找到 ' + script);
      const force = process.argv.includes('--force');
      const r = spawnSync('bash', [script].concat(force ? ['--force'] : []), { stdio: 'inherit', env: Object.assign({}, process.env, { MM_MANUAL: '1' }) });
      process.exit(r.status || 0);
      break;
    }
    case 'restart': {
      const r = spawnSync('systemctl', ['restart', SERVICE], { stdio: 'inherit' });
      if (r.status === 0) out('服务已重启');
      else process.exit(r.status || 1);
      break;
    }
    case 'logs': spawnSync('journalctl', ['-u', SERVICE, '-n', '60', '--no-pager'], { stdio: 'inherit' }); break;
    case 'uninstall': {
      const script = path.join(APP_DIR, 'uninstall.sh');
      if (!fs.existsSync(script)) die('未找到 ' + script);
      const r = spawnSync('bash', [script], { stdio: 'inherit' });
      process.exit(r.status || 0);
      break;
    }
    default:
      out('未知命令：' + cmd + '\n');
      printHelp();
      process.exit(1);
  }
}

main();
