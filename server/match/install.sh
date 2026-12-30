#!/usr/bin/env bash
# 苍穹对决 · 匹配服务器一键部署脚本（Ubuntu / Debian，强制域名 + Caddy 自动 HTTPS 证书）
#
# 用法（推荐）：
#   curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --domain match.example.com
# 也可先下载再执行：
#   wget -O install.sh https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh
#   sudo bash install.sh --domain match.example.com
#
# 可选参数：
#   --domain <域名>   必填（如 match.example.com，必须已解析到本机公网 IP，不能用纯 IP）
#   --port <端口>     本地回环监听端口（默认 8788，不对公网开放，由 Caddy 443 反代）
#   --source <URL>    自定义文件拉取根地址（默认从 GitHub 官方仓库拉，失败自动回退 jsDelivr）

set -euo pipefail

DOMAIN=""
PORT="8788"
DEFAULT_SOURCE="https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match"
MIRROR_SOURCE="https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match"
SOURCE_BASE="${MM_SOURCE_BASE:-$DEFAULT_SOURCE}"
APP_DIR="/opt/skyduel-match"
SERVICE_NAME="skyduel-match"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain|-d) DOMAIN="${2:-}"; shift 2 ;;
    --port|-p) PORT="${2:-}"; shift 2 ;;
    --source|-s) SOURCE_BASE="${2:-}"; shift 2 ;;
    --help|-h)
      echo "用法: sudo bash install.sh --domain <你的域名> [--port 8788] [--source <URL>]"
      exit 0 ;;
    *)
      if [[ -z "$DOMAIN" && "$1" != -* ]]; then DOMAIN="$1"; shift; else echo "未知参数: $1" >&2; exit 1; fi ;;
  esac
done

# 交互终端下没传 --domain 时询问一次
if [[ -z "$DOMAIN" && -r /dev/tty ]]; then
  read -r -p "请输入要绑定的域名（需已解析到本机公网 IP）: " DOMAIN < /dev/tty || true
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "错误：请使用 root 或 sudo 运行本脚本。" >&2
  exit 1
fi

if [[ ! -f /etc/os-release ]]; then
  echo "错误：无法识别系统版本（仅支持 Ubuntu / Debian）。" >&2
  exit 1
fi
. /etc/os-release
case "${ID:-} ${ID_LIKE:-}" in
  *ubuntu*|*debian*) ;;
  *) echo "错误：当前系统为 ${PRETTY_NAME:-未知}，本脚本支持 Ubuntu / Debian。" >&2; exit 1 ;;
esac

# 域名清洗：允许玩家把 https://xxx.com/ 一起粘进来
DOMAIN="$(echo "$DOMAIN" | sed -E 's#^[a-zA-Z]+://##; s#/.*$##; s#:.*$##' | tr 'A-Z' 'a-z' | tr -d '[:space:]')"
if [[ -z "$DOMAIN" || ! "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ || "$DOMAIN" =~ ^[0-9.]+$ ]]; then
  echo "错误：必须提供有效域名（例如 match.example.com），不能只填 IP。" >&2
  echo "原因：游戏网页运行在 https:// 下，浏览器只允许连接带受信任证书的 wss://（WebSocket over TLS）。" >&2
  echo "示例：curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --domain match.example.com" >&2
  exit 1
fi

if ! [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then
  echo "错误：--port 必须是 1024~65535 之间的本地端口。" >&2
  exit 1
fi

echo "============================================================"
echo " 苍穹对决 · 匹配服务器安装"
echo " 域名：$DOMAIN   本地端口：127.0.0.1:$PORT"
echo "============================================================"

export DEBIAN_FRONTEND=noninteractive
echo "[1/6] 安装基础依赖..."
apt-get update -y
apt-get install -y curl ca-certificates coreutils sed grep

# ---------------- Node.js（>= 18）----------------
NODE_BIN="$(command -v node || true)"
need_node=1
if [[ -n "$NODE_BIN" ]]; then
  major="$($NODE_BIN -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 18 ]; then need_node=0; fi
fi
if [ "$need_node" -eq 1 ]; then
  echo "[2/6] 安装 Node.js 20 LTS..."
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NARCH="x64" ;;
    aarch64|arm64) NARCH="arm64" ;;
    *) NARCH="" ;;
  esac
  installed=0
  if [[ -n "$NARCH" ]]; then
    apt-get install -y xz-utils
    NVER="v20.18.1"
    TARBALL="/tmp/node-$NVER-linux-$NARCH.tar.xz"
    if curl -fSL --connect-timeout 15 --max-time 180 -o "$TARBALL" "https://nodejs.org/dist/$NVER/node-$NVER-linux-$NARCH.tar.xz"; then
      mkdir -p /opt/node20
      tar -xJf "$TARBALL" -C /opt/node20 --strip-components=1
      rm -f "$TARBALL"
      ln -sf /opt/node20/bin/node /usr/local/bin/node
      ln -sf /opt/node20/bin/npm /usr/local/bin/npm
      installed=1
    fi
  fi
  if [ "$installed" -eq 0 ]; then
    echo "  官方二进制下载失败，尝试 NodeSource apt 源..."
    if curl -fsSL --connect-timeout 15 --max-time 60 https://deb.nodesource.com/setup_20.x | bash -; then
      apt-get install -y nodejs || true
    fi
  fi
  NODE_BIN="$(command -v node || true)"
  major="$(${NODE_BIN:-false} -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
  if [[ ! "$major" =~ ^[0-9]+$ ]] || [ "$major" -lt 18 ]; then
    echo "错误：未能安装 Node.js 18 及以上版本，请手动安装 Node 20 后重跑本脚本。" >&2
    exit 1
  fi
else
  echo "[2/6] 检测到 Node.js $($NODE_BIN -v)，无需重复安装。"
fi
NODE_BIN="$(command -v node)"
echo "  使用 Node: $NODE_BIN ($($NODE_BIN -v))"

# ---------------- 下载匹配服文件并校验哈希 ----------------
echo "[3/6] 下载匹配服程序..."
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT

fetch_file() {
  local rel="$1" out="$2" base
  for base in "$SOURCE_BASE" "$MIRROR_SOURCE"; do
    [[ -z "$base" ]] && continue
    if curl -fSL --connect-timeout 15 --max-time 60 -o "$out" "$base/$rel?t=$(date +%s)"; then
      EFFECTIVE_SOURCE="$base"
      return 0
    fi
  done
  return 1
}
EFFECTIVE_SOURCE="$SOURCE_BASE"
fetch_file "manifest.json" "$TMPD/manifest.json" || { echo "错误：无法从仓库获取 manifest.json，请检查网络。" >&2; exit 1; }
mkdir -p "$TMPD/files"
while IFS= read -r line; do [[ -n "$line" ]] && echo "$line"; done < <("$NODE_BIN" -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [name, hash] of Object.entries(m.files || {})) console.log(hash + "  " + name);
' "$TMPD/manifest.json") > "$TMPD/sha256.txt"

for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
  fetch_file "$fname" "$TMPD/files/$fname" || { echo "错误：下载 $fname 失败。" >&2; exit 1; }
done
(cd "$TMPD/files" && sha256sum -c "$TMPD/sha256.txt")
for jsf in match-server.js common.js cli.js; do
  [ -f "$TMPD/files/$jsf" ] && "$NODE_BIN" --check "$TMPD/files/$jsf"
done

# 备份当前旧版本（若存在）以便回滚
if [ -f "$APP_DIR/match-server.js" ]; then
  BAK="$APP_DIR/backup/$(date +%Y%m%d%H%M%S)"
  mkdir -p "$BAK"
  for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
    [ -f "$APP_DIR/$fname" ] && cp -a "$APP_DIR/$fname" "$BAK/$fname"
  done
  [ -f "$APP_DIR/version.txt" ] && cp -a "$APP_DIR/version.txt" "$BAK/version.txt"
fi

mkdir -p "$APP_DIR/backup" /etc/skyduel-match
for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
  case "$fname" in
    cli.js) install -m 755 "$TMPD/files/$fname" "$APP_DIR/$fname" ;;
    *.sh) install -m 755 "$TMPD/files/$fname" "$APP_DIR/$fname" ;;
    *) install -m 644 "$TMPD/files/$fname" "$APP_DIR/$fname" ;;
  esac
done
ln -sf "$APP_DIR/cli.js" /usr/local/bin/skyduel-match
# 注意：已有 /etc/skyduel-match/config.json（含管理员自定义密码/配置）绝不覆盖；首次由服务端启动自动生成默认 admin/admin
"$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$TMPD/manifest.json" > "$APP_DIR/version.txt"

cat > /etc/default/skyduel-match <<EOF
PORT=$PORT
SOURCE_BASE=$EFFECTIVE_SOURCE
EOF
chmod 644 /etc/default/skyduel-match

# ---------------- systemd 服务与自动更新调度 timer ----------------
echo "[4/6] 配置 systemd 服务与自动更新调度（默认每天本地时间 00:00 更新，可在后台/命令行调整）..."
cat > /etc/systemd/system/skyduel-match.service <<EOF
[Unit]
Description=Sky Duel Match Server
After=network.target

[Service]
Type=simple
EnvironmentFile=/etc/default/skyduel-match
Environment=MM_CONFIG=/etc/skyduel-match/config.json
ExecStart=$NODE_BIN $APP_DIR/match-server.js
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/skyduel-match-update.service <<EOF
[Unit]
Description=Sky Duel Match Server Scheduled Update

[Service]
Type=oneshot
ExecStart=/bin/bash -c 'cp $APP_DIR/updater.sh /tmp/skyduel-match-updater-run.sh && chmod +x /tmp/skyduel-match-updater-run.sh && exec /bin/bash /tmp/skyduel-match-updater-run.sh --scheduled'
EOF

cat > /etc/systemd/system/skyduel-match-update.timer <<EOF
[Unit]
Description=Sky Duel Match Server Update Scheduler (every 5 min; executes at configured updateTime)

[Timer]
OnCalendar=*:0/5
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now skyduel-match.service
systemctl enable --now skyduel-match-update.timer

# ---------------- Caddy 自动 HTTPS 反代 ----------------
echo "[5/6] 安装并配置 Caddy 自动证书反代..."
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y caddy || {
    echo "  系统源无 Caddy，添加 Caddy 官方 apt 仓库..."
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gpg
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL --connect-timeout 15 --max-time 60 "https://dl.cloudsmith.io/public/caddy/stable/gpg.key" | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsSL --connect-timeout 15 --max-time 60 "https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt" > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  }
fi

CADDY_STAMP="$(date +%Y%m%d%H%M%S)"
if [ -f /etc/caddy/Caddyfile ]; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$CADDY_STAMP"
fi
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
    encode zstd gzip
    reverse_proxy 127.0.0.1:$PORT
}
EOF

# 放行 ufw（若启用）
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
fi

systemctl enable caddy
systemctl restart caddy
systemctl restart skyduel-match.service

echo "[6/6] 检查本地服务状态..."
ok=0
for _ in 1 2 3 4 5; do
  if curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done

echo ""
echo "============================================================"
if [ "$ok" -eq 1 ]; then
  echo " 安装完成！"
  echo " 在游戏「匹配模式」中填写以下任一地址均可："
  echo "   $DOMAIN"
  echo "   https://$DOMAIN"
  echo " 健康检查： https://$DOMAIN/healthz"
  echo " 管理后台： https://$DOMAIN/admin   （默认账号 admin 密码 admin，登录后请及时修改）"
  echo " 命令行管理（与后台等价）："
  echo "   sudo skyduel-match config                  查看全部配置"
  echo "   sudo skyduel-match set <键名> <值>           改配置（热生效，不重启）"
  echo "   sudo skyduel-match set-password 新密码      改后台密码"
  echo "   sudo skyduel-match update                  立即手动更新"
  echo "   sudo skyduel-match help                    全部命令"
  echo " 自动更新： 默认每天服务器本地时间 00:00（可在后台或命令行修改）"
  echo " 查看日志： sudo skyduel-match logs"
  echo " 卸载命令： sudo skyduel-match uninstall"
  echo ""
  echo " 注意：请确认域名 A 记录已解析到本机公网 IP，且云服务器安全组放行 80 / 443 端口，"
  echo "       Caddy 首次申请 HTTPS 证书通常需要几十秒。"
else
  echo " 服务已启动但健康检查未通过，请运行 journalctl -u skyduel-match -n 50 查看原因。" >&2
fi
echo "============================================================"
