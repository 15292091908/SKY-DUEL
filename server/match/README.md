# 苍穹对决 · 自建服务器（纯匹配 / 托管一体双模式）

本目录是《苍穹对决》玩家自部署服务器的完整代码与部署脚本。**零 `npm install` 依赖**（Node.js ≥ 18，内置手写 RFC 6455 WebSocket 与 tar.gz 解包），支持 **Ubuntu 20.04 / 22.04 / 24.04、Debian 11 / 12 / 13**（x86_64 / arm64），由 `systemd` 守护并支持自动更新。

## 1. 两种服务器模式（客户端自动识别）

| 对比项 | 纯匹配模式（`match`，默认） | 托管一体模式（`host`） |
|---|---|---|
| 职责 | 只排队、凑人、随机指定房主、转发握手包 | 匹配 + **服务器自己担任房主** |
| 选图 / 分队 / 结算 | 被抽中的玩家房主客户端 | 服务器（自动选图、均衡分队、原版房主物理与伤害仲裁） |
| 对局数据传输 | 玩家间 WebRTC P2P 直连（`iceServers: []`，无 STUN/TURN） | 玩家通过 WebSocket 连服务器；跨服时经本地服透明桥接 |
| 匹配完成后 | 全员自动断开匹配服 WebSocket | 客户端断开匹配阶段 WS，转到服务器游戏通道 `/play` |
| 死斗击杀目标 | 被指定的房主在匹配面板确认 | 玩家在匹配面板设定（房间统一生效，默认 20） |
| NAT 要求 | 需玩家间能直接打洞 | 无需打洞（能连上服务器 WS 即可玩） |
| 额外运行环境 | 只需 Node.js ≥ 18 | Node.js + Chrome/Chromium（可一键自动安装） |

**服务器内核如何保证与客户端规则完全一致**：托管模式下服务器启动本机无头 Chromium 运行游戏原版房主页面（`?dedicated=1`），开启「纯裁判房主」标记——裁判房主**不占玩家名额、本地假人不复活不进战场不广播**，物理、碰撞、命中仲裁、比分与五局三胜全部执行游戏同一份代码；只关闭像素渲染以省资源。客户端与房主页之间通过 `WsNet`（与 WebRTC `Net` 同接口的 WebSocket 实现）走原有 `wireNet` / `hello` / `team` 协议。服务器内置预热房间池（默认保持 1 个预热页并后台补充），开新房时热池秒分配。玩家全部退出后空房自动回收，释放载荷配额；切回纯匹配且无活动房间时自动关闭 Chrome 释放内存。

客户端填同一个服务器链接，会通过 `/healthz` 与 `welcome` 里的 `serverMode` **自动识别**服务器模式，在探测状态中显示「纯匹配服（玩家直连）」或「托管一体服（服务器当房主）」。

切换模式（热生效，不断开已在跑的对局）：

```bash
sudo skyduel-match set server-mode host    # 托管一体（首次若缺 Chrome 会自动执行 host-setup 安装）
sudo skyduel-match set server-mode match   # 纯匹配
sudo skyduel-match host-setup              # 手动安装 / 修复 Chrome 与游戏包环境
```

## 2. 一键安装（Ubuntu / Debian）

```bash
# 默认安装纯匹配模式（免域名，不装 Caddy，不动已有 nginx/Caddy/网站）
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash

# 直接安装为托管一体模式（自动解包游戏包 + 安装 Chrome）
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --mode host

# jsDelivr 镜像源（GitHub Raw 拉取慢时）
curl -fsSL https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match/install.sh | sudo bash -s -- --source https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match
```

可选参数：`--port 8788`（服务端口）、`--admin-port 8789`（后台端口）、`--mode match|host`、`--domain 域名 [--https-port 端口]`（可选装完即绑域名）、`--source URL`。

**两个端口与占用处理**：
- `port`（默认 8788）：提供 `/match`（撮合 WS）、`/play`（托管对局 WS）、`/cluster` 与 `/cluster-pipe`（集群，密钥鉴权）、`/healthz`。
- `adminPort`（默认 8789）：只提供 `/admin` 管理后台（不在服务端口暴露）。
- 安装时端口被占：交互终端提示换端口并给空闲建议值；非交互环境自动切到空闲端口。运行中改端口被占：保持原端口不变并提示切换（CLI 额外给出建议空闲端口）。

## 3. 域名绑定与后台 / CLI

域名绑定（部署后在后台「域名与端口」或命令行执行）：

```bash
sudo skyduel-match domain check match.example.com        # 只测试可用性
sudo skyduel-match domain match.example.com              # 测试 + 正式绑定（默认 443）
sudo skyduel-match domain match.example.com --https-port 8443
sudo skyduel-match domain off                            # 解绑并恢复绑定前 Caddy 配置
```

自动完成：格式校验 → DNS 解析与本机公网 IP 比对 → HTTPS 端口与 80 端口占用检查（附空闲建议）→ 安装/配置 Caddy（`/admin` 反代后台端口，其余反代服务端口，原配置先备份）→ 真实请求 `https://域名/healthz` 严格校验证书链。绑定后玩家在匹配模式填 `域名`（或 `域名:端口`）即可。

**注意 HTTPS 混合内容规则**：线上 `https://game.4365754.xyz` 网页中，玩家只能填域名（自动转 `wss://`）或 `https://...`，明文 `http://`/`ws://` 仅本地或局域网调试可用。

后台地址：`http://服务器IP:8789/admin`（默认 `admin` / `admin`，请尽快改密码）。命令行全局工具 `sudo skyduel-match ...` **与后台网页等价**，读写同一个 `/etc/skyduel-match/config.json`（0600 权限，0.3 秒热加载）：

```bash
sudo skyduel-match status / config / help
sudo skyduel-match set <键名> <值>          # 全部后台可改配置均可用 set 修改
sudo skyduel-match set-admin 新用户名
sudo skyduel-match set-password [新密码]     # 不带参数隐藏输入；忘记密码直接重置
sudo skyduel-match update [--force]
sudo skyduel-match restart / logs / uninstall
```

敏感字段（`ddnsCred`、`clusterKey`）在 `config` 与后台返回中打码；向配置接口传回 `********` 会被自动忽略，不会覆盖真实密钥。

## 4. 四大治理能力

### 4.1 限流排队（超过最大载荷排队）

```bash
sudo skyduel-match set max-load 60          # 服务器最大载荷（同时承载玩家配额：排队+成组+对局中）
sudo skyduel-match set max-host-rooms 4     # 托管模式最大同时房间数
```

超过上限时，新玩家进入 **FIFO 限流等待队列**（不拒绝），客户端实时显示「服务器已达最大载荷，限流排队中 · 第 X/Y 位」（或「托管房间已满，排队等待空房」）。有人取消/退出/对局结束释放配额时自动按先来后到放行；在限流队列里也可随时取消。单连接消息速率令牌桶（`msg-rate`）与单 IP 最大并发连接数（`max-conns-per-ip`）同时生效。

### 4.2 DDNS 动态域名解析

内置 **Cloudflare**（API Token）、**DNSPod**（`ID,Token`）、**阿里云**（`AccessKeyId,AccessKeySecret` 签名）与 **自定义 Webhook / DDNS-GO**（URL 支持 `{ip}`、`{domain}` 占位符）。定时检测公网 IP（多源回退），变化时才更新 A/AAAA 记录。

```bash
sudo skyduel-match set ddns-provider cloudflare
sudo skyduel-match set ddns-domain match.example.com
sudo skyduel-match set ddns-cred "你的Cloudflare_Token"
sudo skyduel-match set ddns-interval 5      # 每 5 分钟检查一次
sudo skyduel-match set ddns on              # 开启自动更新
sudo skyduel-match ddns run                 # 立即手动检测并更新一次
sudo skyduel-match ddns status              # 查看当前公网 IP 与最近结果
```

### 4.3 黑白名单（IP、地区、ASN）

三种模式：`off`（关闭不拦截）、`blacklist`（黑名单：默认放行，拒绝 `block` 规则）、`whitelist`（白名单：默认拒绝，仅放行 `allow` 规则）。**统一优先级规则：`block`（拒绝）优先于 `allow`（放行）**——黑名单模式用来封禁指定网段/地区/ASN；白名单模式用来只放行指定对象，并可用 `block` 额外排除个别 IP。请按此优先级配置，不要依赖 `allow` 覆盖 `block`。

规则维度：IP/CIDR（如 `1.2.3.4`、`10.0.0.0/8`、IPv6 `2001:db8::/32`）、国家/地区码（如 `CN`、`US`，及内网标识 `LOCAL`）、ASN（如 `AS4134`）。地区与 ASN 通过 GeoIP 接口查询（默认 `https://ipwho.is/{ip}`，可用 `set geoip-url` 更换），缓存 24 小时；查询失败策略由 `acl-fail-open`（默认开）决定。

```bash
sudo skyduel-match acl mode blacklist
sudo skyduel-match acl add 1.2.3.0/24 block "恶意网段"
sudo skyduel-match acl add US block "屏蔽美国来源"
sudo skyduel-match acl add AS9999 block "屏蔽某运营商"
sudo skyduel-match acl list
sudo skyduel-match acl test 8.8.8.8
sudo skyduel-match acl del <规则ID或值>

# 白名单示例
sudo skyduel-match acl mode whitelist
sudo skyduel-match acl add CN allow "仅放行中国来源"
sudo skyduel-match acl add 203.0.113.5 block "但额外拉黑这台 IP"
```

被拦玩家在 WS 接入时收到 `{t:'denied', reason}` 提示与 close code `4003`（客户端显示具体原因、不自动重连），后台「最近拦截记录」留档。后台管理端口与 `/admin` 不受玩家入口 ACL 影响，配错也能进后台改回。

### 4.4 多服务器协同（集群 Mesh 与跨服联机）

场景：你在黑龙江、杭州等地各有一台服务器，玩家填各自本地服务器地址连接（就近低延迟），服务器之间互相同步队列与转发，实现跨服联机。

**规则实现**：
1. **两两直连 P2P Mesh**：节点间通过 `/cluster` 直连 WS（`ws://IP:端口` 或 `wss://域名` 均可，由 `cluster-key` 密钥鉴权）。2 台时直连；**≥3 台时采用 P2P 互联架构（Mesh 全互联）**，每对节点间都有直接链路，控制与数据只走两两直连，不经中心节点转发。
2. **准入延迟/丢包门禁**：配对连接前双向互发探测包，实测链路延迟与丢包率。任一方向延迟超过 `cluster-max-rtt`（默认 120ms）或丢包超过 `cluster-max-loss`（默认 10%）**拒绝连接**。探测统计按数据窗口完成（收齐或超过单包真实发出后阈值时间）并先排空 IO 再算中位数，抗事件循环毛刺误判。
3. **完全图准入（A/B/C 铁律）**：A、B 已成集群，新加 C 时 **C 必须与每个现有成员（A 和 B）都测过延迟丢包才入群**。若 A 通过、B 不过，**C 整组被拒绝入群**，已通过测试的 A 也会同步收到中止通知、绝不收录 C；并用短期冷却墓碑防止成员同步把 C 复活。C 记录被拒节点与原因（后台可见），按 `cluster-retry`（默认 30s）自动重试。
4. **跨服联机方式**：
   - 队列按 `玩法|人数|歼灭死斗|服务器模式` 合并（**纯匹配只配纯匹配、托管只配托管，绝不串模式**）。采用原子「预约锁」避免同一玩家被两局同时拉走。
   - **纯匹配跨服**：凑齐后由协调者随机指定房主，跨服通过 Mesh 直连转发 SDP（`from` 由服务端填写防伪造），P2P 直连后房主发 `done` 跨服广播，全员断开各自本地匹配服，之后完全 P2P 联机。
   - **托管跨服**：房主房开在协调/房主服上，其它服务器上的玩家仍只填本地服地址——本地服 `/play` 自动通过服务器直连管道（`/cluster-pipe`）透明桥接到房主服，完成跨服开局。

**集群组网命令示例**（假设 A=`1.1.1.1` 黑龙江，B=`2.2.2.2` 杭州，密钥统一为在 A 后台「显示并复制密钥」拿到的值）：

```bash
# 在 A 上（开启集群，填对外地址）
sudo skyduel-match set node-name "黑龙江服"
sudo skyduel-match set node-public-url "ws://1.1.1.1:8788"
sudo skyduel-match set cluster on
sudo skyduel-match cluster key              # 查看 A 的密钥，复制到 B、C

# 在 B 上（设置相同密钥 + 种子指向 A）
sudo skyduel-match set cluster-key "粘贴A的密钥"
sudo skyduel-match set node-name "杭州服"
sudo skyduel-match set node-public-url "ws://2.2.2.2:8788"
sudo skyduel-match cluster join ws://1.1.1.1:8788

# 在 C 上同理（C 将同时与 A、B 检测，全部通过才加入 3 节点 Mesh）
```

云安全组需互放各服务器的**服务端口**（默认 TCP 8788）以及玩家连接所需端口。

## 5. 自动更新与一天多版

- 默认每天服务器本地时间 `updateTime`（初始 `00:00`）更新，前 5 分钟（`maintenanceEnabled`）停新接入，已在排队/成组/对局的本轮跑完。systemd timer 每 5 分钟触发，按 `config.json` 判断时间窗口与 `lastAutoDate` 防同日重复。
- 比对**版本号或任一文件 sha256 变化**都触发更新（一天发多版/忘改版本号都能更新；游戏静态包 `game-bundle.tar.gz` 同步更新并解包到 `/opt/skyduel-match/game`，含失败回滚）。手动立即更新用 `sudo skyduel-match update`。
- 安全：目录锁、manifest sha256 全量校验、全部 `.js` 执行 `node --check`、备份最近 5 份、重启后按 `config.json` 当前 `port` 健康检查失败自动回滚。`config.json` 永不覆盖。
- 旧版自动升级兼容：服务端启动后 `selfHealFiles` 会按 manifest sha256 自动补齐缺失的新模块 `.js`、`host-setup.sh`、`game-bundle.tar.gz` 与 CLI 软链并解包游戏包。

## 6. 文件说明

| 文件 | 作用 |
|---|---|
| `match-server.js` | 撮合/托管调度核心、限流队列、跨服组路由、ACL 接入拦截、双 HTTP/WS 监听、热加载与后台 API |
| `common.js` | 全部配置默认值/校验/元数据、scrypt 密码、原子配置读写（服务与 CLI 共用） |
| `cli.js` | `skyduel-match` 命令行（`set` / `acl` / `ddns` / `cluster` / `domain` / `host-setup` 等） |
| `admin.html` | 后台单页（流量与连接折线图、双模式与载荷、黑白名单、DDNS、集群、域名端口、账密） |
| `acl.js` | IP/CIDR（IPv4+IPv6）、国家/地区、ASN 规则匹配与 GeoIP 缓存 |
| `ddns.js` | Cloudflare / DNSPod / 阿里云 / Webhook DDNS 更新器 |
| `cluster.js` | 集群两两直连 Mesh、双向延迟/丢包测量、完全图准入投票、跨服消息总线 |
| `host-runner.js` | 托管一体运行器：无头 Chrome 池、预热房间页管理、回环桥接与玩家帧管道 |
| `wsutil.js` / `wsclient.js` | 零依赖 RFC6455 服务端封装与客户端实现（支持 ws/wss） |
| `domain.sh` | 域名可用性测试、Caddy 配置/恢复与 HTTPS 证书链实测 |
| `host-setup.sh` | 托管模式环境安装（安装 Chrome + 解包游戏静态包） |
| `game-bundle.tar.gz` | 托管房主页面所需的完整游戏静态包（由 `gen-manifest.js` 生成） |
| `install.sh` / `updater.sh` / `uninstall.sh` | 安装 / 更新（含自动回滚）/ 卸载 |
| `manifest.json` / `gen-manifest.js` | 发布清单与各文件 sha256（仓库发版流程自动生成） |
