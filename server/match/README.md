# 苍穹对决 · 匹配服务器部署包（玩家自部署）

给《苍穹对决》「匹配模式」用的独立撮合服务器。**只撮合，不进对局**：凑齐同玩法、同人数、同规则的玩家 → 随机指定房主（死斗由房主确认击杀目标）→ 转发 WebRTC offer/answer → 全员 P2P 连通后自动断开匹配服。全程 `iceServers: []` 纯直连，不用 STUN/TURN。

零 `npm install` 依赖（Node.js ≥ 18，手写 RFC 6455 WebSocket），支持 **Ubuntu 20.04 / 22.04 / 24.04、Debian 11 / 12 / 13**。

## 一键安装（免域名）

```bash
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash
```

拉 GitHub Raw 慢时用 jsDelivr 镜像源：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match/install.sh | sudo bash -s -- --source https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match
```

可选参数：`--port 8788`（匹配服务端口）、`--admin-port 8789`（后台端口）、`--source URL`、`--domain 域名`（可选：装完立即绑定）。

安装内容：Node（若缺则装 20 LTS）、`/opt/skyduel-match/` 程序与 CLI 软链 `/usr/local/bin/skyduel-match`、systemd 服务 `skyduel-match.service` 与更新定时器 `skyduel-match-update.timer`。**基础安装不装 Caddy、不改已有网站配置。**

### 两个端口

| 配置键 | 默认 | 监听内容 |
|---|---|---|
| `port`（服务端口） | `8788` | `/match` WebSocket 与 `/healthz` |
| `adminPort`（后台端口） | `8789` | `/admin` 管理网页与 `/admin/api/*`（访问 `/` 跳转 `/admin`） |

- **安装时端口被占用**：交互终端（有 `/dev/tty`）提示输入新端口并给空闲建议值；非交互自动切到空闲端口并打印提示。
- **运行中改端口**：被占用会保持原端口不变并提示切换其它端口（CLI 会直接报错并给出建议空闲端口）。已绑定域名时自动更新 Caddy 反代目标端口。

## 绑定域名（部署后，自动测试可用性）

后台网页「域名与端口」或命令行二选一（等价）：

```bash
sudo skyduel-match domain check match.example.com        # 只测试可用性
sudo skyduel-match domain match.example.com              # 测试 + 正式绑定（默认 443）
sudo skyduel-match domain match.example.com --https-port 8443   # 自定义 HTTPS 端口
sudo skyduel-match domain off                            # 解绑并恢复绑定前 Caddy 配置
```

可用性测试与绑定步骤：
1. 格式校验（拒绝纯 IP/localhost）。
2. DNS 解析与本机公网 IP 比对（解析到别的 IP 直接报错并显示本机 IP）。
3. HTTPS 端口占用检查（被占提示换端口并给空闲建议）。
4. 80 端口检查（ACME HTTP-01 证书验证需要）。
5. 自动安装/配置 Caddy：`/admin` 与 `/admin/*` 反代到后台端口，其余反代到服务端口；非本程序管理的原 Caddyfile 先备份到 `/etc/skyduel-match/caddy.prev`。
6. 实测 `https://域名[:端口]/healthz` 并严格校验证书链，通过才判定成功。

玩家在游戏「匹配模式」里填 `match.example.com`（非 443 填 `match.example.com:8443`）。云安全组需放行 80 与所选 HTTPS 端口（以及直连后台端口）。

## 后台网页与命令行（等价）

后台地址（未绑域名）：`http://服务器IP:8789/admin`；绑域名后也可 `https://域名[:端口]/admin`。默认账号 `admin`、密码 `admin`（尽快修改）。

```bash
sudo skyduel-match status / config
sudo skyduel-match set port 9000               # 改服务端口（占用提示）
sudo skyduel-match set admin-port 9001         # 改后台端口（占用提示）
sudo skyduel-match set note "备注"
sudo skyduel-match set connect-timeout 40      # P2P 限时 15~120s
sudo skyduel-match set rules-timeout 35        # 房主确认规则限时 10~120s
sudo skyduel-match set heartbeat-timeout 45    # 心跳超时 20~180s
sudo skyduel-match set max-conns-per-ip 20
sudo skyduel-match set msg-rate 40
sudo skyduel-match set update-time 04:00
sudo skyduel-match set auto-update on
sudo skyduel-match set maintenance on
sudo skyduel-match set-admin 新用户名
sudo skyduel-match set-password [新密码]        # 不带参数隐藏输入；忘记密码直接重置
sudo skyduel-match update [--force]
sudo skyduel-match restart / logs / help
sudo skyduel-match uninstall
```

配置保存在 `/etc/skyduel-match/config.json`（0600），服务端 300ms 轮询 mtime 热加载，非端口配置保存后不断开玩家。密码为 scrypt 哈希、Cookie HttpOnly、改密码递增 `authEpoch` 使旧会话失效、Origin 校验、登录失败 6 次锁 5 分钟。

## 自动更新与一天多版

- 默认每天服务器本地时间 `updateTime`（初始 `00:00`）更新，前 5 分钟（`maintenanceEnabled: true`）停新接入，已在排队/成组的本轮跑完。systemd timer 每 5 分钟触发，脚本按 `config.json` 判断时间窗口与 `lastAutoDate` 防同日重复。
- 版本号不同 **或** 本地文件 sha256 不一致都会更新：一天发多版下次直接装最新版；0 点后发的版可随时 `sudo skyduel-match update` 立即装。
- 安全：目录锁防并发、manifest sha256 全量校验、全部 `.js` 执行 `node --check`、保留最近 5 份备份、重启后按当前 `port` 做 `/healthz` 健康检查，失败自动回滚。`config.json` 永不覆盖。

## 文件说明

| 文件 | 作用 |
|---|---|
| `match-server.js` | 撮合核心 + 双 HTTP/WS 监听 + 热加载与动态端口重绑 + 后台 API |
| `common.js` | 默认配置、字段校验、scrypt 密码、原子读写配置（CLI 与服务共用） |
| `cli.js` | `skyduel-match` 命令行（与后台等价） |
| `admin.html` | 后台单页（流量与连接 Canvas 折线图、域名与端口、配置、账号） |
| `domain.sh` | 域名可用性检查、Caddy 配置/恢复与 HTTPS 实测（供 CLI 与后台 API 调用） |
| `install.sh` / `updater.sh` / `uninstall.sh` | 安装 / 更新（含自动回滚）/ 卸载 |
| `manifest.json` / `gen-manifest.js` | 发布清单与各文件 sha256（由仓库发版流程自动生成） |
