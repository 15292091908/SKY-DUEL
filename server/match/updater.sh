#!/usr/bin/env bash
# 苍穹对决 · 匹配服务器更新脚本（手动立即更新 & 定时调度统一入口）
#
# 两种调用方式：
#   1) 人工手动更新（后台按钮 / `sudo skyduel-match update` / `sudo bash updater.sh --force`）：
#      传环境变量 MM_MANUAL=1 或参数 --force，无视 autoUpdate 开关立即检查更新。
#   2) 定时调度（systemd timer 触发，带不带 --scheduled 参数均视为定时任务）：
#      读取 config.json 的 autoUpdate / updateTime / lastAutoDate，每天服务器本地时间 updateTime 起 5 分钟内执行一次。
#
# 更新判断：远端版本号不同 **或** 任一文件 sha256 与本地不一致都会更新（一天发两版 / 忘改版本号都能正确更新）。
# 安全保障：sha256 校验 + 全部 .js 执行 node --check + 备份旧版 + 重启后健康检查失败自动回滚 + 原子目录锁防并发。

set -euo pipefail

APP_DIR="/opt/skyduel-match"
DEFAULT_SOURCE="https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match"
MIRROR_SOURCE="https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match"
FORCE=0
SCHEDULED=0
for arg in "$@"; do
  [[ "$arg" == "--force" ]] && FORCE=1
  [[ "$arg" == "--scheduled" ]] && SCHEDULED=1
done

if [ -f /etc/default/skyduel-match ]; then
  # shellcheck disable=SC1091
  . /etc/default/skyduel-match
fi
PORT="${PORT:-8788}"
SOURCE_BASE="${SOURCE_BASE:-$DEFAULT_SOURCE}"
CFG_PATH="${MM_CONFIG:-/etc/skyduel-match/config.json}"

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" && -x /opt/node20/bin/node ]]; then NODE_BIN="/opt/node20/bin/node"; fi
if [[ -z "$NODE_BIN" ]]; then echo "[update] 找不到 node，终止更新" >&2; exit 1; fi

TMPD="$(mktemp -d)"
LOCK_DIR="/tmp/skyduel-match-updater.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "[update] 已有另一个更新进程正在执行，本次跳过。"
  rm -rf "$TMPD"
  exit 0
fi
trap 'rm -rf "$TMPD"; rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT

# 定时触发模式（非 MM_MANUAL）：检查开关、时间与当日是否已执行
if [[ "${MM_MANUAL:-}" != "1" && "$FORCE" -eq 0 ]]; then
  if ! SCHED_CHECK="$("$NODE_BIN" -e '
    const fs = require("fs");
    const p = process.argv[1];
    let c = {};
    try { c = JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) {}
    const auto = c.autoUpdate !== false;
    const ut = /^\d{2}:\d{2}$/.test(c.updateTime || "") ? c.updateTime : "00:00";
    const now = new Date();
    const [h, m] = ut.split(":").map(Number);
    const cur = now.getHours() * 60 + now.getMinutes();
    const diff = (cur - (h * 60 + m) + 1440) % 1440;
    const today = now.getFullYear() + "-" + String(now.getMonth()+1).padStart(2,"0") + "-" + String(now.getDate()).padStart(2,"0");
    if (!auto || diff >= 5 || c.lastAutoDate === today) { console.log("skip"); process.exit(0); }
    c.autoUpdate = auto; c.updateTime = ut; c.lastAutoDate = today;
    try {
      fs.mkdirSync(require("path").dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
      console.log("go");
    } catch (e) { console.log("skip"); }
  ' "$CFG_PATH")"; then
    echo "[update] 定时配置检查异常，跳过本次定时更新。"
    exit 0
  fi
  if [[ "$SCHED_CHECK" != "go" ]]; then
    # 未到更新时间 / 今日已更新 / 已关闭自动更新：安静退出
    exit 0
  fi
  echo "[update] 触发每日定时更新窗口 ($(date -Is))"
fi

fetch() {
  local rel="$1" out="$2" base
  for base in "$SOURCE_BASE" "$MIRROR_SOURCE"; do
    [[ -z "$base" ]] && continue
    if curl -fsSL --connect-timeout 15 --max-time 180 -o "$out" "$base/$rel?t=$(date +%s)"; then
      ACTIVE_SOURCE="$base"
      return 0
    fi
  done
  return 1
}

echo "[update] 检查新版本... ($(date -Is))"
ACTIVE_SOURCE="$SOURCE_BASE"
if ! fetch "manifest.json" "$TMPD/manifest.json"; then
  echo "[update] 拉取 manifest.json 失败，保留当前版本。" >&2
  exit 1
fi

REMOTE_VER="$("$NODE_BIN" -e 'console.log(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version||""))' "$TMPD/manifest.json")"
LOCAL_VER="$(cat "$APP_DIR/version.txt" 2>/dev/null || echo '0')"
if [[ -z "$REMOTE_VER" ]]; then echo "[update] manifest 缺少 version 字段。" >&2; exit 1; fi

mkdir -p "$TMPD/files"
"$NODE_BIN" -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [name, hash] of Object.entries(m.files || {})) console.log(hash + "  " + name);
' "$TMPD/manifest.json" > "$TMPD/sha256.txt"

# 即使版本号没变，也比对本地已安装文件的 sha256 是否一致（防“一天两版忘改版本号”漏更新）
NEED_UPDATE=0
if [[ "$REMOTE_VER" != "$LOCAL_VER" ]]; then
  NEED_UPDATE=1
else
  if ! (cd "$APP_DIR" && sha256sum -c "$TMPD/sha256.txt" >/dev/null 2>&1); then NEED_UPDATE=1; fi
fi
if [[ "$FORCE" -eq 1 ]]; then NEED_UPDATE=1; fi

if [[ "$NEED_UPDATE" -eq 0 ]]; then
  echo "[update] 已是最新版本（$LOCAL_VER，文件哈希一致），无需更新。"
  exit 0
fi

echo "[update] 开始更新（本地 $LOCAL_VER → 远端 $REMOTE_VER，或文件哈希存在差异），下载并校验..."
for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
  fetch "$fname" "$TMPD/files/$fname" || { echo "[update] 下载 $fname 失败，取消更新。" >&2; exit 1; }
done
(cd "$TMPD/files" && sha256sum -c "$TMPD/sha256.txt") || { echo "[update] 哈希校验失败，取消更新。" >&2; exit 1; }
for jsf in "$TMPD"/files/*.js; do
  [ -f "$jsf" ] && { "$NODE_BIN" --check "$jsf" || { echo "[update] $(basename "$jsf") 语法检查未通过，取消更新。" >&2; exit 1; }; }
done

# 备份旧版本（按本次 manifest 的文件列表 + version.txt 备份，避免嵌套拷贝 backup 目录；只保留最近 5 份）
BAK_DIR="$APP_DIR/backup/$(date +%Y%m%d%H%M%S)"
mkdir -p "$BAK_DIR"
for f in $(awk '{print $2}' "$TMPD/sha256.txt") version.txt; do
  [ -f "$APP_DIR/$f" ] && cp -a "$APP_DIR/$f" "$BAK_DIR/$f"
done
ls -1d "$APP_DIR"/backup/* 2>/dev/null | sort -r | tail -n +6 | while read -r old; do rm -rf "$old"; done

apply_files() {
  local dir="$1"
  for f in $(awk '{print $2}' "$TMPD/sha256.txt"); do
    [ -f "$dir/$f" ] || continue
    case "$f" in
      *.sh|cli.js) install -m 755 "$dir/$f" "$APP_DIR/$f" ;;
      *) install -m 644 "$dir/$f" "$APP_DIR/$f" ;;
    esac
  done
  [ -f "$dir/version.txt" ] && install -m 644 "$dir/version.txt" "$APP_DIR/version.txt"
  if [ -f "$APP_DIR/cli.js" ]; then ln -sf "$APP_DIR/cli.js" /usr/local/bin/skyduel-match 2>/dev/null || true; fi
  # 同步解包托管模式游戏静态包（若包含 game-bundle.tar.gz）
  if [ -f "$APP_DIR/game-bundle.tar.gz" ]; then
    local TGB="$(mktemp -d)"
    if tar -xzf "$APP_DIR/game-bundle.tar.gz" -C "$TGB" 2>/dev/null; then
      mkdir -p "$APP_DIR/game"
      cp -a "$TGB/." "$APP_DIR/game/"
    fi
    rm -rf "$TGB"
  fi
}

echo "$REMOTE_VER" > "$TMPD/files/version.txt"
apply_files "$TMPD/files"

if [[ -n "${SOURCE_BASE:-}" && "$ACTIVE_SOURCE" != "$SOURCE_BASE" && -f /etc/default/skyduel-match ]]; then
  sed -i "s#^SOURCE_BASE=.*#SOURCE_BASE=$ACTIVE_SOURCE#" /etc/default/skyduel-match 2>/dev/null || true
fi

echo "[update] 重启匹配服务并做健康检查..."
# 端口可能被用户在后台/CLI 改过，优先读 config.json 的 port（默认回退环境变量 PORT）
SVC_PORT_NOW="$("$NODE_BIN" -e '
  const fs = require("fs");
  let p = Number(process.argv[2]) || 8788;
  try { const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (Number(c.port) > 0) p = Number(c.port); } catch (e) {}
  console.log(p);
' "$CFG_PATH" "$PORT")"
systemctl restart skyduel-match.service
ok=0
for _ in 1 2 3 4 5 6 7 8; do
  if curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$SVC_PORT_NOW/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done

if [ "$ok" -eq 1 ]; then
  echo "[update] 更新成功，当前版本 $REMOTE_VER。"
  exit 0
else
  echo "[update] 新版本启动后健康检查失败，自动回滚到 $LOCAL_VER！" >&2
  apply_files "$BAK_DIR"
  systemctl restart skyduel-match.service || true
  exit 1
fi
