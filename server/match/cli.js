#!/usr/bin/env node
// 苍穹对决 · 匹配服务器命令行管理工具（安装后软链为 /usr/local/bin/skyduel-match）
//
// 设计原则：后台网页（/admin）能修改的任何配置与账号项，本命令行全部能改；
// 两者读写同一份配置文件 /etc/skyduel-match/config.json，服务端每秒热加载，无需重启即可生效。
//
// 常用命令：
//   sudo skyduel-match help                       查看全部命令与可配置键名
//   sudo skyduel-match status                     查看运行状态（在线/排队/组数/版本/更新配置）
//   sudo skyduel-match config                     查看当前全部配置与每个键的取值范围
//   sudo skyduel-match set <键名> <值>              修改配置（立即热生效，不断开玩家连接）
//   sudo skyduel-match set-admin <新用户名>         修改后台登录用户名
//   sudo skyduel-match set-password [新密码]        修改后台密码（不带参数则交互式输入；改后所有旧会话失效）
//   sudo skyduel-match update [--force]            立即手动检查并更新服务端代码
//   sudo skyduel-match restart                    重启匹配服务
//   sudo skyduel-match logs                       查看最近 60 行服务日志
//   sudo skyduel-match uninstall                  卸载匹配服务器

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const readline = require('readline');
const C = require(path.join(__dirname, 'common.js'));

const APP_DIR = '/opt/skyduel-match';
const SERVICE = 'skyduel-match.service';

function out(s) { process.stdout.write(String(s) + '\n'); }
function die(msg) { process.stderr.write('错误：' + msg + '\n'); process.exit(1); }

function loadCfg() {
  let cfg = C.readConfigFromDisk();
  if (!cfg) {
    // 配置不存在时用默认（不写盘，等 set 时再写）
    cfg = C.normalizeConfig({});
    cfg.adminPassHash = C.hashPassword('admin');
  }
  return cfg;
}
function persist(patch) {
  const next = C.normalizeConfig(Object.assign({}, loadCfg(), patch), loadCfg());
  C.writeConfigToDisk(next);
  return next;
}

function printHelp() {
  out('苍穹对决 · 匹配服务器命令行管理工具');
  out('用法：sudo skyduel-match <命令> [参数]');
  out('');
  out('命令：');
  out('  status                            查看运行状态与当前配置摘要');
  out('  config                            查看完整配置与全部可修改键名');
  out('  set <键名> <值>                    修改配置（与后台网页等价，1 秒内热生效）');
  out('  set-admin <新用户名>               修改后台用户名');
  out('  set-password [新密码]              修改后台密码（不带参数时交互式输入；所有旧会话失效）');
  out('  update [--force]                  立即检查并更新代码（默认仍会更新到最新；--force 重装同版本）');
  out('  restart                           重启匹配服务（systemd）');
  out('  logs                              查看最近 60 行运行日志');
  out('  uninstall                         卸载匹配服务');
  out('');
  out('可通过 set 修改的键名（支持中文说明里的别名，如 connect-timeout）：');
  for (const k in C.CONFIG_META) {
    const m = C.CONFIG_META[k];
    let range = '';
    if (m.type === 'int') range = '范围 ' + m.min + '~' + m.max;
    else if (m.type === 'bool') range = '取值 on/off';
    else if (m.type === 'time') range = '格式 HH:MM';
    out('  ' + k.padEnd(22) + ' ' + m.label + '（' + range + (m.aliases.length ? '；别名: ' + m.aliases.join(', ') : '') + '）');
  }
}

function getHealth(cb) {
  const port = process.env.PORT || 8788;
  const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => {
    let b = ''; res.on('data', (c) => (b += c));
    res.on('end', () => { try { cb(JSON.parse(b)); } catch (e) { cb(null); } });
  });
  req.on('error', () => cb(null));
  req.on('timeout', () => { req.destroy(); cb(null); });
}

function showStatus() {
  const cfg = loadCfg();
  getHealth((h) => {
    if (h) {
      out('服务状态：运行中（端口 8788）');
      out('  服务端版本：' + h.ver + '   备注：' + (h.note || '（未设置）'));
      out('  在线连接：' + h.online + '   排队人数：' + h.queued + '   撮合中的组：' + h.groups);
      out('  当前维护窗口：' + (h.draining ? '是（暂停新接入）' : '否（正常接单）'));
    } else {
      out('服务状态：未响应本地 /healthz（请用 sudo skyduel-match restart 或 logs 检查）');
    }
    out('后台登录用户名：' + cfg.adminUser);
    out('自动更新：' + (cfg.autoUpdate ? '开启' : '关闭') + '   每日更新时间：' + cfg.updateTime + '（前 5 分钟停新接入：' + (cfg.maintenanceEnabled ? '开启' : '关闭') + '）');
    out('配置文件：' + C.CONFIG_PATH);
  });
}

function showConfig() {
  const cfg = loadCfg();
  out('配置文件：' + C.CONFIG_PATH);
  const disp = Object.assign({}, cfg, { adminPassHash: cfg.adminPassHash ? 'scrypt（已加密存储，不可逆向查看）' : '(空)' });
  out(JSON.stringify(disp, null, 2));
  printHelp();
}

function setConfig(keyInput, valInput) {
  if (keyInput === undefined || valInput === undefined) die('用法：skyduel-match set <键名> <值>（例如 set connect-timeout 40）');
  const key = C.resolveConfigKey(keyInput);
  if (!key) die('未知配置键「' + keyInput + '」，运行 skyduel-match config 查看全部可修改键名');
  let val;
  try { val = C.parseConfigValue(key, valInput); } catch (e) { die(e.message); }
  persist({ [key]: val });
  out('已修改 ' + key + '（' + C.CONFIG_META[key].label + '）= ' + (typeof val === 'boolean' ? (val ? 'on' : 'off') : val));
  out('配置已写入磁盘，运行中的服务将在 1 秒内热加载生效，无需重启。');
}

function setAdmin(nameInput) {
  const name = String(nameInput || '').trim().slice(0, 32);
  if (!name) die('用户名不能为空，且不超过 32 个字符');
  if (/[\s/\\]/.test(name)) die('用户名不能包含空格、斜杠或反斜杠');
  persist({ adminUser: name });
  out('后台用户名已修改为：' + name + '（立即生效）');
}

function applyPassword(pass) {
  if (!pass || String(pass).length < 6) die('密码长度至少 6 位');
  const cfg = loadCfg();
  persist({ adminPassHash: C.hashPassword(String(pass)), authEpoch: cfg.authEpoch + 1 });
  out('后台密码已修改成功！所有已登录的后台网页会话已全部失效，下次请使用新密码登录。');
}

function promptPassword(cb) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const origWrite = rl._writeToOutput.bind(rl);
  let first = true;
  rl._writeToOutput = function (str) {
    if (first || String(str).indexOf('\n') >= 0 || String(str).indexOf('\r') >= 0) origWrite(str);
  };
  out('请输入新密码（输入不回显，至少 6 位）：');
  rl.question('', (ans) => {
    rl.close();
    cb(ans);
  });
}

function doUpdate(force) {
  const script = path.join(APP_DIR, 'updater.sh');
  if (!fs.existsSync(script)) die('未找到 ' + script + '，请确认当前用户有权限或匹配服已通过 install.sh 安装');
  out('正在执行更新脚本 ' + script + (force ? ' --force' : '') + ' ...');
  const r = spawnSync('bash', [script].concat(force ? ['--force'] : []), { stdio: 'inherit', env: Object.assign({}, process.env, { MM_MANUAL: '1' }) });
  process.exit(r.status || 0);
}

function main() {
  const cmd = process.argv[2] || 'help';
  const a1 = process.argv[3], a2 = process.argv.slice(4).join(' ');
  switch (cmd) {
    case 'help': case '-h': case '--help':
      printHelp(); break;
    case 'status':
      showStatus(); break;
    case 'config':
      showConfig(); break;
    case 'set':
      setConfig(a1, a2); break;
    case 'set-admin':
      setAdmin(a1); break;
    case 'set-password':
      if (a1) applyPassword(a1);
      else promptPassword(applyPassword);
      break;
    case 'update':
      doUpdate(process.argv.includes('--force')); break;
    case 'restart': {
      const r = spawnSync('systemctl', ['restart', SERVICE], { stdio: 'inherit' });
      if (r.status === 0) out('服务已重启（新进程将加载最新配置）');
      else process.exit(r.status || 1);
      break;
    }
    case 'logs':
      spawnSync('journalctl', ['-u', SERVICE, '-n', '60', '--no-pager'], { stdio: 'inherit' });
      break;
    case 'uninstall':
      doUpdateUninstall();
      break;
    default:
      out('未知命令：' + cmd + '\n');
      printHelp();
      process.exit(1);
  }
}

function doUpdateUninstall() {
  const script = path.join(APP_DIR, 'uninstall.sh');
  if (!fs.existsSync(script)) die('未找到 ' + script);
  const r = spawnSync('bash', [script], { stdio: 'inherit' });
  process.exit(r.status || 0);
}

main();
