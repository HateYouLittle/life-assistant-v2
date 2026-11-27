import { statSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { type Context, Hono } from "hono";
import type { ResolvedConfig } from "../config.js";
import { createIdentityResolver, type Identity } from "../core/auth.js";
import { backupStatus } from "../core/backup.js";
import { pingDatabase, probeWritable } from "../core/database.js";
import {
  createJobRunStatsReader,
  type JobRunRow,
  lastJobRun,
  lastOkJobRun,
  recentJobRuns,
} from "../core/jobs.js";
import { logger, sanitizeLogText } from "../core/logger.js";
import { gaugeValue, incCounter, snapshotCounters } from "../core/metrics.js";
import {
  deliveryStatusCounts,
  failedRetryingDeliveryCount,
  notificationCount,
  oldestPendingDeliveryAt,
  oldestQueuedDeliveryAt,
} from "../core/notify.js";
import { qweatherUsage } from "../core/qweather.js";
import { envClientAddress } from "../core/ratelimit.js";
import { allJobs, type JobDef } from "../core/registry.js";

const require = createRequire(import.meta.url);
const VERSION = (require("../../package.json") as { version: string }).version;

/**
 * 运维端点：存活探针（`/healthz`）、就绪探针（`/readyz`）、Prometheus 文本指标（`/metrics`）
 * 以及供 `doctor --live` 查询定时任务新鲜度的只读接口（`/api/jobs`）。
 *
 * - `/healthz`、`/readyz` 不鉴权（外部监控/systemd 探针不持有凭据），也不返回任何个人数据；
 * - `/metrics`、`/api/jobs` 仅 master token 可访问（只认 `Authorization: Bearer`，不认 query token）。
 */

/**
 * WAL 超过这个字节数即判定不健康（512MB）。
 * 为什么是 512MB：正常 checkpoint 后 WAL 会回到 0 字节，长期维持数百 MB 说明 checkpoint
 * 一直被写锁挡住；此时磁盘占用与崩溃恢复时间都会失控，应当在长成故障前先被监控看见。
 */
export const READYZ_WAL_MAX_BYTES = 512 * 1024 * 1024;

/**
 * outbox 最老 `queued` 投递超过这个时长即判定不健康（30 分钟）。
 * 正常投递是秒级（drain 每 20s 一轮 + 发布后 100ms 去抖），30 分钟没有任何推进只可能是
 * 路由被停用/secret 缺失/进程假死 —— 都该让外部监控报警。
 */
export const READYZ_OUTBOX_MAX_AGE_MS = 30 * 60 * 1000;

/** `deliveries.status` 的全部取值（与 database.ts 的 CHECK 约束一致）：缺失状态也必须输出 0 行 */
const DELIVERY_STATUSES = ["queued", "sending", "sent", "failed", "fallback", "cancelled"] as const;

/**
 * 要导出的进程内计数器：与 incCounter 的调用点保持一致。
 * 未出现过的键必须补 0 —— 计数器是进程内存态（重启即归零），抓取端需要稳定的样本集合，
 * 否则 Grafana 上「指标消失」与「值为 0」分不清。
 */
const EXPORTED_COUNTERS = [
  "auth_failed_total",
  "auth_forbidden_total",
  "rate_limited_total",
] as const;

/**
 * Prometheus 文本格式的标签值转义：反斜杠、双引号、换行不转义会让抓取端直接解析失败
 * （整份响应作废，不只是这一行）。转义顺序必须是先反斜杠 —— 否则会把后面补出来的
 * 反斜杠再转义一次，产出 `\\"` 这种双倍转义。
 */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * 数字字面量：NaN/Infinity 不是合法 Prometheus 样本（抓取端会判为解析错误），
 * 统一降级成 fallback。浮点固定 3 位小数，避免 toExponential 产出 `1e-7` 这种
 * 合法但人读不了的形式；整数不带小数点（时间戳/字节数）。
 */
function num(value: number, fallback = 0): string {
  if (!Number.isFinite(value)) return String(fallback);
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

/** 文件字节数；文件不存在或 stat 失败（如 EACCES/EIO）按 0，不能让 stat 抛错打断整个抓取 */
function fileBytes(path: string): number {
  try {
    return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return 0;
  }
}

/** 各 job 最近一次成功运行的时刻（Unix 秒）；从未成功返回 0 */
function lastSuccessSeconds(db: DatabaseSync, jobName: string): number {
  // 先用 lastJobRun 取「最近一次运行」：它恰好成功时省掉第二次查询。
  // 但「最近一次失败」不等于「从未成功」—— 只按 lastJobRun 的 status 判定，会让
  // 昨天成功、今天失败的 job 显示成 0，监控于是误报「从未成功」并掩盖真实故障点。
  const latest = lastJobRun(db, jobName);
  const okRow: { started_at: string; finished_at: string | null } | undefined =
    latest?.status === "ok" ? latest : lastOkJobRun(db, jobName);
  if (okRow === undefined) return 0;
  // 成功时刻取 finished_at（「跑完并成功」才算成功）；老记录缺 finished_at 时退回 started_at
  const at = Date.parse(okRow.finished_at ?? okRow.started_at);
  return Number.isFinite(at) ? Math.floor(at / 1000) : 0;
}

/** 渲染 Prometheus 文本（version=0.0.4）。nowMs 由调用方注入，便于测试钉死时间口径 */
function metricsText(config: ResolvedConfig, db: DatabaseSync, nowMs: number): string {
  const lines: string[] = [];
  const gauge = (name: string, help: string, value: number): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${num(value)}`);
  };
  const counter = (name: string, help: string, value: number): void => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${num(value)}`);
  };

  // up 恒为 1：能渲染出这份响应就说明进程活着；「库还能不能写」由 /readyz 回答
  gauge("life_assistant_up", "进程存活（1=存活；进程内计数器重启后归零）", 1);

  const counters = snapshotCounters();
  for (const key of EXPORTED_COUNTERS) {
    counter(`life_assistant_${key}`, `进程内累计计数 ${key}`, counters[key] ?? 0);
  }

  const deliveryRows = deliveryStatusCounts(db);
  const deliveryCounts = new Map<string, number>(
    deliveryRows.map((row): [string, number] => [row.status, row.n]),
  );
  lines.push(
    "# HELP life_assistant_deliveries outbox 投递数（按状态）",
    "# TYPE life_assistant_deliveries gauge",
  );
  for (const status of DELIVERY_STATUSES) {
    lines.push(
      `life_assistant_deliveries{status="${status}"} ${num(deliveryCounts.get(status) ?? 0)}`,
    );
  }

  // 最老待投递：只算 queued/failed（sending 是在途、sent/cancelled 是终态）。
  // 口径用 next_attempt_at（与 /readyz 一致，P2-7）：静默时段/退避中的行只是「还没到点」，
  // 用 created_at 会让每个静默窗口把指标顶到 30 分钟以上，监控天天夜里报警。
  // 时间戳可能被手工改库写坏：解析失败或落在未来一律按 0，宁可少报积压也不误报。
  const oldestRow = oldestPendingDeliveryAt(db);
  const oldestMs = oldestRow?.oldest == null ? Number.NaN : Date.parse(oldestRow.oldest);
  gauge(
    "life_assistant_outbox_oldest_pending_seconds",
    "最老的 queued/failed 投递距今秒数（无待投为 0）",
    Number.isFinite(oldestMs) ? Math.max(0, (nowMs - oldestMs) / 1000) : 0,
  );

  // 多次重试仍失败的投递数：`outbox_oldest_pending_seconds` 改用 next_attempt_at 后，
  // 退避到几小时外的失败行在指标上会显示「不旧」—— 这个计数补上「投不出去」这个信号
  // （复审 T-1027-02d 观察 a 的漏报盲区）。
  gauge(
    "life_assistant_outbox_failed_retrying",
    "已重试 >=3 次仍失败的投递数（换 next_attempt_at 口径后用来兜住「投不出去」的漏报）",
    failedRetryingDeliveryCount(db),
  );

  // 通知总行数：保留策略会按天删行，因此不是单调递增的 counter，按 gauge 导出
  gauge(
    "life_assistant_notifications_total",
    "通知总行数（保留策略会删行，故为 gauge）",
    notificationCount(db),
  );

  // 每个注册 job 一行（未运行的 job 也要有样本，否则「任务消失」看不出来）
  lines.push(
    "# HELP life_assistant_job_last_success_timestamp_seconds 各 job 最近一次成功运行的完成时刻（Unix 秒；从未成功为 0）",
    "# TYPE life_assistant_job_last_success_timestamp_seconds gauge",
  );
  for (const { module, def } of allJobs()) {
    const job = escapeLabelValue(`${module}.${def.name}`);
    lines.push(
      `life_assistant_job_last_success_timestamp_seconds{job="${job}"} ${num(lastSuccessSeconds(db, def.name))}`,
    );
  }

  // 只走零开库口径（读 `<name>.verified` 旁车）：/metrics 会被监控高频抓取，不能为了
  // 「有没有可信校验」在每次抓取时打开备份库做 quick_check。
  const backup = backupStatus(config, nowMs, { sidecar: true });
  // 无备份为 -1（而不是 0）：0 会被误读成「刚刚备份过」，-1 在图上能一眼看出缺失
  gauge(
    "life_assistant_backup_latest_age_seconds",
    "最新规范备份距今秒数（无备份为 -1）",
    backup.ageHours === null ? -1 : backup.ageHours * 3600,
  );
  // 三态（复审 T-1027-02c 观察 c）：2=旁车可信（size/mtime/首尾指纹一致）、
  // 1=旁车存在但不可信（被复制/覆盖/等长改写）、0=没有旁车或没有备份。
  // 二值口径会把「没旁车」和「旁车说好但不可信」混成 0，排障时分不清。
  // 想确认「旁车说好、库其实坏了」，仍以 `doctor --live` 的现场开库为准。
  gauge(
    "life_assistant_backup_latest_verified",
    "最新规范备份的旁车状态（2=可信，1=存在但不可信，0=无旁车/无备份；深度校验见 doctor --live）",
    backup.sidecarState === "trusted" ? 2 : backup.sidecarState === "untrusted" ? 1 : 0,
  );

  // 超时僵尸数：>0 表示有 job handler 挂死、相关 job 正在被跳过。只靠 job_runs 的
  // skipped 无法区分「正常重叠跳过」与「僵尸永久停摆」，这个指标是唯一的直接信号。
  gauge(
    "life_assistant_job_zombies",
    "当前超时后仍在后台运行的 job handler 数量（>0 说明有任务卡死、相关任务在被跳过）",
    gaugeValue("job_zombies"),
  );

  gauge("life_assistant_db_bytes", "主库文件字节数", fileBytes(config.dbPath));
  // SQLite 的 WAL 文件名就是主库路径加 -wal 后缀；无 WAL（已 checkpoint/非 WAL 模式）为 0
  gauge(
    "life_assistant_wal_bytes",
    "WAL 文件字节数（无 WAL 为 0）",
    fileBytes(`${config.dbPath}-wal`),
  );

  // 当日上游请求数（含重试）：官方自 2027-02-01 起限制 API KEY 日请求量，用量必须可见
  gauge(
    "life_assistant_qweather_requests_today",
    "当日 QWeather 上游请求数（按本地日历日，重启后从库读回）",
    qweatherUsage().requests,
  );

  // 文本格式要求以换行结尾，否则最后一个样本可能被抓取端截断
  return `${lines.join("\n")}\n`;
}

/**
 * 最老 `queued` 投递的**到期时刻**（毫秒）；没有 queued 或时间戳不可解析返回 null（不误报卡住）。
 *
 * 用 `next_attempt_at` 而不是 `created_at`（P2-7）：静默时段的行会被 drain 推到窗口结束，
 * 用创建时刻判定会让每个静默窗口（常配 8h）在 30 分钟后必然报警；而 `next_attempt_at`
 * 在未来的行只是「还没到投递时间」，不是卡住。
 */
function oldestQueuedMs(db: DatabaseSync): number | null {
  try {
    const row = oldestQueuedDeliveryAt(db);
    if (row?.oldest == null) return null;
    const at = Date.parse(row.oldest);
    return Number.isFinite(at) ? at : null;
  } catch {
    // 探针绝不能因为一次查询异常变成 500（外部监控只会看到「探针坏了」）：
    // 读不出来就当作无法判定，库整体不可用的情况由可写探针兜住
    return null;
  }
}

/** 就绪判定的全部原因标识符（只给标识符，不带任何个人数据/计数，可安全暴露给外部监控） */
function readinessReasons(config: ResolvedConfig, db: DatabaseSync, nowMs: number): string[] {
  const reasons: string[] = [];
  const writable = probeWritable(db);
  if (!writable) reasons.push("db_not_writable");
  if (fileBytes(`${config.dbPath}-wal`) > READYZ_WAL_MAX_BYTES) reasons.push("wal_too_large");
  // 库写不进去时再查 outbox 只会撞同一个错误；db_not_writable 已经足够说明问题
  if (writable) {
    const oldest = oldestQueuedMs(db);
    if (oldest !== null && nowMs - oldest > READYZ_OUTBOX_MAX_AGE_MS)
      reasons.push("outbox_stalled");
  }
  return reasons;
}

export interface OpsAppOptions {
  /**
   * `/readyz` 结论的缓存时长（毫秒，默认 1000）。探针无鉴权且豁免限流，每次请求都
   * BEGIN IMMEDIATE + 多条查询；高频轮询会占满单进程事件循环（P2-15）。1s 内复用上次
   * 结论对「现在是否健康」没有实质影响。测试可传更小的值。
   */
  readyzCacheMs?: number;
  /**
   * 预计算摘要的身份解析器（或带请求级缓存的解析函数）：与 createHttpHandler 限流层共享，
   * 避免同一请求重复算 token 摘要。省略时按 config 构造一份。
   */
  resolveRequestIdentity?: (c: Context) => Identity | null;
}

interface JobRunSummary {
  status: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

interface JobDetailItem {
  module: string;
  name: string;
  cron: string;
  last_run: JobRunSummary | null;
  last_ok_at: string | null;
  failed_24h: number;
  recent_runs: JobRunSummary[];
}

function summarizeRun(row: JobRunRow): JobRunSummary {
  return {
    status: row.status,
    started_at: row.started_at,
    finished_at: row.finished_at,
    error: row.error,
  };
}

function jobCronExpr(def: JobDef): string {
  try {
    return typeof def.cron === "function" ? def.cron() : def.cron;
  } catch {
    return "(当前无法求值)";
  }
}

function jobDetails(db: DatabaseSync, nowMs: number = Date.now()): JobDetailItem[] {
  const since24h = new Date(nowMs - 24 * 3600 * 1000).toISOString();
  const readStats = createJobRunStatsReader(db, since24h);
  const items: JobDetailItem[] = allJobs().map(({ module, def }) => {
    const lastRun = lastJobRun(db, def.name);
    const stats = readStats(def.name);
    return {
      module,
      name: def.name,
      cron: jobCronExpr(def),
      last_run: lastRun === undefined ? null : summarizeRun(lastRun),
      last_ok_at: stats.lastOkStartedAt,
      failed_24h: stats.failed24h,
      recent_runs: recentJobRuns(db, { jobName: def.name, limit: 3 }).map(summarizeRun),
    };
  });
  return items.sort((a, b) =>
    a.module === b.module ? a.name.localeCompare(b.name) : a.module.localeCompare(b.module),
  );
}

export function createOpsApp(
  config: ResolvedConfig,
  db: DatabaseSync,
  opts: OpsAppOptions = {},
): Hono {
  const app = new Hono();
  const fallbackResolver =
    opts.resolveRequestIdentity === undefined
      ? createIdentityResolver(config.webApiToken, config.profileTokens)
      : null;

  // no-store 逐路由设置，而不用 app.use("*")：避免作为子应用挂载时顺带污染其它同级路由。
  const NO_STORE = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } as const;

  const requireMaster = (c: Context, routeLabel: string): Response | null => {
    // 只认 Authorization 头，不接受 ?token=：运维凭据不应出现在 URL/反代访问日志里。
    const identity =
      opts.resolveRequestIdentity !== undefined
        ? opts.resolveRequestIdentity(c)
        : (fallbackResolver?.resolve(c.req.header("Authorization")) ?? null);
    if (identity === null) {
      incCounter("auth_failed_total");
      logger.warn(
        `鉴权失败: ${sanitizeLogText(routeLabel, 80)} from ${sanitizeLogText(envClientAddress(c.env, config.trustProxy), 100)}`,
      );
      return c.json({ error: "unauthorized" }, 401, NO_STORE);
    }
    if (identity.kind === "profile") {
      incCounter("auth_forbidden_total");
      return c.json(
        { error: "forbidden", message: "运维接口仅 master token 可访问（WEB_API_TOKEN）" },
        403,
        NO_STORE,
      );
    }
    return null;
  };

  // 存活探针：不鉴权、不查明细，只回答「进程还在、库还开着」。
  app.get("/healthz", (c) => {
    let healthy = db.isOpen;
    if (healthy) {
      try {
        healthy = pingDatabase(db);
      } catch {
        healthy = false;
      }
    }
    return c.json(
      { ok: healthy, version: VERSION, uptime_s: Math.floor(process.uptime()) },
      healthy ? 200 : 503,
      NO_STORE,
    );
  });

  app.get("/api/jobs", (c) => {
    const denied = requireMaster(c, "/api/jobs");
    if (denied !== null) return denied;
    return c.json({ items: jobDetails(db) }, 200, NO_STORE);
  });

  app.get("/metrics", (c) => {
    const denied = requireMaster(c, "/metrics");
    if (denied !== null) return denied;
    return c.body(metricsText(config, db, Date.now()), 200, {
      ...NO_STORE,
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    });
  });

  // 就绪探针：不鉴权（外部监控不该持有 token），也只回答健康与否 ——
  // 不返回计数/年龄/库路径，避免把个人数据或主机细节暴露给无凭据的调用方。
  // 探针结论缓存：/readyz 无鉴权、豁免限流，却每次都要 BEGIN IMMEDIATE + 若干查询。
  // 公网/反代后任意客户端都能高频打它，单进程事件循环会被同步 SQLite 探针占满，
  // 挤占 cron 与 outbox（P2-15）。缓存窗口内直接复用上次结论，成本降到一次 Map 读取。
  const readyzCacheMs = opts.readyzCacheMs ?? 1000;
  let readyzCache: { at: number; reasons: string[] } | null = null;
  app.get("/readyz", (c) => {
    const nowMs = Date.now();
    if (readyzCache === null || nowMs - readyzCache.at >= readyzCacheMs) {
      readyzCache = { at: nowMs, reasons: readinessReasons(config, db, nowMs) };
    }
    const reasons = readyzCache.reasons;
    if (reasons.length === 0) return c.json({ ok: true }, 200, NO_STORE);
    return c.json({ ok: false, reasons }, 503, NO_STORE);
  });

  return app;
}
