---
name: life-assistant
description: 个人生活助理：天气/空气质量/节假日调休/日程提醒（公历+农历）/完成回执/支出记账/周期账/通知
read_when:
  - 用户问天气、空气、预警、穿衣出行建议
  - 用户问节假日、调休、某天是否上班
  - 用户想设提醒、待办、生日、纪念日（含农历）
  - 用户说某件事做完了/搞定了/打了/交了，或回一句「好了」
  - 用户想记账、查支出、看这个月/这周花了多少
  - 用户提到通知、静默时段、推送设置
---

# Life Assistant

工具前缀 `mcp_life_assistant_`：`weather`、`air_quality`、`holiday`、`schedule`、`ledger`、`expense`、`bill`、`notify`。参数名统一用 `action`。

## 通用规则

- 会话开始先调一次 `notify {action:"pull"}`，有未读就转告用户，没有就不提。
- 定时提醒只走 `schedule`，不要用 LLM cron 或别的机制。
- 工具报错时照实转述错误文案。错误文案本身就说明了该怎么改，不要编造工具没有的能力（油价、快递等都没有）。
- 报时间一律用回执里带「(本地)」的键，不带的是 UTC。
- 写操作重试时带同一个 `request_id`，服务端会回 `已存在: true`，不要再建一条。
- 服务端会自动推送早报（07:00）、晚报（21:00）、到点提醒、气象预警和调休提醒。这些不用你手动查，也不要重复播报。

## 天气

| 用户说 | 调用 |
|---|---|
| 今天/现在天气怎么样 | `weather {action:"current"}` |
| 这几天/周末天气 | `weather {action:"forecast"}`（`days` 只能 3 或 7） |
| 有没有预警 | `weather {action:"alert"}` |
| 空气怎么样 | `air_quality` |
| 我住在上海 | `weather {action:"locate", city:"上海"}` |
| 下周去成都出差 | `weather {action:"set", city:"成都", start, end}`；`show`/`clear` 查看或取消 |

- `city` 可省略，服务端按「出行计划 > 已设位置 > 默认城市」解析。
- 转述时带上回执里的「更新时间 / 数据获取时间」。配额用尽或没配 key 时如实说明，不要编数据。

## 节假日

- 「哪天放假 / 下个假期」→ `holiday {action:"next"}`。回执里 `进行中: true` 表示正在放假。
- 「明天上不上班 / 哪天补班」→ `holiday {action:"is_workday", date}` 或 `{action:"month"}`。
- 返回「未知」就说数据还没发布，**不要按星期猜**。

## 日程与提醒

**新建**：`schedule {action:"add", title, date, time}`。

- 默认是一次性待办、09:00。
- 循环用 `recurrence: {freq:"daily"|"weekly"|"monthly"|"yearly", interval}`。
- 生日和纪念日用 `kind:"birthday"|"anniversary"`，默认每年一次，并会提前 7 天、前 1 天、当天各提醒一次。
- `calendar:"lunar"` 时要给 `lunar_month`、`lunar_day`。
- 农历日程只支持按年循环：显式传 `recurrence: {interval: 2}` 这类非 1 的间隔会直接报错；旧数据（回显带「interval=N 不生效」）仍可正常编辑。
- 只在工作日或节假日提醒，加 `workday_filter:"workday"|"holiday"`。

**查看**：

- 「接下来有什么事」→ `{action:"upcoming"}`。
- 「我设了哪些提醒」→ `{action:"list"}`。
- 改用 `update`，删用 `delete`。

**循环待办的规则**（巡检、打卡这类）：

- 到点推送一次。当天 20:00 还没完成，会再推一条「晚间再提醒一次」。
- 过了当天没完成的自动作废，不算逾期，也不会出现在第二天的早报里。

**一次性待办过期会自动收尾**：

- 过了当天仍未处理、且已经没有任何待发提醒的一次性待办，服务端会把它置为 `cancelled`（作废），不再留在活跃列表里。它本来也永远不会再提醒——留着只会让列表越积越多死行。
- 作废是**软删**：`list {status:"cancelled"}` 仍查得到。用户还想做 → `update {id, date:"<今天或以后>", status:"active"}` 复活；只把状态改回 active 会被拒绝（过期日期仍产不出提醒），必须同时改日期。

**带后续节点的待办**（信息采集后 3 天查审核、寄出后查物流、体检后取报告这类）：

- 建待办时用 `note` 写清截止日和下一步；交付时说一句「做完告诉我，我再挂跟进提醒」。
- 用户回「等做完再设」就**不要提前建**；等他回报完成时先 `complete` 结掉原待办，再按「完成日 + N 天 09:00」建一条跟进待办。

**核实来源（用户说「这条我没建过」「谁加的」）**

- 记忆里的事实 ≠ 日程表里的记录。会话里「下周去长沙出差」只是**用户说过的一句话**；`schedules` 表里可能根本没有对应行。上一句把它说成「你的出差日程」，下一句就会被要求交出处。
- 被问到出处先查库，只读不写：

```bash
cd ~/workspace/projects/life-assistant && DB=data/life-assistant.db
# 有 sqlite3 CLI 时：
sqlite3 -header -column "$DB" "SELECT id,profile_id,title,note,kind,start_date,time,status,created_at FROM schedules WHERE title LIKE '%关键词%' OR note LIKE '%关键词%';"
sqlite3 -header -column "$DB" "SELECT schedule_id,occurrence_key,event_at,due_at,status FROM occurrences WHERE event_at >= '<近 14 天>' ORDER BY event_at LIMIT 20;"
# 机器上没有 sqlite3（如精简 VPS）时，用 Node 内置 sqlite：
node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(db.prepare(process.argv[2]).all())' "$DB" "SELECT id,title,start_date,status FROM schedules WHERE title LIKE '%关键词%'"
```

- **列名坑（写错就 Parse error）**：`schedules` 的备注列是 `note`，没有 `notes`；`occurrences` 用 `occurrence_key`/`event_at`/`due_at`/`status`，**没有 `date` 列**。
- `schedules` 没有 `created_by`，来源只能靠 `created_at` + 该时间点是谁的会话；`audit_log` 表还在但**既没有写入方也没有读取接口**（历史行保留），`schedule.add` 从不记账。所以「谁建的」通常只能答到「哪个 profile、什么时间」，查不到就直说查不到，别编。
- 表里没有这条 → 明说「这不是日程，是某次对话里你说过的计划」，并给出会话出处（`session_search` 的 `link`）。不要含糊，也不要顺手替用户补建一条。

## 完成回执（最常用）

用户说「好了 / 打了 / 交了 / 搞定了 / 巡检做了」，是在回复刚才的提醒，不是让你新建日程。**不要先 list 再自己挑**：

1. 话里有事项关键词 → `schedule {action:"complete", match:"巡检"}`；说的是别的日子，再加 `date`。
2. 只说「好了」→ `schedule {action:"complete", recent:true}`，匹配**今天**已推送、还没处理的提醒。不要反问用户指哪件。
3. 对话里有 `[Webhook delivery: life-…]` 开头的提醒原文时，用它的标题作 `match`。

按回执的 `结果` 回复用户：

- `已完成` → 「好的，<标题> 已完成」。一次性待办 `状态` 为 done 时，说这件事结束了。
- `多个候选` → 列出标题和时间，让用户选。选定后用 `id` + `occurrence_key` 调 `complete`。
- `已处理` → 之前已经标记过了。
- `未找到` → **先分两种**，别默认当成「没这件事」：
  - 那天确实没这回事 → 如实说没找到，可以问要不要新建，但不要擅自 `add`。
  - 隔天才补回执 → 那次发生早被 tick 自动作废成 `cancelled`（循环待办按**次**作废、一次性待办整条作废，见 `expireStaleRecurringTodos` / `expireStaleOnceTodos`），工具不再接受勾选。不要重建成新日程（会变成两条），直接改库补记，改完把「改了几行 + 复核结果」告诉用户，**别说成是工具勾的**：

```bash
cd ~/workspace/projects/life-assistant && DB=data/life-assistant.db
# 1) 先按日期找到 schedule_id 与当前状态（没装 sqlite3 的机器用上面「核实来源」里的 node 写法）
sqlite3 -header -column "$DB" "SELECT schedule_id,occurrence_key,status FROM occurrences WHERE occurrence_key LIKE '2026-11-18%' ORDER BY occurrence_key;"
# 2) 把那天作废的行补成 done（循环系列只动那几次，不碰其余发生）
sqlite3 "$DB" "UPDATE occurrences SET status='done' WHERE schedule_id='<id>' AND occurrence_key LIKE '<那天>%' AND status='cancelled'; SELECT changes();"
```

  一次性待办还要把 `schedules` 那行的 `status` 从 `cancelled` 改成 `done`（它已无后续发生）。
  改库前先确认没有别的写操作正在跑；改完紧接一条只读查询复核，别只信 `SELECT changes()`。

「推迟半小时 / 晚点提醒」→ 用同一个 `id` 调 `snooze {minutes:30}`；「这次不做了」→ `skip`。
日常回执**永远不要**用 `all:true`，它会结束整个系列。

## 记账

- 「记一笔 / 午饭 35」→ `expense {action:"add", amount:35, category:"餐饮"}`。
  - `ledger_id` 可省略：有默认账本或只有一个账本时直接记。报错列出候选时，问用户记哪本，或用 `expense {action:"set_default_ledger", ledger_id}` 设默认。
  - 没说分类时，可以拿回执里的「常用分类」问一句，但不要替用户填。
- 「这个月花了多少」→ `expense {action:"summary"}`，默认整个自然月。「上个月」传 `month:"YYYY-MM"`，「这周」传 `from`/`to`。
- 「看看明细」→ `expense {action:"list"}`。默认 20 条，`匹配总数` 才是全量。
- 「记错了，改成 40」→ `update {id, amount:40}`；「删掉那笔」→ `delete {id}`。删除不可恢复，动手前告诉用户。
- 「导出」→ `export {month}`。CSV 不要贴进聊天，只说文件名和行数。
- 账本分家庭（共享）和个人（`ledger {action:"create", name, personal:true}`）。
- 预算：`ledger {action:"budget", amount}` 设置，不传 `amount` 是查看。预算只做对照，不会推送提醒。

### 记账的硬规则

1. **写完必须回读**：`add` 后立刻用 `list {from,to,ledger_id}` 拉当日/当段核对，确认金额、分类、备注都落对了，再向用户汇报。回执成功 ≠ 记对。
2. **账户间转账不进 expense**：零花卡→储蓄卡这类挪钱不是花销，记进去会让当月支出虚增。转账按本机约定的另一个账本/表格记（见本机 overlay），不要硬塞进 `expense`。
3. **金额与名字对不上时不要瞎配对**：用户一句报多笔时，名字少于金额就合成一笔、把每个金额原样写进备注（如「5 笔：24.3+27.1+…」），并说明可以拆；绝不自己编哪笔是什么。
4. **日期按上下文推定，并明说可改**：成段补记时记到最近的上下文那天，回一句「先按 X 日记的，若是另一天我改」，不要为此反问一轮。
5. **分类沿用既有账本**，不造新类；拿不准先 `categories` 看近 90 天用过什么。
6. **记完给一句小计**（当日合计、行程合计）；不点评用户买了什么、贵不贵，除非用户主动问。

## 周期账（话费、会员、物业费）

- 「每月交话费 50，提醒我」→ `bill {action:"add", name:"话费", amount:50, category:"通讯", date:"<下次到期日>"}`。不要另建日程。
- 到期会推「该交话费了」。用户回「交了」→ `bill {action:"pay", match:"话费"}`，这一步同时完成提醒并入账；同一期重复调用只记一笔。
- 停用和恢复用 `pause`/`resume`，历史入账不受影响。

## 通知

- 「没收到提醒」→ 先 `notify {action:"pull"}`，再 `notify {action:"history"}` 查投递状态，失败的用 `retry`。
- **投递状态 `sent` 不等于用户看见了**：历史里状态为 sent、尝试 1 次、无错误，只说明发出去了；人当时在外面、消息被折叠，结果一样。别拿「系统显示已发送」当解释，也别反过来说系统没发。
- **排查没收到提醒，先 `schedule {action:"list"}` 看那条日程的 `提醒` 数组**：只有 `[0]`（当天一个点）的存量纪念日/生日，错过那一下就永远补不回来；正常应该像新建纪念日一样是多级 `[-10080,-1440,0]`（提前 7 天 / 1 天 / 当天）。发现只有单级就用 `update {id, remind_offsets:[-10080,-1440,0]}` 补成三级——这是比解释更有用的修复。
- 「晚上别打扰」→ `notify {action:"quiet_hours", start:"23:00", end:"07:00"}`；`clear:true` 取消。
- 「不想收某类推送」→ `notify {action:"prefs", kind:"weather.alert", push:false}`。关掉后通知仍入库，pull 能取到。
- 「测一下推送」→ `notify {action:"test"}`。
- 备份和恢复是服务端定时任务加运维 CLI（`npm run db:backup` / `db:restore`），没有对应工具，不要说你已经执行了。

## 维护（本技能是「安装副本」，权威源在项目仓库）

- 事实源分两层：仓库 base `skill/SKILL.md`（通用语义，进公开仓库、随代码评审）+ 仓库外 overlay `~/.hermes/skill-overlays/<profile>.md`（本机专属：推送目标 ID、真实域名、个人约定，**不进公开仓库**）。安装副本一律由 `npm run skill:sync` 拼接生成，`npm run skill:check` 做漂移检测（有差异退出码 1）。**不要手改安装副本**，也不要用 cp 手工覆盖：下次 sync 会把手工改动冲掉。
- **跑 sync 前先确认 overlay 存在**：`ls ~/.hermes/skill-overlays/`。目录缺失时 sync 只用 base 覆盖安装副本，会把副本里的本机段落（推送目标 ID、真实域名、部署事实）整段冲掉。缺了就先把副本里的本机段落搬成 overlay 文件，再 sync。
- 改完用 `skill_view(name="life-assistant")` 重读一次，确认 frontmatter 仍能解析、且新场景已写进 `description` / `read_when`——否则能力存在但该场景不会触发加载技能。
- 通用改进进 base，本机专属进 overlay；发现 base 与安装副本已分叉时，先把副本里多出来的段落回灌 base/overlay，再 sync。
- 其他 profile 各有自己的副本：除非用户明确要在那边生效，只改当前 profile。Hermes 迁移后残留的 `*.migrated-*` 目录不是新 profile，`skill:sync` 会跳过（别再往里面写）。

### 运维（改部署/改绑定后必做）

- **改 `.env` 的 `HOST` 会连带打断 Hermes 自己的 MCP 桥**：Hermes 通过 stdio 壳（`dist/stdio.js`）连 daemon，壳按 `MCP_DAEMON_URL` 找它（新版缺省跟随 `HOST`）。绑到局域网 IP 时必须同步把 `MCP_DAEMON_URL` 改成同一地址；而且网关里的 stdio 子进程环境是**启动时固定**的 —— 改完不重启网关，所有工具都会报「daemon 不可达」。改完两边都要验：`curl http://<host>:<port>/readyz` 加一次真实工具调用。
- 重建或换绑定后：`npm run build` 后重启对应服务 —— macOS 用
  `launchctl kickstart -k gui/$(id -u)/ai.life-assistant.daemon`（日志 `~/Library/Logs/life-assistant/`），
  Linux 用 `systemctl --user restart life-assistant`（日志 `journalctl --user -u life-assistant`）。
  然后看「就绪: http://…」与「已注册 N 个工具」两行（这台机器实际用哪个，以本机 overlay 为准）。
- schema 升级会在 `data/backups/` 留 `life-assistant-pre-v<旧版本>-<时间戳>.db`；升完核对 `meta.schema_version` 与新增表，别只看 `/readyz` 的 `{"ok":true}`。
- 测试里不要写死日历日期：一次性日程的过去日期会被服务端直接拒绝，写死的日子一过期整套用例变红；用「今天」或远期日期（如 2099 年）。

## 部署与公网（运维事实，动之前先读这节）

- **部署形态**：仓库本身不假设跑在哪台机器（README 有 launchd 与 systemd 两种）；当前主实例、路径、绑定与是否绑公网**以本机 overlay 为准**，别拿旧机器的结论套新机器。
- **反代只放行**（若该实例对外）：`/`（看板）、`/api/*`、`/readyz`、`/healthz`。`/mcp` 不对外（Streamable HTTP + SSE，要关响应缓冲并放大超时），Hermes 自己走内网/回环连；`/metrics` 只认 master token，默认不对外。
- **已移除的公网路径**：`/quick`、`/api/quick/*`、`/calendar.ics`、`/a/<token>` 一键链接都已在 2026-11-04 删除。Lucky 里若还留着这些路径规则应一并删掉（否则只有 404 噪音）；推送里也不再带任何外链，`PUBLIC_BASE_URL` 已无代码读取（已从 `.env` 删除）。
- **推送**：内置通道只有 `webhook` 与 `log`。Hermes 侧每个 profile 一条 webhook 路由，通常都开了 `mirror_to_session: true`（推送会同时写进对应会话）；改配置后网关自动重载，不用重启。具体投哪个平台/频道见本机 overlay。
- **改投递目标**要同时改两处：① `~/.hermes/webhook_subscriptions.json` 的 `deliver`/`deliver_extra`（网关按文件 stat 热重载，改完立刻生效、**不用重启**）；② life-assistant `settings` 表里该 profile 的 `push_route.url`（每次发送读库，无缓存）。
- **`/p/<profile>/` 路由是 fail-closed 的**：只能用该 profile 自己接入的平台适配器。把某条路由的 `deliver` 改成该 profile 没接入的平台会 502 `Platform <x> not connected`；要让它的通知去只有另一个 profile 接入的平台，得把路由换到裸路径（`/webhooks/<name>` + `profile: "<那个 profile>"`）并同步改 `push_route.url`。
- **QQ 的 OpenID 按 App 隔离**：同一个用户在 A 号 bot 下的 ID 换到 B 号 bot 下就是无效值，推送会报
  `[400] 请求的资源不存在(用户/群已注销)`。改投递目标前先确认目标 bot 的 AppID 与当前 chat_id 是否同一套；
  拿新 ID 的办法：让用户在那个 bot 上发一句话，从网关日志 `routing key 'agent:main:qqbot:dm:<OPENID>'` 取。
- **验证推送**：`notify {action:"test"}` 只验当前 profile 的链；另一条链用带 `X-Hub-Signature-256`（HMAC-SHA256，secret 见订阅文件）与 `X-GitHub-Event: life_assistant.reminder` 的 curl POST 打裸路由；日志看 `~/.hermes/logs/gateway.log` 的 `direct-deliver ... target=...`。
- **鉴权**：页面首次需 `?token=` 传一次（落 localStorage 后脱掉地址栏参数），之后靠它调 `/api/*`；master 与各 Profile token 都是完整凭据，换 `PROFILE_TOKENS_JSON` 后旧链接立即失效。
- **数据**：`data/life-assistant.db`。`schedules` 存模板、`occurrences` 存每次发生；周期账 `recurring_bills` 只存模板，到期靠挂一条循环待办提醒，`bill pay` 一步完成并按同一期幂等；`audit_log` 是历史遗留表（无写入方、无读取接口），`schedule.add` 不记账。
