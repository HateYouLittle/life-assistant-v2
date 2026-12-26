# AGENTS.md — life-assistant

个人生活助理 MCP 服务（单守护进程承载 MCP Streamable HTTP + 定时调度 + outbox 推送 + 运维探针，共用 SQLite）。
- 权威设计文档：`README.md`（中文）；工具用户语义：`skill/SKILL.md`
- 详细架构、迁移历史与边界契约见按需参考：`docs/engineering-notes.md`

## 1. Architecture
- `src/core/` — 框架层：database（SQLite STRICT/WAL/外键）、registry、`action-tool`（白名单分发）、jobs/job-runner、inflight、daemon.lock、security/auth/ratelimit、backup、notify/channels（仅 `webhook` 与 `log`）。
- `src/modules/` — 业务模块（`weather`/`holiday`/`schedule`/`bookkeeping`/`bills`/`notify`/`maintenance`），统一经 `src/modules/index.ts` 注册。
- `src/server/ops.ts` — `/healthz`、`/readyz`（1s 缓存）、`/metrics`、`/api/jobs`（Web 看板与 `/api/audit` 已移除）。
- 时区固定 `Asia/Shanghai`（`src/time.ts`）；库存 UTC ISO，本地日历日为 `YYYY-MM-DD`。

## 2. Verification Commands (Node.js >= 22.16)
```bash
npm run typecheck && npm run lint && npm run format:check && npm test && npm run build
```
- CI 顺序：`npm audit --omit=dev` → `typecheck` → `lint` → `format:check` → `test` → `build`。
- 单文件测试：`node --import tsx/esm --test tests/<file>.test.ts`；本机收尾加跑 `npm run skill:check`。
- `.env` 只会被 `start` / `dev` / `db:backup` / `db:cleanup:preview` / `db:restore` / `db:fingerprint` / `doctor` 及其 `dev:*` 变体通过 `--env-file-if-exists` 自动读取。

## 3. Conventions & Model Routing
- ESM + `verbatimModuleSyntax`：相对 import 必须带 `.js` 后缀，纯类型用 `import type`；Biome 2 空格 / 100 列，禁 `any` 与 `!`。
- 工具输出与提交信息（conventional 前缀）使用中文；技能变更只改 `skill/SKILL.md`，用 `npm run skill:sync` 生成副本。
- 规划/改核心并发或迁移用 `Neon High`；常规功能/单测用 `Neon Medium`。

## 4. Non-Negotiable Safety Rules
1. **模块隔离**：`src/core/` 与 `src/server/` 严禁 import `src/modules/*` 内部；非 MCP 入口一律走 `registry.invokeTool()`。
2. **参数白名单**：工具统一走 `defineActionTool`；注册层必须保留 `z.object(shape).passthrough()`，严禁让 zod 默认 strip 吃掉未知字段。
3. **测试隔离**：测试中严禁启动真实 daemon；HTTP 测试用 `createHttpHandler` + 端口 `0`；必配 `makeTestEnv()` / `cleanupTestEnv()`。
4. **外部接口与数据红线**：QWeather GeoAPI 禁缓存/批量落盘（例外：用户经 `weather locate` 显式选定的位置会作为该 Profile 的配置长期保存）、4xx 严禁重试；勿提交 `data*/` 与真实 `.env`；勿再给历史 `audit_log` 接新写入方；改锁/备份/迁移/停机/跨年假日/一次性待办逻辑前先读 `docs/engineering-notes.md`。
5. **发布边界**：严禁未经用户确认执行 `git push`。
