#!/usr/bin/env bash
# 苍穹对决 · 匹配服域名绑定与可用性测试（供后台网页 /admin/api/domain 和命令行 skyduel-match domain 共同调用）
#
# 用法：
#   bash domain.sh check <域名> [--https-port 443] [--json]   只测试域名可用性，不改系统
#   bash domain.sh bind  <域名> [--https-port 443] [--json]   测试通过后配置 Caddy 并实测 HTTPS
#   bash domain.sh unbind [--json]                            解绑域名，恢复本程序修改前的 Caddyfile
#
# 环境变量：SVC_PORT（本地匹配服务端口，默认 8788）、ADMIN_PORT（本地后台端口，默认 8789）
# 输出：最后一段/一行固定为 JSON（--json 时仅输出 JSON）：
#   { ok, action, domain, httpsPort, playerHost, steps:[{name,ok,detail}], msg }

set -u

ACTION="${1:-check}"
if [[ "$ACTION" != "check" && "$ACTION" != "bind" && "$ACTION" != "unbind" && "$ACTION" != "reconfig" ]]; then ACTION="check"; fi
shift || true

DOMAIN=""
HTTPS_PORT="443"
HTTPS_PORT_GIVEN=0
JSON_OUT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --https-port) HTTPS_PORT="${2:-443}"; HTTPS_PORT_GIVEN=1; shift 2 ;;
    --json) JSON_OUT=1; shift ;;
    *)
      if [[ -z "$DOMAIN" ]]; then DOMAIN="$1"; fi
      shift ;;
  esac
done

SVC_PORT="${SVC_PORT:-8788}"
ADMIN_PORT="${ADMIN_PORT:-8789}"
CFG_DIR="${SD_ETC_DIR:-/etc/skyduel-match}"
CADDY_ETC="${CADDY_ETC:-/etc/caddy}"
CADDYFILE="$CADDY_ETC/Caddyfile"
PREV_CADDY="$CFG_DIR/caddy.prev"

TMPD="$(mktemp -d 2>/dev/null || mktemp -d -t sdmm)"
cleanup_tmp() { if [ "$(uname -s)" = "Linux" ]; then rm -rf "$TMPD"; fi; }
trap cleanup_tmp EXIT
STEPS_FILE="$TMPD/steps.tsv"
: > "$STEPS_FILE"

step() {
  local name="$1" ok="$2" detail="$3"
  detail="$(printf '%s' "$detail" | tr '\t\r\n' '   ')"
  printf '%s\t%s\t%s\n' "$name" "$ok" "$detail" >> "$STEPS_FILE"
  if [[ "$JSON_OUT" -eq 0 ]]; then
    if [[ "$ok" == "1" ]]; then echo "  ✓ $name：$detail"; else echo "  ✗ $name：$detail"; fi
  fi
}

emit_json() {
  DOMAIN="$DOMAIN" HTTPS_PORT="$HTTPS_PORT" ACTION="$ACTION" OK_FLAG="$1" MSG="$2" PHOST="$3" STEPS_FILE="$STEPS_FILE" node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.env.STEPS_FILE, "utf8").split("\n").filter(Boolean);
    const steps = lines.map((l) => { const p = l.split("\t"); return { name: p[0] || "", ok: p[1] === "1", detail: p.slice(2).join(" ") }; });
    process.stdout.write(JSON.stringify({
      ok: process.env.OK_FLAG === "1", action: process.env.ACTION,
      domain: process.env.DOMAIN, httpsPort: Number(process.env.HTTPS_PORT),
      playerHost: process.env.PHOS, steps, msg: process.env.MSG,
    }) + "\n");
  '
}

DOMAIN="$(echo "$DOMAIN" | tr 'A-Z' 'a-z' | tr -d '[:space:]' | sed -E 's#^[a-z]+://##; s#/.*$##; s#:.*$##')"

write_caddyfile() {
  mkdir -p "$CADDY_ETC" "$CFG_DIR" 2>/dev/null || true
  local site="$DOMAIN"
  [[ "$HTTPS_PORT" != "443" ]] && site="https://$DOMAIN:$HTTPS_PORT"
  cat > "$CADDYFILE" <<EOF
# managed by skyduel-match
$site {
    encode zstd gzip
    @admin path /admin /admin/*
    handle @admin {
        reverse_proxy 127.0.0.1:$ADMIN_PORT
    }
    handle {
        reverse_proxy 127.0.0.1:$SVC_PORT
    }
}
EOF
}

reload_caddy() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable caddy >/dev/null 2>&1 || true
    systemctl reload caddy >/dev/null 2>&1 || systemctl restart caddy >/dev/null 2>&1 || true
  fi
}

if [[ "$ACTION" == "reconfig" ]]; then
  if [[ -f "$CADDYFILE" ]] && grep -q "# managed by skyduel-match" "$CADDYFILE" 2>/dev/null && [[ -n "$DOMAIN" ]]; then
    write_caddyfile
    reload_caddy
    step "反代端口更新" "1" "Caddy 已指向服务端口 $SVC_PORT、后台端口 $ADMIN_PORT"
  fi
  emit_json "1" "ok" ""
  exit 0
fi

if [[ "$ACTION" == "unbind" ]]; then
  if [[ -f "$CADDYFILE" ]] && grep -q "# managed by skyduel-match" "$CADDYFILE" 2>/dev/null; then
    if [[ -f "$PREV_CADDY" ]]; then
      cp "$PREV_CADDY" "$CADDYFILE" 2>/dev/null || true
      rm -f "$PREV_CADDY"
    else
      : > "$CADDYFILE"
    fi
    if command -v systemctl >/dev/null 2>&1; then
      systemctl reload caddy 2>/dev/null || systemctl restart caddy 2>/dev/null || systemctl stop caddy 2>/dev/null || true
    fi
    step "解绑域名" "1" "已移除本服务的 Caddy 反代配置并恢复原配置"
  else
    step "解绑域名" "1" "当前未由本程序托管域名反代，无需变更"
  fi
  emit_json "1" "已解绑域名" ""
  exit 0
fi

# ---------------- 工具函数 ----------------
port_free() {
  local p="$1"
  node -e '
    const net = require("net");
    const s = net.createServer();
    s.once("error", () => process.exit(1));
    s.listen(Number(process.argv[1]), "0.0.0.0", () => { s.close(() => process.exit(0)); });
    setTimeout(() => process.exit(1), 2500);
  ' "$p" >/dev/null 2>&1
}

suggest_port() {
  node -e '
    const net = require("net");
    const base = Number(process.argv[1]) || 8443;
    const cand = [base + 1, base + 2, 8443, 8444, 9443, 18080, 19090].filter((p, i, a) => p >= 1024 && p <= 65535 && a.indexOf(p) === i);
    let i = 0;
    function next() {
      if (i >= cand.length) { console.log(""); process.exit(0); }
      const p = cand[i++];
      const s = net.createServer();
      s.once("error", () => next());
      s.listen(p, "0.0.0.0", () => { s.close(() => { console.log(String(p)); process.exit(0); }); });
    }
    next();
  ' "$1" 2>/dev/null
}

is_our_caddy_active() {
  [[ -f "$CADDYFILE" ]] && grep -q "# managed by skyduel-match" "$CADDYFILE" 2>/dev/null || return 1
  command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet caddy 2>/dev/null
}

check_domain_all() {
  # 1) 格式
  if [[ -z "$DOMAIN" || ! "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ || "$DOMAIN" =~ ^[0-9.]+$ ]]; then
    step "域名格式" "0" "无效域名「$DOMAIN」（需形如 match.example.com，不能是纯 IP）"
    return 1
  fi
  step "域名格式" "1" "$DOMAIN"

  # 2) DNS 解析与本机 IP 比对
  local dnsOut
  dnsOut="$(node -e '
    const dns = require("dns").promises, os = require("os"), https = require("https"), http = require("http");
    const d = process.argv[1];
    function getPub() {
      return new Promise((resolve) => {
        const urls = ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"];
        let done = false, idx = 0;
        function tryNext() {
          if (done || idx >= urls.length) { if (!done) { done = true; resolve(""); } return; }
          const u = urls[idx++];
          const m = u.startsWith("https") ? https : http;
          const req = m.get(u, { timeout: 3500 }, (r) => {
            let b = ""; r.on("data", (c) => (b += c));
            r.on("end", () => { const ip = b.trim(); if (!done && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) { done = true; resolve(ip); } else tryNext(); });
          });
          req.on("error", tryNext); req.on("timeout", () => { req.destroy(); tryNext(); });
        }
        tryNext();
      });
    }
    (async () => {
      let ips = [];
      try { ips = ips.concat(await dns.resolve4(d)); } catch (e) {}
      try { ips = ips.concat(await dns.resolve6(d)); } catch (e) {}
      ips = [...new Set(ips)];
      const pub = await getPub();
      const local = new Set(Object.values(os.networkInterfaces()).flat().map((x) => x.address).filter(Boolean));
      if (pub) local.add(pub);
      const hit = ips.filter((ip) => local.has(ip));
      console.log(JSON.stringify({ ips, pub, hit }));
    })();
  ' "$DOMAIN" 2>/dev/null)"

  local dnsOk
  dnsOk="$(DNS_OUT="$dnsOut" node -e '
    let j = null; try { j = JSON.parse(process.env.DNS_OUT || ""); } catch (e) {}
    if (!j || !j.ips || !j.ips.length) { console.log("FAIL\t域名无法解析（请确认域名已添加 A 记录指向本服务器）"); process.exit(0); }
    if (j.hit && j.hit.length) { console.log("OK\t解析正确，已指向本机（" + j.ips.join(", ") + "）"); process.exit(0); }
    if (j.pub) { console.log("FAIL\t域名解析到 " + j.ips.join(",") + "，本机公网 IP 是 " + j.pub + "（请把 A 记录改为本机 IP）"); process.exit(0); }
    console.log("WARN\t解析到 " + j.ips.join(",") + "（未能自动获取本机公网 IP 比对，请确认指向本机）");
  ')"

  local dHead dMsg
  dHead="${dnsOk%%$'\t'*}"
  dMsg="${dnsOk#*$'\t'}"
  if [[ "$dHead" == "FAIL" ]]; then step "DNS 解析" "0" "$dMsg"; return 1; fi
  step "DNS 解析" "1" "$dMsg"

  # 3) HTTPS 端口占用
  if ! [[ "$HTTPS_PORT" =~ ^[0-9]{1,5}$ ]] || [ "$HTTPS_PORT" -lt 1 ] || [ "$HTTPS_PORT" -gt 65535 ]; then
    step "HTTPS 端口" "0" "端口 $HTTPS_PORT 无效（1~65535）"
    return 1
  fi
  if port_free "$HTTPS_PORT" || { is_our_caddy_active && { [[ "$HTTPS_PORT" == "443" ]] || grep -q ":$HTTPS_PORT" "$CADDYFILE" 2>/dev/null; }; }; then
    step "HTTPS 端口" "1" "端口 $HTTPS_PORT 可用"
  else
    local sug
    sug="$(suggest_port "$HTTPS_PORT")"
    step "HTTPS 端口" "0" "端口 $HTTPS_PORT 已被其它程序占用（如 nginx）。请换一个端口${sug:+，例如空闲端口 $sug（加 --https-port $sug）}"
    return 1
  fi

  # 4) 80 端口（证书 HTTP 验证）
  if port_free "80" || is_our_caddy_active; then
    step "证书验证端口" "1" "80 端口可用于 ACME 证书申请（请确认云安全组已放行 80 和 $HTTPS_PORT）"
  else
    step "证书验证端口" "0" "80 端口已被其它程序占用，申请证书无法完成 HTTP 验证，请先释放 80 端口给 Caddy"
    return 1
  fi
  return 0
}

install_caddy() {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y >/dev/null 2>&1 || true
  apt-get install -y curl ca-certificates gnupg >/dev/null 2>&1 || true
  if command -v caddy >/dev/null 2>&1; then return 0; fi
  apt-get install -y caddy >/dev/null 2>&1 && return 0
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gpg >/dev/null 2>&1 || true
  install -d -m 0755 /usr/share/keyrings 2>/dev/null || true
  curl -fsSL --connect-timeout 15 --max-time 60 "https://dl.cloudsmith.io/public/caddy/stable/gpg.key" | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null || return 1
  curl -fsSL --connect-timeout 15 --max-time 60 "https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt" > /etc/apt/sources.list.d/caddy-stable.list 2>/dev/null || return 1
  apt-get update -y >/dev/null 2>&1 || true
  apt-get install -y caddy >/dev/null 2>&1
}

if [[ "$ACTION" == "check" ]]; then
  if check_domain_all; then
    emit_json "1" "域名可用性检查通过" ""
    exit 0
  else
    emit_json "0" "域名检查未通过，请按上面失败项处理" ""
    exit 2
  fi
fi

# ---------------- bind ----------------
if [[ "$(id -u)" -ne 0 && "${MM_TEST_ALLOW_NONROOT:-}" != "1" ]]; then
  emit_json "0" "绑定域名需要 root 权限（请用 sudo）" ""
  exit 1
fi

if ! check_domain_all; then
  emit_json "0" "域名预检查未通过，未做任何修改；请修正后重试" ""
  exit 2
fi

if install_caddy && command -v caddy >/dev/null 2>&1; then
  step "安装 Caddy" "1" "Caddy 已就绪"
else
  step "安装 Caddy" "0" "Caddy 安装失败，请检查 apt 网络源"
  emit_json "0" "Caddy 安装失败" ""
  exit 1
fi

mkdir -p "$CFG_DIR" "$CADDY_ETC"
if [[ -f "$CADDYFILE" ]] && ! grep -q "# managed by skyduel-match" "$CADDYFILE" 2>/dev/null; then
  cp "$CADDYFILE" "$PREV_CADDY" 2>/dev/null || true
fi

write_caddyfile

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow "$HTTPS_PORT/tcp" >/dev/null 2>&1 || true
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl restart caddy >/dev/null 2>&1 || true
fi

step "配置 Caddy 反代" "1" "已配置 $DOMAIN → 匹配服务 $SVC_PORT / 后台 $ADMIN_PORT，正在申请证书..."

# 实测 HTTPS + 证书链（严格校验证书，自签证书不会通过）
httpsCheck="$(DOMAIN="$DOMAIN" HTTPS_PORT="$HTTPS_PORT" node -e '
  const https = require("https");
  const d = process.env.DOMAIN, p = Number(process.env.HTTPS_PORT);
  let tries = 0, lastErr = "";
  function attempt() {
    tries++;
    const req = https.get({ hostname: d, port: p, path: "/healthz", servername: d, timeout: 5000 }, (res) => {
      let b = ""; res.on("data", (c) => (b += c));
      res.on("end", () => {
        if (res.statusCode === 200 && b.indexOf("\"ok\":true") >= 0) { console.log("OK\tHTTPS 与证书验证通过"); process.exit(0); }
        lastErr = "HTTP " + res.statusCode; next();
      });
    });
    req.on("error", (e) => { lastErr = e.code || e.message || String(e); next(); });
    req.on("timeout", () => { req.destroy(); lastErr = "连接超时"; next(); });
  }
  function next() {
    if (tries >= 23) { console.log("FAIL\t" + lastErr); process.exit(1); }
    setTimeout(attempt, 2000);
  }
  attempt();
' 2>&1 || true)"

hHead="${httpsCheck%%$'\t'*}"
hMsg="${httpsCheck#*$'\t'}"
if [[ "$hHead" == "OK" ]]; then
  step "HTTPS 可用性实测" "1" "$hMsg"
  emit_json "1" "域名绑定成功，HTTPS 可用性测试已通过" "$([[ "$HTTPS_PORT" == "443" ]] && echo "$DOMAIN" || echo "$DOMAIN:$HTTPS_PORT")"
  exit 0
else
  caddyErr="$(journalctl -u caddy -n 30 --no-pager 2>/dev/null | grep -iE 'error|acme|timeout|tls|certificate' | tail -n 3 | tr '\n' ' ' | cut -c1-260 || true)"
  step "HTTPS 可用性实测" "0" "暂时无法通过 HTTPS 访问（${hMsg:-超时}）。请检查云安全组是否放行 80 与 $HTTPS_PORT、域名解析是否已生效。${caddyErr:+ Caddy 日志：$caddyErr}"
  emit_json "0" "已写入 Caddy 配置但 HTTPS 实测未通过，请检查安全组与解析后重新点「绑定域名」重试（不会中断已有本地端口）" ""
  exit 1
fi
