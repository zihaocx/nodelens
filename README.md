# NodeLens · 开源自托管 VPS 探针

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/docker-compose-2496ed.svg)](docker-compose.yml)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933.svg)](server/src/server.js)

一个轻量的多节点监控面板：**后台管理 + 账号登录 + 一键安装 agent**，界面参考 MyNodeQuery / NodeQuery 的观感。
服务端零第三方依赖（`node:http` + `node:crypto` + `node:sqlite`），agent 是纯 POSIX shell + systemd，目标机不需要装运行时。

![dashboard](docs/screenshot-dashboard.png)

## 特性

- **仪表盘**：在线数、近 30 天流量、节点卡片（内存 / CPU / 硬盘 / 负载 四格点阵进度、实时上下行、出站/入站流量、近 24 小时在线状态条、各目标延迟、在线时长、Agent 版本提示），5s 自动刷新，且是原地更新 DOM（不会闪白、不会丢滚动位置）
- **数据可信度诊断（v1.2.0，v1.2.4 提速与自动刷新）**：给每个节点的数据做体检并给出「可信 / 基本可信 / 数据异常」结论。前台访客可见：仪表盘顶部状态条、节点卡片/详情页徽标和诊断页 `/#/trust`（全局观测缺口、节点覆盖率、流量统计状态）；后台额外提供上报节奏、流量防呆事件、待补记余量、Agent 状态等完整明细；前/后台诊断页每 30 秒自动刷新
- **Telegram 告警通知（v1.3.0）**：后台填写 Bot Token 与 Chat ID 后，可在节点离线、CPU/内存/磁盘/每核负载持续超阈值、可信度变为「数据异常」时推送消息；每个异常期间只告警一次，可选重复提醒，恢复后发恢复通知；带持续计时、失败重试与最近通知记录
- **零外部依赖**：服务端只用 Node 内置模块（`node:http` / `node:crypto` / `node:sqlite`），图表库 ECharts 已内置在 `server/public/vendor/echarts.min.js`，整站离线可用（只有在内置文件缺失时才会回退到 CDN）
- **详情页**：概况 / 网络延迟 / 网络负载 / 内存使用 / 硬盘使用 五个 Tab，每个图表可独立切换 最近一小时 / 一天 / 一个月 / 一年；概况显示 Agent 版本
- **网络延迟**：一页搞定所有延迟监控。上方是「各目标平均延迟」总览曲线，下面是每个目标一张卡（最低 / 平均 / 最高三条线 + 当前范围的 平均 / P95 / P99 / 抖动 / 丢包率，超时留空）；目标支持 ICMP 与 TCP，名称和目标地址都能随时改
- **可编辑的默认线路**：首次启动自带 电信 / 联通 / 移动 / 国际 四个 ICMP 目标（就是普通的延迟目标），在后台「网络延迟」里直接改名、换 IP、加新目标或停用，不需要改配置文件
- **后台**：节点增删改、禁用、重置上报 token、一键复制安装命令、查看 Agent 版本并一键更新；数据可信度明细；Telegram 告警配置与测试；面板版本与更新检查、更新日志；账号管理；修改密码；数据保留天数与上报间隔
- **持续交付**：GitHub Actions 自动测试，并构建 `linux/amd64` / `linux/arm64` 镜像发布到 GHCR；推送 `v*` 标签自动发布 GitHub Release
- **节点旗帜**：按节点名（`HK`、`东京`、`Los Angeles`、`SJC`、`HKG`…）自动识别国家/地区并显示国旗，识别不出来时用系统时区兜底，也可以在后台手动指定
- **拖动排序**：后台节点表拖动行即可调整顺序，仪表盘节点卡片按同样顺序展示
- **公开面板 + 后台分离**：默认访客免登录即可看仪表盘和各类曲线（只读），右上角点「登录」才进后台；后台「系统设置」里可以关掉公开访问。未登录访客拿不到节点 IPv4/IPv6 地址（接口与页面均隐藏），登录后可见
- **外观自定义**：后台「外观」里填一张图床图片链接就是壁纸（也支持面板内 `/wallpaper-demo.jpg` 这种相对路径，留空恢复默认），卡片毛玻璃效果可开关、透明度 10%–100% 可调，访客同样生效
- **登录**：默认账号 `admin`，首次启动生成随机密码写入数据目录下的 `initial-admin.txt`（Docker 里是 `/data/initial-admin.txt`），也可用 `ADMIN_PASS` 指定；密码存在数据库里，更新版本不会变
- **存储**：SQLite 单文件（WAL），分钟级数据自动保留（默认 30 天）+ 日级聚合长期保留

## 截图

仪表盘与节点详情：

![dashboard](docs/screenshot-dashboard.png)
![detail](docs/screenshot-detail.png)

网络延迟（所有目标在一页，每张卡可独立切换时间范围）：

![latency](docs/screenshot-latency.png)

后台 · 延迟目标管理：

![admin](docs/admin-probes.png)

壁纸 + 毛玻璃（后台「外观」里配置，访客也生效）：

![wallpaper](docs/screenshot-wallpaper.png)

## 快速开始

### Docker（推荐）

```bash
git clone https://github.com/zihaocx/nodelens.git && cd nodelens
docker compose pull
docker compose up -d
# 打开 http://<服务器IP>:5001
docker compose exec nodelens cat /data/initial-admin.txt   # 首次启动生成的 admin 密码
docker compose logs nodelens | grep 已创建                  # 日志里也打印了一次
```

> 默认直接从 GHCR 拉取预构建的多架构镜像（`ghcr.io/zihaocx/nodelens:latest`）。想直接从当前源码本地构建：把第二行换成 `docker compose up -d --build` 即可。
>
> 面板默认**访客可看**（只读），右上角点「登录」才进后台；不需要公开的话在「后台 → 系统设置」里关掉「允许访客免登录查看面板」。未登录时节点 IPv4/IPv6 不会返回也不显示（详情提示「登录后可见」），只向已登录用户/管理员接口提供。
>
> 密码文件在容器的 `/data` 目录（不是 `/app/data`），对应宿主机的 `./data/`。
> 如果文件不存在（比如数据卷里已经有旧数据库，服务端不会再次初始化），直接重置一个即可：
>
> ```bash
> docker compose exec nodelens node scripts/reset-admin.js 你的新密码
> ```

### 直接跑（需要 Node.js 22+，因为用到内置 node:sqlite）

```bash
cd server
PORT=5001 DATA_DIR=./data node src/server.js
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `5001` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据库与初始密码文件目录 |
| `ADMIN_USER` / `ADMIN_PASS` | `admin` / 随机 | 首次启动创建的管理员（`ADMIN_PASS` 只在**还没有任何账号**时生效） |
| `TRUST_PROXY` | 空 | 设为 `1` 时信任 `X-Forwarded-For`（放在 nginx 后面时打开） |
| `SITE_NAME` | `NodeLens` | 页面标题 |
| `GITHUB_TOKEN` | 空 | 可选的 GitHub token，仅用于后台「检查更新」请求 GitHub API 时提高额度（匿名也能用，额度较低） |
| `RELEASE_REPO` | `zihaocx/nodelens` | 后台「检查更新」查询的仓库（一般不用改） |

> 反向代理：把 `/` 直接代理到 `http://127.0.0.1:5001` 即可，建议同时打开 `TRUST_PROXY=1` 并把数据目录挂到宿主机。

### 更新版本

```bash
cd nodelens
docker compose pull
docker compose up -d
```

> 数据目录 `./data` 不会被替换。`docker compose pull` 拉不到镜像或想跑当前仓库源码时，回退到 `docker compose up -d --build` 即可。需要固定版本可以在 `.env` 里设置 `NODELENS_TAG=1.3.0`（默认 `latest`）。

### 密码不会因为更新而改变

账号和密码都存在 `./data/nodelens.db` 里，重建镜像、重启容器都不会动它。**只有数据目录被换掉/删掉时才会重新初始化**（比如换了个目录重新 clone、或 `docker compose down -v`、或 `docker run` 时忘了 `-v`）。

想彻底避免"密码又被重置"，可以在项目目录建一个 `.env`（已被 `.gitignore` 忽略，`git pull` 不会覆盖）：

```bash
echo 'ADMIN_PASS=你的密码' > .env
docker compose up -d --build
```

这样即使数据目录是空的，初始化出来的密码也是固定的这个；数据目录已有账号时该变量不生效（不会覆盖你后来改过的密码）。


## 添加节点（一键 agent）

1. 登录后进入 **后台 → 节点管理 → 新增节点**
2. 填入节点名（可选）后保存，表格里会出现一条安装命令：

```bash
curl -fsSL http://<面板地址>/install.sh | bash -s -- --token <节点token> --server http://<面板地址>
```

3. 在目标 VPS 上以 root 执行。脚本会：下载 agent 到 `/opt/nodelens-agent`、写入配置、创建并启动 `nodelens-agent.service`

常用参数：

```bash
--interval 15          # 上报间隔（秒，默认 15）
--no-probes            # 关闭探测（不再 ping/连目标）
```

> 实时网速：agent 每轮会单独采样一个 3 秒的时间窗（`NL_NET_WINDOW` 可调）算瞬时速率，所以卡片上的「下行/上行」是**当前几秒**的速度，不是整轮的平均值。面板每 5 秒拉一次数据。
> 已经装过 agent 的机器想升级到这个行为，重跑一遍安装命令即可（脚本会覆盖 `/opt/nodelens-agent` 并重启服务），配置里的 token 不会变。

管理命令：`systemctl status|restart|stop nodelens-agent`、`journalctl -u nodelens-agent -f`。

## 节点排序与旗帜

- **拖拽排序**：后台节点表格的每一行都可以拖动（鼠标按住行首区域拖动），松手后顺序会立刻保存，仪表盘按同样顺序排列。没有前端框架，排序通过 `PATCH /api/admin/nodes/order` 一次写回。
- **旗帜识别**：节点卡片/表格左侧的图标会自动变成国旗。识别顺序是：后台手动指定 → 节点名里的地区关键词（`HK`、`HKG`、`香港`、`东京`、`Tokyo`、`Los Angeles`、`SJC`、`法兰克福`…，也认 `hkg`/`nrt`/`sin` 这类机场代码）→ agent 上报的系统时区（`/etc/timezone`，如 `Europe/Berlin` 判为德国）→ 都没有时显示节点名首字母色块。
- 想手动指定或覆盖：后台节点行 **编辑** → 「地区 / 旗帜」下拉选择，选「自动识别」则恢复按名字推断。对应 API 是 `PATCH /api/admin/nodes/:id { country: "hk" }`，传空字符串即恢复自动。
- 旗帜 SVG 来自 [flag-icons](https://github.com/lipis/flag-icons)（MIT），按需放在 `server/public/flags/`，文件较多但都是几百字节。

## 网络延迟目标（ICMP / TCP）

延迟监控的目标全部在 **后台 → 网络延迟** 里管理，没有单独的一套「内置线路」：首次启动会自动建好 电信 / 联通 / 移动 / 国际 四个 ICMP 目标，它们的名字和 IP 都只是普通的表记录，直接改即可。

| 类型 | 目标示例 | 说明 |
| --- | --- | --- |
| `icmp` | `1.1.1.1`、`dns.google` | 用 `ping -c 3`，取 min/avg/max |
| `tcp` | `github.com` + `443` | 连 `/dev/tcp/host/port` 3 次，取 min/avg/max（不需要装 nc） |

![latency](docs/screenshot-latency.png)

- 目标是全局的：新增/改名/换 IP 后，每个节点的 agent 会在 **5 分钟内**拉到新清单（`NL_PROBE_REFRESH` 可调）。
- 探测比指标上报慢：默认每 **60 秒**才真正 ping/连一轮（`NL_PROBE_EVERY` 可调），中间的轮次不上报探测结果，避免目标多时把一轮采集拖长。
- 「网络延迟」页顶部是各目标平均延迟的总览曲线，下面每个目标一张卡（最低/平均/最高三条线），超时的点留空，能直接看出断线；整页共用一个时间范围切换。
- 后台可以对任意目标 **编辑名称 / 目标地址**（弹窗里直接改，保存后下一个上报周期生效）、停用（保留历史曲线）或删除（连同历史一起清理）。
- 探测失败/超时记为 `NULL`，不会污染平均值。
- agent 侧可用 `NL_PROBES=0` 完全关闭探测功能（老 agent 不认识 `probes` 字段也没关系，服务端会忽略）。
- 单次探测是串行的，目标很多（>20 个）时建议把上报间隔调大，避免一轮采集超过间隔。

后台管理（添加 / 停用 / 删除）：

![admin probes](docs/admin-probes.png)

## 延迟质量与在线状态条

- **延迟质量（v1.1.0）**：详情页「网络延迟」每个目标卡顶部新增平均延迟、P95、P99、抖动、丢包率五项指标，跟随页面当前选中的时间范围（最近一小时 / 一天 / 一个月 / 一年）重新统计。
  - P95 / P99 用最近秩（nearest-rank）计算，至少表示「95% / 99% 的成功探测延迟不超过该值」；
  - 抖动 = 同一目标相邻两次成功探测的延迟差绝对值求平均（跨过失败样本时只取相邻的两次成功值）；
  - 丢包率 = 超时（结果为空）的探测次数 / 总探测次数；丢包率大于 0% 标黄，达到 5% 标红；
  - 接口：`GET /api/node/:id/probes?range=` 返回的每个 item 多了 `stats: { samples, success, loss, avg, p95, p99, jitter }`，没有样本时 `stats` 为 `null`。
- **近 24 小时在线状态条（v1.1.0）**：每张节点卡片新增 48 个小格，每格 30 分钟。绿色 = 该段全程在线，黄色 = 该段部分时间在线，红色 = 该段离线，灰色 = 节点尚未创建 / 窗口开头尚无观测数据；鼠标悬停可看具体时间段和在线百分比。右侧百分比是整个 24 小时窗口的在线率。
  - 口径：每次上报视为覆盖一个在线窗口（窗口内没有下一次上报即离线），把窗口与 24 小时区间求并集后分桶；
- 新建节点从创建/首次上报时刻开始计算，不会把「建好节点还没装 Agent」的时间算成离线；刚首报的同秒内显示 100%；
- 窗口开头如果面板自身还没有任何观测数据（例如服务器刚恢复或升级停机），从最早一条上报开始计算，不把这段整体缺失算成每个节点离线；单个节点自己的缺口仍按离线统计；
  - `GET /api/nodes` 和 `GET /api/node/:id` 的节点对象带 `uptime: { from, bucket: 1800, bars: [48 个 0–100 或 null], pct }`；服务端缓存 15 秒，有新上报会立刻失效该节点缓存。

## Agent 版本与后台一键更新

- 版本号来源：`agent/agent.sh` 顶部的 `AGENT_VERSION="1.0.0"`。服务端启动时读取仓库里的最新 Agent 版本，不需要在服务端另维护一份；Agent 每次上报会带 `agentVersion`。
- 后台「节点管理」的节点表新增 **Agent** 列：
  - 旧版 Agent 不上报版本，显示「旧版」——它无法远程更新，需要在节点上重新执行一次后台的安装命令；升级到 1.0.0 后即可使用以后的一键更新；
  - 版本落后时出现「更新 Agent」按钮，点击后下发更新请求，按钮变为「待更新 / 重试更新」；节点详情页的「Agent 版本」也会显示当前版本与目标版本。
- 更新流程：
  1. 后台 `PATCH /api/admin/nodes/:id`，body `{ "updateAgent": true }`，仅对版本已知且低于最新版的节点生效，写入 `update_requested`；
  2. 节点下一次上报时，`POST /api/ingest` 的响应多出 `{"update":"<最新版本>"}`（只要节点还是旧版且请求仍挂着，每轮都会带）；
  3. Agent 从 `${SERVER}/agent.sh` 下载到临时文件，校验首行 shebang、`NodeLens agent` 标记和 `AGENT_VERSION="<目标版本>"` 一致后 `chmod +x` 并原子替换自己，再 `exec /bin/sh` 重启自身（PID 不变）；
  4. 新版本上报后，服务端发现已达到最新版就自动清除更新请求。下载失败、校验失败、写入失败都会记录到 Agent 日志，并在下一轮上报后自动重试；节点离线时请求会一直保留，等它上线后再执行。
- 安全提示：更新包目前只做内容标识与版本号校验，不做签名校验，请让面板使用 HTTPS，避免下载链路被篡改；Agent 需要能写自己的脚本路径（安装脚本装到 `/opt/nodelens-agent` 并赋予了权限）。
- `--once` 调试模式下也会下载替换，但不会重新 `exec`（新版本在下次调用时生效）。

## 数据可信度诊断（v1.2.0 起，v1.2.4 提速与自动刷新）

在线状态条回答「节点什么时候在线」，延迟质量回答「线路好不好」，数据可信度诊断回答「这些统计数字本身靠不靠谱」。前后台共用一套后端判定逻辑，但披露程度不同：

| 位置 | 访客 / 前端 | 管理员 / 后台 |
| --- | --- | --- |
| 入口 | 仪表盘顶部状态条、节点卡片底部与详情页顶部徽标、前台诊断页 `/#/trust`（页脚有入口） | 后台「数据可信度」区域（`/admin.html#trust`） |
| 总体结论 | 可信 / 部分数据有缺口 / 发现数据异常 + 问题计数 + 全局观测缺口时段 | 同左 + Agent 版本落后 / 未知 / 待更新数量 + 统计口径说明 |
| 每节点 | 结论与摘要、近 24h 观测覆盖率与节点自身缺口、近 30 天原始样本覆盖、近 24h 流量统计状态与入站/出站量 | 同左 + Agent 版本与更新状态、上报间隔 P50/P95/最大、长间隔次数、设备重启次数、流量防呆事件次数（24h/7d）、待补记余量、已入账水位线、近 7 天事件台账 |

### 判定口径

- **缺口阈值**：相邻两次上报间隔超过 `max(180 秒, 面板设置的上报间隔 × 3)` 记为一个缺口；可通过后台「系统设置 → 上报间隔」调整参考值。
- **近 24 小时观测覆盖率**：只对可观测时段计算。先找所有节点都没有数据的「全局观测缺口」，再从每个节点自己的缺口里扣除与全局缺口重合的部分，剩下的才是「节点自身缺口」。节点覆盖率 = `(可观测时长 − 节点自身缺口时长) / 可观测时长`；节点单独掉线会拉低自己的覆盖率，而面板停机、升级等整体无数据只记在全局缺口里，不会把每个节点都误判成离线。新建节点从创建时间起算。
- **近 30 天原始样本覆盖**：从节点创建时间、原始数据保留起点、30 天前三者取较晚者作为应有覆盖起点，统计有样本的自然小时桶占比。`metrics_hours(node_id, hour, samples)` 小时索引表由 SQLite 触发器随 `metrics` 的增删实时维护每小时样本数（同一秒重复上报覆盖不重复计数，删除/清理/级联删除时同步扣减并移除清零小时），旧库升级时自动补列并从 `metrics` 一次性回填。诊断时小时占比直接 `COUNT` 索引行；30 天样本数由 `SUM(samples)` 加上窗口两端所在小时的边界校正得出，最早/最晚样本按主键各取一条，**不再扫描 30 天原始明细**。若后台把原始数据保留设为少于 30 天（例如 7 天），按保留窗口计算并标注「原始样本仅保留 N 天」，不把正常清理当成缺失；更早的流量仍保存在 `metrics_daily` 日聚合中。非保留策略原因导致覆盖率低于 99.5% 时给出提示，例如节点中途才开始上报、长时间离线导致整段数据缺失。
- **计算路径**：近 24 小时全局观测时间戳直接由各节点已读取的上报时间合并去重排序，不再额外对所有节点做一次 `SELECT DISTINCT ts`；每节点明细、缺口、节奏、流量口径保持不变。生产快照基准单次完整计算约 80 ms → 32 ms（本机，实际随硬件与数据量变化）。
- **流量统计**：近 24h 入站/出站量来自该节点 `metrics` 的 `rx_bytes` / `tx_bytes` 增量之和。防呆事件按类型分级：
  - 累计值下跌幅超过 5% 时**先不直接判 red**：保持旧水位线，并记一条暂定 `reset`（yellow）。下一轮若仍在新低位继续增长 → 确认只是单机计数器/网卡重置，从新的低位继续计数；下一轮若回弹到旧水位线以上 → 说明存在两个不同的累计计数器交替上报，暂定事件升级为 `shared`（**red / 数据异常**，疑似同一 token 被多台机器共用），提示流量统计可能不完整；
  - `reset`（大幅回落经确认或暂定的单机重置）或 `pending > 0`（有突发流量正在分批补记）→ **yellow / 有提示**，当前数字可能暂时偏低或重置瞬间有少量流量未计入；
  - `drift`（累计值只回落不超过 5%，更可能是网卡/接口统计抖动或单个接口被重置，不满足共用 token 的大幅回退特征）→ **yellow / 有提示**，只少计回落瞬间的少量字节，不会误报成「数据异常」；
  - `defer` 已全部追平（`pending = 0`）→ 仍为 **green / 正常**，只在说明里记录曾经触发分批补记且已记完整。
- **总体等级**：任一启用节点为 bad → 发现数据异常；否则有任何节点为 warn、存在全局观测缺口或无启用节点 → 部分数据有缺口；否则全部可信。节点等级只来自该节点自身的缺口、历史覆盖与流量事件；全局缺口只影响总体，不归咎于单个节点。

### 流量水位线与事件台账

- `nodes` 表新增 `last_rx_total / last_tx_total / last_rx_wm / last_tx_wm / last_ingest_ts`。每次上报除更新内存水位线外也写入数据库；容器重建/服务重启后的第一次上报会从数据库恢复上次累计值、差分水位线与时间戳，因此停机/重启期间的流量与尚未补记完的余量都不会丢失。旧库启动时自动 `ALTER TABLE` 迁移，历史数据保留。
- 新增 `traffic_events(id, node_id, ts, kind, direction, bytes)`：`kind` 为 `defer | drift | reset | shared`，`direction` 为 `rx | tx`；`bytes` 对 `defer` 是原本应记的增量，对 `drift/reset/shared` 是当时的累计读数。回落先记为 `reset`，若下一轮回弹确认共用 token 再把该条记录升级为 `shared`（因此 `shared` 的 `ts` 是实际回落发生的时间）。事件随 `retentionDays` 一起清理；删除节点时级联删除。事件台账从 v1.2.0 开始记录，更早的历史只能按样本覆盖与连续性判断（`drift` 分类从 v1.2.2 起、两段确认从 v1.2.3 起）。
- 公开接口 `GET /api/trust`（访客可读，与 `/api/nodes` 共用 `readOnly` 守卫；后台关闭公开访问后返回 401）只返回公开字段；管理员接口 `GET /api/admin/trust`（需要管理员登录）返回完整明细。响应短时缓存 15 秒，上报写入或后台修改节点/系统设置后立即失效。

### 前台

- 仪表盘：KPI 上方显示可信度状态条（可点击进入诊断页）；每张节点卡片底部显示小徽标（`可信 / 基本可信 / 数据异常`，悬停看摘要）；节点详情页顶部 chips 中有「数据可信度：…」。
- 诊断页 `/#/trust`：顶部总体状态与计数、全局观测缺口列表（带时间段与时长）、图例、每个节点一张卡（三项核心指标、流量说明、问题列表、可展开的节点自身缺口列表）、页尾口径说明。登录管理员会看到一个「后台明细 →」快捷入口。页面每 30 秒自动刷新正文与顶部徽标，后台标签页隐藏时暂停；刷新保留已展开的节点缺口明细和滚动位置，失败时保留上一次结果等待重试。
- 访问控制：与仪表盘一致；未登录访客在公开访问开启时可见；关闭公开访问后需要登录。
- 毛玻璃/壁纸：状态条、诊断卡片、图例与脚注都做了半透明磨砂适配，并加深了壁纸上的文字颜色。

### 后台

- 后台「数据可信度」：总体结论、Agent 状态提示、全局缺口明细；每个节点显示 6 项明细（24h 覆盖率、30 天样本覆盖、Agent 版本、上报节奏、防呆事件次数、待补记余量），以及流量说明、节点问题和「缺口与事件台账」折叠明细（可看到每条事件的本地时间、类型、方向与数值）。
- 启动后台时自动加载一次，之后每 30 秒自动刷新（页面隐藏时暂停，回到前台立即补一次）；「刷新诊断」按钮可手动立即拉取。自动刷新保留已展开的缺口与事件台账，偶发失败时保留上一次有效结果并在标题旁提示稍后重试。顶部节点表仍按原有逻辑刷新。

## Telegram 告警（v1.3.0）

后台「Telegram 告警」区域可配置，默认关闭；只支持 Telegram，没有邮件或 Webhook 渠道。需要使用 Telegram 的服务器能访问 `https://api.telegram.org`（高级：`TELEGRAM_API_BASE` 环境变量可指向兼容自建 Bot API 地址或测试 mock）。

### 配置

1. 在 Telegram 向 `@BotFather` 创建机器人，复制 **Bot Token**。
2. 给机器人发一条消息（或把机器人拉进群/频道并授予发言权限）；`Chat ID` 填数字用户 ID、群组负数 ID 或 `@channelusername`。
3. 在后台粘贴 Token、填入 Chat ID，勾选「启用 Telegram 告警」，保存后点「发送测试通知」确认收到消息。

- Bot Token 只存在服务端数据库 `settings.alertsConfig` 中，后台接口只返回 `botTokenSet`，绝不下发明文；输入框保存后清空，留空表示保持原 Token，勾选「清除已保存的 Token」才会移除。
- 配置变更/保存会重置所有规则的持续计时和当前告警 episode；未启用、Token 或 Chat ID 缺失时不会发送。
- `/api/admin/alerts`（GET/PATCH）与 `/api/admin/alerts/test`（POST）均要求管理员登录；PATCH 参数校验失败返回 400，Telegram 发送失败返回 502。测试通知不要求先启用整个告警功能，但仍需先保存 Token 与 Chat ID。

### 规则与行为

| 规则 | 条件 | 说明 |
| --- | --- | --- |
| 节点离线 | `now - last_seen >= offlineSec`（默认 300 秒，范围 30–86400） | 从未上报的新节点不告警；已禁用节点跳过；恢复上报后发恢复通知 |
| CPU / 内存 / 磁盘 | 最新上报的利用率 `>` 阈值（默认 90%，范围 1–100%） | 只对新鲜上报（在线窗口内）评估；需持续 `sustainSec`（默认 300 秒，可为 0）才告警 |
| 每核负载 | `load1 / cpu_cores > loadPerCore`（默认 2.0） | 同上；多核按每核归一化 |
| 数据可信度异常 | 在线节点可信度等级为 `bad`（「数据异常」） | 包括确认的 `shared` 共用 token；同样需持续 `sustainSec` |

- 每个节点每条规则的异常 episode 默认只发送一次；`repeatSec`（默认 0，范围 0–604800 秒）设为正数且问题仍未恢复时按该间隔重复提醒（仍受重试冷却约束）。
- 恢复后立即发送一次绿色恢复通知并清除该规则状态；服务重启后 `alert_state` 中的 episode/持续计时继续有效，不会重复轰炸。
- 发送超时 10 秒；失败时记录失败原因，保持告警状态并在 60 秒后重试（完全没发出去的 firing 不会误记为已发）。`alert_log` 保留最近 200 条发送/失败/恢复/测试记录，后台每 30 秒自动刷新记录表。
- 消息是纯文本，无 Markdown 解析。时间显示使用面板的 `tzOffset`（默认 UTC+8）。

## 面板版本、更新检查与更新日志

- 面板版本在 `server/src/version.js` 的 `APP_VERSION`（当前 `1.3.0`）；`GET /api/health` 返回 `{ ok, ts, version, agentVersion }`，仪表盘页脚、后台「面板更新」区域都会显示当前版本与 Agent 最新版本。
- 后台「面板更新 → 检查更新」调用管理员接口 `GET /api/admin/update-check`：向 GitHub Releases API 查询 `zihaocx/nodelens` 最新正式 Release（不是 draft / prerelease），返回 `current / latest / hasUpdate / releaseUrl / name / publishedAt / notes / error / upgrade`。
  - 成功结果缓存 10 分钟，失败结果缓存 1 分钟；单次查询超时 8 秒；
  - 可通过 `.env` 的 `GITHUB_TOKEN` 提高 GitHub API 额度（不是必需的）；镜像内不包含任何 token；
  - 有更新时会在后台显示升级命令 `docker compose pull && docker compose up -d` 和 Release 链接。
- 更新日志：`CHANGELOG.md` 是唯一来源，`GET /api/changelog` 返回正文，页面 `/changelog.html` 在浏览器里渲染；仪表盘页脚和后台「更新日志」按钮都可进入。Docker 镜像会包含 `CHANGELOG.md`。
- 发版时请同时更新 `server/src/version.js` 的 `APP_VERSION` 和 `CHANGELOG.md` 顶部对应的 `## vX.Y.Z · 日期` 小节。

## 外观：壁纸与毛玻璃

后台 →「外观」：

| 设置 | 说明 |
| --- | --- |
| 壁纸图片链接 | 图片地址，支持 `https://…` 图床链接，也支持面板内的相对路径（如 `/wallpaper-demo.jpg`）。留空 = 默认浅灰背景 |
| 卡片毛玻璃效果 | 打开后仪表盘与详情页的卡片/图表/信息面板变成半透明 + 背景模糊 |
| 透明度 | 卡片底色透明度，10%（几乎透到壁纸）~100%（纯白不透明），默认 55% |

- 这两个值是全局的，存在数据库 `settings` 表里，**访客也能看到**（走公开接口 `GET /api/config`），所以不需要登录就能带壁纸浏览。
- 毛玻璃只淡化未点亮的点阵底槽，已点亮的资源 / 网络延迟格保留各自语义色（v1.2.5 修复玻璃规则曾把已点亮格覆盖成灰格的问题；v1.2.6 起网络延迟点阵颜色与延迟数字档位一致：绿色正常、橙色偏高、红色高延迟/超时/离线）。
- 壁纸用的是 `background-attachment: fixed`，列表滚动时图片不跟着动；详情页顶部标题栏、Tab 条、右上角状态 chip 也会自动玻璃化，避免文字压在图上看不清。
- 面板自带一张示例壁纸 `/wallpaper-demo.jpg`（1920×1080，49 KB，可直接拿来试效果），想换成自己的图最省事的做法是传到图床再填链接；也可以把图片放进 `server/public/` 后用 `/文件名` 引用（Docker 部署时用 `docker cp` 拷进容器）。
- 图床记得开外链；如果图片被防盗链挡住，卡片会退回默认浅色底，文字依然可读。
- 想用代码改：`PATCH /api/admin/settings`，body 里带 `wallpaperUrl` / `glass` / `glassOpacity`。


## CI/CD 与发布

工作流在 `.github/workflows/ci-cd.yml`：

| 触发 | 行为 |
| --- | --- |
| Pull Request | 运行 Node 24 集成测试（`node --test tests/server.test.js`）和 `sh -n` 脚本语法检查，不推送镜像 |
| push 到 `main` | 测试通过后构建 `linux/amd64` + `linux/arm64` 镜像并推送到 GHCR，标签为 `latest` 和 `sha-<短提交>` |
| push `v*` 标签 | 测试通过后构建并推送版本镜像（`1.3.0`、`1.3`、`latest`、`sha-...`），并用 `CHANGELOG.md` 中对应版本的小节创建 GitHub Release |
| 手动触发 | 测试并推送 `latest` / `sha-...` 镜像（仅当分支为 `main` 时有 `latest`） |

镜像地址：`ghcr.io/zihaocx/nodelens`。发布新版本的推荐步骤：

1. 更新 `server/src/version.js` 的 `APP_VERSION` 和 `CHANGELOG.md`（标题格式 `## vX.Y.Z · YYYY-MM-DD`），提交并推到 `main`；
2. 打标签并推送：`git tag -a vX.Y.Z -m "NodeLens vX.Y.Z" && git push origin vX.Y.Z`；
3. 打开仓库 Actions 确认 `Test, build and release` 工作流通过，Release 与 GHCR 镜像出现；
4. 在部署机执行 `cd /root/nodelens && docker compose pull && docker compose up -d`，然后检查 `/api/health` 的 `version`。

> GHCR 新包默认可能需要认证：如果部署机匿名 `docker compose pull` 提示 `unauthorized`，在 GitHub 仓库的 Packages 设置中把 `nodelens` 包设为 Public，或在部署机 `docker login ghcr.io` 后重试。使用 `docker compose up -d --build` 本地构建不依赖 GHCR。

## 工作原理

```
agent (sh)  --publish-->  POST /api/ingest   (Authorization: Bearer <node token>)
面板 (Node) --存储-->     SQLite: nodes / metrics / metrics_hours / metrics_daily / traffic_events / latency / probes / probe_latency
浏览器      --读取-->     /api/nodes, /api/node/:id/series?range=1h|1d|1M|1Y
```

上报 JSON（agent 自动生成，也支持自写脚本）：

```json
{
  "agent": 2,
  "agentVersion": "1.0.0",
  "meta": { "name": "HK-HKG-01", "os": "Debian 12", "kernel": "6.1.0-18-amd64", "virt": "kvm",
            "cpuModel": "AMD EPYC 7B13", "cores": 2, "memTotalMb": 1966, "diskTotalGb": 29,
            "ip4": "1.2.3.4", "ip6": "", "timezone": "Asia/Hong_Kong" },
  "metrics": { "cpu": 28.7, "load1": 0.38, "load5": 0.29, "load15": 0.21,
               "memUsedMb": 742, "swapUsedMb": 0, "diskUsedGb": 6.79,
               "netRxKbps": 1890.4, "netTxKbps": 562.6,
               "rxBytes": 9877000000, "txBytes": 2345900000, "uptimeS": 345700 },
  "latency": [ { "net": "电信", "min": 29.8, "avg": 32.9, "max": 44.2 },
               { "net": "联通", "min": 39.8, "avg": 43.9, "max": 57.6 },
               { "net": "移动", "min": 50.6, "avg": 56.2, "max": 73.4 },
               { "net": "国际", "min": 11.6, "avg": 14.4, "max": 21.1 } ],
  "probes": [ { "id": 1, "min": 12.1, "avg": 13.4, "max": 15.9 },
              { "id": 2, "latency": null } ]
}
```

`probes` 里 `id` 是后台延迟目标的编号；`min/avg/max` 三值或单个 `latency` 都支持（单值会自动填成三值），`null` 表示这一轮探测失败。

`netRxKbps` / `netTxKbps` 是瞬时速率（KB/s，每秒字节数），`rxBytes` / `txBytes` 是网卡累计字节数（服务端做差分后求和，用于区间与月度流量统计）。

`agent` 字段标记上报协议版本：`2` 表示网速用 KB/s（当前 agent）。不带这个字段的旧 agent 上报的是 **kbit/s**，服务端会自动按旧协议换算，历史数据仍然一致，升级服务器不需要动旧 agent——但想要实时网速、在线状态条所需的版本信息与一键更新，还是要把 agent 也更新一遍。`agentVersion` 是 Agent 自报的版本号（旧版可省略）；`POST /api/ingest` 在后台点了更新且节点仍落后时返回 `{"ok":true,...,"update":"1.0.0"}`（数值是目标 **Agent** 版本，与面板版本无关）。

`timezone` 可选，用于在节点名看不出地区时自动识别国旗（`/etc/timezone` 的内容，如 `Europe/Berlin`）。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查：`{ ok, ts, version, agentVersion }`（公开） |
| GET | `/api/changelog` | `CHANGELOG.md` 原文（公开） |
| POST | `/api/login` | `{username,password}`，成功下发 `HttpOnly` 会话 Cookie |
| POST | `/api/logout` | 注销 |
| GET | `/api/me` | 当前登录用户 |
| GET | `/api/config` | 公开配置：`publicAccess`、`wallpaperUrl`、`glass`、`glassOpacity`（访客可读） |
| POST | `/api/ingest` | agent 上报（Bearer node token，无需登录） |
| GET | `/api/nodes` | 节点列表与最新指标，含 `uptime` 24h 状态条与 `agentVersion / agentOutdated / updatePending`；未登录时 `ip4/ip6` 为空，登录后返回 |
| GET | `/api/trust` | 数据可信度（公开只读）：总体结论、全局缺口、每节点覆盖与流量状态（不含运维明细） |
| GET | `/api/node/:id` | 单节点详情（同上；未登录时 `ip4/ip6` 为空） |
| GET | `/api/node/:id/series?range=` | 时间序列（`1h` `1d` `1M` `1Y`） |
| GET | `/api/node/:id/latency?range=` | 各线路延迟 |
| GET | `/api/node/:id/probes?range=` | 各延迟目标序列与 `stats`（平均 / P95 / P99 / 抖动 / 丢包率） |
| GET | `/api/agent/probes.txt` | agent 拉取延迟目标清单（Bearer node token，制表符分隔） |
| GET/POST | `/api/admin/probes` | 延迟目标列表 / 新建 |
| PATCH/DELETE | `/api/admin/probes/:id` | 启用停用 / 删除（含历史数据） |
| GET/POST | `/api/admin/nodes` | 节点列表 / 新建 |
| PATCH | `/api/admin/nodes/order` | 拖动排序，body `{ids:[3,1,2]}` |
| GET | `/api/admin/countries` | 国家代码与中文名（后台下拉框用） |
| PATCH/DELETE | `/api/admin/nodes/:id` | 改名 / 停用 / 指定国家（`{country:"hk"}`，空串恢复自动）/ 下发 Agent 更新（`{updateAgent:true}`）/ 删除（含 token 重置、禁用） |
| GET | `/api/admin/update-check` | 检查 GitHub 最新 Release 并与当前面板版本比较（管理员） |
| GET | `/api/admin/trust` | 数据可信度完整明细：节奏、Agent 状态、流量防呆次数、余量与事件台账（管理员） |
| GET/POST/DELETE | `/api/admin/users` | 账号管理 |
| POST | `/api/admin/password` | 修改自己的密码 |
| GET/PATCH | `/api/admin/settings` | 数据保留天数、上报间隔 |
| GET/PATCH | `/api/admin/alerts` | Telegram 告警配置、最近通知记录（管理员；GET 不返回 Bot Token 明文，PATCH 可写入/清除 Token 并重置持续计时） |
| POST | `/api/admin/alerts/test` | 用已保存的 Telegram 配置发送测试通知（管理员） |

登录失败限制为每 IP 每分钟 10 次。

## 目录结构

```
nodelens/
├── .github/workflows/ci-cd.yml        # 测试 + 多架构 GHCR 镜像 + Release
├── tests/server.test.js              # 零依赖集成测试（mock GitHub API + 临时 SQLite）
├── CHANGELOG.md / .env.example
├── server/
│   ├── src/{server.js,db.js,trust.js,alerts.js,auth.js,country.js,version.js}
│   └── public/{index.html,login.html,admin.html,changelog.html,style.css,app.js,admin.js,flags/,vendor/echarts.min.js,wallpaper-demo.jpg}
├── agent/{install.sh,agent.sh}
├── scripts/{seed-demo.js,reset-admin.js}
├── Dockerfile / docker-compose.yml / package.json
```

## 常见问题

**找不到 / 忘记 admin 密码？**

密码只在「首次启动、且数据库里还没有任何用户」时生成一次。Docker 部署下文件在容器的 `/data/`：

```bash
docker compose exec nodelens ls -l /data            # 确认数据目录挂载
docker compose exec nodelens cat /data/initial-admin.txt
docker compose logs nodelens | grep 已创建           # 启动日志里也有
```

文件不存在（数据卷里已有旧库、或已改过密码）就直接重置：

```bash
docker compose exec nodelens node scripts/reset-admin.js 新密码          # 重置 admin
docker compose exec nodelens node scripts/reset-admin.js 新密码 用户名    # 或指定账号
```

不带密码参数会生成随机密码并打印。重置会同时清掉该账号已登录的会话。

**怎么更新到最新版？**

```bash
cd nodelens && docker compose pull && docker compose up -d
```

数据在 `./data/`，重建容器不会丢。拉取失败或想用当前源码时：`docker compose up -d --build`。升级后 Agent 版本与一键更新见上文「Agent 版本与后台一键更新」；旧版 Agent 需要重新执行一次安装命令。

**端口 5001 被占用？** 改 `docker-compose.yml` 里的 `"5001:5000"`（右边那个 5000 别动，是容器内端口）。

**流量统计突然涨到几百 GB / 几 TB？**

同一个 token 被装在两台机器上（或一台机器上跑了两个 agent 进程）时，两边的累计流量会交替上报，差分会把两台机器的累计值之差当成一次流量。1.1.0 起服务端加了合理性上限（瞬时速率 × 间隔的 4 倍，最小 200 MB），明显不合理的差额直接丢弃，日志里会打印 `丢弃异常流量增量`。

历史数据可以清理，脚本会删掉单条增量超过 1 GiB 的样本并按剩余样本重建日聚合：

```bash
docker compose exec nodelens node scripts/clean-traffic.js           # 先预览
docker compose exec nodelens node scripts/clean-traffic.js --apply   # 确认后清理
```

排查时顺便确认每台机器只有一个 agent：

```bash
systemctl status nodelens-agent --no-pager     # 只应有一个 active
ps -eo pid,cmd | grep '[n]odelens-agent'
```

## Roadmap

- [x] 延迟质量统计（平均 / P95 / P99 / 抖动 / 丢包率）与近 24 小时在线状态条
- [x] Agent 版本上报与后台一键更新、面板更新检查、更新日志
- [x] GitHub Actions 测试 + 多架构 GHCR 镜像 + 标签 Release 自动化
- [x] 数据可信度诊断（前台公开结论 + 后台完整明细），流量水位线落库、防呆事件台账
- [ ] WebSocket / SSE 实时推送，替代轮询
- [ ] 通知：离线、CPU/内存/硬盘阈值（Telegram / 邮件 / Webhook）
- [ ] 节点分组
- [ ] 保留策略：按小时聚合，长期数据归档

## License

MIT
