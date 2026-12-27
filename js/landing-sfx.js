/* ==========================================================================
   落地页界面音效（v3.64.4：加载即初始化 + hover 零输入直响，不依赖点击/按键）
   音色与 YHMX runtime.js 一致。生命周期针对「只有第一次进网页响、后面都不响」根修：
   实测发现浏览器会给出 state === 'running' 但 currentTime 完全冻结（不推进）的假运行
   AudioContext，此时音符照常调度却永远不响，且只查 state / start() 根本看不出来。
   修复 = 看门狗监测音频时钟推进（冻结则自动 close 重建并补播）+ 离开 pagehide 立即 close
   + 隐藏时 suspend + closed 重建 + 手势内按冻结时钟直接调度（不等 resume promise）。
   ========================================================================== */

let audio = null, bus = null, noise = null, last = -1e9, lastPin = -1, soundOff = false;
const log = [];
let lastInteract = -1e9, lastClock = 0, lastClockAt = 0, pending = null, retries = 0;
let pendingHover = false, lastResumeTry = 0, lastPassiveTry = 0;

function dropAudio() {
  if (audio) { try { const p = audio.close(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
  audio = null; bus = null; noise = null;
}

function buildAudio() {
  const AudioEngine = window.AudioContext || window.webkitAudioContext;
  if (!AudioEngine) { soundOff = true; return false; }
  audio = new AudioEngine();
  bus = audio.createGain(); bus.gain.value = 0.35; bus.connect(audio.destination);   // 音量较 YHMX 原 0.19 提高约 1.8 倍
  noise = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.24), audio.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  lastClock = audio.currentTime; lastClockAt = performance.now();
  return true;
}

export function enableAudio() {
  if (soundOff) return false;
  try {
    if (audio && audio.state === 'closed') dropAudio();
    if (!audio) {
      if (!buildAudio()) return false;
    } else if (audio.state === 'suspended') {
      const p = audio.resume();
      if (p && p.catch) p.catch(() => {});
    }
    return true;
  } catch (e) {
    dropAudio();   // 偶发构造失败不永久锁死，下次手势再试
    return false;
  }
}

/* 对外统一入口：保证发出去的这一声能真正被听到（处理 closed / suspended / 假 running 冻结时钟） */
export function beep(kind = 'click', section = '') {
  if (log.length > 60) log.shift();
  log.push([kind, section]);
  const nowMs = performance.now();
  if (kind !== 'hover') lastInteract = nowMs;
  pending = { kind, section, at: nowMs };
  /* 页面加载即初始化；hover 也不再依赖点击/按键，浏览器放行 AudioContext 后划过按钮立即响 */
  if (!enableAudio() || !audio) return;
  if (audio.state !== 'running') {
    if (kind === 'hover') {
      /* suspended 时不积压音符：只记一次待播 hover，context 恢复后由 watchdog 补播 */
      pendingHover = true;
      return;
    }
    const ua = typeof navigator !== 'undefined' ? navigator.userActivation : null;
    if (ua && !ua.isActive) return;
    /* suspended 时 currentTime 冻结，先按当前时钟排音，context 恢复即播 */
  }
  beepNow(kind, section);
}

/* 看门狗：每 250ms 检查时钟推进 / 持续争取启动 / 补播待播 hover */
function watchdog() {
  const nowMs = performance.now();
  if (!audio) {
    /* 页面加载后持续低频尝试初始化（不涉及用户输入，浏览器允许时立即就绪） */
    if (!document.hidden && !soundOff && nowMs - lastPassiveTry > 1000) { lastPassiveTry = nowMs; enableAudio(); }
    return;
  }
  if (document.hidden) { lastClock = audio.currentTime; lastClockAt = nowMs; return; }
  if (audio.state === 'suspended') {
    /* 低频重试 resume（滚动/移动/交互后浏览器可能放行），成功且有待播 hover 时补播 */
    if (nowMs - lastResumeTry > 1000) {
      lastResumeTry = nowMs;
      const p = audio.resume();
      if (p && p.then) p.then(() => {
        if (audio && audio.state === 'running' && pendingHover) { pendingHover = false; beepNow('hover'); }
      }, () => {});
    }
    lastClock = audio.currentTime; lastClockAt = nowMs;
    return;
  }
  if (audio.state !== 'running') { lastClock = audio.currentTime; lastClockAt = nowMs; return; }
  if (pendingHover) { pendingHover = false; beepNow('hover'); }
  const dt = nowMs - lastClockAt;
  if (dt < 450) return;
  const adv = audio.currentTime - lastClock;
  if (adv < (dt / 1000) * 0.05) {
    /* state 是 running 但时钟冻结 = 僵尸 context：关掉重建；若近期有交互且之前补播未超次数，补播这一声 */
    dropAudio();
    retries = (pending && nowMs - pending.at < 2000) ? retries + 1 : 0;
    if (retries <= 2 && enableAudio() && audio) {
      try { const p = audio.resume(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      const toPlay = pending;
      setTimeout(() => {
        if (audio && toPlay && performance.now() - toPlay.at < 3000) {
          if (audio.state !== 'running') { try { audio.resume(); } catch (e) {} }
          if (audio.state === 'running') beepNow(toPlay.kind, toPlay.section);
        }
      }, 120);
    }
    return;
  }
  retries = 0;
  lastClock = audio.currentTime; lastClockAt = nowMs;
}

/* 与 YHMX runtime.js 的 ping() 完全一致：
   噪声模式 = bandpass 扫频；振荡器模式 = 指数扫频；线性 3ms 起音 + 指数衰减。 */
function ping(start, freq, end, duration, volume, noiseType = false) {
  const src = noiseType ? audio.createBufferSource() : audio.createOscillator();
  const envelope = audio.createGain(), filter = audio.createBiquadFilter();
  if (noiseType) {
    src.buffer = noise; filter.type = 'bandpass'; filter.Q.value = 1.65;
    filter.frequency.setValueAtTime(freq, start); filter.frequency.exponentialRampToValueAtTime(end, start + duration);
    src.connect(filter); filter.connect(envelope);
  } else {
    src.frequency.setValueAtTime(freq, start);
    src.frequency.exponentialRampToValueAtTime(end, start + duration);
    src.connect(envelope);
  }
  envelope.connect(bus);
  envelope.gain.setValueAtTime(0, start);
  envelope.gain.linearRampToValueAtTime(volume, start + 0.003);
  envelope.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  src.start(start); src.stop(start + duration + 0.02);
  src.onended = () => { src.disconnect(); filter.disconnect(); envelope.disconnect(); };
}

/* 与 YHMX runtime.js 的 beep() 同一套音色表。 */
function beepNow(kind, section) {
  /* suspended 时同样允许排音：currentTime 冻结，resume 完成后立即播放；绝不能在启动期丢声 */
  if (!audio || audio.state === 'closed') return;
  const now = audio.currentTime;
  if (kind === 'type') {
    if (document.hidden) return;
    if (section === 'strike' || section === 'back') {
      if (now - lastPin < 0.066) return;
      lastPin = now;
      const back = section === 'back';
      ping(now, back ? 2250 : 3830, 795, 0.041, 0.50, true);
      ping(now + 0.004, back ? 292 : 420, 137, 0.048, 0.22);
      ping(now + 0.035, 1810, 2650, 0.037, 0.19, true);
    } else if (section === 'issue') {
      ping(now, 3887, 1100, 0.043, 0.42, true);
      ping(now, 183, 68, 0.114, 0.54);
      ping(now + 0.091, 242, 127, 0.137, 0.18);
    } else if (section === 'line' || section === 'scan' || section === 'out') {
      const n = section === 'line' ? 3 : section === 'out' ? 6 : 5;
      const interval = section === 'out' ? 0.064 : 0.044;
      for (let i = 0; i < n; i++) {
        const t = now + interval * i;
        ping(t, section === 'scan' ? 4160 : 1420, 634, 0.061, 0.29, true);
        ping(t, 207 + i * 11, 105, 0.062, 0.16);
      }
    } else if (section === 'brake') {
      ping(now, 2350, 741, 0.069, 0.34, true);
      ping(now + 0.015, 211, 83, 0.093, 0.36);
    }
    return;
  }
  if (kind === 'hover') {
    /* 节流用墙钟毫秒：suspended 时 currentTime 冻结，用音频时钟会把后续 hover 永久节流掉 */
    const ms = performance.now();
    if (ms - last < 105) return;
    last = ms;
    ping(now, 1680, 1710, 0.036, 0.15); ping(now, 4000, 2200, 0.02, 0.22, true);
    return;
  }
  if (kind === 'shutter' || section === 'gallery') {
    const t = now + (section ? 0.125 : 0);
    ping(now, 3650, 1000, 0.053, 0.53, true);
    ping(t, 1820, 430, 0.091, 0.72, true); ping(t, 185, 69, 0.089, 0.63);
    ping(t + 0.067, 5280, 1200, 0.041, 0.64, true); ping(t + 0.068, 369, 134, 0.058, 0.44);
    ping(t + 0.118, 2450, 3900, 0.026, 0.28, true);
    return;
  }
  if (kind === 'plates' || section === 'ideas') {
    const count = kind === 'plates' ? 4 : 3;
    ping(now, 585, 3990, 0.218, 0.53, true);
    for (let i = 0; i < count; i++) {
      const t = now + 0.055 + i * 0.055;
      ping(t, 4010, 1770, 0.043, 0.28, true);
      ping(t, 445 + i * 118, 340 + i * 117, 0.064, 0.135);
    }
    return;
  }
  if (section === 'home') {
    ping(now, 965, 400, 0.21, 0.37, true); ping(now + 0.03, 136, 79, 0.258, 0.38);
    ping(now + 0.065, 647, 648, 0.156, 0.17); ping(now + 0.121, 970, 971, 0.28, 0.097);
    return;
  }
  ping(now, 3400, 700, 0.066, 0.44, true);
  if (kind === 'page' || kind === 'menu') {
    ping(now, 4300, 290, 0.22, 0.41, true); ping(now, 105, 55, 0.28, 0.42);
    ping(now + 0.045, 830, 840, 0.13, 0.18); ping(now + 0.083, 1240, 1260, 0.19, 0.12);
  } else if (kind === 'back') {
    ping(now, 831, 610, 0.13, 0.21); ping(now + 0.04, 417, 366, 0.13, 0.22);
  } else {
    ping(now, 765, 1010, 0.075, 0.28); ping(now + 0.028, 1420, 1520, 0.08, 0.24);
  }
}

/* 按元素角色挑音色（YHMX 里翻页 / 返回 / 快门 / 印版 / 菜单各有专属音效） */
function kindFor(el) {
  const id = el.id || '';
  const cls = el.classList;
  if (el.matches('a.js-enter')) return ['menu', 'home'];
  if (id === 'posterDownload' || id === 'pboxDownload' || id === 'wallSave') return ['shutter', 'gallery'];
  if (id === 'pboxPlateDl' || id === 'pboxPlateToggle' || cls.contains('plate-chip')) return ['plates', 'ideas'];
  if (id === 'pboxPrev' || id === 'posterPrev' || id === 'btnBackMenu' || el.hasAttribute('data-pclose') || el.hasAttribute('data-close')) return ['back', ''];
  if (id === 'posterNext' || id === 'pboxNext' || id === 'posterZoom') return ['page', ''];
  if (el.matches('.nav-links a')) return ['page', ''];
  if (el.matches('.map-tab, .weapon-tab, .wall-th, .wall-layer, .plate-chip, .seg button')) return ['click', ''];
  if (el.matches('.pcard, .mode, .art')) return ['page', ''];
  return ['click', ''];
}

export function installLandingSfx() {
  /* 页面加载即初始化 AudioContext 并争取自动播放（不依赖任何点击/按键；YHMX 的 pointerover 直接 beep 同思路） */
  enableAudio();
  if (document.readyState !== 'complete') window.addEventListener('load', () => enableAudio(), { once: true });

  document.addEventListener('pointerdown', () => enableAudio(), { capture: true, passive: true });
  document.addEventListener('keydown', () => enableAudio(), { capture: true });
  /* 滚动与鼠标移动也推动浏览器放行音频上下文（无输入时只能靠页面自身的加载/交互信号） */
  document.addEventListener('scroll', () => enableAudio(), { passive: true });
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' && performance.now() - lastPassiveTry > 300) {
      lastPassiveTry = performance.now();
      enableAudio();
    }
  }, { passive: true });

  document.addEventListener('click', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('a,button,.pcard,.mode') : null;
    if (!target || target.disabled) return;
    enableAudio();
    const [kind, section] = kindFor(target);
    beep(kind, section);
  });

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse') return;
    const el = e.target && e.target.closest ? e.target.closest('button,a') : null;
    if (el && !el.contains(e.relatedTarget)) beep('hover');
  }, { passive: true });

  setInterval(watchdog, 250);

  /* 离开页面立即 close 释放音频流（不用 unload 以保留 bfcache）；切后台 suspend 让出音频输出 */
  window.addEventListener('pagehide', () => { pending = null; pendingHover = false; dropAudio(); });
  document.addEventListener('visibilitychange', () => {
    if (!audio || audio.state === 'closed') return;
    if (document.hidden) { try { const p = audio.suspend(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
    else enableAudio();   // 回到页面即争取恢复，配合 hover 无需按键
  });
  window.addEventListener('pageshow', () => { if (audio && audio.state === 'closed') dropAudio(); else enableAudio(); });

  window.__landingSfx = { beep, enableAudio, log };
}
