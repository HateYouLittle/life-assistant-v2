# Life Assistant v2

个人生活助理 MCP 服务（[v1](https://github.com/HateYouLittle/life-assistant) 的全面重构版），面向 Hermes Agent。

单守护进程架构：一个常驻进程承载 **MCP over Streamable HTTP**、**定时调度**、**outbox 主动推送** 与**状态页**；SQLite（Node ≥22 内置 `node:sqlite`）单写者，无跨进程并发防护。停机时先拒绝新请求、等在途 HTTP/MCP（8s 上界；MCP 按处理 Promise 追踪、SSE 长连接不计数）与 job 收敛后才关库，避免写工具在 `db.close()` 之后继续写。

| 能力 | 说明 |
|---|---|
| 天气 | QWeather 实时 / 7 日预报 / 官方预警；出行模式（行程期间自动切到目的地） |
| 空气质量 | QWeather 国标 AQI（cn-mee）、PM2.5/PM10 |
| 每日简报 | 每日 07:00（可配）确定性组装，无 LLM；含今日日程与下个假期倒计时；21:00 晚报（可配）给明日天气与明日日程。循环待办过了当天未完成即作废（不计逾期），当天 20:00 未完成会再追提醒一次 |
| 日程 | 待办/生日/纪念日，公历+农历（闰月策略、腊月三十顺延）、按法定工作日/节假日重复；`snooze`/`skip` 处置单次（`skip` 对一次性待办即收尾，见下），`complete` 对循环默认只完成当前一次（`all: true` 才结束系列）；一次性待办过了当天仍未处理会自动作废（`cancelled`，可改日期复活），不留「active 但永不提醒」的死行 |
| 节假日 | 大陆法定节假日/调休日历，每日 02:00 自动抓取校验（数据源 `NateScarlet/holiday-cn` 的 jsDelivr / GitHub raw；无外网时 `workday/holiday` 过滤的日程会暂停并在状态页 `holidays.failed` 显示原因；次年数据未发布记 `pending` 而不是失败） |
| 记账 | 家庭/个人多账本、只记支出（可编辑已记支出）、CSV 导出（已做公式注入防护）、分类字典/别名（「吃饭」自动归到「餐饮」）；默认账本/常用分类降低摩擦。记账本身不推送，晚报末尾附一句「今天记了 N 笔，共 ¥X」；周报/月报只在聊天里问时由 `expense summary` 给 |
| 周期账 | `bill` 模板（名称/金额/分类/账本/周期）到期推「该交话费了 ¥50（通讯）」——复用 schedule 的物化与提醒链路，到期日按日号锚定（31 日模板在小月取当月最后一天）；回「交了」走 `bill pay`（或 `schedule complete` 自动挂钩）一步完成提醒并入账，同一期幂等只入一笔；`pause` / `resume` 停用与恢复 |
| 通知 | SQLite outbox + 可扩展投递通道（webhook / log，细节见已知取舍 #17）、静默时段、`notify.pull` 兜底 |
| 备份 | daemon 内置每日 03:00 `VACUUM INTO` 备份（保留 14 份，时间与份数可配），产物自校验；schema 升级前自动留快照；`npm run db:restore` 校验并留底后一键恢复 |
| 任务可靠性 | 每个定时任务写 `job_runs`（running→ok/failed/skipped）；停机期间错过的定时任务在启动时按白名单补发；状态页「定时任务」卡片与 `doctor --live` 可见 |
| 部署安全 | 单实例锁（原子创建/接管）、umask 077（daemon 与 `db:backup` / `db:restore` / `db:cleanup:preview` / `db:fingerprint` 等 CLI 同口径；doctor 只收紧 umask；库/备份 0600）、Host/Origin 守卫（DNS rebinding 防护）、`REQUIRE_AUTH` 强制鉴权、`WEB_ALLOWED_HOSTS` 放行名单 |
| 运维端点 | `GET /metrics`（Prometheus 文本，master token）与 `GET /readyz`（外部监控，无需凭据） |

相对 v1 的主要变化：**单守护进程**（去掉 stdio 查询进程与 scheduler 的双进程并发防护）；**46 个工具收敛为 8 个**（域内 action 参数化）；**舍弃**油价、共享账本角色、生活指数、自动化 DSL、Open-Meteo 多源回退、React 仪表盘；通知改为**手机一屏可读的 1–4 行纯文本**（2026-11-04 裁剪，去掉表格与长报告）。

阶段进度与后续路线图见 [ROADMAP.md](ROADMAP.md)（当前：v2.0.0 / schema v6，阶段一「可靠性 + 安全基线 + 每日闭环」与阶段二「个人化入口 + 通知治理 + 可观测性」已完成）。
手机/公网访问（局域网 + NAS Lucky 反代）的设计与施工清单见 [docs/remote-access.md](docs/remote-access.md)（**当前未采用**：2026-11-20 起主实例只绑回环、没有公网入口；该文保留作备选方案）。

## 安装

要求 Node.js ≥ 22.16（`node:sqlite` 的 `isOpen` / `isTransaction` 需要该版本）。

```bash
npm install
cp .env.example .env   # 编辑配置；chmod 600 .env
npm run typecheck && npm test
npm run build
```

`npm start` / `npm run dev` / `npm run db:backup` / `npm run db:cleanup:preview` /
`npm run db:restore` / `npm run db:fingerprint` / `npm run doctor` 会用 Node 的 `--env-file-if-exists=.env` 自动读取同目录 `.env`
（已存在的环境变量优先，systemd 的 `EnvironmentFile` 不受影响）。手工执行其他命令时可
`set -a; source .env; set +a`。

### 配置（.env）

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATA_DIR` | ✅ | 绝对路径；SQLite 与备份所在地 |
| `HERMES_PROFILE` | stdio 壳 | stdio 壳 / CLI 使用的 Profile 名（纯 HTTP 直连的 daemon 按请求头 `X-Hermes-Profile` 或 Profile token 识别身份）；若已设置该变量，daemon 的 `loadConfig` 仍会校验其格式，值不合法会拒绝启动 |
| `QWEATHER_API_HOST` | 天气需要 | QWeather 控制台获取的自定义 API Host |
| `QWEATHER_KEY` | | API KEY 凭据；**回退方案**（官方自 2027-02-01 起逐步限制其每日请求量） |
| `QWEATHER_JWT_KEY_ID` / `QWEATHER_JWT_PROJECT_ID` / `QWEATHER_JWT_DEVELOPER_ID` / `QWEATHER_JWT_PRIVATE_KEY_PATH` | | **推荐**：Ed25519 JWT 认证。前三个是控制台的凭据 ID / 项目 ID / 开发者 ID，第四个是仓库外的私钥 PEM **绝对路径**（如 `/home/you/.secrets/qweather-ed25519.pem`，权限 600；`~` 不会被展开）。四项**要么全配、要么全不配**：只写一半会启动报错，不会静默退回 API KEY。注意启动阶段只校验"四项是否齐全"——私钥文件不存在/不可读/非 Ed25519 PKCS8 时报错发生在**第一次天气请求**，不在启动时。两者都配时优先 JWT |
| `QWEATHER_JWT_TTL_SECONDS` | | JWT 有效期，默认 `43200`（12 小时），上限 `86400` |
| `DEFAULT_CITY` | | Profile 未设位置时的兜底城市，默认 `北京` |
| `HOST` / `PORT` | | 默认 `127.0.0.1:3080`；**非回环地址必须配 `WEB_API_TOKEN`**，否则拒绝启动。`HOST` 只写主机（可含 scheme，如 `http://127.0.0.1`；IPv6 回环可写 `[::1]` 或 `::1`），端口一律用 `PORT` 指定，误写成 `127.0.0.1:3080` 会报错 |
| `WEB_API_TOKEN` | | 非回环地址必填且**至少 32 字符**（回环地址下短 token 只告警不拦截）；保护 `/api/*`（Bearer 或 `?token=`）与 `/mcp`（仅 Bearer） |
| `MCP_DAEMON_TOKEN` | | stdio 壳访问 daemon 用的 token；缺省复用 `WEB_API_TOKEN` |
| `REQUIRE_AUTH` | | 设为 `1` 时即使只绑回环也强制要求 `WEB_API_TOKEN`，缺失则拒绝启动（默认关闭，保留本地零配置） |
| `WEB_ALLOWED_HOSTS` | | 额外放行的 Host 名单（逗号分隔；带端口则精确匹配，裸主机不限端口）。绑定 `0.0.0.0` 或经反代/DNS 名访问时必须配置，否则请求被 403 |
| `PROFILE_TOKENS_JSON` | | 每人一个 token：`'{"default":"…","bestie":"…"}'`（各自 ≥32 字符，不能与 master 相同）。Profile token 绑定身份：MCP 与看板 `/api/*` 都按 token 反查 Profile（个人视图，按身份过滤）；`/metrics`、doctor 等运维接口仍只认 `WEB_API_TOKEN` |
| `RATE_LIMIT_PER_MINUTE` | | 每来源 IP 每分钟请求上限（所有请求都计一层），默认 `120`；鉴权通过且带 Bearer 时再按 token 指纹加一层（同一人跨 IP 共用身份桶）。`0` 关闭（仅本地调试）。超限 429 + `Retry-After`；`/healthz`、`/readyz` 豁免，`/metrics` 受限流 |
| `TRUST_PROXY` | | `1` 时采信 `X-Forwarded-For`（Lucky/nginx 反代后限流与日志用真实客户端 IP）；默认 `0` |
| `PROFILE_ROUTE_SECRETS_JSON` | 主动推送需要 | `'{"default":"<openssl rand -hex 32>"}'`（整段用单引号包裹；每个 secret **至少 32 字符**）。`webhook` 通道必填（`log` 通道不需要） |
| `DAILY_BRIEF_CRON` | | 每日简报时间，默认 `'0 7 * * *'`（含空格需单引号，Asia/Shanghai） |
| `EVENING_BRIEF_CRON` | | 晚报时间，默认 `'0 21 * * *'`；内容为明日天气 / 明日日程 / 明天补班或放假 / 今日记账一句话（不再列逾期未完成） |
| `LOG_DIR` | | daemon 日志目录（launchd 重定向目标），默认 `~/Library/Logs/life-assistant`；维护 job 每日 04:55 copytruncate 轮转 |
| `LOG_MAX_MB` | | 单个日志超过该大小才轮转，默认 `20`（1..1024） |
| `LOG_KEEP` | | 轮转产物保留份数，默认 `7`（1..100） |
| `ALERT_WATCH_CRON` | | 气象预警巡检时间，默认 `'*/20 * * * *'` |
| `ALERT_MIN_LEVEL` | | 低于此级别的预警不主动推送，`blue|yellow|orange|red`，默认 `blue`（=全部级别都推） |
| `WORKDAY_WATCH_CRON` | | 调休/补班提醒巡检时间，默认 `'0 7 * * *'` |
| `WORKDAY_REMIND_DAYS_BEFORE` | | 假期首日前几天推放假安排，默认 `3`（上限 30）；`0` 表示关闭「假期临近」提醒（首日当天也不推） |
| `BACKUP_CRON` | | daemon 内置每日备份时间，默认 `'0 3 * * *'`（含空格需单引号，Asia/Shanghai）；非法 cron 拒绝启动 |
| `BACKUP_KEEP` | | 备份保留份数，默认 `14`（1..365）；超出部分按文件名时间戳清理最旧的 |
| `JOB_TIMEOUT_MINUTES` | | 单个定时任务执行超时，默认 `15`（整数、上限 1440；`0` 或负数 = 关闭看门狗）。超时后该次记 `failed`（`执行超时 N 分钟`）、释放互斥；挂死的 handler 进入后台僵尸，**收敛前同名任务跳过**（防 tick 堆积），停机时最多再等 2s |
| `MCP_DAEMON_URL` | | stdio 壳连接的 daemon 地址；缺省跟随 `HOST`（绑 `0.0.0.0`/回环时用 `127.0.0.1`，绑局域网 IP 时用该 IP），否则绑非回环地址会连不上 |
| `LOG_LEVEL` | | `debug`/`info`/`warn`/`error`，默认 `info` |

> 安全默认：daemon 只应绑定回环地址。要跨机访问，请用 SSH 隧道或反代，并把
> `WEB_API_TOKEN` 同时配给调用方（MCP 直连用 `Authorization: Bearer`，stdio 壳用 `MCP_DAEMON_TOKEN`）。

## 启动

```bash
npm start            # node --env-file-if-exists=.env dist/daemon.js
```

daemon 就绪后：

- MCP 端点：`http://127.0.0.1:3080/mcp`（Streamable HTTP）
- 状态页：`http://127.0.0.1:3080/`（`/api/status` 同源）
- 存活探针：`http://127.0.0.1:3080/healthz`（**不鉴权**，只回 `{ok, version, uptime_s}`，库打不开时 503）——给 systemd / uptime 监控用，别用需要 token 的 `/api/status`
- 就绪探针：`http://127.0.0.1:3080/readyz`（**不鉴权且豁免限流**，做 DB 可写、WAL 阈值与 outbox 卡住判定，结论缓存 1s，异常 503 + `reasons`）
- 运维指标：`http://127.0.0.1:3080/metrics`（Prometheus 文本，**仅认 master `WEB_API_TOKEN`**，参与限流）
- 只读 API（同样受 `WEB_API_TOKEN` 保护；`/api/*` 一律 `Cache-Control: no-store`）：

  | 端点 | 参数 | 内容 |
  |---|---|---|
  | `/api/status` | — | 概览（首屏数据源） |
  | `/api/expenses` | `month`（YYYY-MM）、`limit`、`offset` | 分类/按天/逐笔支出（`offset` 翻页，返回 `has_more`/`next_offset`） |
  | `/api/expenses.csv` | `month`（YYYY-MM） | 家庭账本支出 CSV（UTF-8 BOM、附件下载；与看板口径一致，不含个人账本） |
  | `/api/schedules` | `limit` | 跨 Profile 的活跃日程与下次触发 |
  | `/api/jobs` | — | 定时任务全量明细（最近运行/最近成功/24h 失败，`doctor --live` 共用） |
  | `/api/deliveries` | `limit`、`offset` | 投递计数、近 7 天分布与记录（分页同上） |
  | `/api/holidays` | `year` | 假期/调休安排与接下来的假期 |
  | `/api/budget` | `month`（YYYY-MM） | 家庭账本预算对照与可执行建议（未设预算的账本只给提示） |

- `X-Hermes-Profile` 头决定 Profile；缺省为 `default`（配置了 `PROFILE_TOKENS_JSON` 时 Profile token 以 token 绑定为准，该头只在 master/未配置 token 时生效）
- MCP 会话：空闲 2 小时回收、最多 200 个；daemon 重启后旧 `mcp-session-id` 一律返回 404，
  调用方需重新 `initialize`（stdio 壳会自动重连重试，HTTP 直连的客户端要自行处理）
- 状态页带 CSP（`script-src 'nonce-…'`），页面脚本每次请求一个新 nonce
- 配了 `WEB_API_TOKEN` 时两者都需凭据：`/api/*` 接受 Bearer 或 `?token=`，
  `/mcp` 只接受 `Authorization: Bearer`（避免凭据出现在 URL/日志里）。
  看板只需用 `http://127.0.0.1:3080/?token=<WEB_API_TOKEN>` 打开一次：页面会把
  凭据记进浏览器 `localStorage` 并立刻从地址栏抹掉，之后直接访问 `/` 即可
- 状态页的 `holidays.failed` 会列出抓取失败的年份与原因（数据未就绪会让
  `workday/holiday` 过滤的日程暂停，这里能直接看出是抓取失败还是尚未发布）

### 注册到 Hermes

**方式 A（推荐）：stdio 兼容壳**——daemon 常驻，Hermes 按标准 stdio 方式拉起轻量转发壳：

```bash
hermes mcp add life-assistant --command node \
  --env DATA_DIR=/abs/path/data HERMES_PROFILE=default MCP_DAEMON_URL=http://127.0.0.1:3080 \
  --args /abs/path/dist/stdio.js
```

每个 Profile 注册一次（各自的 `HERMES_PROFILE`），共用同一 daemon 与 `DATA_DIR`。
若 daemon 设了 `WEB_API_TOKEN`，这里再补一个 `MCP_DAEMON_TOKEN=<同值>`（或缺省复用 `WEB_API_TOKEN`）；也可以让壳直接读同一份 `.env`：在 `--args` 前加 `--env-file-if-exists=/abs/path/.env`（Node 22.9+），token 只维护一处。

**方式 B：HTTP 直连**（若 Hermes 支持远程 MCP）：直接填 `http://127.0.0.1:3080/mcp`，headers 里加 `X-Hermes-Profile`；配了 token 时再加 `Authorization: Bearer <WEB_API_TOKEN>`。

Skill 安装：`skill/SKILL.md` 是**通用的权威源**，不要手工把它复制成安装副本。仓库外可以放一份
本机专属的 overlay（`~/.hermes/skill-overlays/<profile>.md`：推送目标 ID、真实域名、个人记账约定等，
不进公开仓库），然后用 `npm run skill:sync` 把 `base + overlay` 拼成安装副本；`npm run skill:check`
做漂移检测（有差异退出码 1）。没有安装副本/overlay 的环境（如 CI）会安静跳过。

### 主动推送（微信/企业微信等）

1. Hermes 侧启用 Webhook platform（`gateway setup`），各 Profile 端口不同；
2. 生成 secret：`openssl rand -hex 32`，写入 `.env` 的 `PROFILE_ROUTE_SECRETS_JSON`；
3. 在对话中或直接调用：`notify {action: "route", url: "http://127.0.0.1:<gateway端口>/...", platform: "wechat"}`；
   `channel` 缺省为 `webhook`（HMAC V2 回环投递）；本地联调可传 `channel: "log"`，此时不需要 URL 与 secret，通知只写进程日志并标记为已投递；
4. 用一条临时日程做端到端验证。

注意：路由是「从此刻起生效」，不会把配置之前已产生的通知补推一遍（那些仍可由
`notify.pull` 取到）；配置后新产生的通知才会走已配置的通道。

`webhook` 通道的投递协议与 v1 完全兼容：`POST`（deliver-only）、`X-Webhook-Signature-V2 = hex(HMAC-SHA256(secret, "timestamp.body"))`、`X-Webhook-Timestamp`、`X-Request-ID`、10s 超时、有界重试（确认失败 ≤5 次退避 60s→1h；传输不确定 ≤3 次），at-least-once、55 分钟幂等窗口。

### systemd

```ini
[Unit]
Description=Life Assistant v2 daemon
After=network-online.target

[Service]
Type=simple
User=life-assistant
Group=life-assistant
Restart=always
RestartSec=10
EnvironmentFile=/abs/path/life-assistant/.env
WorkingDirectory=/abs/path/life-assistant
ExecStart=/usr/bin/node --env-file-if-exists=.env /abs/path/life-assistant/dist/daemon.js
# 可选加固（数据目录需可写）
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now life-assistant
```

### 备份

daemon 内置每日备份 job（`BACKUP_CRON`，默认 `'0 3 * * *'` Asia/Shanghai）：用 `VACUUM INTO`
生成 `$DATA_DIR/backups/life-assistant-<时间戳>.db`，只保留最近 `BACKUP_KEEP`（默认 14）份。
备份是只读快照，daemon 运行中执行是安全的，不需要停服。

每份备份成功后还会写一个旁车文件 `<时间戳>.db.verified`（JSON：schema 版本 / 校验时间 / 字节数 /
文件 mtime / 首尾各 4KB 的 sha256，先写临时名再 rename，原子发布）。它记录「这份备份生成时已通过
`quick_check` + schema 校验」，让状态页与 `/metrics`（`life_assistant_backup_latest_verified`：
2=旁车可信、1=存在但不可信、0=无旁车）**零开库**知道最新备份是否可信；旁车缺失、JSON 非法、
`sizeBytes`/`mtimeMs`/指纹任何一项对不上都按不可信处理（等长覆盖、旧备份拷回、截断都能失效）。
`doctor --live` 不看旁车、仍现场开库校验，因此「旁车说好、库其实坏了」照样会被发现。
清理旧备份时连带删除对应旁车，孤儿旁车与残留的旁车临时文件也会在 prune 时清掉。

同名备份撞车（内置备份与手动 `db:backup` 恰好同一秒）不再让当次备份直接失败：规范名只精确到秒，
冲突时自动顺延 1s 换名重试（最多 5 次），且**绝不覆盖**已有备份（发布用 `link` 的原子不覆盖语义）。

- 想立刻备份：`npm run db:backup`（与内置 job 共用同一实现，CLI 会打印产物路径，同样执行保留清理）。
- **daemon 停机期间不会产生备份**：如果机器会长期停机、或希望备份与运行解耦，可以继续用外部
  timer 每天跑一次 `db:backup`（与内置 job 共用保留策略），两者并存不会互相破坏：

```ini
# /etc/systemd/system/life-assistant-backup.service
[Unit]
Description=Life Assistant v2 backup

[Service]
Type=oneshot
User=life-assistant
EnvironmentFile=/abs/path/life-assistant/.env
WorkingDirectory=/abs/path/life-assistant
ExecStart=/usr/bin/node /abs/path/life-assistant/dist/backup.js
```

```ini
# /etc/systemd/system/life-assistant-backup.timer
[Unit]
Description=Daily Life Assistant v2 backup

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload && systemctl enable --now life-assistant-backup.timer
```

备份落在 `$DATA_DIR/backups`，与数据库同盘：重要数据建议再同步到别的机器/盘（如 `rsync` 到 NAS）。

### 恢复备份

优先用内置 CLI：它会先校验备份、把当前库留底，并拒绝在 daemon 运行时操作。

```bash
systemctl stop life-assistant          # launchd 下用 launchctl stop/bootout
npm run db:restore -- --latest         # 默认取最近一份规范备份；--file 指定，--dry-run 只预演，--data-dir <path> 覆盖 DATA_DIR
systemctl start life-assistant
```

恢复会做四件事：校验（`quick_check` + `integrity_check` + `foreign_key_check` + 可读 `meta.schema_version` 且不高于当前程序，坏备份/高版本备份一律拒绝，绝不覆盖现库）→ 检测 `daemon.lock`（pid 仍存活则拒绝；锁文件存在但内容损坏/不可读则无法确认 daemon 已停，同样拒绝，需确认停服后手工删除锁文件；dead-pid 残留放行）→ 把当前库复制为 `$DATA_DIR/backups/life-assistant-pre-restore-<时间戳>.db` → 覆盖并清掉 `-wal`/`-shm`、重新校验、权限收紧到 0600。因此不需要手工 `cp`/`rm`。

CLI 不可用时的兜底步骤：

```bash
systemctl stop life-assistant
cp $DATA_DIR/life-assistant.db $DATA_DIR/life-assistant.db.broken   # 留一份现场
rm -f $DATA_DIR/life-assistant.db-wal $DATA_DIR/life-assistant.db-shm
cp $DATA_DIR/backups/life-assistant-<时间戳>.db $DATA_DIR/life-assistant.db
systemctl start life-assistant
```

备份文件是 `VACUUM INTO` 产物，可直接用 `sqlite3 <备份> "PRAGMA integrity_check;"`
自检，也可以只从里面捞单条数据（`ATTACH` 后 `INSERT ... SELECT`）而不整库回滚。`doctor --live`
会把最近备份的年龄（>36h warn、>7 天 fail）与非规范文件（`*-pre-v3-*.db`、`*-pre-restore-*.db`
等）一并列出。

### 故障排查

| 症状 | 原因与处置 |
|---|---|
| 启动即退出，日志 `DATA_DIR 未设置/必须是绝对路径` | `.env` 没被读到（换过工作目录？）或写成了相对路径 |
| 启动即退出，`schema 版本 N 高于程序支持的 M` | 用旧程序打开了新库：升级到对应版本的程序，不要改 `meta.schema_version` |
| 状态页一直「未授权」 | 用 `http://127.0.0.1:3080/?token=<WEB_API_TOKEN>` 打开一次（页面会把凭据记进 localStorage 并抹掉地址栏） |
| 状态页 `date-line` 变红报错 | 与上面同源：浏览器里存的凭据失效（换过 token），重新用 `?token=` 引导一次 |
| stdio 壳报 `daemon 不可达` | daemon 没起或 `MCP_DAEMON_URL` 指错；壳只连 daemon、不自己开库。`HOST` 绑了局域网 IP 时，壳的默认地址会跟着变成该 IP（`MCP_DAEMON_URL` 显式写死回环反而会连不上） |
| MCP 直连报 `Session not found` | daemon 重启过：重新 `initialize`（stdio 壳会自动做） |
| 收不到主动推送 | 依次查：`notify {action:"quiet_hours"}`（静默时段）→ `notify {action:"route"}`（路由与 `secretConfigured`）→ `notify {action:"history", unread:true}`（哪条没发、投递错误是什么）→ `notify {action:"retry", notification_id}` 重试 |
| 日志太大 / 时间对不上 | 日志目录由 `LOG_DIR` 指定（默认 `~/Library/Logs/life-assistant`），job `maintenance.log_rotate` 每日 04:55 按 `LOG_MAX_MB`/`LOG_KEEP` 轮转；时间戳是本地 `+08:00`（不是 UTC `Z`） |
| 天气工具报 `UNAUTHORIZED` / `NO CREDIT` | JWT 私钥或 API KEY 问题：换 JWT 前请确认私钥是 Ed25519 PKCS8、路径为绝对路径（首次请求才校验） |
| `holidays.failed` 列出年份 | 抓取失败（无外网/CDN 不可达/数据校验不通过），原因就在该行；期间 `workday/holiday` 过滤的日程会暂停而不是猜 |
| 通知没收到 | 先 `notify.pull`（只返回未读：静默时段/投递失败/无路由的通知可拉到；已成功投递的通知会被标记已读，pull 不再返回） |
| 没有生成新备份 | daemon 没在运行（内置 job 不会执行）/ 未到 `BACKUP_CRON` / `DATA_DIR` 不可写；日志搜「每日备份」。手工补一份：`npm run db:backup` |
| 启动报「另一个 daemon 已在运行」 | 同机已有实例，或残留 `daemon.lock` 里的 pid 仍存活。`ps -p <pid>` 确认；进程已死会被自动接管，不需要手工删锁 |
| 访问返回 403 `Host 不被允许` / `Origin 不被允许` | 用域名或局域网 IP 访问却没写进 `WEB_ALLOWED_HOSTS`（DNS rebinding / 跨站防护）。把实际 Host 加进去后重启；浏览器跨站请求会被「Origin 不被允许」拦下，属预期 |
| `doctor --live` 报任务停更 / 备份过期 | 看状态页「定时任务」卡片或 `GET /api/jobs`：任务停更说明 cron 没在跑（daemon 未运行/系统时间异常）；备份 >36h 是 warn、>7 天是 fail |
| 日志 `节假日刷新失败: 2027: 数据尚未发布` | 次年安排通常 11 月后才公布：该年份现在是 `pending`（不是失败），状态页只列 `failed`；数据发布后自动升级为 ready |
| `db:restore` 报「daemon 仍在运行」/「锁文件…无法确认」 | 先停 daemon；锁内 pid 仍存活，或锁文件内容损坏/不可读（无法确认已停）都拒绝恢复：确认停服后手工删除 `$DATA_DIR/daemon.lock` 再重试；pid 已死的残留锁会自动放行 |
| Profile token 打开看板 | 预期行为：Profile token 现在是「个人视图」——只看到家庭账本 + 自己的个人账本支出、自己的日程、自己的通知；master 才是家庭看板。若仍 403/401，检查 token 是否写错或已轮换 |
| `/readyz` 返回 503 | `reasons` 是原因标识：`db_not_writable`（库打不开/只读）、`wal_too_large`（>512MB）、`outbox_stalled`（最老**到期** queued >30 分钟；静默时段的行会被推到窗口结束，不会误报）；结合 `/metrics` 与日志定位 |

## 开发

```bash
npm run dev            # tsx 直接跑 daemon
npm test               # node --test（全部用例）
npm run lint           # Biome lint（error 级诊断才让命令失败；warn 不会）
npm run lint:fix       # Biome 自动修复 lint 问题
npm run format         # Biome 自动格式化源码/测试/脚本
npm run format:check   # Biome 格式检查（CI 也跑）
npm run doctor         # 自检：配置/目录/库完整性/鉴权/JWT 私钥/备份（--network 另有连通性检查；--live 连运行中的 daemon：/healthz、任务新鲜度 /api/jobs、备份新鲜度）
npm run db:backup      # VACUUM INTO 备份，按 BACKUP_KEEP 保留（默认 14 份），产物自校验（支持 --data-dir <path>）
npm run db:restore     # 从备份恢复（--latest 缺省 / --file 指定 / --dry-run 预演 / --data-dir <path>；daemon 运行中拒绝）
npm run db:fingerprint # 打印 schema 结构指纹（computed/stored/match）；漂移时提示已自动修复
npm run db:cleanup:preview   # 零业务删除预演：occurrence 与保留策略会删掉哪些行（数字与 job 同一份判定；打开旧库时可能做附加式 schema 升级）
```

> `db:backup` / `db:restore` / `db:fingerprint` / `db:cleanup:preview` / `doctor` 跑的是 `dist/` 里的构建产物，先
> `npm run build`（或改用对应的 `dev:*` 变体直接跑源码）。

结构：`src/core`（database/fingerprint/registry/action-tool/jobs/job-runner/inflight/lock/security/auth/http/logger/logrotate/metrics/ratelimit/settings/notify/notify-prefs/channels/render/qweather/qweather-jwt/holiday/recurrence/retention/backup）、`src/modules`（weather/holiday/schedule/bookkeeping/bills/notify/maintenance，经 `modules/index.ts` 注册，核心不反向依赖）、`src/server`（status/page/page-script/details/budget/ops 与浏览器脚本 `src/server/assets/`，状态页、只读 API 与运维端点）、`src/daemon.ts`、`src/stdio.ts`、`src/config.ts`、`src/time.ts`、`src/backup.ts`、`src/restore.ts`、`src/doctor.ts`、`src/fingerprint.ts`、`src/cleanup-preview.ts`。

## 设计要点

- **单写者**：所有 SQLite 写入收敛到 daemon，WAL + 严格 schema（STRICT 表、CHECK、外键）。schema 版本记在 `meta.schema_version`，启动时逐级自动升级（只做附加式加列/加表，升级失败即拒绝启动）；库版本高于程序时同样拒绝启动。注意 `schedules.escalation_json` 是有意只走幂等补列、不提升版本的（重建 `schedules` 会牵动 `occurrences` 外键与 `kind` 的 CHECK），因此 `schema_version` 表示「升级阶梯走到了哪一级」，而非表结构的完整指纹。迁移整体包在单个事务里（失败整笔回滚，不会留下「版本号前滚了、列还没补」的半升级库）；前滚前若传了备份目录，会先 `VACUUM INTO` 一份 `life-assistant-pre-v<旧版本>-<时间戳>.db` 快照，备份失败则拒绝启动；活动账本名唯一索引建不出来同样拒绝启动（宁可停，也不让同名账本串范围）。schema v4 新增 `job_runs` 与 `expenses/schedules.client_token`（写路径幂等键）；v5 新增 `audit_log`（历史写接口审计表，写入方与读取接口均已移除、表和存量行保留）与 `meta.schema_fingerprint`（结构指纹对账，漂移会 warn，`npm run db:fingerprint` 可查）；v6 新增 `recurring_bills`（周期账模板，到期提醒复用一条 `schedules` 循环待办，删日程时 `schedule_id` 置 NULL、模板保留）。
- **模块契约**：模块注册 `tools / jobs / tick / onStart` 四个扩展点；调度保证 tick 不重叠；核心不 import 模块内部。非 MCP 调用方一律经 `registry.invokeTool(name, args, ctx)` 调工具 —— 按名取 def、用模块自己的 zod raw shape 校验参数（参数校验强度只增不减），不再直接 import 模块 handler（P2-24，`tests/registry.test.ts` 的静态扫描已覆盖 core 与 server 两层，例外逐条白名单）。7 个 action 参数化工具（`air_quality` 仅收 `city`；其中 `weather`/`holiday` 保留 `view` 兼容别名）统一以 `action` 为规范名，`air_quality` 与 `weather {action:"air"}` 共用同一实现；与当前 action 无关的字段会**显式拒绝**（`未知字段: X（action=Y 不接受）`）而不是静默忽略（P2-20 / P2-21）。
- **recurrence 引擎**：自研纯函数替代 rrule，只覆盖 daily/weekly/monthly/yearly × 农历 + 工作日过滤；漏触发只补最近一次。
- **outbox**：通知 + 投递记录同事务写入；发布即触发投递；静默时段只拦主动推送；带 `expiresAt` 的通知（气象预警）到点仍未投出即作废，不会在静默时段结束后补投一条已经失效的告警（通知本身保留，`notify.pull` 仍可取到）。投递通道由 `src/core/channels.ts` 抽象：`webhook` 逐字保留原 HMAC V2 协议与重试语义，`log` 只写进程日志（本地联调用）；路由的 `channel` 字段缺省为 `webhook`，旧 `push_route` 数据不需要迁移。重启恢复（P2-10）：`sending` 行若落在「请求已发出、终态未落库」窗口，只有 `webhook`（对端按 `X-Request-ID` 去重）会复位重发，其余（`log`、已移除的旧通道、路由缺失）一律判 `fallback` 终态并保留 `request_started_at`（`requeueRoute` 不会自动捞回），需要人工 `notify.retry` 重发 —— 宁可少发一条，也不重复打扰。`notify {action:"cancel"}` 的回执按真实投递状态分档（已取消 n 条 / 没有投递记录 / 已发出 / 仍有 m 条在途拦不住），不再一律回「已取消…待投递」（P2-26）。
- **身份与可见性**：`WEB_API_TOKEN` 是 master（家庭看板、运维、doctor、Hermes stdio 壳）；`PROFILE_TOKENS_JSON` 给每人一个 token，MCP 与看板 `/api/*` 都按 token 反查 Profile（不再信任 `X-Hermes-Profile`），会话与 token 所属 Profile 不一致直接 403。看板可见性矩阵：支出（master=家庭账本；profile=家庭+本人个人）、日程/通知/投递/Profile 列表（master=全部；profile=仅自己）、预算与 CSV（始终家庭账本）、jobs/holidays（共享）；`/api/status` 返回 `identity` 字段供页面渲染「家庭看板 / 个人视图」。除 `/healthz`、`/readyz` 外的请求做两层固定窗口限流（所有请求按来源 IP 计一层，鉴权通过且带 Bearer 时再按 token 指纹加一层；无效/缺失凭据只计 IP 桶，轮换伪 token 不能绕过；429 + `Retry-After`），鉴权失败写 warn 日志并计入 `/metrics`。
- **运维端点**：`GET /metrics`（Prometheus 文本：鉴权/限流计数器、投递六状态、outbox 最老**到期**待投秒数（按 `next_attempt_at`，静默/退避中的行不算卡住）、每个 job 最近成功时间、备份年龄与 `life_assistant_backup_latest_verified`（读旁车、零开库，2/1/0 三态）、超时僵尸数 `life_assistant_job_zombies`、重试 >=3 次仍失败的投递数 `life_assistant_outbox_failed_retrying`、DB/WAL 大小、今日 QWeather 用量）仅 master token；`GET /readyz` 无需凭据，做 DB 可写探针、WAL 阈值与 outbox 卡住判定，异常 503 + `reasons`；结论缓存 1s（无鉴权且豁免限流，避免高频轮询每次都在单进程上跑 `BEGIN IMMEDIATE`，P2-15）——它是**秒级近似探针**，恢复也会延迟最多 1s，不是实时看门狗。两者与 `/healthz` 一样对外可用，但只有 `/readyz`/`/healthz` 豁免限流。
- **时区**：全部调度固定 Asia/Shanghai，无 DST。
- **任务运行记录与启动补发**：每次 job 执行写一行 `job_runs`（cron/startup/catchup/manual，running→ok/failed/skipped；进程崩溃遗留的 running 行在下次启动收敛为 failed），状态页「定时任务」卡片、`GET /api/jobs` 与 `doctor --live` 共用这份事实。启动补发只针对 `CATCHUP_POLICY` 白名单内的任务（早报、晚报、日志轮转、预警巡检、调休提醒、节假日刷新、备份、WAL checkpoint、occurrence 清理、保留策略）：用自写的 cron 反向求值算出「上一次应触发时刻」，超窗口不补、已有成功记录不补，执行前再确认一次以避开与 cron 的竞态；单个失败只记日志；汇总日志区分「尝试/成功/跳过/失败」四态（`runExclusive` 会吞异常，不能把尝试数当成功数；`skipped` 表示同名 job 未执行，P2-16）。补发把「原定触发时刻」传给 handler，早报/晚报/调休提醒按该时刻取业务日期与去重键（跨午夜补发不会用错日期、也不会占错 dedupe 键吞掉当晚正常推送）。`job_runs` 由保留策略顺带清理 30 天前的行。同步长任务阻塞事件循环跨过整分钟时，`CATCHUP_POLICY` 白名单内的 job 会回放这次错过的触发（node-cron `recoverMissedExecutions`，只对白名单开）—— 补跑按「原定时刻」执行、写 `job_runs`（trigger=`catchup`）并打 info 日志；同一触发时刻由**分钟级槽位守卫**保证只执行一次（node-cron 开启回放后即使无阻塞也会重复触发同一分钟，实测确认，P2-14）。cron 环境变量必须是**恰好 5 段**（分 时 日 月 周），不支持秒级 6 段（node-cron 能跑，但补发的反向求值只按 5 段实现，6 段会导致停机后静默不补发，启动时直接拒绝）；cron 反向求值支持 `*`、单值、逗号列表、`a-b` 范围与 `a-b/n` 步长（步长按 node-cron 的「展开范围后取模」语义，分钟/小时/星期统一按此口径）；星期字段的 `7` 只允许出现在单值/单值列表里（含 `7` 的范围/步长不做反向求值）；日/月字段不是 `*`、或出现「列表与步长混用」等无法确定语义的写法时不做反向求值（宁可漏补，不猜）。
- **部署安全基线**：启动先原子取 `daemon.lock`（写完整临时文件后 `link` 抢占；锁内容含 pid + 进程启动时间 + 随机 token，接管前做「pid 存活 + 启动时间一致 + token 一致」三重交叉校验：pid 存活但启动时间不符判为 pid 复用并按失效锁原子接管并 warn，读不到启动时间时保守拒绝启动并给出「疑似 pid 复用，确认后删除锁」指引，P2-11）再开库 —— 两个 daemon 同时跑会让 outbox 重复投递；`umask(0o077)` 并把数据目录/库/备份收紧到 0700/0600，daemon 与 `db:backup` / `db:restore` / `db:cleanup:preview` / `db:fingerprint` 等会建库/备份的 CLI 同口径（库不存在时只收紧 umask、不 chmod 可能写错的目录；doctor 只收紧 umask，不改用户现有文件权限）；HTTP 入口统一校验 Host（缺失或不在允许名单即 403）与 Origin（存在时必须同源，CLI/agent 这类无 Origin 的请求放行），挡 DNS rebinding 与跨站请求；`REQUIRE_AUTH=1` 让回环部署也强制 token。
- **QWeather 请求治理**：按数据类型短 TTL 缓存（`CACHE_TTL_MS`：实时 20min / 逐天 2h 且取 `min(2h, 距本地次日 00:00)` / 空气质量 45min，只有成功响应才写缓存；预警的缓存 TTL 跟随 `ALERT_WATCH_CRON` 间隔 +30s（复杂 cron 回退 15min）——工具查询仍用 10min，巡检不再每轮穿透缓存、日请求量约减半）；同进程并发上限 3；仅对 429/5xx 与网络故障做指数退避（`2^c` 秒 + 抖动，c 上限 10），**4xx 一律立即抛出** —— 官方明确反复重试错误请求会被判定为攻击并冻结账号。认证优先 JWT（EdDSA），API KEY 保留回退。**GeoAPI 结果不得落盘缓存/批量存储/建索引**（官方版权限制），只允许进程内 memo —— 唯一例外是用户经 `weather locate` **显式选定的位置会作为该 Profile 的配置长期保存**（`settings.location`），属用户主动设置而非缓存/批量索引，供后续查询与每日简报复用；`weather travel` 设置的出行计划同理，只保存城市/经纬度与起止日期（`settings.travel_plan`），生效期间直接复用、**不再请求 GeoAPI**。
- **主动推送**：定时任务组装**确定性**通知（无 LLM），走 outbox 投递，正文一律是**手机一屏看完的 1–4 行纯文本**（没有内容的行整行省略，不写「无」「未知」）：每日早报与调休/补班提醒 07:00、晚报 21:00（可配）、到点提醒、气象预警巡检每 20 分钟（缓存 TTL 跟随巡检间隔）；节假日数据刷新 02:00、内置备份 03:00、WAL checkpoint 03:15、历史 occurrence 回收 04:30、保留策略清理 04:50、日志轮转 04:55。早报：天气一行（带伞/温差/预警/污染只在需要时追加）+「📌 今天：」待办一行（最多 4 条，逾期不列）+ 7 天内生日/纪念日一行 + 明天补班/放假或 7 天内假期倒计时一行。晚报：明天天气 + 明天待办 + 明天补班/放假 + 今天记账一句话。**当天补班只由调休模块的独立通知承载**，早报不重复。预警与补班都靠 `dedupe_key` 去重（预警按「id + 级别」，级别升级会再推一次、降级不重推；补班按「事件 + 日期」），静默时段在投递层统一拦截。12-25~12-31 跨年区间若**下一年度**数据未就绪一律按 `unknown` 暂停物化（不按星期兜底猜），数据到达后自动复核该窗口的 pending 行（P2-5）；出行模式生效期间，简报与预警巡检自动改用目的地城市，天气行标注「（出行中）」。
- **结构指纹与审计**：启动时对 `sqlite_master` 做一次规范快照并记入 `meta.schema_fingerprint`，与上次启动对比——不一致会 warn（手工 ALTER/升级异常的早期信号），`npm run db:fingerprint` 打印 computed/stored/match，`doctor` 也会检查；它是「结构漂移」检测，不是完整性校验（完整性靠 `quick_check`）。`audit_log`（schema v5）是历史遗留：曾由 `/api/quick/*` 写入（身份/动作/对象/摘要，不含备注全文与 token），该接口与 `/a/*` 签名链接于 2026-11-04 移除后即**没有写入方**，读取接口 `GET /api/audit` 也于 2026-11-19 随死代码一并删除（表与存量行保留，`sqlite3` 可查，保留策略仍按 180 天清理）；写类工具用 `client_token` 幂等，不要指望审计表留痕。
- **备份与恢复**：`src/core/backup.ts` 的 `runBackup` 同时服务手动 CLI（`npm run db:backup`）与 `maintenance.daily_backup` job（`BACKUP_CRON`，默认 03:00）：`VACUUM INTO` 先写唯一临时名 `<name>.partial-<pid>-<随机>`，通过 `quick_check` 与 `meta.schema_version` 自校验后再以 `link` 原子发布成规范名（失败只留临时文件，坏备份绝不冒充可用）；成功后写 `<name>.verified` 旁车标记（`schemaVersion / verifiedAt / sizeBytes / mtimeMs / 首尾各 4KB sha256 digest`），`backupStatus` 的零开库口径据此给出 `latestVerified`，`doctor --live` 仍以现场校验为准。按 `BACKUP_KEEP`（默认 14）清理最旧文件时连带清理旁车。停机期间错过的备份由启动补发补跑一次。schema 前滚前（daemon 与各 CLI 打开老库）会先落一份 `life-assistant-pre-v<旧版本>-<时间戳>.db`。`npm run db:restore` 复用同一份校验（并额外做 `integrity_check` + `foreign_key_check` 的 thorough 校验，选目标与恢复后复验口径一致）：`--latest`（缺省）只在规范命名的备份里选，`--file` 指定，`--dry-run` 只预演；锁里的 daemon 仍存活时直接拒绝，覆盖前把当前库留底为 `life-assistant-pre-restore-<时间戳>.db`，恢复后清 `-wal`/`-shm` 并重新校验。备份新鲜度（>36h warn、>7 天 fail）与命名异常由 `doctor --live` 检查。
- **用量与保留**：QWeather 上游请求按本地日计数（含重试、缓存命中不计），状态页「今日天气请求」与 `/api/status` 的 `qweather_usage` 可见，daemon 重启从库里的计数继续累加 —— 官方 2027-02-01 起限制 API KEY 日请求量，没有计量就无从判断余量。保留策略（每日 04:50）只删**已读且投递已终结**的通知（含级联的投递记录）、**已取消超 180 天**的日程、以及 **180 天前的 `audit_log`**（历史遗留表，没有写入方，只做存量收敛；更早的记录在备份库里）；未读通知、仍有待投递的通知、使用 `recurrence.count` 的日程一律保留。状态页「备份」卡片只读旁车（零开库）给出份数、最新一份大小/时间与 trusted/untrusted/missing 三态校验结论。
- **分类字典**：`expense {action:"categories"}` 查看字典与近 90 天用量，`expense {action:"category_alias", category:"餐饮", alias:"吃饭"}` 建别名；`expense add/update` 写入前会把别名（大小写/空白折叠）归一成标准名，未知分类保持自由文本，**不改历史数据**。字典按 Profile 存储（`settings.expense_categories`），不同人的别名互不影响。
- **CSV 防注入**：`expenseCsv` 的所有文本列在 `trimStart` 后若以 `= + - @ 制表符 回车` 开头，一律前置 `'`（数字/日期列不动），Excel/Sheets 打开不会把备注当公式执行；MCP export 与 `/api/expenses.csv` 共用同一实现。
- **预算看板**：状态页「预算」卡片（`GET /api/budget`、`/api/status.budget` 同源）展示每个家庭账本的总额进度条（超支红、花速过快黄）、分类预算前 6 项与**可执行建议**：未设预算给设置方法；已超支给差额；按时间进度算出的 pace > 1.1 给「按当前速度会超支约 ¥Y，剩余 Z 天建议日均 ≤ ¥W」；否则给剩余与天数。建议文案全部由服务端生成（`src/server/budget.ts` 纯函数），页面不重复实现口径。
- **记账预算**：账本可设**总额**或**分类**月度预算（`ledger {action:"budget"}`，单位元），按账本每月滚动（对照当月支出），只在查询与看板里展示对照，**不推送阈值提醒**。分类预算按分类字典归一后落库；用标准名/别名重设或清除时会一并清理同账本内归一后同义的旧行。
- **记账摩擦**：`expense add` 不传 `ledger_id` 时按「该 Profile 的默认账本（`expense {action:"set_default_ledger"}` 设置）→ 唯一可写活动账本」解析，仍不唯一才报错并列出候选；未显式传 `category` 时回执附该账本近 90 天 top5「常用分类」。`expense add` 与 `schedule add` 都可带 `request_id`（落 `client_token`，按 Profile/创建人分范围唯一）：MCP 超时重试命中同一 token 时返回首次记录并标 `已存在`，不会重复记账/重复建日程，也不重复推送。
- **通知历史与手动重试**：`notify {action:"history"}` 按 Profile 分页查通知（种类/已读/最新投递状态/尝试次数/最后错误，不改已读状态）；`notify {action:"retry"}` 把 `failed`/`fallback` 的投递重新入队（重置 attempts、清空 expire/last_error、generation+1、保留 request_id 以免重复投递），可按通知/投递 id 或 `all:true`（上限 200），重试后立即触发一轮 drain。对端确定性拒绝（4xx）需先修路由或参数，否则重试仍会原样被拒。
- **日志轮转与本地时区**：日志时间戳改为本地带偏移（`2026-10-20T21:20:00.123+08:00`，仍可被 `Date.parse` 解析）；维护 job `maintenance.log_rotate`（每日 04:55）对 `LOG_DIR` 下的 `daemon.err.log`/`daemon.log` 做 copytruncate（先复制再清空，launchd fd 保持有效），单文件超过 `LOG_MAX_MB` 才轮转、按 `LOG_KEEP` 保留最近份数；文件缺失/复制失败只记 skipped，不拖垮其它文件。
- **通知治理（按 kind 偏好）**：发布入口只有 `publishProfile`，它先查该 Profile 的 `notify_prefs`（`src/core/notify-prefs.ts`），再决定建不建 delivery —— 关闭推送只是「不打扰」，通知照常入库、`notify.pull` 仍取得到。内置默认为空（所有类型都推）；用户可用 `notify {action:"prefs", kind, push}` 关掉某一类或限定通道，用 `notify {action:"test"}` 验证通道是否真的通。
- **账本归属**：`ledgers.owner_profile_id` 为 NULL 表示**家庭账本**（所有 Profile 可见可写）；非空为**个人账本**（仅归属人可见可写，他人一律得到「账本不存在」不泄露存在性）。`ledger create` 缺省建家庭账本、`personal: true` 建个人账本；`ledger transfer` 仅当前归属人可把个人账本转给其他 Profile（目标 Profile 须已存在）或省略 `profile` 转回家庭（不可逆）；家庭账本不能转为个人。账本名**分范围唯一**——家庭账本之间唯一、每人自己的个人账本内唯一，跨范围可同名（因此不同人可各用「日常」），也避免「创建失败」泄露他人账本名；转移归属时若目标范围已有同名活跃账本会被拒绝。状态页与 `/api/status`、`/api/expenses` 在 master（家庭看板）口径下只统计/展示家庭账本；Profile token 的个人视图另含本人个人账本（家庭 + 本人）。升级前的既有账本与 v1 导入账本一律为家庭账本（`schema_version` 2→3 时补 `owner_profile_id = NULL`，行为不变）。
- **生日 / 纪念日**：`schedule add` 不传 `remind_offsets` 时，生日/纪念日默认 `[-10080,-1440,0]`（提前 7 天 + 前 1 天 + 当天），待办仍是 `[0]`；只影响新建，存量日程的 `remind_offsets_json` 不回写。生日/纪念日提醒带「倒计时」行（今天 / 还有 N 天）；**公历纪念日**再带「纪念」行（开始日次日为第 2 天；同月同日为 N 周年；2 月 29 日开始的纪念日在平年 2 月 28 日算周年，与循环引擎的月末夹取一致）。生日不推算岁数（库里生日多为农历且无出生年，猜错比不写更糟）。`note` 非空才输出「备注」行。纯函数在 `src/modules/schedule/anniversary.ts`。
- **「本月」的口径**：状态页看板与预算对照的「本月」= **自然月全月**（月初→月末，**含月内尚未到来的日期**）—— `spent_on` 是已录入的记账事实，指定了未来日期就不该因为日历没到那天就从本月数字里消失（否则同一个「本月」会随日期推移忽增忽减，对不上账）。工具侧 `expense summary` 不传区间时也用同一口径（本自然月全月），用户问「这个月花了多少」只有一个答案。`expense list/summary/export` 与 `ledger budget` 不传 `ledger_id` 时与 `expense add`、`bill add` 同口径解析默认账本（设置的默认账本 → 唯一可写账本），无法确定时报错并列出候选。`expense` 的 `month` 与 `from`/`to` 互斥（同时传直接报错，`from > to` 也报错）：两者都表达区间，混着传会让 `list` 与 `summary` 得出相反结论。
- **物化窗口**：occurrence 只物化到 `now + 62 天`。若某日程此刻一条 `pending` 都没有（远期生日、远期一次性待办），额外豁免**恰好 1 条**越过窗口的 occurrence，保证「下一条」在 `list`/`upcoming`/状态页始终可见（豁免的那条最远可达 400 天，因此远期生日会显示成明年的日期）；豁免资格取自入库状态，补上第一条即失效，因此不会随时间累积增长。
- **截止型日程（逾期升级）**：给 `todo` 设置 `escalation`（严格升序分钟偏移数组，1-5 项、最大 43200 即 30 天，**首元素必须为 0** 表示截止时刻本身，如 `[0,60,360,1440]`）即可 —— 仅 `kind=todo` 可设，到达截止时刻后按阶梯依次重发升级提醒（第 0 步即截止时刻的提醒，第 1..n 步是逾期加压的 `<event>#N#esc:M`；锚点默认是 `#0`，晚录入/停机导致 `#0` 被 `catchupSweep` 取消时落在保留下来的那条偏移行上），直到 `complete` 才停；设置 `escalation` 时 `resend_minutes` 被忽略。每步各生成一条 occurrence，靠 `INSERT OR IGNORE` + `notified` 状态保证只推一次；改了 `time`/`escalation` 或父事件被删/重排后，残留行在触发前按当前排期校验并作废。`complete` 带 `occurrence_key` 时按**事件前缀**收敛：同一事件的各条提醒偏移（`#0..#4`）与它们的派生行（`:resend`、`#esc:N`）一并终结，因此用哪一条提醒去完成都不会再有同事件的后续推送。`update` 传 `escalation: []` 清除阶梯（空数组在 MCP schema 层合法：长度下限与首元素/升序等语义规则在 service 层判定，否则经真实 MCP 的 `[]` 会在进入 handler 前被拒）。工具/状态页把这类日程的类型显示为「截止」（不新增 `kind` 枚举值，语义由字段表达）。
- **按描述完成**：`schedule {action:"complete", match:"巡检"}` 在该 Profile 的 active 日程里按标题/备注子串定位 `date`（缺省今天）那天的未完成发生，一次性日程不限日期；`recent:true` 取今天（本地零点起）已推送（`notified`）且未处理的提醒。唯一则直接完成（走同一个 `completeSchedule`），多个返回候选，当天已完成回「已处理」，零个回「未找到」；与 `id`/`occurrence_key`/`all` 互斥。用于推送不在对话上下文、用户只回一句「交了」的场景。待办提醒正文末尾附一行回复提示（`REMINDER_REPLY_HINT`）。
- **单次处置**：`schedule {action:"snooze"}` 顺延某一次发生的提醒（`minutes` 或 `until`），`skip` 跳过某一次（循环系列继续；**一次性待办则跳过即结束该待办** —— `status` 转 `done`，回执的 `状态` 与 `已结束该待办` 如实反映，与 `complete` 对同形态日程的终态一致），两者都按 `occurrence_key` 精确定位；`schedule list` 每行附 `待办发生`（最多 5 条 occurrence_key），就是这两个 action 要传的值。`complete` 对循环日程**必须**带 `occurrence_key`（只完成当前一次；同一事件的各条提醒偏移与派生行一并收敛），裸调会被拒绝并提示改用 `all: true` 结束整个系列；`all: true` 现在对**任意 kind**（含生日/纪念日）都置终态 `done` 并如实回执「已结束整个系列」（P2-1）。`list`/`add` 的「重复」栏会带上限制（`（共 N 次）` / `（至 YYYY-MM-DD）`）；限次或截止型日程在**次数用尽 / until 到期且已无待发 pending** 时自动收敛为 `done`，不再留「active 但永不提醒」的半终态（P2-6）。`add`/`update` 对**公历一次性**日程在 `start_date` 早于今天时明确报错（该日期不会再产生任何提醒，日程只会一直停在 active 且下次提醒为空），报错给出「改日期到今天或之后 / 改成循环日程」两条改法；`update` 同样拦截「会删掉唯一待发 pending 行却重物化不出替代行」的改法（P2-3）。手工 snooze 过的 occurrence 在提醒里显示顺延后的 `due_at`，`dedupeKey` 含该时刻，因此二次提醒不会被 outbox 的幂等窗口吞掉。
- **历史回收**：`schedule.occurrence_cleanup`（每日 04:30）只清理 90 天前的 `notified`/`done`/`cancelled` 行 —— `pending` 永不删；使用 `recurrence.count` 的日程整条豁免（发生次数上限依赖历史行数，删历史会让已达上限的循环复活；漏触发被 `catchupSweep` 收敛为 `cancelled` 的事件同样计入上限——否则漏一次就会补出新事件，上限永远达不到）。上线或调参前用 `npm run db:cleanup:preview` 零业务删除预演将删除的行数与涉及日程（与 job 共用同一份判定；打开旧库时仍可能做附加式 schema 升级）。

### 已知取舍与后续优化

带删除线的条目均已实施（保留划线记录）；其余为「已识别但未做」，当前实现是正确的、只是不够省：

1. ~~**QWeather 天气数据无缓存/限流/退避**~~ —— **已实施（2026-09-18）**：按官方推荐值加短 TTL 缓存、并发上限 3、仅对 429/5xx 指数退避（4xx 绝不重试），并停止把 GeoAPI 结果落盘（官方版权限制）。
2. ~~**认证方式建议迁移 JWT**~~ —— **已实施（2026-09-18）**：支持 Ed25519 JWT（`Authorization: Bearer`，URL 不再带 `key=`）并优先使用，API KEY 保留回退。官方口径：自 **2027-02-01** 起逐步限制 API KEY 的每日请求量，SDK v5+ 仅支持 JWT。
3. ~~**v7 城市版端点已宣布弃用**~~ —— **已实施（2026-10-14）**：实时/逐天预报改用 v1
   `GET /weather/v1/current/{lat}/{lon}` 与 `/weather/v1/daily/{lat}/{lon}?days=`（按经纬度，
   不再用 `location=城市ID`）；数值从 `{value, unit}` 解包，`humidity` 由 0–1 小数换算成百分数、
   `wind.speed` 由 m/s 换算成 km/h（单位不识别即报错，绝不静默换算错）。**代价：v1 不再返回观测
   时刻（obsTime）**，天气表改标注「数据获取时间」（数据获取时刻，仍有 20 分钟缓存）。
4. ~~**`summarizeExpenses` 不是单快照**~~ —— **已实施**：三条语句（合计 / 分类明细 / 按人汇总）包进 `withReadTransaction`（`BEGIN DEFERRED`），并发写入落库时不再出现「合计与分类明细对不上」；已在事务内时复用外层快照，不嵌套 BEGIN。
5. **`schedules.version` 列未参与并发控制**：每次更新 +1，但没有乐观校验；单写者下风险低，
   可删列或落实校验。删除列会破坏「只做附加式加列/加表」的迁移约定（见 `AGENTS.md`），
   故保留现状。
6. **节假日刷新节奏**：`FETCH_COOLDOWN_MS` 是 6h，但主动重试点仍是每天 02:00 的 job（`requiredYears()` 到 10 月才要求下一年），实际重试间隔为 24h。物化撞到未就绪年份的路径已改为由 `tick()` 触发按需补齐、真正受 6h 冷却约束；未来年份未发布现在记 `pending`（不再是 `failed`），`pending` 与 `failed` 共用 6h 冷却。若要提前拿到下一年数据，可把 job 改为 `0 */3 * * *`。
7. **`status` 页面本身无鉴权**（`/` 只有静态 HTML，数据走受保护的 `/api/status`）。
   若对外暴露，建议同时开 `REQUIRE_AUTH=1` 强制 token，并把实际访问域名写进
   `WEB_ALLOWED_HOSTS`（Host/Origin 守卫默认已开，缺 Host 或跨站 Origin 一律 403）。
8. ~~**`notifications` / `deliveries` 无保留策略**~~ —— **已实施**：保留策略 job（每日 04:50，`src/core/retention.ts`）删除已读且投递已终结（无 `queued`/`sending`/`failed`）的 180 天前通知，投递随外键级联删除（月报已于 2026-11-04 移除，不再保留对应豁免）；`npm run db:cleanup:preview` 与 job 共用同一份判定，预演数字与实际删除一致。
9. **server 层受控引用模块的纯函数/service 读取**：`src/server/budget.ts`、`src/server/details.ts` 与 `src/server/status.ts` 直接 import 了 bookkeeping/schedule 的 `monthRange`、`KIND_LABEL`、`budgetStatus`、`expenseCsv` 等纯函数/只读读取。这部分引用已纳入 `tests/registry.test.ts` 的 `SERVER_MODULE_IMPORT_ALLOWLIST` 静态扫描白名单受控管理（禁止绕过 registry 直调 handler，未登记说明符或过期白名单都会让测试失败）；改模块内部签名时仍要同步检查这几处。
10. **`notify.pull` 拦不住已经在途的投递**：pull 只把 `queued`/`failed` 的投递置为
    `cancelled`；若某条正处于 `sending`（请求已发出、最多 10s 超时），用户 pull 读到之后
    仍会收到那一次推送。窗口是单次请求的时长，且 webhook 侧还有 55 分钟幂等窗口兜底，
    暂不为此引入「中断在途请求」的机制。
11. ~~**`schedules` 的软删行永不回收**~~ —— **已实施**：`delete` 仍只把状态置为 `cancelled`（使用 `recurrence.count` 的日程保留其 occurrence 历史，其余日程删掉 occurrence），保留策略会删除已取消超 180 天的行。仍在的唯一豁免是 `countProtectedScheduleIds`：使用 `recurrence.count` 的日程（含已取消的）整条不删 —— 这是必要的（否则取消后再激活会让已达上限的循环复活），代价是这些行永久占用清理豁免。体量小，暂不再细分。
12. ~~**看板/`/api/schedules` 跨 Profile 展示日程**~~ —— **已实施（2026-10-20）**：`/api/*` 按 token 身份过滤——Profile token 只看自己的日程/通知/投递与家庭+本人个人账本支出，master 仍看全部（家庭看板）。仍保留：家庭账本的逐笔记录对全家可见（含记账人），个人账本的月报标题对本人仍脱敏为「（个人账本月报）」；CSV/预算始终 family-only。
13. ~~**每日简报 / 调休提醒不做错过补发**~~ —— **已实施（2026-10-20）**：`job_runs` 记录 + 启动补发。daemon 启动时对 `CATCHUP_POLICY` 白名单内的 job 反向求值 cron、算出上一次应触发时刻：停机错过且在窗口内（日报/晚报/补班 6h、预警 1h、备份 24h 等）就补跑一次，job 自身的 `dedupeKey` 保证同一天不推两遍；已有成功运行覆盖则不补、超出窗口不补、执行前二次确认。限制：cron 的日/月字段非 `*`（如 `0 9 1 * *`）时不做反向求值，宁可漏补不猜（分钟/小时/星期支持 `*`、单值、逗号列表、`a-b` 范围与 `a-b/n` 步长，步长按 node-cron 的展开后取模语义；星期 `7` 只允许单值/单值列表，含 `7` 的范围/步长与「列表+步长混用」等特殊写法保守不做反向求值）；`doctor --live` 会给 warn。
14. **记账编辑只做「更正」，不触发推送、不保留历史**：`expense {action:"update"}` 改金额/分类/备注/日期后不记录修改前值。编辑也不能把账目挪到另一个账本。
15. **出行模式一个 Profile 同时只保留一份计划**：`weather {action:"set"|"show"|"clear"}`（兼容 `{view:"travel", action:"..."}`）覆盖式保存，不支持多段行程/多城市串联，也没有历史行程查询；显式传 `city` 的查询始终优先于出行计划。计划只按本地日历日判断生效，跨时区行程仍以 Asia/Shanghai 为准；窗口结束后计划不会自动删除（`show` 显示未生效、可 `clear`）。简报的 `dedupeKey` 含城市名：同一天内把目的地改到另一个城市会再发一条新城市简报（旧城市那条已发出，无法撤回）。
16. **看板 CSV 只导出家庭账本**：`/api/expenses.csv` 与看板同口径（共享 `WEB_API_TOKEN` 下不暴露个人账本），个人账本导出走 MCP `expense {action:"export"}`（仅当前 Profile 可见的账本）；CSV 只支持按月导出，不做任意区间。
17. **投递通道只有 `webhook` 与 `log`**（2026-11-04 移除 `bark`/`ntfy`/`telegram`/`smtp`/`openclaw`）：`log` 只写进程日志（本地联调，不代表用户真收到）。库里残留已移除通道的路由不做迁移、也不会让投递抛错：待投行落 `fallback`，`last_error` 为「通道 X 已移除，请用 notify route 重新配置为 webhook」，`notify route` 查看时同样提示；重新配置为 webhook 后这些从未发出的行会自动重新入队。旧 `.env` 里的 `OPENCLAW_*` 变量被直接忽略，不影响启动。通道按 Markdown 原文投递（`body_md`），没有按通道渲染格式；QQ 经 Hermes 已渲染（qqbot 适配器默认开启 markdown 并按 msg_type=2 发送），无需服务端另做纯文本版本。
18. ~~**内置备份 job 依赖 daemon 运行 / 无完整性校验 / 无恢复入口**~~ —— **已实施（2026-10-20）**：备份产物生成后即自校验（`quick_check` + `meta.schema_version`，坏产物删除并报错）；停机错过的备份由启动补发补跑；新增 `npm run db:restore`（校验 + 留底 + 拒绝在 daemon 运行时操作）；schema 前滚前自动落 `pre-v<旧版本>` 快照；`doctor --live` 检查备份新鲜度与命名异常。仍保留：`VACUUM INTO` 在主进程事件循环上同步执行，库很大时会短暂阻塞 HTTP/MCP（每日一次、个人规模可接受；彻底隔离需要 worker thread）。状态页「备份」卡片已加（份数 / 最新一份大小与时间 / 旁车三态），但它只读旁车、不做现场校验，需要真校验请用 `doctor --live`。

19. **启动补发只是「最近一次」**：每个白名单 job 只补最近一次错过的触发，且只支持「日与月为 `*`」的 cron（分钟/小时/星期支持单值、列表、`a-b` 与 `a-b/n` 步长；`7` 仅限单值/列表，特殊写法保守不反查）；连续停机多天不会逐天补齐（补 3 天前的日报只会打扰用户）。`CATCHUP_POLICY` 的键必须与真实 `module.job` 一致，`tests/jobs.test.ts` 会在键名拼错时立刻变红。
20. **`job_runs` 只保留 30 天、无趋势曲线或耗时分位**：状态页/`/api/jobs` 展示最近几次运行与 24h 失败数，`/metrics` 已导出 `life_assistant_job_last_success_timestamp_seconds`（各 job 最近成功时刻）与 `life_assistant_job_zombies`（超时僵尸数），但仍无 30 天历史成功率曲线或耗时分位。数据量小、个人规模够用；要做趋势再引入持久化时序。
21. **单实例锁按本机 pid + 启动时间判断（P2-11 已加强，仍非跨主机互斥）**：`daemon.lock` 记 pid、进程启动时间（macOS `ps -o lstart=` / Linux `/proc/<pid>/stat` + `btime`）与随机 token，接管前三重交叉校验 —— pid 被无关进程复用时判为失效锁接管，读不到启动时间时保守拒绝启动并提示删锁。NFS/多主机共享同一个 `DATA_DIR` 时，另一台主机的同号进程仍可能被误判为「仍存活」（锁里记了 hostname 仅供排障，未参与判定）。单机部署不受影响。
22. **`db:restore` 的运行中检测只认锁**：若有人绕过锁直接跑旧版 daemon，恢复无法感知；同理恢复后删除 `-wal`/`-shm` 依赖「已停机」这个前提。
23. **Host/Origin 守卫对回环主机名不限端口**（Host 头端口不参与路由，DNS rebinding 的边界是主机名），但 Origin 始终要求端口精确 —— 本机其它端口上的页面不会被当成同源。绑定 `0.0.0.0` 时局域网 IP/域名必须显式写进 `WEB_ALLOWED_HOSTS`，否则 403 是预期行为。

24. ~~**Profile token 的权限边界**~~ —— **已实施（2026-10-20）**：MCP、看板 `/api/*` 都按 Profile 过滤（见「身份与可见性」）。仍保留：家庭账本支出对全家可见（含记账人字段），预算/CSV 只覆盖家庭账本；`/` 静态壳不含身份信息，身份只来自受鉴权的 `/api/status`。
25. **`/metrics` 是进程内计数器**：daemon 重启归零，没有直方图/耗时分布，也不持久化（持久事实看 `job_runs` 与 `deliveries`）。`/readyz` 的阈值（WAL 512MB、outbox 30 分钟）是代码常量，调整口径需要改代码。
26. ~~**ICS 未做 RFC 5545 的 75 octet 行折叠**~~ —— 日历订阅（`/calendar.ics`）已于 2026-11-04 移除。
27. ~~**`/quick` 没有离线缓存 / service worker**~~ —— 手机快捷入口（`/quick`、`/api/quick/*`）已于 2026-11-04 移除。

28. **预算看板只覆盖家庭账本**：个人账本属于「归属人私密」，不进看板/`/api/budget`（个人预算仍可通过 MCP `ledger {action:"budget"}` 查看）；没设预算的账本只显示「未设预算」，**不显示本月已花多少**（避免为展示而多做一次聚合，个人规模取舍）。`/api/status` 多带了 `budget` 段，基线 payload 略增。

29. **明细分页用 OFFSET 游标**：`/api/expenses`、`/api/deliveries`、`expense {action:"list"}` 都支持 `offset`（夹紧到 0..100000），排序补了 `id` 兜底保证「页间不重复不跳行」；但 offset 分页对「翻页期间数据变化」敏感——expenses 的计数/取数在同一读事务里，deliveries 的 `items_total` 与 items 是两条语句（期间新增投递可能让下一页重复/漏行，个人规模+30s 刷新下概率很低）。深分页要扫行，数据量大时应改 keyset 游标。状态页「加载更多」追加的是当前月份/当前抽屉，切月或 30s 自动刷新会回到第一页（既有抽屉语义）。

30. **日志轮转是 copytruncate，不是 reopen**：daemon 无法控制 launchd 持有的 stdout/stderr fd，所以只能「先复制副本再清空原文件」；copy 与 truncate 之间新写入的日志可能只落在一处（凌晨低峰执行，概率很低）。要做零丢失需 daemon 自己管理日志文件（重定向改由进程内 reopen），属后续工作。`freedBytes` 指活动日志归零量，不是净磁盘释放（副本仍占盘，按 `LOG_KEEP` 删旧才真正释放）。

31. **`audit_log` 是空转的历史表**：写入方随 `/api/quick/*`（2026-11-04）移除，读取接口 `/api/audit` 于 2026-11-19 随死代码删除；表与存量行按「附加式迁移不回退」保留，保留策略仍会清理 180 天前的行。别指望它留痕 —— 写类工具的幂等靠 `client_token`。结构指纹是「上次启动结构 vs 当前结构」的对账，无法发现从未经过本程序的结构（首次启动/恢复旧快照后基线即当前结构）；回滚到 `pre-v4` 快照会丢掉升级后的 `audit_log` 行与指纹状态，属预期。

32. ~~**OpenClaw 共享 Gateway 的隔离是「目标绑定」而非「凭据隔离」**~~ —— openclaw 通道已于 2026-11-04 移除。仍保留的近似：重启恢复的「通道是否幂等」按该 Profile **当前生效路由**反查（`deliveries` 没有 channel 列），崩溃前后若用户换过通道（如 `log` → `webhook`），可能把非幂等行误判成幂等——概率极低，精确化需给 `deliveries` 加列（P2-10 已知近似）。

33. **P2-3 只拦新写入，对历史遗留行按类型分层收尾**：`add`/`update` 会明确拒绝「公历一次性 + `start_date` 早于今天」的新写入。2026-11-19 起，已入库的**一次性待办**（`kind=todo`、公历、无循环、无 `escalation`、已无 pending 提醒）过了当天会被 tick 自动作废为 `cancelled`（软删：`list {status:"cancelled"}` 可查，改日期 + 置 `active` 可复活；作废逻辑在 `src/modules/schedule/fire.ts` 的 `expireStaleOnceTodos`）。**仍不自动收尾**的是截止型（持续加压到 complete）、非 todo（生日/纪念日无完成语义）与农历一次性行，它们继续保持原样，并由 **`doctor --live` 的 warn 检查**兜底告警（列出 id/profile/title 并给收尾指引，只报不改数据，N-1）。自查 SQL（把 `date('now','+8 hours')` 换成当天即可）：
    `SELECT id, profile_id, title, start_date FROM schedules WHERE recurrence_json IS NULL AND calendar='solar' AND start_date < date('now','+8 hours') AND status='active';`
    这类行按语义应显式收尾（`complete all=true` 或 `delete`）或改日期。
