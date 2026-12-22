/* ==========================================================================
   落地页界面音效（v3.63）
   直接照搬 YHMX-main/src/runtime.js 的界面合成音：同一套 AudioContext 总线
   （gain 0.19）、同一段白噪声缓冲、同一个 ping() 包络与 beep() 各类音色
   （click / hover / page / menu / back / shutter / plates / type）。
   仅在用户首次交互后初始化 AudioContext（浏览器自动播放策略）。
   ========================================================================== */

let audio = null, bus = null, noise = null, last = 0, lastPin = -1, soundOff = false;
const log = [];

export function enableAudio() {
  if (soundOff) return false;
  try {
    if (!audio) {
      const AudioEngine = window.AudioContext || window.webkitAudioContext;
      if (!AudioEngine) { soundOff = true; return false; }
      audio = new AudioEngine();
      bus = audio.createGain(); bus.gain.value = 0.19; bus.connect(audio.destination);
      noise = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.24), audio.sampleRate);
      const data = noise.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    }
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    return true;
  } catch (e) {
    soundOff = true;
    return false;
  }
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
export function beep(kind = 'click', section = '') {
  if (log.length > 60) log.shift();
  log.push([kind, section]);
  if (!audio || audio.state !== 'running') return;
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
    if (now - last < 0.105) return;
    last = now;
    ping(now, 1680, 1710, 0.036, 0.095); ping(now, 4000, 2200, 0.02, 0.15, true);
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
    ping(now, 765, 1010, 0.075, 0.18); ping(now + 0.028, 1420, 1520, 0.08, 0.15);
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
  /* 首次手势就初始化 AudioContext（pointerdown 在 click 之前，保证第一下点击也有声） */
  document.addEventListener('pointerdown', () => enableAudio(), { capture: true, passive: true });
  document.addEventListener('keydown', () => enableAudio(), { capture: true });

  document.addEventListener('click', (e) => {
    const target = e.target && e.target.closest ? e.target.closest('a,button,.pcard,.mode') : null;
    if (!target || target.disabled || e.defaultPrevented) return;
    enableAudio();
    const [kind, section] = kindFor(target);
    beep(kind, section);
  });

  /* 悬停轻响（与 YHMX 一致：仅鼠标、仅进入元素时、105ms 节流） */
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse') return;
    const el = e.target && e.target.closest ? e.target.closest('button,a') : null;
    if (el && !el.contains(e.relatedTarget)) beep('hover');
  }, { passive: true });

  window.__landingSfx = { beep, enableAudio, log };
}
