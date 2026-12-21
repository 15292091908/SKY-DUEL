/* ================= 弹夹状态机（v3.38） =================
   玩家与 AI 共用这一份规则实现 —— 以后改弹夹规则只改这里，不会再出现"改了玩家忘了 AI"。

   状态对象（调用方持有）：
     { ammo, reload, loaded, want, loadKind, stash }
     · ammo     当前弹夹剩余
     · reload   换弹剩余秒数（> 0 时不能开火；仍可切换弹种）
     · loaded   膛里实际装的弹种（决定伤害与弹夹容量）
     · want     选中的弹种（同枪管下 = 下一次换弹要装的弹种）
     · loadKind 本次换弹**已经锁定**正在装的弹种（v3.62）
     · stash    不同枪管的余弹分仓（Object.create(null)）

   规则（玩家 / AI 完全一致）：
     1. 同一根枪管换弹种（aavs 普通↔高爆）→ 只改 want，当前弹夹不变；
        **换弹时也能切**（v3.62，旧版返回 false 被拦）：正在装的这一夹仍按换弹开始时
        锁定的 loadKind 装完，换弹中切到的弹种排到**下一个弹夹**（下一次换弹才装）。
     2. 不同枪管（heli2 机炮↔霰弹）→ 各自分仓，切换立刻换仓，后台各读各的换弹条。
     3. 打空 → 自动进入换弹（时长取模式的 magReload）；备弹恒为 ∞。
     4. 换弹完成 → 才把 loadKind 装进膛（loaded = loadKind），弹夹补满到该弹种的容量；
        want 保持不变，等下一夹打空后再按 want 装填。

   调用方只需提供"自己是地面载具还是飞机"（容量不同：防空车机枪 300 / 飞机 100）。
*/
import { modeField } from './mode.js?v=1615';
import { HE_MAG } from './config.js?v=1615';
import { magAmmo, magReload, magLoaded, magLoadKind, magSwap, setMagAmmo, setMagReload, setMagLoaded, setMagLoadKind, meIsAAGun, planeWeapon } from './state.js?v=1615';

/* 某个弹种的弹夹容量（与模式配置同一张表） */
export function magCapOf(kind, isGround) {
  if (kind === 'shot') return modeField('shotMag', 6);          // 直升机对决：双管霰弹 6 发
  if (kind === 'he') return modeField('heMag', HE_MAG);         // 防空车突袭：机炮-高爆子弹 30 发
  return modeField('magSize', isGround ? 300 : 100);            // 机枪：防空车 300 / 飞机 100
}

/* 这两个弹种是不是"同一根枪管、只是弹种不同"（aavs：普通子弹 ↔ 高爆子弹） */
export function magSameBarrel(a, b) {
  return modeField('planeLoadout', 'rocket') === 'he'
    && ((a === 'gun' && b === 'he') || (a === 'he' && b === 'gun'));
}

/* 换弹时长（所有载具统一，模式可覆盖） */
export function magReloadTime() { return modeField('magReload', 5); }

/* 新建一个满夹的弹夹状态 */
export function magNew(kind, isGround) {
  return {
    ammo: magCapOf(kind, isGround),
    reload: 0,
    loaded: kind,
    want: kind,
    loadKind: kind,
    stash: Object.create(null),
  };
}

/* 开始一次换弹：把「这一夹要装的弹种」锁进 loadKind。
   v3.62：换弹途中玩家/AI 改选弹种只改 want（排到下一个弹夹），不会把正在装的这一夹换掉。 */
function startReload(st) {
  st.loadKind = st.want || st.loaded;
  st.reload = magReloadTime();
}

/* 切弹种 / 切枪管。
   返回 true  = 已生效（同枪管只改 want，弹夹不动；换弹中切换 → 新弹种排到下一个弹夹）
   返回 false = 仅保留给未来规则（当前所有合法切换都返回 true） */
export function magSelect(st, kind, isGround) {
  if (!st.stash) st.stash = Object.create(null);
  if (st.loaded === kind) {
    /* 已经是这个弹种：只改 want（若此刻正在装另一种，装完这一夹后下一夹回到本弹种） */
    st.want = kind;
    return true;
  }
  if (magSameBarrel(st.loaded, kind)) {
    /* v3.62：换弹中允许切弹种 —— 只改 want，本次换弹仍按 loadKind 装完，切到的弹种进下一个弹夹 */
    st.want = kind;
    return true;
  }
  /* 不同枪管：把刚离开那门的**整仓状态（余弹 + 换弹进度）**存下，取目标那门的仓。
     v3.48：换弹进度也要各自保存 —— 以前切走就 reload=0（等于白送一次"取消换弹"），
     切回来又从满时长重新读条。现在两根管子各读各的条，来回切既不损失也不偷时间。 */
  const cap = magCapOf(kind, isGround);
  st.stash[st.loaded] = { a: st.ammo, r: st.reload, lk: st.loadKind || st.loaded };
  st.loaded = kind;
  st.want = kind;
  const keep = st.stash[kind];
  if (keep === undefined) { st.ammo = cap; st.reload = 0; st.loadKind = kind; }
  else if (typeof keep === 'number') { st.ammo = Math.min(keep, cap); st.reload = 0; st.loadKind = kind; }   // 兼容旧格式（纯数字余弹）
  else {
    st.ammo = Math.min(Math.max(0, keep.a | 0), cap);
    st.reload = Math.max(0, keep.r || 0);
    st.loadKind = keep.lk || kind;
  }
  return true;
}

/* 开火门控：true = 本帧可以打一发；空夹会立刻开始换弹并返回 false */
export function magGate(st) {
  if (st.reload > 0) return false;
  if (st.ammo > 0) return true;
  startReload(st);
  return false;
}

/* 扣一发；打空立刻开始换弹 */
export function magUse(st) {
  if (st.ammo > 0) st.ammo--;
  if (st.ammo <= 0) { st.ammo = 0; startReload(st); }
}

/* 推进换弹计时；返回 true = 这一帧当前枪管刚好装完
   v3.50：**后台换弹**。以前切走的那根枪管 reload 被冻结在分仓里，切回来还要接着等 ——
   玩家打完一号→切二号→打完二号→切回一号，一号还是空的（用户反馈"无法后台换弹"）。
   现在分仓里的每根枪管都在读自己的条，装完就地补满，切回来即可用；
   与"机炮装填中切火箭/炸弹"的行为也一致（那条路径本来就没停表）。 */
export function magTick(st, dt, isGround) {
  if (st.stash) {
    for (const k in st.stash) {
      const e = st.stash[k];
      if (!e || typeof e !== 'object' || !(e.r > 0)) continue;
      e.r = Math.max(0, e.r - dt);
      if (e.r <= 0) { e.r = 0; e.a = magCapOf(e.lk || k, isGround); }   // 后台装完 → 直接补满
    }
  }
  if (st.reload <= 0) return false;
  st.reload = Math.max(0, st.reload - dt);
  if (st.reload > 0) return false;
  /* v3.62：只装本次换弹开始时锁定的 loadKind —— 换弹途中改选的新弹种留在 want，排到下一个弹夹 */
  const lk = st.loadKind || st.want || st.loaded;
  st.loaded = lk;
  st.loadKind = lk;
  st.ammo = magCapOf(lk, isGround);                            // 容量按膛内弹种算
  return true;
}

/* 回合 / 重生复位：按指定弹种满夹（stash 就地清空，保住 state.js 的对象引用） */
export function magReset(st, kind, isGround) {
  st.loaded = kind;
  st.want = kind;
  st.loadKind = kind;
  st.reload = 0;
  st.ammo = magCapOf(kind, isGround);
  if (st.stash) { for (const k in st.stash) delete st.stash[k]; }
  else st.stash = Object.create(null);
}

/* ================= 玩家弹夹适配器 =================
   state.js 的 magAmmo / magReload / magLoaded / magSwap 仍是权威（HUD、联机、复位都读它），
   这里只做"读出来 → 走上面同一套规则 → 写回去"。
   于是玩家和 AI 执行的是同一份代码：AI 直接持有状态对象，玩家借 state.js 存状态。 */
/* 玩家"选中的弹种"（= 玩家的 next 弹种）。同枪管下它与 magLoaded 可以不同：
   magLoaded 是膛里真正装的，这个是打空后要装的。 */
export function magWantNow() {
  if (meIsAAGun) return 'mg';
  if (planeWeapon === 'shot') return 'shot';
  if (planeWeapon === 'he') return 'he';
  return 'gun';
}

const _pm = { ammo: 0, reload: 0, loaded: 'gun', want: 'gun', loadKind: 'gun', stash: null };

function pmLoad() {
  _pm.ammo = magAmmo;
  _pm.reload = magReload;
  _pm.loaded = magLoaded;
  _pm.want = magWantNow();  // 选中弹种由玩家的 1/2 号决定（下一次换弹开始时锁定）
  _pm.loadKind = magReload > 0 ? magLoadKind : magLoaded;
  _pm.stash = magSwap;      // clearMagSwap() 会换新对象，所以每次都重新取
  return _pm;
}
function pmSave() {
  if (magAmmo !== _pm.ammo) setMagAmmo(_pm.ammo);
  if (magReload !== _pm.reload) setMagReload(_pm.reload);
  if (magLoaded !== _pm.loaded) setMagLoaded(_pm.loaded);
  if (magLoadKind !== _pm.loadKind) setMagLoadKind(_pm.loadKind);
}

/* 切弹种：返回 false = 装填中不允许（调用方负责提示"装填中 · 无法切换弹种"） */
export function playerMagSelect(kind) {
  const st = pmLoad();
  const ok = magSelect(st, kind, meIsAAGun);
  pmSave();
  return ok;
}
export function playerMagGate() {
  const st = pmLoad();
  const ok = magGate(st);
  pmSave();
  return ok;
}
export function playerMagUse() {
  const st = pmLoad();
  magUse(st);
  pmSave();
}
export function playerMagTick(dt) {
  const st = pmLoad();
  const done = magTick(st, dt, meIsAAGun);
  pmSave();
  return done;
}
export function playerMagReset(kind) {
  const st = pmLoad();
  magReset(st, kind, meIsAAGun);
  pmSave();
}
