#!/usr/bin/env bash
# 苍穹对决 · 匹配服务器卸载脚本
# 用法：sudo bash /opt/skyduel-match/uninstall.sh   （或 sudo skyduel-match uninstall；加 --yes 跳过确认）

set -euo pipefail
APP_DIR="/opt/skyduel-match"
YES=0
[[ "${1:-}" == "--yes" ]] && YES=1

if [[ "$(id -u)" -ne 0 ]]; then echo "请使用 sudo 运行。" >&2; exit 1; fi

if [ "$YES" -ne 1 ] && [ -r /dev/tty ]; then
  read -r -p "确认卸载苍穹对决匹配服务器并删除程序与配置（$APP_DIR 和 /etc/skyduel-match）吗？(y/N): " ans < /dev/tty || ans="n"
  case "$ans" in y|Y|yes|YES) ;; *) echo "已取消。"; exit 0 ;; esac
fi

systemctl stop skyduel-match-update.timer skyduel-match.service 2>/dev/null || true
systemctl disable skyduel-match-update.timer skyduel-match.service 2>/dev/null || true
rm -f /etc/systemd/system/skyduel-match.service \
      /etc/systemd/system/skyduel-match-update.service \
      /etc/systemd/system/skyduel-match-update.timer \
      /etc/default/skyduel-match /tmp/skyduel-match-updater-run.sh /usr/local/bin/skyduel-match
systemctl daemon-reload

# 只清理本程序管理的 Caddy 配置（不动玩家自己的其它 Caddy 站点）
if [ -f /etc/caddy/Caddyfile ] && grep -q "# managed by skyduel-match" /etc/caddy/Caddyfile 2>/dev/null; then
  if [ -f /etc/skyduel-match/caddy.prev ]; then
    cp /etc/skyduel-match/caddy.prev /etc/caddy/Caddyfile
  else
    : > /etc/caddy/Caddyfile
  fi
  systemctl reload caddy 2>/dev/null || systemctl restart caddy 2>/dev/null || systemctl stop caddy 2>/dev/null || true
fi

rm -rf "$APP_DIR" /etc/skyduel-match
echo "苍穹对决匹配服务器已卸载（Caddy / Node 软件包保留未删除）。"
