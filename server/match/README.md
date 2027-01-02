# 苍穹对决 · 自建服务器（v2.3.0 · 双模式 + 主从集群）

本目录是《苍穹对决》玩家自部署服务器的完整代码与部署脚本。**零 `npm install` 依赖**（Node.js ≥ 18，内置手写 RFC 6455 WebSocket、tar.gz 解包），支持 **Ubuntu 20.04 / 22.04 / 24.04、Debian 11 / 12 / 13**（x86_64 / arm64），由 `systemd` 守护并支持自动更新。

## 1. 两种服务器模式（客户端自动识别）

| 对比项 | 纯匹配模式（`match`，默认） | 托管一体模式（`host`） |
|---|---|---|
| 职责 | 只排队、凑人、随机指定房主、转发握手包 | 匹配 + **服务器自己担任房主** |
| 选图 / 分队 / 结算 | 被抽中的玩家房主客户端 | 服务器（无头 Chrome 跑原版裁判房主，自动选图、均衡分队、原版物理/伤害仲裁） |
| 对局数据传输 | 玩家间 WebRTC P2P 直连（`iceServers: []`，无 STUN/TURN） | 玩家通过 WebSocket 连服务器；跨服时经本地服透明桥接 |
| 房主连接失败兜底 | **自动更换下一位房主重试**（`p2p-failover`/`p2p-max-tries`），全部失败才整组优先重聚重排 | 房主服失联（跨服/隧道 4100 或直连异常断开）客户端**自动回匹配页重新匹配** |
| 死斗击杀目标 | 被指定的房主在匹配面板确认 | 玩家在匹配面板设定（房间统一生效，默认 20） |
| NAT 要求 | 需玩家间能直接打洞 | 无需打洞（能连上服务器 WS 即可玩） |
| 额外运行环境 | 只需 Node.js ≥ 18 | Node.js + Chrome/Chromium（可一键自动安装） |

切换模式（热生效，不断开已在跑的对局）：

```bash
sudo skyduel-match set server-mode host    # 托管一体（首次若缺 Chrome 会自动执行 host-setup 安装）
sudo skyduel-match set server-mode match   # 纯匹配
sudo skyduel-match host-setup              # 手动安装 / 修复 Chrome 与游戏包环境
```

## 2. 主从集群架构（1 主服务器 + N 子服务器）

- **拓扑**：1 台主服务器（`clusterRole=master`，同时也可参与撮合/托管）+ N 台子服务器（`clusterRole=child`）。主↔子直连；**子服务器之间也两两直接互连**（全互联 Mesh，不经第三台转发）。
- **玩家只需记住主服务器地址**：客户端填主服 → 主服 `GET /servers` 下发节点名单（主服 + 在线子服）→ 客户端对每个候选节点测丢包、抖动、延迟 → **按加权评分择优（丢包 60% > 抖动 28% > 延迟 12%，越接近 100% 越优先）**（低延迟高丢包 vs 高延迟零丢包选后者；丢包相同则低抖动优先）→ 连到选中的节点排队/对局。同一节点连不上先重试 2 次，再自动切到评分下一台。主服/子服的角色、模式（match/host）、载荷都在名单中实时更新。
- **子服务器可以没有域名**：子服对外只需一个主服与其它子服能直连的集群地址（`nodePublicUrl`，如 `ws://子服公网IP:8788`，留空自动取本机 IP）。玩家浏览器若是 HTTPS 页面，会自动改走主服域名下的 `/edge/<子服节点ID>/probe|match|play` 反向代理，主服再经集群网络转发给子服，并附带 HMAC 签名的真实玩家 IP（黑名单、限流、统计仍按真实 IP 生效）。
- **子服务器由主服务器统一控制**：子服的配置（模式/载荷/房间数/备注/自动更新/告警）、黑白名单、DDNS、检查更新、重启、关闭、断开、移出全部由主服后台「控制子服务器」面板通过集群 RPC 下发；子服本地后台只剩 **查看流量、断开与主服连接、重启、关闭** 四个功能，本地配置 API 被服务端拒绝（403）。
- **严格全员准入（A/B/C 规则 + 双向实连 + 加权评分 + 主服拒绝权）**：新子服 C 申请入群时，主服协调 C 与「主服自己 + 所有现有子服」逐一直连：既有 C→现有成员测速，也让每个现有成员主动反向实连 C 的 `nodePublicUrl`（连续 3 次失败即否决）。评分公式与客户端一致（丢包 60% > 抖动 28% > 延迟 12%），须满足 `score ≥ cluster-min-score`（默认 75%）且丢包/延迟未超红线（默认 10% / 120ms）；**任一现有成员不通过，主服整体拒绝 C** 并通知所有成员中止候选关系。主服后台「待处理入群申请」也可**手动拒绝本次加入**或**拒绝并永久禁止**，另有按节点 ID 的永久拒绝名单（`cluster reject-admission / reject / unblock`）。
- **失联/复测不过不自动删除**：已入群子服失联超过 15 秒只标记离线（玩家名单隐藏、受影响跨服对局兜底），不会自动从集群成员名单移除，后台与日志提示「是否手动移出？」；恢复连接后自动清除离线标记。主服互测区可指定任意在线子服实测另一台子服的评分/丢包/抖动/延迟，未达标同样只提示不自动删（`cluster probe <节点或地址> --from <发起子服ID>`）。
- **集群版本与分批更新**：各节点本机每日 00:00 自动更新（23:55 停新接入）；主服汇总各成员版本号并在不一致时提示，可「协调集群分批更新」按 `cluster-update-stagger`（默认 30 秒）逐台错峰下发更新最后更新主服（`cluster rolling-update`）。
- **主服汇总全部子服**：主服 `/admin/api/stats` 的 `aggregate` 汇总本机与所有子服最新上报（在线、排队、载荷、房间、收发流量、匹配/完成/重排次数、节点列表），后台顶部统计卡与流量/连接曲线按汇总显示并注明本机/子服拆分。
- **运行数据筛选**：`dataLogEnabled`（默认开）、`dataRetentionDays`（1~30，默认 30）、`dataMaxMB`（默认 200）写入 `数据目录/data/events-YYYY-MM-DD.jsonl`，记录 conn（连接）、match（成组）、acl_deny（拦截）、cluster（节点事件）、alert（告警）等；IP 的归属国家/ASN 异步补齐并缓存 24h。超保留天数、超总容量或磁盘剩余不足时自动删除最旧日档（至少保留当天）。后台「数据筛选」页/CLI `data query` 支持按时间范围（最长 30 天）、地点/国家码、IP 或前缀、ASN、类型、关键词筛选，并可导出 CSV；`data prune` 手动清理，`data stats` 查看占用。
- **后台按功能分页**：总览与流量 / 域名与 DDNS（同一页）/ 匹配与载荷 / 安全与账号 / 集群管理 / 运行与更新 / 数据筛选；永久拒绝名单在集群页逐条列出并可点「撤回拒绝」。
- **互测禁止自测**：后台互测选择发起方后，目标下拉自动排除发起方自己；后端与 CLI 同样拒绝「发起方=目标」的请求。
- **无域名子服与浏览器混合内容**：HTTPS 游戏页不会直接连接子服明文 `ws://`，而是自动走主服 `wss://` 的 `/edge/<节点ID>/…` 转发（附集群密钥签名的真实玩家 IP 供 ACL/限流判断），因此子服免域名、免证书不会被浏览器拒绝。
- **控制与统计同步**：子服每 1.5 秒向主服上报模式/载荷/房间/流量；主服汇总后同步给全部节点，供 `/servers` 名单、跨服托管选房与后台展示使用。

集群组网示例（主服 `1.1.1.1`，子服 `2.2.2.2` / `3.3.3.3` 可无域名）：

```bash
# 主服：后台选「master 主服务器」保存，或命令行：
sudo skyduel-match set cluster-role master
sudo skyduel-match set node-name "主服务器"
sudo skyduel-match set node-public-url "wss://match.example.com"   # 或 ws://主服公网IP:8788
sudo skyduel-match cluster invite          # 打印含密钥的子服加入命令
sudo skyduel-match cluster reject-admission [--permanent]   # 手动拒绝当前入群申请
sudo skyduel-match cluster reject <节点ID> / unblock <节点ID> # 永久拒绝 / 解除
sudo skyduel-match cluster probe <地址或节点ID> [--from <子服ID>] # 指定发起方互测评分（不能选自己）
sudo skyduel-match cluster rolling-update  # 错峰分批更新整群
sudo skyduel-match data stats              # 运行数据目录占用 / 保留天数 / 每日条数
sudo skyduel-match data query --from 2027-01-01 --to 2027-01-02 --country CN --asn AS4134 --kind conn --ip 203.0.113. --q 关键词
sudo skyduel-match data prune              # 手动清理超期/超容量旧数据
sudo skyduel-match set data-retention-days 30   # 保留天数（1~30）
sudo skyduel-match set data-max-mb 200          # 数据目录最大占用（MB）

# 子服（已有服务器切换为子服）：
sudo skyduel-match cluster join ws://1.1.1.1:8788 <集群密钥> --name 杭州服
# 或全新安装子服务器（可同时指定 --mode host 装成托管一体子服）：
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --role child --master ws://1.1.1.1:8788 --cluster-key <集群密钥> --node-name 杭州服 --mode host
```

云安全组需互放各服务器的**服务端口**（默认 TCP 8788）；主服对玩家建议绑定域名（HTTPS/WSS）。

## 3. 一键安装（Ubuntu / Debian）

```bash
# 默认安装纯匹配单机（免域名）
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash

# 托管一体模式（自动解包游戏包 + 安装 Chrome）
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --mode host

# 主服务器（可选；不绑域名先装，再进后台/CLI 绑定）
curl -fsSL https://raw.githubusercontent.com/15292091908/SKY-DUEL/main/server/match/install.sh | sudo bash -s -- --role master --mode host

# jsDelivr 镜像源
curl -fsSL https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match/install.sh | sudo bash -s -- --source https://cdn.jsdelivr.net/gh/15292091908/SKY-DUEL@main/server/match
```

可选参数：`--port 8788`、`--admin-port 8789`、`--mode match|host`、`--role master|child`、`--master ws://主服IP:8788`、`--cluster-key 密钥`、`--node-name 名称`、`--domain 域名 [--https-port 端口]`、`--source URL`。

**端口与端点**：
- `port`（默认 8788）：`/servers`（服务器名单）、`/probe`（测速 WS）、`/match`（匹配 WS）、`/play`（托管对局 WS）、`/edge/<id>/{probe,match,play}`（主服边缘转发）、`/cluster`（集群互联）、`/cluster-pipe`（跨服游戏管道）、`/metrics`（Prometheus 指标）、`/healthz`。
- `adminPort`（默认 8789）：只提供 `/admin` 管理后台与 `/admin/api/*`（不在服务端口暴露）。
- 端口被占用：安装时交互提示换端口/非交互自动切换；运行中修改被占保持原端口并提示，CLI 给空闲建议值。

## 4. 域名绑定、后台与命令行

```bash
sudo skyduel-match domain check match.example.com        # 只测试可用性
sudo skyduel-match domain match.example.com              # 测试 + 绑定（默认 443，自动装/配 Caddy）
sudo skyduel-match domain match.example.com --https-port 8443
sudo skyduel-match domain off                            # 解绑并恢复绑定前 Caddy 配置
```

后台 `http://服务器IP:8789/admin`（默认 `admin` / `admin`，请改密码）。主服后台有「多服务器集群」控制面板；子服登录后只显示子服流量、连接状态与断连/重启/关闭。CLI `sudo skyduel-match ...` 与后台读写同一份 `/etc/skyduel-match/config.json`（0600、0.3 秒热加载）：

```bash
sudo skyduel-match status / config / help
sudo skyduel-match set <键名> <值>
sudo skyduel-match acl ... / ddns ... / cluster ...
sudo skyduel-match audit [条数]          # 操作审计
sudo skyduel-match set-admin / set-password
sudo skyduel-match update [--force] / restart / logs / uninstall
```

**子服务器限制**：`clusterRole=child` 的机器上，本地后台与 CLI 只保留查看流量/状态、断开主服连接、重启、关闭（CLI：`status/config/restart/logs/uninstall`；网页：断连/重启/关闭与流量图），其余配置/黑白名单/DDNS 等控制全部由主服务器下发。

## 5. 治理能力

### 5.1 限流排队
`set max-load 60`（最大同时承载玩家配额）、`set max-host-rooms 4`（托管房间上限）。超限进入 FIFO 限流队列并实时推送位置，有人取消/释放自动放行；第三方 IP 与消息令牌桶限流同样生效。

### 5.2 DDNS
支持 Cloudflare（API Token）、DNSPod（`ID,Token`）、阿里云（AK,SK HMAC 签名）与自定义 Webhook（`{ip}`/`{domain}` 占位）。定时检测公网 IP，变化才更新；`ddns run` 手动立即执行。

### 5.3 黑白名单（IP / 地区 / ASN，支持限时）
`off / blacklist / whitelist` 三种模式，优先级 `block > allow > 模式`。规则支持 IPv4/IPv6 CIDR、国家/地区码（含 `LOCAL` 内网）、ASN。**限时规则**：CLI `acl add 1.2.3.4 block "临时封禁" --for 2h`（支持 `s/m/h/d`），后台添加规则可选永久 / 1 小时 / 1 天 / 7 天，到期自动失效并清理。被拒玩家收到 `denied` 与 close code `4003`，客户端不自动重连。

### 5.4 跨服撮合、托管选房与约战口令
- 队列按 `玩法|人数|歼灭死斗|服务模式|约战口令` 合并，纯匹配只配纯匹配、托管只配托管；原子预约锁防止一人进两局。
- **纯匹配跨服**：通过 Mesh 直连转发 SDP 做防伪造校验，玩家建立真实 WebRTC P2P 后 `done` 跨服同步并断开各自本地匹配服。
- **托管跨服**：跨服托管按各候选归属服的实时载荷/房间占用**自动选最优房主服**（`host-select-strategy smart`，也可设 `queue` 沿用原协调者）；玩家连自己归属服的 `/play`，由归属服经集群直连管道桥到房主服；房主服宕机时归属服以 4100 `hostLost` 关闭玩家连接，客户端自动回匹配队列并重选在线节点。
- **约战口令**：匹配面板可填 2~12 位口令或点「复制邀请链接」发给好友（链接含主服地址/玩法/人数/规则/口令，好友打开填名字自动进入）。同口令玩家在 `party-wait` 秒内优先凑齐并整组进同一批次，不被野排拆散。
- **纯匹配房主故障切换**：当前房主 `p2p-failover` 秒（默认 9）内未能让全组建立 P2P，或玩家上报 P2P 失败，服务器自动换下一位房主重试（最多 `p2p-max-tries`，默认 3 位）；全失败整组重新匹配并优先重聚。客户端匹配页提供「连接诊断」面板，记录选服/连接/换房主事件与原因，多次失败建议改用托管一体服。

### 5.5 监控告警与操作审计
- **指标导出**：`GET /metrics`（服务端口与后台端口均可）输出 Prometheus 文本：在线/排队/载荷/房间/流量/匹配/重排/换房主/ACL 拦截/集群成员/CPU/内存/告警计数等；`set metrics off` 可关闭。
- **告警 Webhook**：`set alert on`、`set alert-webhook https://...`，支持阈值 `alert-cpu-pct`、`alert-mem-pct`、`alert-queue-len`、`alert-load-pct` 与冷却 `alert-cooldown-sec`；触发时 POST JSON `{app,event,node,metric,value,threshold,msg,ts}` 到 Webhook。
- **操作审计**：后台/CLI/主服下发子服的关键操作（改配置、ACL、DDNS、子服控制、账号等）写入 `audit.jsonl`（敏感值打码），后台展示最近 25 条，`skyduel-match audit [N]` 可查最近记录。

## 6. 自动更新

- 默认每天服务器本地时间 `00:00` 更新，前 5 分钟停新接入，已在排队/成组/对局的本轮跑完。
- 版本号或任一文件 sha256 变化即更新（一天多版也会更新）；`game-bundle.tar.gz` 同步解包；失败自动回滚。
- 旧版升级：`selfHealFiles` 按 manifest sha256 自动补齐缺失文件（含 `child-admin.html`、`cluster.js`、`host-runner.js` 与 `game-bundle.tar.gz`）。

## 7. 文件说明

| 文件 | 作用 |
|---|---|
| `match-server.js` | 撮合/托管调度、限流、ACL、DDNS、主从集群业务、名单/测速/边缘转发、指标告警、审计、双 HTTP/WS 监听与后台 API |
| `cluster.js` | 主从集群管理：入群全员检测/投票、主↔子与子↔子全互联、控制 RPC、成员/统计同步 |
| `common.js` | 配置默认值/校验/元数据（含 `clusterRole`/`masterUrl`/约战/容错/告警等）、scrypt 密码、原子读写 |
| `cli.js` | `skyduel-match` 命令行（含 `cluster invite/join/status`、`audit`、`acl --for`；子服只读/运维限制） |
| `admin.html` | 主服后台：流量图、双模式、黑白名单、DDNS、主从集群与子服控制面板、告警/容错、审计 |
| `child-admin.html` | 子服本地后台：仅流量图、连接状态、断开/重启/关闭 |
| `acl.js` | IP/CIDR（v4/v6）、国家/地区、ASN 规则与限时规则、GeoIP 缓存 |
| `ddns.js` | Cloudflare / DNSPod / 阿里云 / Webhook DDNS |
| `host-runner.js` | 托管房主运行器：无头 Chrome 池、预热、回环桥、玩家/隧道管道 |
| `datalog.js` | 运行数据日志：按天 JSONL、30 天保留、超容/磁盘不足自动删旧档、多维筛选与 CSV |
| `wsutil.js` / `wsclient.js` | 零依赖 RFC6455 服务端封装与客户端（ws/wss） |
| `domain.sh` / `host-setup.sh` | 域名测试绑定/恢复；托管环境安装 |
| `game-bundle.tar.gz` | 托管房主页面游戏静态包（`gen-manifest.js` 确定性生成） |
| `install.sh` / `updater.sh` / `uninstall.sh` | 安装 / 更新回滚 / 卸载 |
| `manifest.json` / `gen-manifest.js` | 发布清单与 sha256 |
