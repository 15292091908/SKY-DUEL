# 苍穹对决 · 自建匹配服务器（玩家部署与运维指南）

这是一台**纯匹配撮合服务器**：帮互不相识的玩家凑人、随机指定房主、在死斗模式下收集房主的击杀目标、转发 WebRTC 的 offer / answer。
**匹配一旦完成（全员 P2P 连通、延迟达标），玩家会自动断开与本服务器的连接**，之后的选图、阵营、对局判定、掉线与重赛全部由房主客户端按原逻辑负责。

- **不承担房主功能**：不结算伤害、不转发对局报文、不代理游戏流量（流量走玩家之间的 WebRTC 直连）。
- **不使用也不下发 STUN / TURN**：遵循游戏一贯的纯直连原则（`iceServers: []`）。跨严格 NAT 的陌生玩家若直连失败，会自动整组退回队列重新匹配。
- **零 npm 依赖**：只需要 Node.js ≥ 18（一键脚本自动安装）和 Caddy 自动申请 HTTPS 证书。配置文件纯本地 JSON 热加载，后台网页与命令行共用。

---

## 1. 部署要求

- **系统**：Ubuntu（20.04 / 22.04 / 24.04）或 Debian（11 / 12 / 13），x86_64 或 arm64，建议内存 ≥ 512MB。
- **一个域名**：例如 `match.example.com`（把 A 记录解析到你服务器的公网 IP）。
  **必须填域名、不能用纯 IP**：游戏运行在 `https://game.4365754.xyz`，浏览器禁止 `https` 页面连接 `ws://`，必须使用带受信任证书的 `wss://`。
- **开放端口**：云服务器安全组和系统防火墙放行 **TCP 80**（申请证书用）和 **TCP 443**（玩家与后台连接用）。匹配服务自身只监听 `127.0.0.1:8788`，不直接暴露公网端口。

## 2. 一键部署命令

在 Ubuntu / Debian 服务器终端执行（把 `match.example.com` 换成你的域名）：

```bash
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --domain match.example.com
```

服务器访问 GitHub Raw 慢时可用 jsDelivr 镜像源：

```bash
curl -fsSL https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match/install.sh | sudo bash -s -- --domain match.example.com --source https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match
```

脚本会自动完成：
1. 安装 Node.js 20（若已有 ≥18 则复用，不执行 `npm install`）；
2. 下载全部程序文件并做 sha256 校验与语法检查后放到 `/opt/skyduel-match/`，并建立全局命令 `/usr/local/bin/skyduel-match`；
3. 注册并启动 `systemd` 服务 `skyduel-match.service`（开机自启、崩溃自动拉起）；
4. 配置自动更新定时器 `skyduel-match-update.timer`（默认每天服务器本地时间 **00:00** 更新）；
5. 安装配置 Caddy 反向代理并自动申请 HTTPS 证书（原 `Caddyfile` 若存在会备份为 `/etc/caddy/Caddyfile.bak.<时间戳>`）。

装完后玩家在游戏大厅底部点 **「匹配模式」**，服务器链接填 `match.example.com` 或 `https://match.example.com` 均可（玩法直接取玩家当前在大厅上方选好的玩法，无需重复选择）。浏览器打开 `https://match.example.com/healthz` 返回 `"ok": true` 即正常。

## 3. 后台管理网页

浏览器打开：**`https://<你的域名>/admin`**（例如 `https://match.example.com/admin`）

- **默认账号 `admin`，默认密码 `admin`**（可改）。首次登录强烈建议在「账号安全」里修改密码。
- **流量与运行图表**（每 2.5 秒自动刷新，保留最近 10 分钟曲线）：
  - 实时统计卡：在线 WS 连接数、当前排队人数、撮合中的组、累计成组/完成匹配、整组回队列次数、心跳超时踢出次数、累计收/发字节量、运行时长；
  - 折线图 1：实时网络吞吐（接收 KB/s 与发送 KB/s）；
  - 折线图 2：在线连接数与排队人数走势；
  - 当前各队列分布表（玩法 ID / 人数规模 / 歼灭或死斗 / 排队人数）。
- **可修改的配置**（保存后 **1 秒内热生效，无需重启服务、不断开已连接玩家**）：
  - 服务器备注（显示给游戏玩家）、P2P 连接完成限时、房主确认规则限时、心跳超时判定、单 IP 最大并发连接数、单连接消息速率上限；
  - 自动更新开关、每日更新时间（`HH:MM`，维护停新接入时间自动设为它前 5 分钟）、更新前 5 分钟停新接入开关；
  - 管理员用户名与密码（改密码需输入当前密码验证；改密码后其它已登录后台会话全部自动失效，当前浏览器保持登录）。
- **快捷操作**：「立即检查更新」（手动拉取最新代码检查更新）、「重启服务」（systemd 自动拉起）。

## 4. 命令行管理工具（与后台网页完全等价）

安装后全局命令 **`skyduel-match`**（需 `sudo`）。网页端能改的内容命令行全部能改，且读写同一份配置文件 `/etc/skyduel-match/config.json`，同样 **1 秒内热生效**：

```bash
# 查看运行状态与当前配置
sudo skyduel-match status
sudo skyduel-match config

# 修改运行参数（键名支持英文原名或短横线别名）
sudo skyduel-match set server-note "某某的公益匹配服"
sudo skyduel-match set connect-timeout 40        # P2P 连接限时（15~120 秒）
sudo skyduel-match set rules-timeout 40          # 房主确认规则限时（10~120 秒）
sudo skyduel-match set heartbeat-timeout 60      # 心跳超时（20~180 秒）
sudo skyduel-match set max-conns-per-ip 30       # 单 IP 最大连接（2~200）
sudo skyduel-match set msg-rate 50               # 消息速率（10~500 条/秒）

# 修改自动更新与维护配置
sudo skyduel-match set auto-update on            # on 或 off
sudo skyduel-match set update-time 04:00          # 每日更新时间 HH:MM（停新接入自动提前为 03:55）
sudo skyduel-match set maintenance on            # 更新前 5 分钟停新接入开关

# 修改后台账号密码（改密码后所有已登录网页会话失效）
sudo skyduel-match set-admin 新用户名
sudo skyduel-match set-password 新密码            # 不带密码参数则交互式输入（不回显）
# 忘记后台密码时，用命令行重置即可找回：sudo skyduel-match set-password 你的新密码

# 更新 / 重启 / 日志 / 卸载
sudo skyduel-match update                        # 立即检查并更新到最新代码（不等 0 点）
sudo skyduel-match update --force                # 强制重装当前版本
sudo skyduel-match restart
sudo skyduel-match logs
sudo skyduel-match help                          # 查看全部命令与键名说明
sudo skyduel-match uninstall                     # 卸载（也可执行 sudo bash /opt/skyduel-match/uninstall.sh）
```

配置文件路径：`/etc/skyduel-match/config.json`（权限 `0600`）。服务每秒检查文件修改时间自动热加载；写入采用「临时文件 + rename」原子替换。

## 5. 自动更新规则与「一天发两个版本」说明

- **默认更新时间**：每天服务器本地时区 **`00:00`**，提前 5 分钟（即 `23:55`）起停止新接入——新发起的匹配请求收到「维护中」提示（客户端每 5 秒自动重试，恢复后自动入队），**23:55 前已排队或已成组的本轮照常跑完**。
- **手动立即更新**：随时运行 `sudo skyduel-match update`（或后台网页点「立即检查更新」），**手动更新不受 `autoUpdate` 开关和时间限制**。
- **一天发布两个版本会不会有问题？**
  - 正常情况下**不会出问题**：如果两版都在 0 点前发完，第二天 0 点只会安装最新的那一版（中间版本直接跳过，对纯内存状态的匹配服没有影响）；
  - 如果第二版是在第二天 0 点之后才发布的，定时任务默认要等到**下一次**设定的更新时间才会装它——想立即装就执行一次 `sudo skyduel-match update`（或在后台点「立即检查更新」）；
  - 更新判断同时看**版本号和文件内容 sha256**：就算一天发两版且忘了递增版本号，只要文件内容变了也会识别并更新；
  - 更新脚本具备**并发锁 + sha256 校验 + 全部 JS 语法检查 + 保留最近 5 份备份 + 重启后健康检查失败自动回滚**，不会把服务器更新坏。

## 6. 卸载

```bash
sudo skyduel-match uninstall
# 或：sudo bash /opt/skyduel-match/uninstall.sh --yes
```

会停止并移除 systemd 单元、删除 `/usr/local/bin/skyduel-match` 软链、还原 Caddy 配置备份并删除 `/opt/skyduel-match/` 与 `/etc/skyduel-match/`；Caddy 与 Node 软件包保留（避免影响服务器上其它站点）。

## 7. 安全与限流默认值

- 后台登录：密码以 `crypto.scrypt` 加盐哈希存储（绝不存明文）；Cookie `HttpOnly; SameSite=Strict`（HTTPS 下带 `Secure`）+ 同源 Origin 校验防 CSRF；同一 IP 10 分钟内连续输错 6 次锁定 5 分钟，失败统一延迟响应防时序探测；`authEpoch` 机制保证改密码后旧会话立即失效。
- 后台路径 `/admin` 不开放 CORS `*`（防止跨站携带 Cookie 读取数据）；Caddy 监听公网 443，Node 后端只绑定 `127.0.0.1`。
- 匹配协议：SDP 只允许发给同组指定成员、`from` 由服务器填写不可伪造；SDP 上限 32KB 且只收 base64 字符，单消息上限 64KB；默认每连接 40 条/秒令牌桶、单 IP 20 并发、45 秒无心跳踢出（这些均可在后台或 CLI 调整）。
