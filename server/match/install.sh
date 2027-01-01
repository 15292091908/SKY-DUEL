#!/usr/bin/env bash
# 苍穹对决 · 匹配服务器一键部署脚本（Ubuntu / Debian，免域名安装）
#
# 一键安装（不带域名）：
#   curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash
# 装完后再绑定域名（后台网页或命令行二选一）：
#   sudo skyduel-match domain <你的域名>
#
# 可选参数（一般都不用传）：
#   --port <端口>        匹配服务端口（默认 8788）
#   --admin-port <端口>  后台管理端口（默认 8789）
#   --domain <域名>      可选：安装完成后立即绑定该域名（也可用 --https-port）
#   --https-port <端口>  配合 --domain 使用的 HTTPS 端口（默认 443）
#   --role <master|child> 集群角色：主服务器 / 子服务器（不填则单机）
#   --master <URL>       子服务器填写的主服务器地址（如 ws://主服IP:8788 或 wss://主服域名）
#   --cluster-key <KEY>  子服务器填写的集群密钥（主服务器后台可复制加入命令）
#   --node-name <名称>   本节点名称/地域（如 黑龙江-哈尔滨）
#   --source <URL>       自定义文件拉取根地址

set -euo pipefail

PORT="8788"
ADMIN_PORT="8789"
DOMAIN=""
HTTPS_PORT="443"
DEFAULT_SOURCE="https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match"
MIRROR_SOURCE="https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match"
SOURCE_BASE="${MM_SOURCE_BASE:-$DEFAULT_SOURCE}"
APP_DIR="/opt/skyduel-match"
SERVER_MODE="match"
CLUSTER_ROLE=""
MASTER_URL=""
CLUSTER_KEY=""
NODE_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port|-p) PORT="${2:-}"; shift 2 ;;
    --admin-port) ADMIN_PORT="${2:-}"; shift 2 ;;
    --domain|-d) DOMAIN="${2:-}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:-}"; shift 2 ;;
    --source|-s) SOURCE_BASE="${2:-}"; shift 2 ;;
    --mode|-m) SERVER_MODE="${2:-match}"; shift 2 ;;
    --role) CLUSTER_ROLE="${2:-}"; shift 2 ;;
    --master|--master-url) MASTER_URL="${2:-}"; shift 2 ;;
    --cluster-key) CLUSTER_KEY="${2:-}"; shift 2 ;;
    --node-name) NODE_NAME="${2:-}"; shift 2 ;;
    --help|-h)
      echo "用法: sudo bash install.sh [--mode match|host] [--role master|child --master ws://主服IP:8788 --cluster-key 密钥 --node-name 名称] [--port 8788] [--admin-port 8789] [--domain 域名] [--https-port 443]"
      echo "  --mode   服务器模式：match 纯匹配（默认） / host 托管一体（服务器当房主）"
      echo "  --role   集群角色：单机不填；master 主服务器；child 子服务器（受主服控制，可无域名）"
      echo "  默认无需域名。安装后可在 http://服务器IP:8789/admin 后台绑定域名，或执行 sudo skyduel-match domain <域名>"
      exit 0 ;;
    *) echo "未知参数: $1（用 --help 查看用法）" >&2; exit 1 ;;
  esac
done

if [[ -n "$CLUSTER_ROLE" && "$CLUSTER_ROLE" != "master" && "$CLUSTER_ROLE" != "child" ]]; then
  echo "错误：--role 只能是 master（主服务器）或 child（子服务器）。" >&2; exit 1
fi
if [[ "$CLUSTER_ROLE" == "child" ]]; then
  if [[ -z "$MASTER_URL" || -z "$CLUSTER_KEY" ]]; then
    echo "错误：子服务器必须同时提供 --master ws://主服IP:8788 与 --cluster-key 集群密钥（主服务器后台可复制加入命令）。" >&2; exit 1
  fi
  if [[ ! "$CLUSTER_KEY" =~ ^[A-Za-z0-9_-]{6,64}$ ]]; then
    echo "错误：集群密钥需为 6~64 位字母数字/下划线/短横线。" >&2; exit 1
  fi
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

export DEBIAN_FRONTEND=noninteractive
echo "============================================================"
echo " 苍穹对决 · 匹配服务器一键安装（免域名）"
echo "============================================================"
echo "[1/5] 安装基础依赖与 Node.js..."
apt-get update -y
apt-get install -y curl ca-certificates coreutils sed grep tar

NODE_BIN="$(command -v node || true)"
need_node=1
if [[ -n "$NODE_BIN" ]]; then
  major="$($NODE_BIN -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 18 ]; then need_node=0; fi
fi
if [ "$need_node" -eq 1 ]; then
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
    if curl -fsSL --connect-timeout 15 --max-time 60 https://deb.nodesource.com/setup_20.x | bash -; then
      apt-get install -y nodejs || true
    fi
  fi
  NODE_BIN="$(command -v node || true)"
fi
major="$(${NODE_BIN:-false} -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
if [[ ! "$major" =~ ^[0-9]+$ ]] || [ "$major" -lt 18 ]; then
  echo "错误：需要 Node.js 18 及以上版本，自动安装失败。" >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "  Node: $NODE_BIN ($($NODE_BIN -v))"

# ---------------- 端口检测与占用提示切换 ----------------
port_free() {
  "$NODE_BIN" -e '
    const net = require("net"), s = net.createServer();
    s.once("error", () => process.exit(1));
    s.listen(Number(process.argv[1]), "0.0.0.0", () => s.close(() => process.exit(0)));
    setTimeout(() => process.exit(1), 2000);
  ' "$1" >/dev/null 2>&1
}
suggest_port() {
  "$NODE_BIN" -e '
    const net = require("net");
    const start = (Number(process.argv[1]) || 8788) + 1, excl = Number(process.argv[2]) || -1;
    let p = start;
    function tryOne() {
      if (p > 65535 || p > start + 500) { console.log(""); process.exit(0); }
      const cur = p++;
      if (cur === excl) return tryOne();
      const s = net.createServer();
      s.once("error", () => tryOne());
      s.listen(cur, "0.0.0.0", () => s.close(() => { console.log(String(cur)); process.exit(0); }));
    }
    tryOne();
  ' "$1" "$2" 2>/dev/null || true
}
# 真正尝试打开一次 /dev/tty（仅 -r 判断在部分环境会误判）
has_tty() {
  ( exec 3>/dev/tty && printf '' >&3 && exec 3>&- ) 2>/dev/null
}
valid_port_num() {
  local v="$1"
  [[ "$v" =~ ^[0-9]{4,5}$ ]] && [ "$v" -ge 1024 ] && [ "$v" -le 65535 ]
}

echo "[2/5] 检测端口占用（服务端口 $PORT / 后台端口 $ADMIN_PORT）..."
for _ in 1 2 3 4 5 6; do
  changed=0
  if ! valid_port_num "$PORT" || [ "$PORT" == "$ADMIN_PORT" ] || ! port_free "$PORT"; then
    SUG="$(suggest_port "${PORT:-8788}" "$ADMIN_PORT" || true)"; [[ -z "$SUG" ]] && SUG="8898"
    if has_tty; then
      echo "⚠ 服务端口 ${PORT} 已被占用或无效，请换一个端口（当前检测到空闲端口：$SUG）。" > /dev/tty
      NEWP=""
      read -r -p "请输入新的匹配服务端口（直接回车使用 $SUG）: " NEWP < /dev/tty || NEWP=""
      NEWP="${NEWP:-$SUG}"
      if ! valid_port_num "$NEWP" || [ "$NEWP" == "$ADMIN_PORT" ] || ! port_free "$NEWP"; then
        echo "端口 $NEWP 仍不可用，请重试或重新运行安装脚本并传入 --port。" >&2
        exit 1
      fi
      PORT="$NEWP"
    else
      echo "⚠ 服务端口 $PORT 已被占用，非交互环境自动切换为空闲端口 $SUG（可用 --port 指定）。"
      PORT="$SUG"
    fi
    changed=1
  fi
  if ! valid_port_num "$ADMIN_PORT" || [ "$ADMIN_PORT" == "$PORT" ] || ! port_free "$ADMIN_PORT"; then
    SUG="$(suggest_port "${ADMIN_PORT:-8789}" "$PORT" || true)"; [[ -z "$SUG" ]] && SUG="8899"
    if has_tty; then
      echo "⚠ 后台管理端口 ${ADMIN_PORT} 已被占用或无效，请换一个端口（当前检测到空闲端口：$SUG）。" > /dev/tty
      NEWP=""
      read -r -p "请输入新的后台管理端口（直接回车使用 $SUG）: " NEWP < /dev/tty || NEWP=""
      NEWP="${NEWP:-$SUG}"
      if ! valid_port_num "$NEWP" || [ "$NEWP" == "$PORT" ] || ! port_free "$NEWP"; then
        echo "端口 $NEWP 仍不可用，请重试或重新运行安装脚本并传入 --admin-port。" >&2
        exit 1
      fi
      ADMIN_PORT="$NEWP"
    else
      echo "⚠ 后台管理端口 $ADMIN_PORT 已被占用，非交互环境自动切换为空闲端口 $SUG（可用 --admin-port 指定）。"
      ADMIN_PORT="$SUG"
    fi
    changed=1
  fi
  [ "$changed" -eq 0 ] && break
done
if ! valid_port_num "$PORT" || ! valid_port_num "$ADMIN_PORT" || [ "$PORT" == "$ADMIN_PORT" ]; then
  echo "错误：最终端口校验未通过（服务端口 $PORT，后台端口 $ADMIN_PORT）。" >&2
  exit 1
fi
echo "  使用端口：服务端口 $PORT  后台端口 $ADMIN_PORT"

# ---------------- 下载匹配服文件并校验哈希 ----------------
echo "[3/5] 下载匹配服程序..."
TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT

fetch_file() {
  local rel="$1" out="$2" base
  for base in "$SOURCE_BASE" "$MIRROR_SOURCE"; do
    [[ -z "$base" ]] && continue
    if curl -fSL --connect-timeout 15 --max-time 180 -o "$out" "$base/$rel?t=$(date +%s)"; then
      EFFECTIVE_SOURCE="$base"
      return 0
    fi
  done
  return 1
}
EFFECTIVE_SOURCE="$SOURCE_BASE"
fetch_file "manifest.json" "$TMPD/manifest.json" || { echo "错误：无法获取 manifest.json，请检查网络。" >&2; exit 1; }
mkdir -p "$TMPD/files"
"$NODE_BIN" -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  for (const [name, hash] of Object.entries(m.files || {})) console.log(hash + "  " + name);
' "$TMPD/manifest.json" > "$TMPD/sha256.txt"

for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
  fetch_file "$fname" "$TMPD/files/$fname" || { echo "错误：下载 $fname 失败。" >&2; exit 1; }
done
(cd "$TMPD/files" && sha256sum -c "$TMPD/sha256.txt")
for jsf in "$TMPD/files"/*.js; do
  [ -f "$jsf" ] && "$NODE_BIN" --check "$jsf"
done

mkdir -p "$APP_DIR/backup" /etc/skyduel-match
if [ -f "$APP_DIR/match-server.js" ]; then
  BAK="$APP_DIR/backup/install-$(date +%Y%m%d%H%M%S)"
  mkdir -p "$BAK"
  for fname in $(awk '{print $2}' "$TMPD/sha256.txt") version.txt; do
    [ -f "$APP_DIR/$fname" ] && cp -a "$APP_DIR/$fname" "$BAK/$fname"
  done
fi
for fname in $(awk '{print $2}' "$TMPD/sha256.txt"); do
  case "$fname" in
    *.sh|cli.js) install -m 755 "$TMPD/files/$fname" "$APP_DIR/$fname" ;;
    *) install -m 644 "$TMPD/files/$fname" "$APP_DIR/$fname" ;;
  esac
done
ln -sf "$APP_DIR/cli.js" /usr/local/bin/skyduel-match
if [ -f "$APP_DIR/game-bundle.tar.gz" ]; then
  mkdir -p "$APP_DIR/game"
  tar -xzf "$APP_DIR/game-bundle.tar.gz" -C "$APP_DIR/game" || true
fi
"$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$TMPD/manifest.json" > "$APP_DIR/version.txt"

# 首次安装写入初始端口/模式/集群角色到 config.json（若已有配置文件则保留原密码与其它设置）
MM_CONFIG=/etc/skyduel-match/config.json MM_CLUSTER_ROLE="$CLUSTER_ROLE" MM_MASTER_URL="$MASTER_URL" MM_CLUSTER_KEY="$CLUSTER_KEY" MM_NODE_NAME="$NODE_NAME" "$NODE_BIN" -e '
  const C = require(process.argv[1] + "/common.js");
  const fs = require("fs");
  const existed = fs.existsSync(process.env.MM_CONFIG);
  const cfg = C.ensureConfigOnDisk();
  const extra = {};
  if (!existed) { extra.port = Number(process.argv[2]); extra.adminPort = Number(process.argv[3]); }
  if (process.argv[4] === "host" || process.argv[4] === "match") extra.serverMode = process.argv[4];
  const role = process.env.MM_CLUSTER_ROLE || "";
  if (role === "master" || role === "child") {
    extra.clusterRole = role; extra.clusterEnabled = true;
    if (process.env.MM_NODE_NAME) extra.nodeName = process.env.MM_NODE_NAME;
    if (role === "child") { extra.masterUrl = process.env.MM_MASTER_URL; extra.clusterKey = process.env.MM_CLUSTER_KEY; }
  }
  const next = C.normalizeConfig(Object.assign({}, cfg, extra), cfg);
  C.writeConfigToDisk(next);
' "$APP_DIR" "$PORT" "$ADMIN_PORT" "$SERVER_MODE"
# 从现有配置同步最终端口，确保回显与实际监听一致
PORT="$("$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync("/etc/skyduel-match/config.json","utf8")).port||process.argv[1])' "$PORT")"
ADMIN_PORT="$("$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync("/etc/skyduel-match/config.json","utf8")).adminPort||process.argv[1])' "$ADMIN_PORT")"

cat > /etc/default/skyduel-match <<EOF
PORT=$PORT
ADMIN_PORT=$ADMIN_PORT
SOURCE_BASE=$EFFECTIVE_SOURCE
EOF
chmod 644 /etc/default/skyduel-match

# ---------------- systemd 服务与自动更新调度 ----------------
echo "[4/5] 配置 systemd 服务与自动更新..."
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
TimeoutStopSec=12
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
Description=Sky Duel Match Server Update Scheduler

[Timer]
OnCalendar=*:0/5
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now skyduel-match.service
systemctl enable --now skyduel-match-update.timer
systemctl restart skyduel-match.service

echo "[5/5] 健康检查（服务端口 $PORT / 后台端口 $ADMIN_PORT）..."
svcOk=0
admOk=0
for _ in 1 2 3 4 5 6; do
  if curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then svcOk=1; fi
  if curl --noproxy '*' -fsS --max-time 3 "http://127.0.0.1:$ADMIN_PORT/healthz" >/dev/null 2>&1; then admOk=1; fi
  [ "$svcOk" -eq 1 ] && [ "$admOk" -eq 1 ] && break
  sleep 1
done

if [ "$SERVER_MODE" = "host" ] || [ "$(cat /etc/skyduel-match/config.json | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).serverMode||"match")}catch(e){console.log("match")}})')" = "host" ]; then
  echo "[附加] 安装托管模式所需 Chrome 环境..."
  bash "$APP_DIR/host-setup.sh" || echo "提示：托管环境自动安装未完成，可稍后执行 sudo skyduel-match host-setup"
fi

# ufw 放行后台端口与服务端口（若 ufw 启用）
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow "$ADMIN_PORT/tcp" >/dev/null 2>&1 || true
  ufw allow "$PORT/tcp" >/dev/null 2>&1 || true
fi

PUB_IP="$(curl -4 -s --max-time 4 https://api.ipify.org 2>/dev/null || true)"
[[ -z "$PUB_IP" ]] && PUB_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
[[ -z "$PUB_IP" ]] && PUB_IP="服务器IP"

echo ""
echo "============================================================"
if [ "$svcOk" -eq 1 ] && [ "$admOk" -eq 1 ]; then
  echo " 安装完成！"
  echo " 后台地址：http://$PUB_IP:$ADMIN_PORT/admin  （默认 admin / admin）"
  echo " 绑定域名（二选一）："
  echo "   1. 进后台「域名与端口」填域名点绑定（自动测试可用性）"
  echo "   2. 命令行：sudo skyduel-match domain 你的域名"
  echo "      非默认 HTTPS 端口示例：sudo skyduel-match domain 你的域名 --https-port 8443"
  echo " 切换端口："
  echo "   sudo skyduel-match set port <新服务端口>"
  echo "   sudo skyduel-match set admin-port <新后台端口>"
  echo " 双模式切换：sudo skyduel-match set server-mode host（托管一体·服务器当房主）/ match（纯匹配）"
  echo " 其它功能：黑白名单 acl、DDNS ddns、多服集群 cluster（sudo skyduel-match help 查看全部）"
  echo " 其它命令：sudo skyduel-match status / config / update / help"
  echo " 注意：云安全组请放行 $ADMIN_PORT、80（申请证书用）及域名 HTTPS 端口。"
else
  echo " 服务健康检查未通过，请执行 journalctl -u skyduel-match -n 50 查看。" >&2
fi
echo "============================================================"

# 可选：安装参数直接带了域名则立即执行绑定流程
if [ -n "$DOMAIN" ] && [ "$svcOk" -eq 1 ] && [ "$admOk" -eq 1 ]; then
  echo ""
  echo "检测到 --domain 参数，开始测试并绑定域名 $DOMAIN ..."
  "$NODE_BIN" "$APP_DIR/cli.js" domain "$DOMAIN" --https-port "$HTTPS_PORT" || echo "域名绑定未完成，可稍后执行 sudo skyduel-match domain $DOMAIN 重试。"
fi
