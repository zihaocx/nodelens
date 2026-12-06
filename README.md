# NodeLens · 开源自托管 VPS 探针

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/docker-compose-2496ed.svg)](docker-compose.yml)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933.svg)](server/src/server.js)

一个轻量的多节点监控面板：**后台管理 + 账号登录 + 一键安装 agent**，界面参考 MyNodeQuery / NodeQuery 的观感。
服务端零第三方依赖（`node:http` + `node:crypto` + `node:sqlite`），agent 是纯 POSIX shell + systemd，目标机不需要装运行时。

![dashboard](docs/screenshot-dashboard.png)

## 特性

- **仪表盘**：在线数、近 30 天流量、节点卡片（内存 / CPU / 硬盘 / 负载 四格点阵进度、实时上下行、出站/入站流量、各目标延迟、在线时长），5s 自动刷新，且是原地更新 DOM（不会闪白、不会丢滚动位置）
- **零外部依赖**：服务端只用 Node 内置模块（`node:http` / `node:crypto` / `node:sqlite`），图表库 ECharts 已内置在 `server/public/vendor/echarts.min.js`，整站离线可用（只有在内置文件缺失时才会回退到 CDN）
- **详情页**：概况 / 网络延迟 / 网络负载 / 内存使用 / 硬盘使用 五个 Tab，每个图表可独立切换 最近一小时 / 一天 / 一个月 / 一年
- **网络延迟**：一页搞定所有延迟监控。上方是「各目标平均延迟」总览曲线，下面是每个目标一张卡（最低 / 平均 / 最高三条线，超时留空）；目标支持 ICMP 与 TCP，名称和目标地址都能随时改
- **可编辑的默认线路**：首次启动自带 电信 / 联通 / 移动 / 国际 四个 ICMP 目标（就是普通的延迟目标），在后台「网络延迟」里直接改名、换 IP、加新目标或停用，不需要改配置文件
- **后台**：节点增删改、禁用、重置上报 token、一键复制安装命令；账号管理；修改密码；数据保留天数与上报间隔
- **节点旗帜**：按节点名（`HK`、`东京`、`Los Angeles`、`SJC`、`HKG`…）自动识别国家/地区并显示国旗，识别不出来时用系统时区兜底，也可以在后台手动指定
- **拖动排序**：后台节点表拖动行即可调整顺序，仪表盘节点卡片按同样顺序展示
- **公开面板 + 后台分离**：默认访客免登录即可看仪表盘和各类曲线（只读），右上角点「登录」才进后台；后台「系统设置」里可以关掉公开访问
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
docker compose up -d --build
# 打开 http://<服务器IP>:5001
docker compose exec nodelens cat /data/initial-admin.txt   # 首次启动生成的 admin 密码
docker compose logs nodelens | grep 已创建                  # 日志里也打印了一次
```

> 面板默认**访客可看**（只读），右上角点「登录」才进后台；不需要公开的话在「后台 → 系统设置」里关掉「允许访客免登录查看面板」。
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

> 反向代理：把 `/` 直接代理到 `http://127.0.0.1:5001` 即可，建议同时打开 `TRUST_PROXY=1` 并把数据目录挂到宿主机。

### 更新版本

```bash
cd nodelens
git pull
docker compose up -d --build
```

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

## 外观：壁纸与毛玻璃

后台 →「外观」：

| 设置 | 说明 |
| --- | --- |
| 壁纸图片链接 | 图片地址，支持 `https://…` 图床链接，也支持面板内的相对路径（如 `/wallpaper-demo.jpg`）。留空 = 默认浅灰背景 |
| 卡片毛玻璃效果 | 打开后仪表盘与详情页的卡片/图表/信息面板变成半透明 + 背景模糊 |
| 透明度 | 卡片底色透明度，10%（几乎透到壁纸）~100%（纯白不透明），默认 55% |

- 这两个值是全局的，存在数据库 `settings` 表里，**访客也能看到**（走公开接口 `GET /api/config`），所以不需要登录就能带壁纸浏览。
- 壁纸用的是 `background-attachment: fixed`，列表滚动时图片不跟着动；详情页顶部标题栏、Tab 条、右上角状态 chip 也会自动玻璃化，避免文字压在图上看不清。
- 面板自带一张示例壁纸 `/wallpaper-demo.jpg`（1920×1080，49 KB，可直接拿来试效果），想换成自己的图最省事的做法是传到图床再填链接；也可以把图片放进 `server/public/` 后用 `/文件名` 引用（Docker 部署时用 `docker cp` 拷进容器）。
- 图床记得开外链；如果图片被防盗链挡住，卡片会退回默认浅色底，文字依然可读。
- 想用代码改：`PATCH /api/admin/settings`，body 里带 `wallpaperUrl` / `glass` / `glassOpacity`。


## 工作原理

```
agent (sh)  --publish-->  POST /api/ingest   (Authorization: Bearer <node token>)
面板 (Node) --存储-->     SQLite: nodes / metrics / latency / probes / probe_latency / metrics_daily
浏览器      --读取-->     /api/nodes, /api/node/:id/series?range=1h|1d|1M|1Y
```

上报 JSON（agent 自动生成，也支持自写脚本）：

```json
{
  "agent": 2,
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

`agent` 字段标记上报协议版本：`2` 表示网速用 KB/s（当前 agent）。不带这个字段的旧 agent 上报的是 **kbit/s**，服务端会自动按旧协议换算，历史数据仍然一致，升级服务器不需要动旧 agent——但想要实时网速，还是要把 agent 也更新一遍。

`timezone` 可选，用于在节点名看不出地区时自动识别国旗（`/etc/timezone` 的内容，如 `Europe/Berlin`）。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/login` | `{username,password}`，成功下发 `HttpOnly` 会话 Cookie |
| POST | `/api/logout` | 注销 |
| GET | `/api/me` | 当前登录用户 |
| GET | `/api/config` | 公开配置：`publicAccess`、`wallpaperUrl`、`glass`、`glassOpacity`（访客可读） |
| POST | `/api/ingest` | agent 上报（Bearer node token，无需登录） |
| GET | `/api/nodes` | 节点列表与最新指标 |
| GET | `/api/node/:id` | 单节点详情 |
| GET | `/api/node/:id/series?range=` | 时间序列（`1h` `1d` `1M` `1Y`） |
| GET | `/api/node/:id/latency?range=` | 各线路延迟 |
| GET | `/api/node/:id/probes?range=` | 各延迟目标序列（登录态） |
| GET | `/api/agent/probes.txt` | agent 拉取延迟目标清单（Bearer node token，制表符分隔） |
| GET/POST | `/api/admin/probes` | 延迟目标列表 / 新建 |
| PATCH/DELETE | `/api/admin/probes/:id` | 启用停用 / 删除（含历史数据） |
| GET/POST | `/api/admin/nodes` | 节点列表 / 新建 |
| PATCH | `/api/admin/nodes/order` | 拖动排序，body `{ids:[3,1,2]}` |
| GET | `/api/admin/countries` | 国家代码与中文名（后台下拉框用） |
| PATCH/DELETE | `/api/admin/nodes/:id` | 改名 / 停用 / 指定国家（`{country:"hk"}`，空串恢复自动）/ 删除（含 token 重置、禁用） |
| GET/POST/DELETE | `/api/admin/users` | 账号管理 |
| POST | `/api/admin/password` | 修改自己的密码 |
| GET/PATCH | `/api/admin/settings` | 数据保留天数、上报间隔 |

登录失败限制为每 IP 每分钟 10 次。

## 目录结构

```
nodelens/
├── server/
│   ├── src/{server.js,db.js,auth.js,country.js}
│   └── public/{index.html,login.html,admin.html,style.css,app.js,admin.js,flags/,vendor/echarts.min.js,wallpaper-demo.jpg}
├── agent/{install.sh,agent.sh}
├── scripts/{seed-demo.js,reset-admin.js}
├── Dockerfile / docker-compose.yml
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
cd nodelens && git pull && docker compose up -d --build
```

数据在 `./data/`，重建容器不会丢。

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

- [ ] WebSocket / SSE 实时推送，替代轮询
- [ ] 通知：离线、CPU/内存/硬盘阈值（Telegram / 邮件 / Webhook）
- [ ] 节点分组与自定义排序、公开只读面板
- [ ] 保留策略：按小时聚合，长期数据归档

## License

MIT
