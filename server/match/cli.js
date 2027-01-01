#!/usr/bin/env node
// 苍穹对决 · 服务器命令行管理工具（安装后软链为 /usr/local/bin/skyduel-match）
// 后台网页（/admin）能修改的配置、模式、黑白名单、DDNS、集群、域名、端口、账密，本命令行全部能改。
'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const readline = require('readline');
const C = require(path.join(__dirname, 'common.js'));
const { AclManager } = require(path.join(__dirname, 'acl.js'));
const { DdnsManager } = require(path.join(__dirname, 'ddns.js'));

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

async function ensurePortUsable(p, label, ownRole) {
  if (await portFree(p)) return true;
  const h = await httpJson(p, '/healthz', 'GET', undefined, 1500);
  if (h && h.app === 'skyduel-match') {
    if (ownRole && h.role && h.role !== ownRole) die(label + ' ' + p + ' 当前被' + (h.role === 'admin' ? '后台管理' : '匹配服务') + '端口使用，请换一个端口');
    return true;
  }
  const sug = await suggestFreePort(p);
  die(label + ' ' + p + ' 已被占用！请切换其它端口重试' + (sug ? '（建议空闲端口：' + sug + '）' : ''));
  return false;
}

function printHelp() {
  out('苍穹对决 · 服务器命令行管理工具（纯匹配 / 托管一体双模式通用）');
  out('用法：sudo skyduel-match <命令> [参数]');
  out('');
  out('【基础与双模式】');
  out('  status                            查看运行状态、双模式、载荷、端口、域名与集群');
  out('  config                            查看全部配置（敏感凭据打码）与可修改键名');
  out('  set <键名> <值>                    修改任意配置（热生效；改端口自动检测占用）');
  out('  set server-mode match             切为纯匹配模式（只撮合、指定房主、匹配完断开）');
  out('  set server-mode host              切为托管一体模式（服务器当房主：自动选图分队裁决）');
  out('  host-setup                        安装/修复托管模式所需的 Chrome 运行环境并解包游戏包');
  out('');
  out('【黑白名单（IP / 地区 / ASN）】');
  out('  acl list                          查看黑白名单模式、全部规则与最近拦截记录');
  out('  acl mode <off|blacklist|whitelist> 切换关闭 / 黑名单（默认放行命中拒绝）/ 白名单（仅放行白名单）');
  out('  acl add <值> [block|allow] [备注]  添加规则：值支持 IP/CIDR（1.2.3.0/24）、国家码（CN、US）、ASN（AS4134）');
  out('                                    action 默认 block；whitelist 模式下用 allow 添加白名单');
  out('  acl del <规则ID或值>               删除规则');
  out('  acl clear                         清空全部规则（保留当前模式）');
  out('  acl test <IP>                     测试指定 IP 当前是否被放行、地区/ASN 与命中规则');
  out('');
  out('【DDNS 动态域名】');
  out('  ddns status                       查看 DDNS 配置、当前公网 IP 与最近更新记录');
  out('  ddns run                          立即检测公网 IP 并执行一次 DDNS 更新');
  out('  set ddns-provider cloudflare      设置服务商：cloudflare / dnspod / aliyun / webhook');
  out('  set ddns-domain <域名>             要更新的域名（如 match.example.com）');
  out('  set ddns-cred <凭据>               CF Token / DNSPod "ID,Token" / 阿里云 "AK,SK"');
  out('  set ddns-webhook <URL>             webhook 模式的回调地址（支持 {ip} {domain} 占位）');
  out('  set ddns-interval <分钟>           自动检测间隔（默认 5 分钟）');
  out('  set ddns on                       开启 DDNS 定时自动更新');
  out('');
  out('【多服务器集群协同】');
  out('  cluster status                    查看集群状态、成员列表、直连链路与被拒原因');
  out('  cluster key                       查看本机集群共享密钥（复制到其它服务器以加入同一集群）');
  out('  cluster join [种子地址]            开启集群并加入/重试加入（种子例 ws://节点A_IP:8788）');
  out('  cluster add <种子地址>             添加种子地址（不立即触发可加后再 join）');
  out('  cluster leave                     退出集群（关闭与其它服务器的协同连接）');
  out('  set cluster-max-rtt <ms>          入群准入最大平均延迟（默认 120ms）');
  out('  set cluster-max-loss <%>          入群准入最大丢包率（默认 10%）');
  out('  入群规则：与每个现有成员互测延迟/丢包，任一成员不通过则整组拒绝该节点入群');
  out('');
  out('【域名、账号、更新维护】');
  out('  domain <域名> [--https-port 端口]   测试域名可用性并绑定');
  out('  domain check <域名> [--https-port] 只测试域名可用性');
  out('  domain off                        解绑域名');
  out('  set-admin <新用户名>               修改后台用户名');
  out('  set-password [新密码]              修改后台密码（不带参数隐藏输入；找回密码也用它）');
  out('  set max-load <人数>                服务器最大载荷（超出后新玩家限流排队）');
  out('  update [--force]                  立即检查并更新代码（同时更新游戏包）');
  out('  restart / logs / uninstall        重启服务 / 查看最近 60 行日志 / 卸载');
  out('');
  out('全部 set 键名（别名通用）：');
  for (const k in C.CONFIG_META) {
    const m = C.CONFIG_META[k];
    let range = '';
    if (m.type === 'int') range = m.min + '~' + m.max;
    else if (m.type === 'bool') range = 'on/off';
    else if (m.type === 'time') range = 'HH:MM';
    else if (m.type === 'enum') range = m.values.join('/');
    out('  ' + k.padEnd(20) + m.label + (range ? '（' + range + '）' : '') + ' [别名: ' + m.aliases.slice(0, 3).join(', ') + ']');
  }
}

function showStatus() {
  const cfg = loadCfg();
  httpJson(cfg.port, '/healthz', 'GET', undefined, 2500).then((h) => {
    out('服务状态：' + (h ? '运行中' : '未响应 /healthz（请用 sudo skyduel-match logs 查看日志）'));
    out('服务器模式：' + (cfg.serverMode === 'host' ? 'host（托管一体：服务器担任房主）' : 'match（纯匹配：只撮合，玩家 P2P 直连）'));
    if (h) {
      out('  版本：' + h.ver + '   备注：' + (h.note || '无'));
      out('  在线连接：' + h.online + '   排队人数：' + h.queued + '   成组中：' + h.groups);
      out('  当前载荷：' + (h.loadNow != null ? h.loadNow : '-') + ' / 最大 ' + cfg.maxLoad + '   限流排队：' + (h.limitQueued || 0) + ' 人');
      out('  托管房间：' + (h.hostRooms || 0) + ' / 上限 ' + cfg.maxHostRooms);
      out('  集群状态：' + (h.clusterState || 'disabled') + '（成员 ' + (h.clusterMembers || 0) + '）');
    }
    out('服务端口：' + cfg.port + '（/match 撮合、/play 托管对局、/cluster 集群、/healthz）');
    out('后台端口：' + cfg.adminPort + '（访问 http://服务器IP:' + cfg.adminPort + '/admin）');
    out('绑定域名：' + (cfg.domain ? cfg.domain + (cfg.httpsPort !== 443 ? ':' + cfg.httpsPort : '') : '未绑定'));
    out('黑白名单：' + cfg.aclMode + '（规则 ' + (cfg.aclRules || []).length + ' 条）   DDNS：' + (cfg.ddnsEnabled ? '开' : '关') + '（' + cfg.ddnsProvider + '）');
    out('管理员账号：' + cfg.adminUser + '   自动更新：' + (cfg.autoUpdate ? '开（每天 ' + cfg.updateTime + '）' : '关'));
  });
}

function showConfig() {
  const cfg = loadCfg();
  const disp = Object.assign({}, cfg, {
    adminPassHash: cfg.adminPassHash ? 'scrypt（已加密）' : '(空)',
    ddnsCred: cfg.ddnsCred ? '********' : '',
    clusterKey: cfg.clusterKey ? '********（用 skyduel-match cluster key 查看）' : '',
  });
  out(JSON.stringify(disp, null, 2));
}

async function setConfig(keyInput, valInput) {
  if (keyInput === undefined || valInput === undefined) die('用法：skyduel-match set <键名> <值>');
  const key = C.resolveConfigKey(keyInput);
  if (!key) die('未知配置键「' + keyInput + '」，运行 skyduel-match help 查看全部键名');
  let val;
  try { val = C.parseConfigValue(key, valInput); } catch (e) { die(e.message); }
  if ((key === 'ddnsCred' || key === 'clusterKey') && val === '********') die('请不要用星号占位覆盖秘密值，请传入真实的新值');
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
  out('已写入 ' + key + ' = ' + (key === 'ddnsCred' || key === 'clusterKey' ? '********' : (typeof val === 'boolean' ? (val ? 'on' : 'off') : val)));

  if (key === 'port' || key === 'adminPort') {
    await sleep(900);
    const next = loadCfg();
    const sh = await httpJson(next.port, '/healthz', 'GET', undefined, 2000);
    const ah = await httpJson(next.adminPort, '/healthz', 'GET', undefined, 2000);
    if (sh && sh.role === 'service' && ah && ah.role === 'admin' && next.port !== next.adminPort) {
      out('端口已热生效：服务端口 ' + next.port + '，后台端口 ' + next.adminPort);
    } else {
      const sug = await suggestFreePort(val);
      die('端口未能切换（可能刚被占用），请检查 sudo skyduel-match status 并换端口重试' + (sug ? '（建议：' + sug + '）' : ''));
    }
  } else {
    out('已热生效（无需重启，已有排队/对局不受影响）');
  }

  if (key === 'serverMode' && val === 'host') {
    const setupScript = path.join(APP_DIR, 'host-setup.sh');
    if (process.platform === 'linux' && fs.existsSync(setupScript)) {
      try {
        const { findChrome } = require(path.join(__dirname, 'host-runner.js'));
        if (!findChrome()) {
          out('检测到尚未安装 Chrome 托管运行环境，自动执行 host-setup.sh 安装...');
          spawnSync('bash', [setupScript], { stdio: 'inherit' });
        } else {
          out('已检测到 Chrome：' + findChrome());
        }
      } catch (e) { /* 忽略自动检测异常 */ }
    }
  }
}

function makeAcl() {
  return new AclManager({ getConfig: loadCfg, saveConfig: (patch) => persist(patch) });
}

async function doAcl(argv) {
  const sub = argv[0] || 'list';
  const acl = makeAcl();
  if (sub === 'list') {
    out('黑白名单模式：' + loadCfg().aclMode + '（off=关闭 / blacklist=黑名单 / whitelist=白名单）');
    const rules = acl.listRules();
    if (!rules.length) out('（暂无规则）');
    for (const r of rules) {
      out(`  [${r.enabled ? '启用' : '停用'}] ${r.action === 'block' ? '拒绝 block' : '放行 allow'}  ${r.type.padEnd(7)} ${r.value.padEnd(20)} id=${r.id}${r.note ? '  备注：' + r.note : ''}`);
    }
    return;
  }
  if (sub === 'mode') {
    const m = acl.setMode(argv[1]);
    out('黑白名单模式已切换为：' + m + '（已热生效）');
    return;
  }
  if (sub === 'add') {
    const value = argv[1];
    const action = argv[2] || 'block';
    const note = argv.slice(3).join(' ');
    if (!value) die('用法：skyduel-match acl add <IP/CIDR/国家码/ASN> [block|allow] [备注]');
    try {
      const item = acl.addRule(value, action, note);
      out('已添加规则：' + item.action + ' ' + item.type + '=' + item.value + '（id=' + item.id + '）');
      const cur = loadCfg();
      out('当前 ACL 模式：' + cur.aclMode + (cur.aclMode === 'off' ? '（提示：当前 ACL 模式为 off 关闭状态，规则暂不生效，执行 skyduel-match acl mode blacklist 或 whitelist 开启）' : ''));
    } catch (e) { die(e.message); }
    return;
  }
  if (sub === 'del') {
    if (!argv[1]) die('用法：skyduel-match acl del <规则ID或值>');
    try { const r = acl.removeRule(argv[1]); out('已删除 ' + r.removed + ' 条规则'); } catch (e) { die(e.message); }
    return;
  }
  if (sub === 'clear') { acl.clearRules(); out('已清空全部 ACL 规则'); return; }
  if (sub === 'test') {
    if (!argv[1]) die('用法：skyduel-match acl test <IP>');
    try {
      const r = await acl.testIp(argv[1]);
      out('IP ' + r.ip + ' → ' + (r.allowed ? '放行 ✓' : '拒绝 ✗'));
      out('  原因：' + r.reason);
      if (r.geo) out('  地区/ASN：国家=' + (r.geo.country || '-') + '  省份=' + (r.geo.region || '-') + '  城市=' + (r.geo.city || '-') + '  ASN=' + (r.geo.asn || '-') + '  ISP=' + (r.geo.isp || '-'));
      else if (r.geoError) out('  GeoIP 查询失败：' + r.geoError);
    } catch (e) { die(e.message); }
    return;
  }
  die('未知 acl 子命令：' + sub + '（可用 list / mode / add / del / clear / test）');
}

async function doDdns(argv) {
  const sub = argv[0] || 'status';
  const ddns = new DdnsManager({ getConfig: loadCfg, saveConfig: (patch) => persist(patch) });
  if (sub === 'status') {
    const st = ddns.status();
    out('DDNS：' + (st.enabled ? '已开启自动更新' : '未开启自动更新（可执行 sudo skyduel-match ddns run 手动更新）'));
    out('  服务商：' + st.provider + '   更新域名：' + (st.domain || '(未填写)'));
    out('  凭据已设置：' + (st.hasCred ? '是' : '否') + '   Webhook 已设置：' + (st.hasWebhook ? '是' : '否') + '   检测间隔：' + st.intervalMin + ' 分钟');
    out('  上次公网 IP：' + (st.lastIp || '-'));
    out('  最近状态：' + st.lastMsg);
    out('  如需配置完整参数：sudo skyduel-match help 查看 ddns* 键名，或到后台网页修改。');
    return;
  }
  if (sub === 'run' || sub === 'now') {
    out('正在检测公网 IP 并更新 DDNS...');
    const r = await ddns.runNow(true);
    out(r.msg || '');
    process.exit(r.ok ? 0 : 2);
    return;
  }
  die('用法：skyduel-match ddns [status|run]');
}

async function doCluster(argv) {
  const sub = argv[0] || 'status';
  if (sub === 'key') {
    out(loadCfg().clusterKey || '(未生成)');
    return;
  }
  if (sub === 'status') {
    const cfg = loadCfg();
    const h = await httpJson(cfg.port, '/healthz', 'GET', undefined, 2500);
    out('集群开关：' + (cfg.clusterEnabled ? '开' : '关'));
    out('本节点名称：' + (cfg.nodeName || '(默认备注名)') + '   本节点对外集群地址：' + (cfg.nodePublicUrl || '(自动：' + (cfg.domain ? 'wss://' + cfg.domain : 'ws://本机IP:' + cfg.port) + ')'));
    out('种子地址：' + (cfg.clusterSeedsText || '(无)') + '   准入阈值：延迟 ≤ ' + cfg.clusterMaxRttMs + 'ms，丢包 ≤ ' + cfg.clusterMaxLossPct + '%');
    if (h) {
      out('运行态集群状态：' + (h.clusterState || 'disabled') + '（成员数 ' + (h.clusterMembers || 0) + '）');
      if (h.clusterReject) out('最近一次被拒/失败原因：' + h.clusterReject);
    }
    out('详细成员直连链路与入群日志请打开后台网页「多服务器集群」卡片查看。');
    return;
  }
  if (sub === 'add') {
    const url = String(argv[1] || '').trim();
    if (!url) die('用法：skyduel-match cluster add <种子地址>（如 ws://1.2.3.4:8788 或 wss://域名）');
    const cur = String(loadCfg().clusterSeedsText || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!cur.includes(url)) cur.push(url);
    persist({ clusterSeedsText: cur.join(',') });
    out('已添加集群种子地址：' + url + '（当前种子：' + cur.join(', ') + '）');
    return;
  }
  if (sub === 'join') {
    const seedUrl = String(argv[1] || '').trim();
    const patch = { clusterEnabled: true };
    if (seedUrl) {
      const cur = String(loadCfg().clusterSeedsText || '').split(',').map((x) => x.trim()).filter(Boolean);
      if (!cur.includes(seedUrl)) cur.push(seedUrl);
      patch.clusterSeedsText = cur.join(',');
    }
    if (!loadCfg().clusterSeedsText && !patch.clusterSeedsText) die('未配置种子地址：请先执行 sudo skyduel-match cluster join ws://已有集群节点IP:8788');
    persist(patch);
    out('已开启集群并触发自动入群（将在几秒内与种子及所有现有成员进行延迟/丢包测试）...');
    const t0 = Date.now();
    let lastH = null;
    while (Date.now() - t0 < 35000) {
      await sleep(1500);
      lastH = await httpJson(loadCfg().port, '/healthz', 'GET', undefined, 2000);
      if (lastH && (lastH.clusterState === 'joined' || (lastH.clusterMembers | 0) > 1)) {
        out('成功加入集群！当前集群成员节点数：' + lastH.clusterMembers + '（Mesh 两两直连）');
        return;
      }
      if (lastH && lastH.clusterReject) {
        // 给状态刷新一点余地继续观察，但若明确被拒原因且本次尝试已失败则展示
      }
    }
    out('当前尚未确认入群完成。最近一次失败/被拒原因：' + ((lastH && lastH.clusterReject) || '仍在重试中'));
    out('（只要网络恢复或阈值放宽，服务器会按 cluster-retry 间隔自动重试；也可稍后用 cluster status 查看）');
    process.exit(2);
    return;
  }
  if (sub === 'leave') {
    persist({ clusterEnabled: false });
    out('已关闭集群协同（服务器将在数秒内断开与其它服务器的集群连接，本机已有对局与排队不受影响）');
    return;
  }
  die('用法：skyduel-match cluster [status|key|join [种子]|add <种子>|leave]');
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
    case 'set': setConfig(a1, process.argv.slice(4).join(' ')).catch((e) => die(e.message)); break;
    case 'acl': doAcl(process.argv.slice(3)).catch((e) => die(e.message)); break;
    case 'ddns': doDdns(process.argv.slice(3)).catch((e) => die(e.message)); break;
    case 'cluster': doCluster(process.argv.slice(3)).catch((e) => die(e.message)); break;
    case 'host-setup': {
      const script = path.join(__dirname, 'host-setup.sh');
      const s2 = fs.existsSync(script) ? script : path.join(APP_DIR, 'host-setup.sh');
      const r = spawnSync('bash', [s2], { stdio: 'inherit' });
      process.exit(r.status || 0);
      break;
    }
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
