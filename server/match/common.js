// 苍穹对决 · 匹配/托管服务器共享配置与密码工具（供 match-server.js、cli.js 及子模块共同引用，零 npm 依赖）
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_PATH = process.env.MM_CONFIG || (process.platform === 'win32' ? path.join(require('os').tmpdir(), 'skyduel-match-config.json') : '/etc/skyduel-match/config.json');

const DEFAULT_CONFIG = {
  port: 8788,                  // 服务端口（/match 撮合 WS、/play 托管游戏 WS、/cluster 集群 WS、/healthz）
  adminPort: 8789,             // 后台管理端口（/admin 网页与接口）
  domain: '',                  // 已绑定域名（空 = 未绑定，直接用 IP:端口 访问后台）
  httpsPort: 443,              // 域名对外 HTTPS 端口
  adminUser: 'admin',          // 后台管理员用户名（可改）
  adminPassHash: '',           // scrypt$<salt>$<hash>
  authEpoch: 1,                // 改密码时 +1，使所有已登录后台会话立即失效
  serverNote: '',              // 服务器备注（展示给玩家）
  connectTimeoutSec: 35,       // 成组后连接完成限时（秒）
  rulesTimeoutSec: 35,         // 房主确认规则限时（秒）
  heartbeatTimeoutSec: 45,     // 无心跳响应判定掉线秒数
  maxConnsPerIp: 20,           // 单 IP 最大并发 WS 连接数
  msgRatePerSec: 40,           // 每连接每秒消息令牌桶速率
  maintenanceEnabled: true,    // 每日维护窗口停新接入开关
  updateTime: '00:00',         // 每日自动更新时间（HH:MM）
  autoUpdate: true,            // 每日自动更新开关
  lastAutoDate: '',            // 上次自动更新触发的本地日期（内部字段）

  // —— 双模式 ——
  serverMode: 'match',         // 'match' 纯匹配服（只撮合） | 'host' 全托管一体服（服务器担任房主）
  maxHostRooms: 4,             // 托管模式最大同时开房数（每个房间独立无头浏览器页面，耗内存）

  // —— 限流（超过服务器最大载荷排队） ——
  maxLoad: 60,                 // 最大同时承载玩家负载配额（排队中+已成组+对局中的玩家占用；超出进入 FIFO 限流队列）

  // —— 黑白名单（IP / 地区 / ASN） ——
  aclMode: 'off',              // off | blacklist | whitelist
  aclFailOpen: true,           // GeoIP 查询失败时是否放行（true 放行保证可用性 / false 严格拒绝）
  geoipUrl: 'https://ipwho.is/{ip}', // GeoIP 接口模板（支持 {ip}，返回 country_code / connection.asn 等 JSON）
  aclRules: [],                // [{ id, action:'block'|'allow', type:'ip'|'country'|'asn', value, note, enabled, createdAt }]

  // —— DDNS ——
  ddnsEnabled: false,          // DDNS 定时检测自动更新开关
  ddnsProvider: 'webhook',     // cloudflare | dnspod | aliyun | webhook
  ddnsDomain: '',              // 要更新的域名（留空用绑定的 domain）
  ddnsCred: '',                // Cloudflare Token / DNSPod ID,Token / 阿里云 AK,SK（敏感字段，回显打码）
  ddnsWebhookUrl: '',          // Webhook URL（支持 {ip} {domain} 占位，或 ddns-go 等回调链接）
  ddnsIntervalMin: 5,          // 检测间隔（分钟）
  ddnsLastIp: '',              // 上次已更新的公网 IP（内部字段）

  // —— 多服务器协同（主服务器 + 子服务器架构） ——
  clusterEnabled: false,       // 兼容字段：clusterRole !== 'none' 时为 true
  clusterRole: 'none',         // none 未启用 | master 主服务器 | child 子服务器（受主服务器控制）
  masterUrl: '',               // 子服务器填写的主服务器地址（如 ws://主服IP:8788 或 wss://主服域名）
  nodeId: '',                  // 本节点唯一 ID（首次启动自动生成持久化）
  nodeName: '',                // 节点名称/地域标识（如 黑龙江-哈尔滨）
  nodePublicUrl: '',           // 本节点对外可被其它服务器直连的地址（如 ws://公网IP:8788 或 wss://域名）
  clusterKey: '',              // 集群共享密钥（首次启动自动生成，同集群所有节点必须一致）
  clusterSeedsText: '',        // 旧版种子字段（兼容迁移；新部署子服请用 masterUrl）
  clusterMaxRttMs: 120,        // 准入链路双向延迟红线（ms），超过直接拒绝入群
  clusterMaxLossPct: 10,       // 准入链路双向丢包红线（%），超过直接拒绝入群
  clusterMinScore: 75,         // 准入综合评分门槛（0~100%，丢包权重最大、抖动其次、延迟最小）
  clusterUpdateStaggerSec: 30, // 主服协调集群分批更新时每台子服之间的错峰间隔（秒）
  clusterRetrySec: 30,         // 入群被拒后自动重试间隔（秒）

  // —— 运行数据日志（按天分档、支持时间/地点/IP/ASN 筛选） ——
  dataLogEnabled: true,        // 是否记录连接/匹配/拦截/集群等运行数据
  dataRetentionDays: 30,       // 数据保留天数（1~30，最长 30 天）
  dataMaxMB: 200,              // 数据目录最大占用（MB）；超出或磁盘不足时自动删除最旧日档

  // —— 跨服托管择优与约战组队 ——
  dataLogEnabled:     { label: '记录运行数据（按天分档）', type: 'bool', aliases: ['data-log', 'datalog'] },
  dataRetentionDays:  { label: '数据保留天数（1~30）', type: 'int', min: 1, max: 30, aliases: ['data-retention-days', 'data-days'] },
  dataMaxMB:          { label: '数据目录最大占用（MB）', type: 'int', min: 10, max: 5000, aliases: ['data-max-mb', 'data-size-mb'] },
  hostSelectStrategy: 'smart', // smart 跨服托管自动选载荷最低的房主服 | queue 沿用原协调者
  partyWaitSec: 10,            // 约战口令同组等待凑齐时间（秒，0=不等待立即补位）

  // —— 纯匹配 P2P 房主故障切换（兜底） ——
  p2pFailoverSec: 9,           // 单次房主连接等待秒数，超时自动更换房主重试
  p2pMaxHostTries: 3,          // 最多尝试的房主数量（含首位），全部失败后整组优先重排

  // —— 监控告警 / 指标导出 ——
  metricsEnabled: true,        // 是否开放 /metrics（Prometheus 文本格式）
  alertEnabled: false,         // 超阈值告警开关
  alertWebhook: '',            // 告警 Webhook（POST JSON，可填企业微信/飞书/自建地址）
  alertCooldownSec: 300,       // 同一指标重复告警冷却（秒）
  alertCpuPct: 90,             // CPU 使用率告警阈值（%）
  alertMemPct: 90,             // 内存使用率告警阈值（%）
  alertQueueLen: 30,           // 排队人数告警阈值（人）
  alertLoadPct: 95,            // 载荷利用率告警阈值（%）
};

// 配置项元数据（网页表单与 CLI 共用说明、范围与别名）
const CONFIG_META = {
  port:                { label: '服务端口', type: 'int', min: 1024, max: 65535, aliases: ['service-port', 'serviceport', 'svc-port'] },
  adminPort:           { label: '后台管理端口', type: 'int', min: 1024, max: 65535, aliases: ['admin-port', 'adminport'] },
  serverNote:          { label: '服务器备注（展示给玩家）', type: 'text', minLen: 0, maxLen: 60, aliases: ['note', 'name'] },
  serverMode:          { label: '服务器模式（match 纯匹配 / host 托管一体）', type: 'enum', values: ['match', 'host'], aliases: ['server-mode', 'mode', 'smode'] },
  maxLoad:             { label: '服务器最大载荷（超出排队）', type: 'int', min: 2, max: 100000, aliases: ['max-load', 'maxload', 'load'] },
  maxHostRooms:        { label: '托管模式最大同时房间数', type: 'int', min: 1, max: 64, aliases: ['max-host-rooms', 'maxrooms', 'max-rooms'] },
  connectTimeoutSec:   { label: '连接完成限时（秒）', type: 'int', min: 15, max: 120, aliases: ['connect-timeout', 'ct'] },
  rulesTimeoutSec:     { label: '房主确认规则限时（秒）', type: 'int', min: 10, max: 120, aliases: ['rules-timeout', 'rt'] },
  heartbeatTimeoutSec: { label: '心跳超时判定（秒）', type: 'int', min: 20, max: 180, aliases: ['heartbeat-timeout', 'hb'] },
  maxConnsPerIp:       { label: '单 IP 最大并发连接数', type: 'int', min: 2, max: 200, aliases: ['max-conns-per-ip', 'conns'] },
  msgRatePerSec:       { label: '单连接消息速率上限（条/秒）', type: 'int', min: 10, max: 500, aliases: ['msg-rate', 'rate'] },
  maintenanceEnabled:  { label: '每日维护窗口停新接入', type: 'bool', aliases: ['maintenance', 'maint'] },
  updateTime:          { label: '每日更新时间（HH:MM）', type: 'time', aliases: ['update-time', 'time'] },
  autoUpdate:          { label: '每日自动更新', type: 'bool', aliases: ['auto-update', 'auto'] },

  aclMode:             { label: '黑白名单模式（off / blacklist / whitelist）', type: 'enum', values: ['off', 'blacklist', 'whitelist'], aliases: ['acl-mode', 'aclmode'] },
  aclFailOpen:         { label: 'GeoIP 查询失败时放行', type: 'bool', aliases: ['acl-fail-open', 'failopen'] },
  geoipUrl:            { label: 'GeoIP 查询接口模板（{ip} 占位）', type: 'text', minLen: 8, maxLen: 200, aliases: ['geoip-url', 'geoip'] },

  ddnsEnabled:         { label: 'DDNS 自动更新开关', type: 'bool', aliases: ['ddns', 'ddns-enabled'] },
  ddnsProvider:        { label: 'DDNS 服务商（cloudflare / dnspod / aliyun / webhook）', type: 'enum', values: ['cloudflare', 'dnspod', 'aliyun', 'webhook'], aliases: ['ddns-provider'] },
  ddnsDomain:          { label: 'DDNS 更新域名', type: 'text', minLen: 0, maxLen: 120, aliases: ['ddns-domain'] },
  ddnsCred:            { label: 'DDNS 凭据（敏感，回显打码）', type: 'secret', minLen: 0, maxLen: 200, aliases: ['ddns-cred', 'ddns-key', 'ddns-token'] },
  ddnsWebhookUrl:      { label: 'DDNS Webhook 地址', type: 'text', minLen: 0, maxLen: 300, aliases: ['ddns-webhook'] },
  ddnsIntervalMin:     { label: 'DDNS 检测间隔（分钟）', type: 'int', min: 1, max: 1440, aliases: ['ddns-interval'] },

  clusterEnabled:      { label: '多服务器集群开关（兼容旧版；建议直接用集群角色）', type: 'bool', aliases: ['cluster', 'cluster-enabled'] },
  clusterRole:         { label: '集群角色（none 单机 / master 主服务器 / child 子服务器）', type: 'enum', values: ['none', 'master', 'child'], aliases: ['cluster-role', 'role'] },
  masterUrl:           { label: '子服务器连接的主服务器地址（如 ws://主服IP:8788）', type: 'text', minLen: 0, maxLen: 200, aliases: ['master-url', 'master'] },
  nodeName:            { label: '本节点名称/地域标识', type: 'text', minLen: 0, maxLen: 40, aliases: ['node-name', 'nodename'] },
  nodePublicUrl:       { label: '本节点对外集群地址（ws://IP:端口 或 wss://域名）', type: 'text', minLen: 0, maxLen: 200, aliases: ['node-url', 'public-url', 'node-public-url'] },
  clusterKey:          { label: '集群共享密钥', type: 'secret', minLen: 6, maxLen: 64, aliases: ['cluster-key', 'clusterkey'] },
  clusterSeedsText:    { label: '旧版集群种子地址（兼容字段）', type: 'text', minLen: 0, maxLen: 600, aliases: ['cluster-seeds', 'seeds', 'cluster-seeds-text'] },
  clusterMaxRttMs:     { label: '集群准入延迟红线（ms）', type: 'int', min: 10, max: 2000, aliases: ['cluster-max-rtt', 'cluster-rtt'] },
  clusterMaxLossPct:   { label: '集群准入丢包红线（%）', type: 'int', min: 0, max: 100, aliases: ['cluster-max-loss', 'cluster-loss'] },
  clusterMinScore:     { label: '集群准入综合评分下限（%，丢失/抖动/延迟加权）', type: 'int', min: 0, max: 100, aliases: ['cluster-min-score', 'cluster-score'] },
  clusterUpdateStaggerSec: { label: '集群分批更新错峰间隔（秒）', type: 'int', min: 0, max: 600, aliases: ['cluster-update-stagger'] },
  clusterRetrySec:     { label: '入群被拒自动重试间隔（秒）', type: 'int', min: 5, max: 3600, aliases: ['cluster-retry'] },

  hostSelectStrategy:  { label: '跨服托管选房策略（smart 自动选最优 / queue 原协调者）', type: 'enum', values: ['smart', 'queue'], aliases: ['host-select', 'host-select-strategy'] },
  partyWaitSec:        { label: '约战口令同组等待时间（秒）', type: 'int', min: 0, max: 120, aliases: ['party-wait'] },
  p2pFailoverSec:      { label: '纯匹配单次房主连接等待（秒）', type: 'int', min: 4, max: 60, aliases: ['p2p-failover', 'failover-sec'] },
  p2pMaxHostTries:     { label: '纯匹配最多尝试房主数', type: 'int', min: 1, max: 5, aliases: ['p2p-max-tries'] },

  metricsEnabled:      { label: '开放 Prometheus /metrics 指标', type: 'bool', aliases: ['metrics'] },
  alertEnabled:        { label: '超阈值告警开关', type: 'bool', aliases: ['alert'] },
  alertWebhook:        { label: '告警 Webhook 地址（POST JSON）', type: 'text', minLen: 0, maxLen: 300, aliases: ['alert-url', 'webhook'] },
  alertCooldownSec:    { label: '告警冷却时间（秒）', type: 'int', min: 10, max: 86400, aliases: ['alert-cooldown'] },
  alertCpuPct:         { label: 'CPU 告警阈值（%）', type: 'int', min: 1, max: 100, aliases: ['alert-cpu'] },
  alertMemPct:         { label: '内存告警阈值（%）', type: 'int', min: 1, max: 100, aliases: ['alert-mem'] },
  alertQueueLen:       { label: '排队人数告警阈值（人）', type: 'int', min: 1, max: 100000, aliases: ['alert-queue'] },
  alertLoadPct:        { label: '载荷利用率告警阈值（%）', type: 'int', min: 1, max: 100, aliases: ['alert-load'] },
};

function clampInt(v, min, max, def) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}
function toBool(v, def) {
  if (typeof v === 'boolean') return v;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (['on', 'true', '1', 'yes', '开', '开启', '启用'].includes(s)) return true;
  if (['off', 'false', '0', 'no', '关', '关闭', '禁用'].includes(s)) return false;
  return def;
}
function cleanText(v, maxLen, stripAngle) {
  let s = String(v == null ? '' : v).replace(/[\r\n\t\u0000-\u001f]/g, ' ');
  if (stripAngle !== false) s = s.replace(/[<>]/g, '');
  return s.trim().slice(0, maxLen || 60);
}
function normEnum(v, values, def) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return values.includes(s) ? s : def;
}
function normAclRules(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const r of arr.slice(0, 500)) {
    if (!r || typeof r !== 'object') continue;
    if (r.action !== 'block' && r.action !== 'allow') continue;
    if (!['ip', 'country', 'asn'].includes(r.type)) continue;
    const value = String(r.value || '').slice(0, 60);
    if (!value) continue;
    out.push({
      id: String(r.id || crypto.randomBytes(4).toString('hex')).slice(0, 24),
      action: r.action, type: r.type, value,
      note: cleanText(r.note || '', 40),
      enabled: r.enabled !== false,
      createdAt: Number(r.createdAt) || Date.now(),
      expireAt: Math.max(0, Number(r.expireAt) || 0),
    });
  }
  return out;
}

function normalizeConfig(raw, base) {
  const b = Object.assign({}, DEFAULT_CONFIG, base || {});
  const src = raw || {};
  const port = clampInt(src.port != null ? src.port : b.port, 1024, 65535, 8788);
  const adminPort = clampInt(src.adminPort != null ? src.adminPort : b.adminPort, 1024, 65535, 8789);
  const domRaw = String(src.domain != null ? src.domain : b.domain || '').trim().toLowerCase();
  const nodeIdRaw = String(src.nodeId != null ? src.nodeId : b.nodeId || '').toLowerCase();
  const p2 = port === adminPort ? (port === 8788 ? 8789 : 8788) : port;
  const a2 = (adminPort === port || adminPort === p2) ? (p2 === 8788 ? 8789 : 8788) : adminPort;

  const out = {
    port: p2,
    adminPort: a2,
    domain: validDomain(domRaw) ? domRaw : '',
    httpsPort: clampInt(src.httpsPort != null ? src.httpsPort : b.httpsPort, 1, 65535, 443),
    adminUser: String(src.adminUser != null ? src.adminUser : b.adminUser).trim().slice(0, 32) || 'admin',
    adminPassHash: typeof src.adminPassHash === 'string' && src.adminPassHash.startsWith('scrypt$') ? src.adminPassHash : b.adminPassHash,
    authEpoch: clampInt(src.authEpoch != null ? src.authEpoch : b.authEpoch, 1, 1e9, b.authEpoch),
    serverNote: cleanText(src.serverNote != null ? src.serverNote : b.serverNote, 60),
    connectTimeoutSec: clampInt(src.connectTimeoutSec != null ? src.connectTimeoutSec : b.connectTimeoutSec, 15, 120, b.connectTimeoutSec),
    rulesTimeoutSec: clampInt(src.rulesTimeoutSec != null ? src.rulesTimeoutSec : b.rulesTimeoutSec, 10, 120, b.rulesTimeoutSec),
    heartbeatTimeoutSec: clampInt(src.heartbeatTimeoutSec != null ? src.heartbeatTimeoutSec : b.heartbeatTimeoutSec, 20, 180, b.heartbeatTimeoutSec),
    maxConnsPerIp: clampInt(src.maxConnsPerIp != null ? src.maxConnsPerIp : b.maxConnsPerIp, 2, 200, b.maxConnsPerIp),
    msgRatePerSec: clampInt(src.msgRatePerSec != null ? src.msgRatePerSec : b.msgRatePerSec, 10, 500, b.msgRatePerSec),
    maintenanceEnabled: toBool(src.maintenanceEnabled != null ? src.maintenanceEnabled : b.maintenanceEnabled, b.maintenanceEnabled),
    updateTime: validTime(src.updateTime != null ? src.updateTime : b.updateTime) || b.updateTime || '00:00',
    autoUpdate: toBool(src.autoUpdate != null ? src.autoUpdate : b.autoUpdate, b.autoUpdate),
    lastAutoDate: String(src.lastAutoDate != null ? src.lastAutoDate : b.lastAutoDate).slice(0, 16),

    serverMode: normEnum(src.serverMode != null ? src.serverMode : b.serverMode, ['match', 'host'], b.serverMode || 'match'),
    maxHostRooms: clampInt(src.maxHostRooms != null ? src.maxHostRooms : b.maxHostRooms, 1, 64, b.maxHostRooms),
    maxLoad: clampInt(src.maxLoad != null ? src.maxLoad : b.maxLoad, 2, 100000, b.maxLoad),

    aclMode: normEnum(src.aclMode != null ? src.aclMode : b.aclMode, ['off', 'blacklist', 'whitelist'], b.aclMode || 'off'),
    aclFailOpen: toBool(src.aclFailOpen != null ? src.aclFailOpen : b.aclFailOpen, b.aclFailOpen),
    geoipUrl: cleanText(src.geoipUrl != null ? src.geoipUrl : b.geoipUrl, 200, false) || DEFAULT_CONFIG.geoipUrl,
    aclRules: normAclRules(src.aclRules != null ? src.aclRules : b.aclRules),

    ddnsEnabled: toBool(src.ddnsEnabled != null ? src.ddnsEnabled : b.ddnsEnabled, b.ddnsEnabled),
    ddnsProvider: normEnum(src.ddnsProvider != null ? src.ddnsProvider : b.ddnsProvider, ['cloudflare', 'dnspod', 'aliyun', 'webhook'], b.ddnsProvider || 'webhook'),
    ddnsDomain: cleanText(src.ddnsDomain != null ? src.ddnsDomain : b.ddnsDomain, 120, false).toLowerCase(),
    ddnsCred: String(src.ddnsCred != null ? src.ddnsCred : b.ddnsCred || '').replace(/[\r\n]/g, '').slice(0, 200),
    ddnsWebhookUrl: cleanText(src.ddnsWebhookUrl != null ? src.ddnsWebhookUrl : b.ddnsWebhookUrl, 300, false),
    ddnsIntervalMin: clampInt(src.ddnsIntervalMin != null ? src.ddnsIntervalMin : b.ddnsIntervalMin, 1, 1440, b.ddnsIntervalMin),
    ddnsLastIp: String(src.ddnsLastIp != null ? src.ddnsLastIp : b.ddnsLastIp || '').slice(0, 50),

    clusterEnabled: toBool(src.clusterEnabled != null ? src.clusterEnabled : b.clusterEnabled, b.clusterEnabled),
    clusterRole: 'none',
    masterUrl: normalizeWsText(src.masterUrl != null ? src.masterUrl : b.masterUrl),
    nodeId: /^[a-f0-9]{8,24}$/.test(nodeIdRaw) ? nodeIdRaw : '',
    nodeName: cleanText(src.nodeName != null ? src.nodeName : b.nodeName, 40),
    nodePublicUrl: normalizeWsText(src.nodePublicUrl != null ? src.nodePublicUrl : b.nodePublicUrl),
    clusterKey: String(src.clusterKey != null ? src.clusterKey : b.clusterKey || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64),
    clusterSeedsText: cleanText(src.clusterSeedsText != null ? src.clusterSeedsText : b.clusterSeedsText, 600, false),
    clusterMaxRttMs: clampInt(src.clusterMaxRttMs != null ? src.clusterMaxRttMs : b.clusterMaxRttMs, 10, 2000, b.clusterMaxRttMs),
    clusterMaxLossPct: clampInt(src.clusterMaxLossPct != null ? src.clusterMaxLossPct : b.clusterMaxLossPct, 0, 100, b.clusterMaxLossPct),
    clusterMinScore: clampInt(src.clusterMinScore != null ? src.clusterMinScore : b.clusterMinScore, 0, 100, b.clusterMinScore != null ? b.clusterMinScore : 75),
    clusterUpdateStaggerSec: clampInt(src.clusterUpdateStaggerSec != null ? src.clusterUpdateStaggerSec : b.clusterUpdateStaggerSec, 0, 600, b.clusterUpdateStaggerSec != null ? b.clusterUpdateStaggerSec : 30),
    clusterRetrySec: clampInt(src.clusterRetrySec != null ? src.clusterRetrySec : b.clusterRetrySec, 5, 3600, b.clusterRetrySec),

    dataLogEnabled: toBool(src.dataLogEnabled != null ? src.dataLogEnabled : b.dataLogEnabled, true),
    dataRetentionDays: clampInt(src.dataRetentionDays != null ? src.dataRetentionDays : b.dataRetentionDays, 1, 30, b.dataRetentionDays != null ? b.dataRetentionDays : 30),
    dataMaxMB: clampInt(src.dataMaxMB != null ? src.dataMaxMB : b.dataMaxMB, 10, 5000, b.dataMaxMB != null ? b.dataMaxMB : 200),
    hostSelectStrategy: normEnum(src.hostSelectStrategy != null ? src.hostSelectStrategy : b.hostSelectStrategy, ['smart', 'queue'], b.hostSelectStrategy || 'smart'),
    partyWaitSec: clampInt(src.partyWaitSec != null ? src.partyWaitSec : b.partyWaitSec, 0, 120, b.partyWaitSec != null ? b.partyWaitSec : 10),
    p2pFailoverSec: clampInt(src.p2pFailoverSec != null ? src.p2pFailoverSec : b.p2pFailoverSec, 4, 60, b.p2pFailoverSec != null ? b.p2pFailoverSec : 9),
    p2pMaxHostTries: clampInt(src.p2pMaxHostTries != null ? src.p2pMaxHostTries : b.p2pMaxHostTries, 1, 5, b.p2pMaxHostTries != null ? b.p2pMaxHostTries : 3),

    metricsEnabled: toBool(src.metricsEnabled != null ? src.metricsEnabled : b.metricsEnabled, b.metricsEnabled !== false),
    alertEnabled: toBool(src.alertEnabled != null ? src.alertEnabled : b.alertEnabled, false),
    alertWebhook: cleanText(src.alertWebhook != null ? src.alertWebhook : b.alertWebhook, 300, false),
    alertCooldownSec: clampInt(src.alertCooldownSec != null ? src.alertCooldownSec : b.alertCooldownSec, 10, 86400, b.alertCooldownSec != null ? b.alertCooldownSec : 300),
    alertCpuPct: clampInt(src.alertCpuPct != null ? src.alertCpuPct : b.alertCpuPct, 1, 100, b.alertCpuPct != null ? b.alertCpuPct : 90),
    alertMemPct: clampInt(src.alertMemPct != null ? src.alertMemPct : b.alertMemPct, 1, 100, b.alertMemPct != null ? b.alertMemPct : 90),
    alertQueueLen: clampInt(src.alertQueueLen != null ? src.alertQueueLen : b.alertQueueLen, 1, 100000, b.alertQueueLen != null ? b.alertQueueLen : 30),
    alertLoadPct: clampInt(src.alertLoadPct != null ? src.alertLoadPct : b.alertLoadPct, 1, 100, b.alertLoadPct != null ? b.alertLoadPct : 95),
  };
  return resolveClusterRole(src, b, out);
}

function normalizeWsText(v) {
  let s = String(v == null ? '' : v).trim();
  if (!s) return '';
  s = s.replace(/[\u0000-\u001f]/g, '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  if (!/^wss?:\/\//i.test(s)) s = 'ws://' + s;
  s = s.replace(/\/+$/, '').replace(/\/cluster$/i, '');
  return s.slice(0, 200);
}

// 集群角色与兼容开关整理（raw 里显式指定优先；旧版仅有 clusterEnabled/clusterSeedsText 时自动迁移）
function resolveClusterRole(src, b, out) {
  const hasRole = src.clusterRole != null && src.clusterRole !== '';
  const hasEn = src.clusterEnabled !== undefined;
  const hasMaster = src.masterUrl != null && String(src.masterUrl).trim() !== '';
  const hasSeeds = src.clusterSeedsText != null && String(src.clusterSeedsText).trim() !== '';
  let role = hasRole ? (['none', 'master', 'child'].includes(String(src.clusterRole).toLowerCase()) ? String(src.clusterRole).toLowerCase() : 'none') : null;
  if (!role) {
    if (hasEn) {
      const en = toBool(src.clusterEnabled, false);
      if (!en) role = 'none';
      else if (out.masterUrl || out.clusterSeedsText) role = 'child';
      else role = 'master';
    } else if (b.clusterRole && b.clusterRole !== 'none' && !hasMaster && !hasSeeds) {
      role = b.clusterRole;
    } else if (b.clusterEnabled || out.clusterSeedsText) {
      // 旧配置迁移：clusterEnabled=true + 有种子 → 子服，否则主服
      role = (out.masterUrl || out.clusterSeedsText) ? 'child' : 'master';
    } else {
      role = 'none';
    }
  }
  if (role === 'child' && !out.masterUrl && out.clusterSeedsText) {
    out.masterUrl = normalizeWsText(String(out.clusterSeedsText).split(/[,;\s]+/).filter(Boolean)[0] || '');
  }
  out.clusterRole = role;
  out.clusterEnabled = role !== 'none';
  return out;
}

function validDomain(v) {
  const s = String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').split(':')[0];
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s) && !/^[0-9.]+$/.test(s);
}
function cleanDomainInput(v) {
  return String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').split(':')[0];
}
function validTime(v) {
  const m = String(v || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

function resolveConfigKey(key) {
  const k = String(key || '').trim();
  if (CONFIG_META[k]) return k;
  const lk = k.toLowerCase();
  for (const name in CONFIG_META) {
    const meta = CONFIG_META[name];
    if (name.toLowerCase() === lk || meta.aliases.some((a) => a.toLowerCase() === lk)) return name;
  }
  return null;
}

function parseConfigValue(key, value) {
  const meta = CONFIG_META[key];
  if (!meta) throw new Error('不支持修改的配置项：' + key);
  if (meta.type === 'int') {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(meta.label + ' 必须是数字');
    const r = Math.round(n);
    if (r < meta.min || r > meta.max) throw new Error(meta.label + ' 必须在 ' + meta.min + '~' + meta.max + ' 之间');
    return r;
  }
  if (meta.type === 'bool') {
    const b = toBool(value, null);
    if (b === null) throw new Error(meta.label + ' 请填 on/off（或 true/false）');
    return b;
  }
  if (meta.type === 'time') {
    const t = validTime(value);
    if (!t) throw new Error('时间格式必须是 HH:MM（24 小时制，例如 00:00 或 04:30）');
    return t;
  }
  if (meta.type === 'enum') {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    if (!meta.values.includes(v)) throw new Error(meta.label + ' 只能是：' + meta.values.join(' / '));
    return v;
  }
  if (meta.type === 'secret') {
    return String(value == null ? '' : value).replace(/[\r\n]/g, '').trim().slice(0, meta.maxLen || 200);
  }
  return cleanText(value, meta.maxLen || 60, key !== 'nodePublicUrl' && key !== 'geoipUrl');
}

function hashPassword(pass) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pass), salt, 32).toString('hex');
  return 'scrypt$' + salt + '$' + h;
}
function verifyPassword(pass, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = parts[1], expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(pass), salt, 32);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (e) { return false; }
}

function readConfigFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return normalizeConfig(raw);
  } catch (e) { return null; }
}

function writeConfigToDisk(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o755 });
  const tmp = CONFIG_PATH + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, CONFIG_PATH);
}

function ensureConfigOnDisk() {
  let cfg = readConfigFromDisk();
  if (cfg) {
    if (!cfg.adminPassHash) { cfg.adminPassHash = hashPassword('admin'); writeConfigToDisk(cfg); }
    return cfg;
  }
  cfg = normalizeConfig({});
  cfg.adminPassHash = hashPassword('admin');
  try { writeConfigToDisk(cfg); } catch (e) { /* 无写权限时内存运行 */ }
  return cfg;
}

function maintenanceStartMinutes(updateTime) {
  const t = validTime(updateTime) || '00:00';
  const [h, m] = t.split(':').map(Number);
  return (((h * 60 + m) - 5) % 1440 + 1440) % 1440;
}
function localDateStr(d) {
  const dt = d || new Date();
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

// 统一网络质量评分（0~100%，越接近 100 越好）
// 三项各自 0~100 分后加权：丢包 60% > 抖动 28% > 延迟 12%
// 单位扣分：1% 丢包 = 1.8 分，1ms 抖动 = 0.42 分，1ms 延迟 = 0.06 分（比例 30 : 7 : 1）
// 与前端 js/mm.js 的 netScore() 保持完全一致
function netScoreOf(st) {
  const o = st || {};
  const loss = Math.max(0, Number(o.loss) || 0);
  const jitter = Math.max(0, Number(o.jitter) || 0);
  const rtt = Math.max(0, Number(o.rtt) || 0);
  if (loss >= 100 || rtt >= 90000) return 0;
  const lossS = Math.max(0, 100 - loss * 3);
  const jitterS = Math.max(0, 100 - jitter * 1.5);
  const rttS = Math.max(0, 100 - rtt * 0.5);
  return Math.round((lossS * 0.60 + jitterS * 0.28 + rttS * 0.12) * 10) / 10;
}

// 由按序 RTT 样本计算抖动（相邻往返时间差的均值，ms）
function jitterOf(rttList) {
  const a = (rttList || []).filter((x) => Number.isFinite(x) && x >= 0);
  if (a.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < a.length; i++) sum += Math.abs(a[i] - a[i - 1]);
  return Math.round((sum / (a.length - 1)) * 10) / 10;
}

module.exports = {
  CONFIG_PATH, DEFAULT_CONFIG, CONFIG_META,
  normalizeConfig, resolveConfigKey, parseConfigValue,
  hashPassword, verifyPassword, readConfigFromDisk, writeConfigToDisk, ensureConfigOnDisk,
  maintenanceStartMinutes, validTime, localDateStr, validDomain, cleanDomainInput,
  netScoreOf, jitterOf,
};
