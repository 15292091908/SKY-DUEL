#!/usr/bin/env bash
# 苍穹对决 · 托管一体模式运行环境一键准备（安装 Chrome + 解包游戏静态包）
# 用法：sudo bash host-setup.sh [--json]
set -uo pipefail

APP_DIR="/opt/skyduel-match"
DEFAULT_SOURCE="https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match"
MIRROR_SOURCE="https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match"
SOURCE_BASE="$DEFAULT_SOURCE"
if [ -f /etc/default/skyduel-match ]; then
  # shellcheck disable=SC1091
  . /etc/default/skyduel-match
fi
SOURCE_BASE="${SOURCE_BASE:-$DEFAULT_SOURCE}"

JSON_OUT=0
for a in "$@"; do [[ "$a" == "--json" ]] && JSON_OUT=1; done

LOGF="$(mktemp)"
emit() {
  local ok="$1" msg="$2"
  if [ "$JSON_OUT" -eq 1 ]; then
    OK="$ok" MSG="$msg" LOGF="$LOGF" python3 - <<'PY' 2>/dev/null || OK="$ok" MSG="$msg" LOGF="$LOGF" node -e 'const fs=require("fs");const lines=fs.readFileSync(process.env.LOGF,"utf8").trim().split("\n").filter(Boolean);console.log(JSON.stringify({ok:process.env.OK==="1",msg:process.env.MSG,log:lines.slice(-15).join("\n")}))'
import json, os
lines = [l for l in open(os.environ["LOGF"], encoding="utf-8", errors="replace").read().splitlines() if l.strip()]
print(json.dumps({"ok": os.environ["OK"] == "1", "msg": os.environ["MSG"], "log": "\n".join(lines[-15:])}))
PY
  else
    echo "$msg"
    tail -n 8 "$LOGF" 2>/dev/null || true
  fi
  rm -f "$LOGF"
}

step() { echo "$1" | tee -a "$LOGF"; }

if [[ "$(id -u)" -ne 0 ]]; then
  emit 0 "请使用 root 或 sudo 执行 host-setup.sh"
  exit 1
fi

APP_DIR="$(dirname "$(readlink -f "$0")")"
if [ -d /opt/skyduel-match ] && [ -f /opt/skyduel-match/match-server.js ]; then APP_DIR="/opt/skyduel-match"; fi
[ -d "$APP_DIR" ] || APP_DIR="$(pwd)"

find_chrome() {
  for c in google-chrome google-chrome-stable chromium chromium-browser; do
    command -v "$c" >/dev/null 2>&1 && { command -v "$c"; return 0; }
  done
  for p in /opt/google/chrome/chrome /usr/bin/chromium /usr/bin/chromium-browser; do
    [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

step "[1/3] 检查游戏静态包（game-bundle.tar.gz）..."
if [ ! -f "$APP_DIR/game-bundle.tar.gz" ]; then
  for base in "$SOURCE_BASE" "$MIRROR_SOURCE"; do
    if curl -fsSL --noproxy '' --connect-timeout 15 --max-time 120 -o "$APP_DIR/game-bundle.tar.gz" "$base/game-bundle.tar.gz?t=$(date +%s)" >>"$LOGF" 2>&1; then
      break
    fi
  done
fi
if [ -f "$APP_DIR/game-bundle.tar.gz" ]; then
  mkdir -p "$APP_DIR/game"
  if tar -xzf "$APP_DIR/game-bundle.tar.gz" -C "$APP_DIR/game" >>"$LOGF" 2>&1; then
    step "  游戏静态包已就绪：$APP_DIR/game"
  else
    emit 0 "game-bundle.tar.gz 解压失败"
    exit 1
  fi
else
  emit 0 "无法下载 game-bundle.tar.gz（请检查服务器网络或执行 skyduel-match update）"
  exit 1
fi

step "[2/3] 检查 / 安装 Chrome 无头浏览器..."
CHROME_BIN="$(find_chrome || true)"
if [ -z "$CHROME_BIN" ]; then
  export DEBIAN_FRONTEND=noninteractive
  ARCH="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
  if [ "$ARCH" = "amd64" ]; then
    step "  下载 Google Chrome Stable (.deb)..."
    if curl -fsSL --connect-timeout 15 --max-time 300 -o /tmp/skyduel-chrome.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" >>"$LOGF" 2>&1; then
      apt-get update -qq >>"$LOGF" 2>&1 || true
      apt-get install -y /tmp/skyduel-chrome.deb >>"$LOGF" 2>&1 || apt-get install -fy >>"$LOGF" 2>&1 || true
    fi
    rm -f /tmp/skyduel-chrome.deb
  fi
  CHROME_BIN="$(find_chrome || true)"
  if [ -z "$CHROME_BIN" ]; then
    step "  尝试通过系统 apt 源安装 chromium..."
    apt-get update -qq >>"$LOGF" 2>&1 || true
    apt-get install -y chromium >>"$LOGF" 2>&1 || apt-get install -y chromium-browser >>"$LOGF" 2>&1 || true
    CHROME_BIN="$(find_chrome || true)"
  fi
fi

if [ -z "$CHROME_BIN" ]; then
  emit 0 "Chrome/Chromium 安装失败（可手动 apt install chromium 后重试）"
  exit 1
fi

step "[3/3] 验证 Chrome 可启动..."
if "$CHROME_BIN" --version >>"$LOGF" 2>&1; then
  step "  Chrome 可用：$CHROME_BIN"
  emit 1 "托管运行环境就绪（Chrome: $CHROME_BIN，游戏包已就绪）。切换服务器模式 set server-mode host 或在后台切换即可。"
  exit 0
fi
emit 0 "Chrome 已安装但无法启动：$CHROME_BIN"
exit 1
