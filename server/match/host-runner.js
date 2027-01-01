// 苍穹对决 · 托管一体房主运行器（服务器担任房主：自动选图、分队、权威物理与仲裁）
//
// 设计要点：
//   · 不在 Node 里重写一套游戏逻辑，而是启动本机无头 Chromium，运行游戏原版的房主页面（?dedicated=1）。
//   · 该页面启用 isRefHost（纯裁判房主：不占玩家名额、本地假人不复活不参战不广播，只跑真实物理/命中/比分/回合）。
//   · 每个对局房间对应浏览器里的一个独立标签页；Node 与标签页之间通过回环 WS 控制与桥接玩家帧。
//   · 玩家通过 /play WebSocket（WSS 直连或跨服中继）接入，帧原样桥接到房主页面对应的 WsNet，与 wireNet 完全兼容。

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const { acceptWsUpgrade, httpReject } = require('./wsutil.js');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
};

function rndHex(n) { return crypto.randomBytes(n).toString('hex'); }

// 纯 Node 解包 tar.gz（只解普通文件与目录，严格防路径穿越）
function extractTarGzToDir(tgzPath, destDir) {
  const buf = zlib.gunzipSync(fs.readFileSync(tgzPath));
  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  let off = 0, files = 0;
  while (off + 512 <= buf.length) {
    const block = buf.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;
    const nameRaw = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const name = prefix ? prefix + '/' + nameRaw : nameRaw;
    const sizeStr = block.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr || '0', 8) || 0;
    const type = String.fromCharCode(block[156] || 48);
    off += 512;
    const rel = name.replace(/^\.\//, '');
    const target = path.resolve(root, rel);
    if (!target.startsWith(root + path.sep) && target !== root) throw new Error('压缩包包含非法路径：' + rel);
    if (type === '5' || rel.endsWith('/')) {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === '0' || type === '\0' || type === '7') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf.subarray(off, off + size));
      files++;
    }
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

function findChrome() {
  const cands = [];
  if (process.env.MM_CHROME) cands.push(process.env.MM_CHROME);
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const la = process.env['LOCALAPPDATA'] || '';
    cands.push(
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      la ? path.join(la, 'Google\\Chrome\\Application\\chrome.exe') : '',
      path.join(pf, 'Chromium\\Application\\chrome.exe'),
    );
    // WorkBuddy / agent-browser 自带 Chrome 作为兜底
    try {
      const base = path.join(require('os').homedir(), '.agent-browser', 'browsers');
      if (fs.existsSync(base)) {
        for (const d of fs.readdirSync(base).filter((x) => x.startsWith('chrome-')).sort().reverse()) {
          cands.push(path.join(base, d, 'chrome.exe'));
        }
      }
    } catch (e) {}
  } else {
    const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of paths) {
      for (const nm of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
        cands.push(path.join(dir, nm));
      }
    }
    cands.push('/usr/bin/google-chrome', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
    // Playwright 缓存目录兜底
    try {
      const pdir = path.join(require('os').homedir(), '.cache', 'ms-playwright');
      if (fs.existsSync(pdir)) {
        for (const d of fs.readdirSync(pdir).filter((x) => x.startsWith('chromium')).sort().reverse()) {
          cands.push(path.join(pdir, d, 'chrome-linux', 'chrome'), path.join(pdir, d, 'chrome-linux64', 'chrome'));
        }
      }
    } catch (e) {}
  }
  for (const p of cands) {
    try { if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) {}
  }
  return '';
}

class HostRunner {
  constructor(ctx) {
    this.ctx = ctx;   // { getConfig, log, onRoomClosed }
    this.appDir = process.env.MM_APP_DIR || (process.platform === 'win32' ? path.join(require('os').tmpdir(), 'skyduel-match-local') : '/opt/skyduel-match');
    this.rooms = new Map();
    this.pool = [];               // 预热就绪页 [{ targetId, ctl, ready, assigned }]
    this._poolTids = new Map();    // pid -> targetId
    this._pendingPools = new Map(); // pid -> { ts, targetId } 已开标签但尚未连上 WS 的在途预热页        // roomId -> room { id, gm, size, mt, kt, targetId, token, ctl, links: Map(slotKey, ws), players: Map(slotKey, { conn, opened }), readyAt, lastActiveAt, started }
    this.chromeProc = null;
    this.debugPort = 0;
    this.startingChrome = null;
    this.bridgeServer = null;
    this.bridgePort = 0;
    this.bridgeReadyPromise = null;
    this.lastError = '';
    this.lastChromeLog = '';
    this.totalRoomsCreated = 0;
    this._sweepTimer = setInterval(() => { try { this._sweep(); } catch (e) {} }, 3000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  gameDir() {
    if (process.env.MM_GAME_DIR) return process.env.MM_GAME_DIR;
    return path.join(this.appDir, 'game');
  }

  bundlePath() {
    const p1 = path.join(__dirname, 'game-bundle.tar.gz');
    if (fs.existsSync(p1)) return p1;
    return path.join(this.appDir, 'game-bundle.tar.gz');
  }

  bundleSha() {
    const p = this.bundlePath();
    if (!fs.existsSync(p)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  }

  gameBundleReady() {
    if (process.env.MM_GAME_DIR) {
      return fs.existsSync(path.join(this.gameDir(), 'play', 'index.html'));
    }
    const gd = this.gameDir();
    if (!fs.existsSync(path.join(gd, 'play', 'index.html')) || !fs.existsSync(path.join(gd, 'js', 'config.js'))) return false;
    const stamp = path.join(gd, '.bundle-sha256');
    const want = this.bundleSha();
    if (!want) return true;
    try { return fs.readFileSync(stamp, 'utf8').trim() === want; } catch (e) { return false; }
  }

  ensureGameExtracted() {
    if (process.env.MM_GAME_DIR) return { ok: this.gameBundleReady() };
    if (this.gameBundleReady()) return { ok: true };
    const bp = this.bundlePath();
    if (!fs.existsSync(bp)) return { ok: false, msg: '缺少 game-bundle.tar.gz（请先执行 sudo skyduel-match update 拉取）' };
    try {
      const gd = this.gameDir();
      const n = extractTarGzToDir(bp, gd);
      fs.writeFileSync(path.join(gd, '.bundle-sha256'), this.bundleSha() + '\n', 'utf8');
      this.ctx.log('[host] 已解包游戏静态包，共 ' + n + ' 个文件');
      return { ok: true };
    } catch (e) {
      return { ok: false, msg: '解包 game-bundle.tar.gz 失败：' + (e.message || e) };
    }
  }

  chromePath() { return findChrome(); }

  _sweep() {
    const now = Date.now();
    for (const [id, r] of this.rooms) {
      if (r.closing) continue;
      let alive = 0;
      for (const [, entry] of r.players) if (entry.conn && !entry.conn.closed) alive++;
      if (alive === 0) {
        // 从未连进过任何玩家的房间给 60s 接入宽限；曾有玩家连入后清零则给 15s 重连宽限
        const grace = r.everHadPlayer ? 15000 : 60000;
        if (!r.emptySince) r.emptySince = now;
        if (now - r.emptySince >= grace && (r.everHadPlayer || now - r.createdAt >= 60000)) {
          this.closeRoom(id, "所有玩家已离开，自动回收");
          continue;
        }
      } else {
        r.everHadPlayer = true;
        r.emptySince = 0;
      }
      if (r.matchEnded && r.matchEndAt && now - r.matchEndAt > 150000) {
        this.closeRoom(id, "结算后超时未重赛");
        continue;
      }
    }
  }

  status() {
    const list = [...this.rooms.values()].map((r) => ({
      id: r.id, gm: r.gm, size: r.size, mt: r.mt, kt: r.kt,
      players: [...r.players.values()].filter((p) => p.conn && !p.conn.closed).length,
      started: !!r.started, matchEnded: !!r.matchEnded,
      createdAt: r.createdAt,
    }));
    return {
      prewarmReady: this.pool.filter((e) => e.ready && !e.assigned).length,
      chromePath: findChrome(),
      chromeRunning: !!(this.chromeProc && this.chromeProc.exitCode === null),
      gameBundleReady: this.gameBundleReady(),
      gameDir: this.gameDir(),
      activeRooms: this.rooms.size,
      totalRoomsCreated: this.totalRoomsCreated,
      lastError: this.lastError,
      rooms: list,
    };
  }

  // ---------------- 回环桥接服务器（静态文件 + 房主页控制/回传 WS） ----------------
  startBridge() {
    if (this.bridgeReadyPromise) return this.bridgeReadyPromise;
    this.bridgeReadyPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        try { this._serveStatic(req, res); } catch (e) { res.writeHead(500); res.end('err'); }
      });
      srv.on('upgrade', (req, socket, head) => {
        let u;
        try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { socket.destroy(); return; }
        if (u.pathname === '/host-pool') {
          const c = acceptWsUpgrade(req, socket, head, { ip: '127.0.0.1' });
          if (!c) return;
          const pidKey = u.searchParams.get('pid') || '';
          this._pendingPools.delete(pidKey);
          const entry = { targetId: this._poolTids.get(pidKey) || '', pid: pidKey, ctl: c, ready: false, assigned: false };
          this._poolTids.delete(pidKey);
          this.pool.push(entry);
          c.onMessage = (txt) => {
            let d; try { d = JSON.parse(txt); } catch (e) { return; }
            if (d.t === 'poolHello') { entry.ready = true; this.ctx.log('[host] 预热房间页已就绪（当前热池 ' + this.pool.filter(x => x.ready && !x.assigned).length + ' 个）'); }
            else if (entry.room) this._onHostCtl(entry.room, d);
          };
          c.onClose = () => {
            this.pool = this.pool.filter((x) => x !== entry);
            if (entry.room && entry.room.ctl === c) entry.room.ctl = null;
          };
          return;
        }
        if (u.pathname === '/host-ctl') {
          const room = this.rooms.get(u.searchParams.get('room') || '');
          const token = u.searchParams.get('token') || '';
          if (!room || room.token !== token) { httpReject(socket, 403, 'bad token'); return; }
          const c = acceptWsUpgrade(req, socket, head, { ip: '127.0.0.1' });
          if (!c) return;
          room.ctl = c;
          c.onMessage = (txt) => {
            let d; try { d = JSON.parse(txt); } catch (e) { return; }
            this._onHostCtl(room, d);
          };
          c.onClose = () => { if (room.ctl === c) room.ctl = null; };
          // 若房主页已准备好初始化参数则补发
          if (room.cfgSent === false && room.wantInit) { c.send(Object.assign({ t: 'initRoom' }, room.wantInit)); room.cfgSent = true; }
          if (room._resolveCtlReady) { room._resolveCtlReady(); room._resolveCtlReady = null; }
          return;
        }
        if (u.pathname === '/host-link') {
          const room = this.rooms.get(u.searchParams.get('room') || '');
          const token = u.searchParams.get('token') || '';
          const slot = u.searchParams.get('slot') || '';
          if (!room || room.token !== token || !slot) { httpReject(socket, 403, 'bad token'); return; }
          const c = acceptWsUpgrade(req, socket, head, { ip: '127.0.0.1' });
          if (!c) return;
          this._attachHostLink(room, slot, c);
          return;
        }
        httpReject(socket, 404, 'not found');
      });
      srv.listen(0, '127.0.0.1', () => {
        this.bridgeServer = srv;
        this.bridgePort = srv.address().port;
        resolve(srv);
      });
      srv.on('error', (e) => { this.bridgeReadyPromise = null; reject(e); });
    });
    return this.bridgeReadyPromise;
  }

  _serveStatic(req, res) {
    let u = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (u.endsWith('/')) u += 'index.html';
    const root = path.resolve(this.gameDir());
    const abs = path.resolve(root, '.' + u);
    if (!abs.startsWith(root + path.sep) && abs !== root) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(abs, (err, data) => {
      if (err) { res.writeHead(404); res.end('404'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    });
  }

  _onHostCtl(room, d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'hostHello') {
      // initRoom 在 openRoom 里按需发送
      if (room.wantInit && !room.cfgSent && room.ctl) {
        room.ctl.send(Object.assign({ t: 'initRoom' }, room.wantInit));
        room.cfgSent = true;
      }
      return;
    }
    if (d.t === 'roomReady') {
      room.ready = true;
      if (room._resolveInit) { room._resolveInit(true); room._resolveInit = null; }
      return;
    }
    if (d.t === 'status') {
      room.started = !!d.started;
      if (d.matchEnded && !room.matchEnded) room.matchEndAt = Date.now();
      else if (!d.matchEnded) room.matchEndAt = 0;
      room.matchEnded = !!d.matchEnded;
      room.lastStatus = d;
      room.lastActiveAt = Date.now();
      if (d.closeRoom) {
        // 房主页主动请求回收（如全员离开、空房超时）
        this.closeRoom(room.id, d.reason || '房间已结束');
      }
      return;
    }
    if (d.t === 'hostError') {
      this.ctx.log('[host-page ERROR]', d.msg);
      this.lastError = d.msg || '';
      return;
    }
    if (d.t === 'hostLog') {
      this.ctx.log('[host-page]', d.msg);
    }
  }

  // 房主页的某玩家链路接入：与玩家公网/隧道 WS 配对成双向管道
  _attachHostLink(room, slot, hConn) {
    const prev = room.links.get(slot);
    if (prev && prev !== hConn && !prev.closed) { try { prev.close(); } catch (e) {} }
    room.links.set(slot, hConn);
    hConn._slot = slot;

    hConn.onMessage = (txt) => {
      // 管道尚未建立前由桥接端负责发送 {c:'o'}；这里只透传帧
      const slotEntry = room.players.get(slot);
      if (slotEntry && slotEntry.conn && !slotEntry.conn.closed && slotEntry.paired) {
        try { slotEntry.conn.send(txt); } catch (e) {}
      }
    };
    hConn.onClose = () => {
      if (room.links.get(slot) === hConn) {
        room.links.delete(slot);
        const slotEntry = room.players.get(slot);
        if (slotEntry && slotEntry.conn && !slotEntry.conn.closed && !room.closing) {
          // 房主侧断开该玩家（如被踢/结束）→ 通知对端并关闭玩家连接
          try { slotEntry.conn.send({ c: 'x' }); } catch (e) {}
          try { slotEntry.conn.close(1000, '连接已断开'); } catch (e) {}
        }
      }
    };
    this._tryPair(room, slot);
  }

  _attachPlayerToRoom(room, slot, pConn, playerName) {
    // 同一玩家重复连入：关闭旧连接
    const old = room.players.get(slot);
    if (old && old.conn && old.conn !== pConn && !old.conn.closed) {
      try { old.conn.close(1000, '重新连接'); } catch (e) {}
    }
    const entry = old || { key: slot };
    entry.conn = pConn;
    entry.playerName = playerName || '';
    entry.paired = false;
    entry.queueToHost = [];
    entry.readySent = false;
    room.players.set(slot, entry);
    room.lastActiveAt = Date.now();
    room.everHadPlayer = true;
    room.emptySince = 0;

    pConn._slot = slot;
    pConn.onMessage = (txt) => {
      const hConn = room.links.get(slot);
      if (entry.paired && hConn && !hConn.closed) {
        try { hConn.send(txt); } catch (e) {}
      } else {
        if (entry.queueToHost.length < 100) entry.queueToHost.push(txt);
      }
    };
    const onGone = () => {
      if (entry.conn !== pConn) return;
      const hConn = room.links.get(slot);
      if (hConn && !hConn.closed) { try { hConn.send({ c: 'x' }); } catch (e) {} }
      // 通知房主页控制通道玩家离开
      if (room.ctl && !room.ctl.closed) room.ctl.send({ t: 'playerLeft', slot });
    };
    pConn.onClose = onGone;

    // 若房主页还没有该 slot 的回传链路，通知房主页建立
    const hConn = room.links.get(slot);
    if (!hConn || hConn.closed) {
      if (room.ctl && !room.ctl.closed) room.ctl.send({ t: 'openLink', slot });
    }
    this._tryPair(room, slot);
  }

  _tryPair(room, slot) {
    const entry = room.players.get(slot);
    const hConn = room.links.get(slot);
    if (!entry || !entry.conn || entry.conn.closed || !hConn || hConn.closed || entry.paired) return;
    entry.paired = true;
    // 通知两端通道已就绪（触发两侧 WsNet.onOpen → 玩家自动发 hello）
    try { entry.conn.send({ c: 'o' }); } catch (e) {}
    try { hConn.send({ c: 'o' }); } catch (e) {}
    for (const m of entry.queueToHost || []) { try { hConn.send(m); } catch (e) {} }
    entry.queueToHost = [];
    entry.readySent = true;
    if (room.ctl && !room.ctl.closed) room.ctl.send({ t: 'linkPaired', slot });
  }

  // 外部接口：把一条玩家 WS 连接（本机 /play 或跨服 /cluster-pipe）接到指定房间槽位
  attachPlayerSocket(roomId, slotKey, conn, playerName) {
    const room = this.rooms.get(String(roomId || ''));
    if (!room || room.closing) {
      try { conn.send({ t: 'err', msg: '对局房间不存在或已结束' }); } catch (e) {}
      try { conn.close(4004, '对局房间不存在或已结束'); } catch (e) {}
      return false;
    }
    if (!slotKey || (room.expectedSlots && room.expectedSlots.length && !room.expectedSlots.includes(slotKey))) {
      try { conn.close(4003, '无效的玩家连接凭证'); } catch (e) {}
      return false;
    }
    this._attachPlayerToRoom(room, slotKey, conn, playerName);
    return true;
  }

  // ---------------- Chrome 进程与标签页管理 ----------------
  async ensureChrome() {
    if (this.chromeProc && this.chromeProc.exitCode === null && this.debugPort) return true;
    if (this.startingChrome) return this.startingChrome;

    this.startingChrome = (async () => {
      const chromeBin = findChrome();
      if (!chromeBin) {
        this.lastError = '未找到 Chrome/Chromium 浏览器，无法启用托管房主（请执行 sudo skyduel-match host-setup 安装 Chrome）';
        throw new Error(this.lastError);
      }
      await this.startBridge();
      const profDir = path.join(this.appDir, 'chrome-profile');
      try { fs.mkdirSync(profDir, { recursive: true }); } catch (e) {}
      const args = [
        '--headless=new', '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
        '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--mute-audio',
        '--window-size=640,360', '--remote-debugging-port=0', '--user-data-dir=' + profDir, 'about:blank',
      ];
      this.ctx.log('[host] 启动无头 Chrome：' + chromeBin);
      const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.chromeProc = proc;
      if (!this._exitHookBound) {
        this._exitHookBound = true;
        process.on('exit', () => {
          try {
            if (this.chromeProc && this.chromeProc.pid) {
              if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(this.chromeProc.pid), '/T', '/F'], { stdio: 'ignore' });
              else process.kill(this.chromeProc.pid, 'SIGKILL');
            }
          } catch (e) {}
        });
      }

      const wsUrl = await new Promise((resolve, reject) => {
        let buf = '', done = false;
        const to = setTimeout(() => { if (!done) { done = true; try { proc.kill('SIGKILL'); } catch (e) {} reject(new Error('Chrome 启动超时（20s 未输出 DevTools 地址）：' + this.lastChromeLog.slice(-300))); } }, 20000);
        const onData = (d) => {
          buf += d.toString('utf8');
          if (buf.length > 64000) buf = buf.slice(-32000);
          const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m && !done) { done = true; clearTimeout(to); resolve(m[1]); }
        };
        proc.stderr.on('data', onData);
        proc.stdout.on('data', onData);
        proc.on('exit', (code) => { if (!done) { done = true; clearTimeout(to); reject(new Error('Chrome 提前退出 code=' + code)); } });
      });

      const m = wsUrl.match(/^ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (!m) throw new Error('无法解析 Chrome DevTools 地址：' + wsUrl);
      this.debugPort = Number(m[1]);
      proc.on('exit', () => {
        if (this.chromeProc === proc) {
          this.ctx.log('[host] 无头 Chrome 进程退出，清理所有托管房间');
          for (const rid of [...this.rooms.keys()]) this.closeRoom(rid, '托管引擎重启，对局已结束', true);
          this.chromeProc = null; this.debugPort = 0;
        }
      });
      this.ctx.log('[host] Chrome 已就绪（调试端口 ' + this.debugPort + '）');
      return true;
    })();

    try { return await this.startingChrome; }
    finally { this.startingChrome = null; }
  }

  async _newTab(url) {
    const debugUrl = 'http://127.0.0.1:' + this.debugPort + '/json/new?' + encodeURIComponent(url);
    const doReq = (method) => new Promise((resolve, reject) => {
      const req = http.request(debugUrl, { method, timeout: 8000 }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('Chrome /json/new 响应解析失败：' + b.slice(0, 200))); }
          } else reject(new Error('HTTP ' + res.statusCode));
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (e) {} });
      req.end();
    });
    try { return await doReq('PUT'); } catch (e) { return await doReq('GET'); }
  }

  _closeTab(targetId) {
    if (!targetId || !this.debugPort) return;
    try {
      const req = http.request('http://127.0.0.1:' + this.debugPort + '/json/close/' + encodeURIComponent(targetId), { method: 'GET', timeout: 4000 }, (res) => { res.resume(); });
      req.on('error', () => {});
      req.end();
    } catch (e) {}
  }

  // 预创建预热页（数量上限 2 或 maxHostRooms 较小者），仅服务器处于 host 模式时由外部调用维持
  async ensurePrewarm(wantCount) {
    if (process.env.MM_NO_PREWARM === '1' || this._prewarmStarting) return;
    const maxKeep = Math.max(0, Math.min(1, wantCount != null ? Math.min(1, wantCount) : 1));
    // 清理断开/失效预热项，和超过 150s 仍未加载完成的僵尸在途预热标签（关闭其 targetId 释放内存）
    const now = Date.now();
    this.pool = this.pool.filter((e) => !e.assigned && e.ctl && !e.ctl.closed);
    for (const [pid, info] of [...this._pendingPools]) {
      if (now - info.ts > 150000) {
        if (info.targetId) this._closeTab(info.targetId);
        this._pendingPools.delete(pid);
      }
    }
    const liveCount = this.pool.filter((e) => !e.assigned).length + this._pendingPools.size;
    if (liveCount >= maxKeep) return;
    this._prewarmStarting = true;
    try {
      await this.ensureChrome();
      await this.startBridge();
      for (let i = liveCount; i < maxKeep; i++) {
        const pid = 'p_' + rndHex(4);
        // 先占位登记在途，防止下一次维护巡检重复开页
        this._pendingPools.set(pid, { ts: Date.now(), targetId: '' });
        try {
          const pageUrl = 'http://127.0.0.1:' + this.bridgePort + '/play/index.html?dedicated=1&pool=1&post=0&pid=' + encodeURIComponent(pid);
          const tab = await this._newTab(pageUrl);
          const tid = (tab && tab.id) || '';
          const info = this._pendingPools.get(pid);
          if (info) info.targetId = tid; else if (tid) this._closeTab(tid);
          this._poolTids.set(pid, tid);
        } catch (e) { this._pendingPools.delete(pid); this.ctx.log('[host] 预热页创建失败：' + (e.message || e)); }
      }
    } finally { this._prewarmStarting = false; }
  }

  // 周期维护：host 模式维持热池；非 host 模式清掉空闲预热页避免空占内存
  tickMaintenance(cfg) {
    try {
      if (cfg && cfg.serverMode === 'host') {
        this.ensurePrewarm(cfg.maxHostRooms || 2).catch(() => {});
      } else if (this.pool.length || this._pendingPools.size) {
        for (const [pid, info] of this._pendingPools) { if (info.targetId) this._closeTab(info.targetId); }
        this._pendingPools.clear();
        for (const e of [...this.pool]) {
          if (!e.assigned) {
            if (e.ctl && !e.ctl.closed) { try { e.ctl.close(1000, 'mode not host'); } catch (e2) {} }
            if (e.targetId) this._closeTab(e.targetId);
          }
        }
        this.pool = this.pool.filter((e) => e.assigned);
        if (this.rooms.size === 0 && this.chromeProc && !this._prewarmStarting) {
          try { this.chromeProc.kill("SIGKILL"); } catch (e) {}
          this.chromeProc = null; this.debugPort = 0;
          if (this.bridgeServer) { try { this.bridgeServer.close(); } catch (e) {} this.bridgeServer = null; this.bridgeReadyPromise = null; }
        }
      }
    } catch (e) {}
  }

  async openRoom(opts) {
    const c = this.ctx.getConfig();
    if (this.rooms.size >= (c.maxHostRooms || 4)) {
      throw new Error('托管房间数已达本机上限（' + (c.maxHostRooms || 4) + '），请稍候');
    }
    const ex = this.ensureGameExtracted();
    if (!ex.ok) throw new Error(ex.msg);
    await this.ensureChrome();
    await this.startBridge();

    const roomId = 'hr_' + rndHex(6);
    const token = rndHex(16);
    const gm = opts.gm, size = opts.size, mt = opts.mt === 'dm' ? 'dm' : 'elim';
    const kt = Math.max(1, Math.min(100, Math.round(Number(opts.kt) || 20)));
    const slots = Array.from({ length: size }, (_, i) => 's' + (i + 1));
    const aiList = Array.isArray(opts.ai) ? opts.ai.slice(0, size) : [];
    const humanCount = Math.max(1, Math.min(size - aiList.length, Number(opts.humanCount) || (size - aiList.length)));
    const humanSlots = slots.slice(0, humanCount);

    const room = {
      id: roomId, gm, size, mt, kt, token, slots,
      expectedSlots: slots, links: new Map(), players: new Map(),
      ctl: null, targetId: '', cfgSent: false, ready: false,
      started: false, matchEnded: false, createdAt: Date.now(), lastActiveAt: Date.now(), closing: false,
      wantInit: { roomId, token, gm, size, mt, kt, slots, humanSlots, ai: aiList },
    };

    // 优先取预热池中已就绪的空闲页（热启动 <2s）
    this.pool = this.pool.filter((e) => !e.assigned);
    let poolEntry = this.pool.find((e) => e.ready && e.ctl && !e.ctl.closed) || null;
    if (poolEntry) {
      poolEntry.assigned = true;
      poolEntry.room = room;
      room.ctl = poolEntry.ctl;
      room.targetId = poolEntry.targetId || poolEntry.ctlTargetId || '';
      this.pool = this.pool.filter((e) => e !== poolEntry);
    }

    this.rooms.set(roomId, room);
    try {
      if (!room.ctl) {
        const pageUrl = 'http://127.0.0.1:' + this.bridgePort + '/play/index.html?dedicated=1&post=0&room=' + encodeURIComponent(roomId) + '&token=' + encodeURIComponent(token);
        this.ctx.log('[host] 热池暂无空闲页，冷启动托管标签页 room=' + roomId);
        const tabInfo = await this._newTab(pageUrl);
        room.targetId = (tabInfo && tabInfo.id) || '';
        const okWait = await new Promise((resolve) => {
          if (room.ctl) return resolve(true);
          const iv = setInterval(() => { if (room.ctl) { clearInterval(iv); resolve(true); } }, 100);
          const to = setTimeout(() => { clearInterval(iv); resolve(false); }, 90000);
          room._timerReady = to;
        });
        if (room._timerReady) clearTimeout(room._timerReady);
        if (!okWait || !room.ctl) throw new Error('托管房主页面 90 秒内未连接到控制桥');
      }

      // 一次性发送初始化参数（热池用 assign，冷启动用 initRoom）
      const msgType = poolEntry ? 'assign' : 'initRoom';
      if (!room.cfgSent) {
        room.cfgSent = true;
        room.ctl.send(Object.assign({ t: msgType }, room.wantInit));
      }
      const okInit = await new Promise((resolve) => {
        room._resolveInit = resolve;
        setTimeout(() => { if (room._resolveInit) { room._resolveInit(false); room._resolveInit = null; } }, 25000);
      });
      if (!okInit) throw new Error('托管房主初始化超时（模式包加载失败）');
      this.totalRoomsCreated++;
      this.lastError = '';
      this.ctx.log('[host] 托管房间已就绪：' + roomId + ' (' + gm + ' ' + size + '人 ' + mt + (mt === 'dm' ? ' kt=' + kt : '') + ')（' + (poolEntry ? '热池秒开' : '冷启动') + '）');
      return { roomId, slots, room };
    } catch (e) {
      this.closeRoom(roomId, '房间创建失败', true);
      throw e;
    }
  }

  // 给房间补充一名新玩家（入槽），并通知房主页准备该 slot 链路
  assignPlayerSlot(roomId, slot) {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (room.slots && !room.slots.includes(slot)) room.slots.push(slot);
    return true;
  }

  closeRoom(roomId, reason, force) {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (room.closing) return true;
    room.closing = true;
    this.rooms.delete(roomId);
    for (const e of [...this.pool]) if (e.room === room) this.pool = this.pool.filter((x) => x !== e);

    for (const [, entry] of room.players) {
      if (entry.conn && !entry.conn.closed) {
        try { entry.conn.send({ c: 'x' }); } catch (e) {}
        try { entry.conn.close(1000, reason || '房间已结束'); } catch (e) {}
      }
    }
    for (const [, hConn] of room.links) { try { hConn.close(1000, 'room close'); } catch (e) {} }
    room.links.clear();
    if (room.ctl && !room.ctl.closed) { try { room.ctl.close(1000, 'room close'); } catch (e) {} }
    if (!force) this._closeTab(room.targetId);
    else this._closeTab(room.targetId);
    this.ctx.log('[host] 回收托管房间 ' + roomId + '：' + (reason || ''));
    if (this.ctx.onRoomClosed) { try { this.ctx.onRoomClosed(roomId, reason || ''); } catch (e) {} }
    return true;
  }

  hasLocalRoom(roomId) { return this.rooms.has(String(roomId || '')); }

  shutdown() {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    for (const rid of [...this.rooms.keys()]) this.closeRoom(rid, '服务器关闭', true);
    if (this.chromeProc) {
      try { this.chromeProc.kill('SIGKILL'); } catch (e) {}
      this.chromeProc = null;
    }
    if (this.bridgeServer) { try { this.bridgeServer.close(); } catch (e) {} this.bridgeServer = null; }
  }
}

module.exports = { HostRunner, extractTarGzToDir, findChrome };
