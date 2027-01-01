// js/main.js — 《苍穹对决》入口（纯装配文件）
//
// 启动顺序：
//   ① 读取 js/modes.json（由 server/scan-modes.js 扫描 js/modes/*/mode.json 自动生成）
//   ② 加载清单里的第一个模式包（默认排序最靠前的那个）
//   ③ 复位对局状态 → 用清单渲染大厅玩法药丸 → 切到该模式（菜单 3D 展示 + 大厅皮肤）
//
// 新增玩法：在 js/modes/ 下加一个文件夹（mode.json + index.js + net.js + maps.js + maps/ + lobby.css），
// 开发服务器 / 打包脚本会自动把它写进清单 —— 不用改本文件、lobby.js 或任何 HTML。
import { resetState } from './match.js?v=1628';
import { readModes, loadMode } from './mode.js?v=1628';
import { renderModeTabs, setMenuGm } from './lobby.js?v=1628';
import { setGamemode } from './state.js?v=1628';
import './mm.js?v=1628';          // 匹配模式（v3.65）：自建 WS 匹配服撮合，模块内自绑定第四个主按钮

let modes = [];
try {
  modes = await readModes();
} catch (e) {
  const tip = document.createElement('div');
  tip.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:999;'
    + 'padding:18px 24px;border-radius:14px;background:rgba(255,255,255,.94);color:#7f1d1d;'
    + 'font:500 14px/1.7 "Noto Sans SC",sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.18);text-align:center';
  tip.innerHTML = '模式清单读取失败<br><span style="font-weight:400;color:#475569">请确认 js/modes.json 存在（运行 node server/scan-modes.js 或 node server/pack.js）</span>';
  document.body.appendChild(tip);
  throw e;
}

const first = modes[0];
const IS_DEDICATED_PAGE = /[?&]dedicated=1/.test(location.search);
setGamemode(first.id);
await loadMode(first.id);          // 加载模式包（index.js / maps.js / net.js）
resetState();                      // 默认地图来自刚加载的 mode.json
if (IS_DEDICATED_PAGE) {
  // 服务器托管房主页面：不预载默认玩法包/3D 展示，直接由 dedicated.js 按房间指定玩法加载一次
  const dm = await import('./dedicated.js?v=1628');
  dm.initDedicatedHost();
} else {
  await setMenuGm(first.id);
  renderModeTabs();                // 大厅药丸由清单渲染（HTML 里不再写死）
}

// 启动完成信号：供匹配模式读取邀请链接参数（?mm=1...）在首页初始化完成后再自动打开匹配页，避免被 setMenuGm 延迟覆盖
try { window.dispatchEvent(new Event('sd-boot-done')); } catch (e) {}
