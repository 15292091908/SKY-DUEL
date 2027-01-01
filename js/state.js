// js/state.js — 《苍穹对决》共享可变状态（v3.3 从 main.js 抽出）
// 约定：
//  · 容器类（对象/Map/数组）用 const 导出 —— 引用不变，各模块使用处**零改动**。
//  · 标量类用 export let + setXxx() 写入 —— import 是实时绑定，**读取处零改动**，只有赋值处改为 setter。
// 这样拆分无需大规模改写引用，显著降低回归风险。

/* ---------- 容器（直接改属性/增删键，无需求 setter） ---------- */
import { makePeerId } from './net.js?v=1627';

// 本机玩家 ID（全生命周期不变，故用 const 导出）
export const myPeerId = makePeerId();

export const STATE = {};   // 回合/比分/局号等对局状态
export const planes = {};   // id -> 飞机实体
export const aaguns = {};   // id -> 防空车实体
export const nets = {};   // peerId -> Net
export const killLedger = {};   // id -> {k,d} 权威击杀台账
export const pingProbe = {};   // 房主：延迟探测 id -> {samples,sent,timer}
export const crashPairs = new Map();   // 房主：碰撞去重
export const hitSettled = new Map();   // 房主：已结算命中（防重复）
export const markerPool = [];   // IFF 标记池
export const lastEventSeq = {};   // event 通道去重
export const lastUpdSeq = {};   // state 通道 upd 去重
export const lastSyncSeq = {};   // sync 快照去重
export const pickSelections = {};   // 房主：peerId -> 0/1 分配记录
/* v3.44：练习模式人机的显示名（id -> 名字）。
   3v3/5v5 练习里一台 AI 一个 id（'bot' / 'bot2' / …），击杀播报与观战条都要认出它们，
   而 hud.js 不认识具体是哪个模式生成的 —— 由各模式 spawnPractice 写进来，这里只做容器。 */
export const botNames = Object.create(null);

/* ---------- 标量（写：setXxx；读：直接 import 名字） ---------- */
export let myTeam = 0;
export let mySlot = 0;
export let mode = null;
export let practiceSize = 2;   // 练习模式规模（2 / 6 / 10 = 1v1 / 3v3 / 5v5）
/* v3.44：练习模式 AI 难度（'low' / 'mid' / 'high'）。
   只影响练习模式；联机房里的 AI 不存在，所以不需要广播/对齐。 */
export let aiDifficulty = 'mid';
export let netSize = 2;
export let isRefHost = false;   // 纯裁判房主（仅服务器托管房主页 ?dedicated=1 置 true，普通玩家恒为 false）
export let hostPeerId = null;
export let roster = [];
export let iAmHost = false;
export let myName = '';
export let hostNameHint = '';
export let pickDealPending = false;
export let myPlane = null;
export let me = null;
export let myAAGun = null;
export let meAAGun = null;
export let meIsAAGun = false;
export let bot = null;
export let gamemode = 'dogfight';
export let world = null;
export let fireT = 0;
export let killCount = 0;
export let aagunWeapon = 'mg';
export let rocketAmmo = 1;
export let planeWeapon = 'gun';
export let heAmmo = 30;       // 历史字段（v3.34 起 AI 与玩家同吃 HE_MAG 弹夹，不再单独消耗它）
/* v3.23 弹夹：magAmmo = 当前弹夹剩余，magReload = 换弹剩余秒数（>0 时不能开火）。
   备弹恒为无限（显示成 ∞）；火箭弹/航空炸弹这类特殊弹仍走各自的有限数量
   （高爆子弹自 v3.32.3 起也是弹夹武器：30 发 + 备弹 ∞）。 */
export let magAmmo = 100;
export let magReload = 0;
/* v3.35：弹夹里**实际装着**的弹种（'gun'/'he'/'shot'；坦克用 'mg'/'rocket'）。
   和「玩家选中的武器」分开：共用一根枪管的 1/2 号武器（飞机 普通↔高爆、坦克 穿甲↔燃烧）
   切换时只改"打空后装填什么"，当前弹夹/炮膛里的弹种与余弹保持不变 —— 由本字段记录。
   HUD 的武器名、开火伤害类型都读它，而不是读 planeWeapon/aagunWeapon。 */
export let magLoaded = 'gun';
export function setMagLoaded(v) { magLoaded = v; }
/* v3.62：本次换弹锁定的弹种 —— 换弹中切武器只改 want，这一夹仍按 loadKind 装完，
   切到的弹种排到下一个弹夹（与 js/magazine.js 的 loadKind 对应）。 */
export let magLoadKind = 'gun';
export function setMagLoadKind(v) { magLoadKind = v; }
/* v3.24：多弹夹武器的分仓（直升机对决：机炮 100 / 双管霰弹 6）。
   只在切换武器时读写；换回合、重生时由 match/combat 调 clearMagSwap() 清空，保证新一局满夹。 */
export let magSwap = Object.create(null);
export function clearMagSwap() { magSwap = Object.create(null); }
export let sbRows = [];   // 最近一次赛后战绩（渲染 + 导出）
export let lastDmgFrom = null;
export let pickPhase = false;
export let pickRound = 0;
export let pickTimer = null;
export let pickDrag = null;
export let pickBtnsBound = false;
export let myPickSide = -1;
export let pickStartTs = 0;
export let mapLobbyTimerId = null;
export let lobbyPickedMap = null;
export let myFireSeq = 0;
export let crashCd = 0;
export let aimYaw = 0;      // 视角偏移（飞机朝向 + aim = 视角方向；输入层写 / 相机与准星读）
export let aimPitch = 0;
export let zoom = false;    // 开镜（鼠标右键 / 触屏瞄准键）

export function setMyTeam(v) { myTeam = v; }
export function setMySlot(v) { mySlot = v; }
export function setMode(v) { mode = v; }
export function setPracticeSize(v) { practiceSize = v; }
export function setAiDifficulty(v) { aiDifficulty = v; }
export function setNetSize(v) { netSize = v; }
export function setHostPeerId(v) { hostPeerId = v; }
export function setRoster(v) { roster = v; }
export function setIAmHost(v) { iAmHost = v; }
export function setMyName(v) { myName = v; }
export function setHostNameHint(v) { hostNameHint = v; }
export function setPickDealPending(v) { pickDealPending = v; }
export function setMyPlane(v) { myPlane = v; }
export function setMe(v) { me = v; }
export function setMyAAGun(v) { myAAGun = v; }
export function setMeAAGun(v) { meAAGun = v; }
export function setMeIsAAGun(v) { meIsAAGun = v; }
export function setBot(v) { bot = v; }
export function setGamemode(v) { gamemode = v; }
export function setWorld(v) { world = v; }
export function setFireT(v) { fireT = v; }
export function setKillCount(v) { killCount = v; }
export function setAagunWeapon(v) { aagunWeapon = v; }
export function setRocketAmmo(v) { rocketAmmo = v; }
export function setPlaneWeapon(v) { planeWeapon = v; }
export function setHeAmmo(v) { heAmmo = v; }
export function setMagAmmo(v) { magAmmo = v; }
export function setMagReload(v) { magReload = v; }
export function setSbRows(v) { sbRows = v; }
export function setLastDmgFrom(v) { lastDmgFrom = v; }
export function setPickPhase(v) { pickPhase = v; }
export function setPickRound(v) { pickRound = v; }
export function setPickTimer(v) { pickTimer = v; }
export function setPickDrag(v) { pickDrag = v; }
export function setPickBtnsBound(v) { pickBtnsBound = v; }
export function setMyPickSide(v) { myPickSide = v; }
export function setPickStartTs(v) { pickStartTs = v; }
export function setMapLobbyTimerId(v) { mapLobbyTimerId = v; }
export function setLobbyPickedMap(v) { lobbyPickedMap = v; }
export function setMyFireSeq(v) { myFireSeq = v; }
export function setCrashCd(v) { crashCd = v; }
export function setAimYaw(v) { aimYaw = v; }
export function setAimPitch(v) { aimPitch = v; }
export function setZoom(v) { zoom = v; }

export function setIsRefHost(v) { isRefHost = !!v; }
