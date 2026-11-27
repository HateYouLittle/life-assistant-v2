import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { getRequestListener } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { DateTime } from "luxon";
import cron from "node-cron";
import { z } from "zod";
import { bindHost, loadConfig, parseProfileId, type ResolvedConfig, urlHost } from "./config.js";
import {
  bearerToken,
  createIdentityResolver,
  type Identity,
  tokenFingerprint,
} from "./core/auth.js";
import { openDatabase } from "./core/database.js";
import { createInFlightTracker, type InFlightTracker, waitWithTimeout } from "./core/inflight.js";
import { createJobRunner, type JobRunner } from "./core/job-runner.js";
import { CATCHUP_POLICY, markInterruptedJobRuns, runStartupCatchups } from "./core/jobs.js";
import { acquireDaemonLock } from "./core/lock.js";
import { logger, maskSensitiveUrl, sanitizeLogText, setLogLevel } from "./core/logger.js";
import { incCounter } from "./core/metrics.js";
import { cancelPendingDrain, createServices, drainDue, waitForDrain } from "./core/notify.js";
import {
  bumpQweatherUsage,
  readQweatherUsage,
  seedQweatherUsage,
  setQweatherUsageSink,
} from "./core/qweather.js";
import { clientAddress, FixedWindowLimiter } from "./core/ratelimit.js";
import {
  allJobs,
  allTools,
  errorMessage,
  fail,
  getModules,
  initRuntime,
  type JobDef,
  type ToolContext,
} from "./core/registry.js";
import { applySecureUmask, createRequestGuard, hardenDataDir } from "./core/security.js";
import { ensureProfile, pruneCache } from "./core/settings.js";
import { registerAllModules } from "./modules/index.js";
import { createOpsApp } from "./server/ops.js";
import { now, TZ } from "./time.js";

const require = createRequire(import.meta.url);
const VERSION = (require("../package.json") as { version: string }).version;

interface Session {
  profileId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  /** 最后访问时间（ms）：用于回收孤立会话 */
  lastSeen: number;
}

/** 空闲会话回收阈值；stdio 壳不会发 DELETE，只靠 TTL/上限兜底 */
const SESSION_IDLE_MS = 2 * 3600 * 1000;
const MAX_SESSIONS = 200;
/** 停机时等待在途 cron job / tick 的上限（它们可能正在发布通知） */
const JOB_SHUTDOWN_WAIT_MS = 10_000;
/** 停机时等在途 HTTP/MCP 请求收敛的上界：写工具可能发通知（webhook 单次 10s 超时），取 8s */
const HTTP_SHUTDOWN_WAIT_MS = 8_000;

interface SessionStore {
  sessions: Map<string, Session>;
  profileIdFor(sessionId: string, fallback: string): string;
  sweep(nowMs?: number): number;
  closeStandaloneSse(): void;
  closeAll(): void;
}

function createSessionStore(): SessionStore {
  const sessions = new Map<string, Session>();
  const drop = (sessionId: string, session: Session): void => {
    sessions.delete(sessionId);
    session.server.close().catch((e) => logger.debug(`关闭 MCP 会话失败: ${errorMessage(e)}`));
  };
  return {
    sessions,
    profileIdFor(sessionId: string, fallback: string): string {
      return sessions.get(sessionId)?.profileId ?? fallback;
    },
    sweep(nowMs: number = Date.now()): number {
      let removed = 0;
      for (const [id, session] of sessions) {
        if (nowMs - session.lastSeen > SESSION_IDLE_MS) {
          drop(id, session);
          removed += 1;
        }
      }
      if (sessions.size > MAX_SESSIONS) {
        const oldest = [...sessions.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
        for (const [id, session] of oldest.slice(0, sessions.size - MAX_SESSIONS)) {
          drop(id, session);
          removed += 1;
        }
      }
      if (removed > 0) logger.debug(`回收 MCP 会话 ${removed} 个，当前 ${sessions.size} 个`);
      return removed;
    },
    closeStandaloneSse(): void {
      for (const session of sessions.values()) {
        session.transport.closeStandaloneSSEStream();
      }
    },
    closeAll(): void {
      for (const [id, session] of [...sessions]) drop(id, session);
    },
  };
}

async function buildMcpServer(
  profileId: string,
  db: DatabaseSync,
  config: ResolvedConfig,
  store: SessionStore,
): Promise<{ server: McpServer; transport: StreamableHTTPServerTransport }> {
  const server = new McpServer({ name: "life-assistant", version: VERSION });
  const services = createServices(db, config);
  for (const { def } of allTools()) {
    server.registerTool(
      def.name,
      {
        description: def.description,
        // passthrough 而不是裸 shape：SDK 会用 z.object(shape) 校验并**只把解析结果**交给回调，
        // 默认的 strip 会把未知字段吃掉，模块里的「未知字段」白名单就永远不会触发。
        // 放开后多余键原样进 handler，由它按 action 给出中文报错（与 invokeTool 同一口径）。
        inputSchema: z.object(def.inputSchema).passthrough(),
      },
      async (args, extra) => {
        const ctx: ToolContext = {
          profileId:
            extra.sessionId !== undefined
              ? store.profileIdFor(extra.sessionId, profileId)
              : profileId,
          db,
          config,
          services,
        };
        try {
          return await def.handler(args as Record<string, unknown>, ctx);
        } catch (e) {
          return fail(errorMessage(e));
        }
      },
    );
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sessionId) => {
      // 会话真正 initialize 成功后再登记 Profile：
      // 1) 纯 pull / 只读型 Profile 在 initialize 返回时即已落库，能收到简报也能被转账本；
      // 2) 非 initialize 的无效请求被 transport 拒绝时不会触发此回调，避免制造幽灵 Profile。
      ensureProfile(db, profileId);
      store.sessions.set(sessionId, { profileId, server, transport, lastSeen: Date.now() });
    },
    onsessionclosed: (sessionId) => {
      store.sessions.delete(sessionId);
      logger.debug(`MCP 会话关闭: ${sessionId}`);
    },
  });
  await server.connect(transport);
  return { server, transport };
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
} as const;

async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
  config: ResolvedConfig,
  store: SessionStore,
  resolveReqIdentity: (req: IncomingMessage) => Identity | null,
): Promise<void> {
  // 只接受 Authorization: Bearer。/mcp 不接受 ?token= —— URL 会进入访问日志、
  // 浏览器历史与 Referer，凭据不应出现在那里。
  //
  // 身份解析：配了 PROFILE_TOKENS_JSON 时，Profile token 直接绑定该 Profile
  // （不再信任 X-Hermes-Profile 自报）；master token 仍可按头切换（运维/兼容旧部署）。
  const identity = resolveReqIdentity(req);
  if (identity === null) {
    incCounter("auth_failed_total");
    // 来源在 TRUST_PROXY=1 时取自 X-Forwarded-For：净化+截断后再落单行日志。
    logger.warn(
      `鉴权失败: /mcp from ${sanitizeLogText(clientAddress(req, config.trustProxy), 100)}（master/Profile token 均不匹配）`,
    );
    res.writeHead(401, { "Content-Type": "application/json", ...SECURITY_HEADERS });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32001,
          message: "unauthorized：/mcp 需要 Authorization: Bearer <Profile token 或 WEB_API_TOKEN>",
        },
        id: null,
      }),
    );
    return;
  }

  const headerSession = req.headers["mcp-session-id"];
  if (typeof headerSession === "string" && headerSession !== "") {
    const session = store.sessions.get(headerSession);
    if (session === undefined) {
      res.writeHead(404, { "Content-Type": "application/json", ...SECURITY_HEADERS });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Session not found（daemon 可能已重启或会话已回收，请重新 initialize）",
          },
          id: null,
        }),
      );
      return;
    }
    // 会话 id 是随机 UUID，但仍要校验身份与创建会话时的 Profile 一致：
    // 否则拿到别人会话 id 的 Profile token 可以借道读写他人数据。
    if (identity.kind === "profile" && identity.profileId !== session.profileId) {
      incCounter("auth_forbidden_total");
      // session id 来自请求头（理论上可控文本）：净化+截断后再拼日志。
      logger.warn(
        `鉴权失败: /mcp 会话 ${sanitizeLogText(headerSession, 80)} 属于 ${session.profileId}，但当前 token 绑定 ${identity.profileId}`,
      );
      res.writeHead(403, { "Content-Type": "application/json", ...SECURITY_HEADERS });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "forbidden：会话与 token 所属 Profile 不一致，请重新 initialize",
          },
          id: null,
        }),
      );
      return;
    }
    session.lastSeen = Date.now();
    await session.transport.handleRequest(req, res);
    return;
  }

  const rawProfile = req.headers["x-hermes-profile"];
  let profileId = config.deploymentProfile;
  if (identity.kind === "profile") {
    // Profile token 是强绑定：忽略（并记 debug）调用方自报的头，避免越权。
    profileId = identity.profileId;
    if (typeof rawProfile === "string" && rawProfile !== "" && rawProfile !== profileId) {
      // 自报头同样是请求可控文本：debug 日志也净化，避免控制字符/超长内容进日志。
      logger.debug(
        `Profile token 绑定 ${identity.profileId}，忽略 X-Hermes-Profile=${sanitizeLogText(rawProfile, 80)}`,
      );
    }
  } else if (typeof rawProfile === "string" && rawProfile !== "") {
    try {
      profileId = parseProfileId(rawProfile, "X-Hermes-Profile");
    } catch (e) {
      // 客户端头非法属于请求错误（400），不应落到 500 被当成服务端故障
      res.writeHead(400, { "Content-Type": "application/json", ...SECURITY_HEADERS });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32602, message: `invalid params: ${errorMessage(e)}` },
          id: null,
        }),
      );
      return;
    }
  }
  const { server, transport } = await buildMcpServer(profileId, db, config, store);
  await transport.handleRequest(req, res);
  const sessionId = transport.sessionId;
  if (typeof sessionId === "string" && sessionId !== "") {
    const existing = store.sessions.get(sessionId);
    if (existing !== undefined) {
      existing.lastSeen = Date.now();
    } else {
      store.sessions.set(sessionId, { profileId, server, transport, lastSeen: Date.now() });
    }
    logger.info(`MCP 会话建立: ${sessionId} (profile=${profileId})`);
    store.sweep();
    return;
  }
  // 未建立会话（典型：缺 mcp-session-id 的非 initialize 请求，被 transport 直接拒绝）：
  // 这个 server/transport 没有任何地方持有它，必须就地释放，否则每次这类请求都会泄漏一份。
  await server.close().catch((e) => logger.debug(`关闭未建立的 MCP 会话失败: ${errorMessage(e)}`));
}

function isMcpPath(url: string): boolean {
  return url === "/mcp" || url.startsWith("/mcp?") || url.startsWith("/mcp/");
}

/**
 * 探针豁免限流的路径判定：只认**精确路径**（允许带 query）。
 *
 * 为什么不能用前缀：`req.url` 是原始请求行，`/healthz/../api/status` 或 `%2e%2e`
 * 形态在 Hono 侧会被归一化到真实业务路由，但前缀匹配仍会把它当成探针而整段跳过
 * 限流（Round4 终审实测可无限打 `/api/*` 并放大鉴权失败日志）。`/healthzzz`
 * 这类只多花一次 404 的旧观察也一并收紧。
 */
function isProbeExemptPath(url: string): boolean {
  const queryAt = url.indexOf("?");
  const pathname = queryAt < 0 ? url : url.slice(0, queryAt);
  return pathname === "/healthz" || pathname === "/readyz";
}

/** HTTP 入口（/mcp 走 MCP，其余走运维端点）；导出以便不启动调度器即可测试 */
export interface HttpHandlerHooks {
  /**
   * 在途请求追踪（P2-8）。MCP 请求按 **handler Promise** 计（工具执行本身），
   * 其余请求按响应结束/连接关闭计 —— MCP 的 SSE 长连接不参与，避免停机白等。
   */
  inFlight?: InFlightTracker;
}

/** 可直接传给 http.createServer，并附带实例隔离的会话生命周期方法（避免全局单例串扰） */
export interface HttpHandler {
  (req: IncomingMessage, res: ServerResponse): void;
  sweepSessions(nowMs?: number): number;
  closeStandaloneSse(): void;
  closeSessions(): void;
}

export function createHttpHandler(
  config: ResolvedConfig,
  db: DatabaseSync,
  hooks: HttpHandlerHooks = {},
): HttpHandler {
  const store = createSessionStore();
  // 预计算配置 token 摘要 + 单请求级缓存：限流层与业务路由共享同一份解析结果，
  // 同一 HTTP 请求最多对传入 Bearer token 做一次 SHA-256。
  const identityResolver = createIdentityResolver(config.webApiToken, config.profileTokens);
  const requestIdentityCache = new WeakMap<IncomingMessage, Identity | null>();
  const resolveReqIdentity = (req: IncomingMessage): Identity | null => {
    if (requestIdentityCache.has(req)) {
      return requestIdentityCache.get(req) ?? null;
    }
    const resolved = identityResolver.resolve(req.headers.authorization);
    requestIdentityCache.set(req, resolved);
    return resolved;
  };

  // 运维端点（/healthz、/readyz、/metrics、/api/jobs）与 /mcp 共享 createHttpHandler 的 Host/Origin 守卫与限流。
  const app = createOpsApp(config, db, {
    resolveRequestIdentity: (c) => {
      const incoming = (c.env as { incoming?: IncomingMessage } | null | undefined)?.incoming;
      if (incoming !== undefined) return resolveReqIdentity(incoming);
      return identityResolver.resolve(c.req.header("Authorization"));
    },
  });
  const honoListener = getRequestListener(app.fetch);
  // Host/Origin 守卫：/mcp 与运维端点都没有 CSRF token，浏览器跨站请求（含 DNS rebinding：
  // 攻击者把域名解析到 127.0.0.1）会带着伪造 Host 直接访问。没有 Origin 的
  // 非浏览器客户端（Hermes/CLI/curl）照常放行。
  const guard = createRequestGuard(config);
  // 固定窗口限流：公网暴露后的兜底，避免一个来源把服务打满。
  // 双层计数：
  // - IP 桶对**每个**请求都计数：未鉴权 / 无效凭据 / 伪造 Bearer 都只能落在这里，
  //   不能靠轮换 token 换桶；
  // - 鉴权通过且带 Bearer 时才额外按 token 指纹计一层：同一人跨 IP 共用一个身份桶，
  //   不同人互不牵连。
  // /healthz 与 /readyz 不参与限流；/metrics 与业务接口同口径仍受限。
  const limiter = new FixedWindowLimiter(config.rateLimitPerMinute, 60_000);
  const handler = ((req: IncomingMessage, res: ServerResponse) => {
    const verdict = guard(req);
    if (!verdict.ok) {
      res.writeHead(verdict.status, {
        "Content-Type": "application/json; charset=utf-8",
        ...SECURITY_HEADERS,
      });
      res.end(JSON.stringify({ ok: false, error: verdict.body }));
      return;
    }
    const url = req.url ?? "/";
    if (config.rateLimitPerMinute > 0 && !isProbeExemptPath(url)) {
      const ipDecision = limiter.take(`ip:${clientAddress(req, config.trustProxy)}`);
      let denied: { allowed: boolean; retryAfterMs: number } | null = !ipDecision.allowed
        ? ipDecision
        : null;
      if (denied === null) {
        const presented = bearerToken(req.headers.authorization);
        const identity = presented === undefined ? null : resolveReqIdentity(req);
        const tokenDecision =
          presented === undefined || identity === null
            ? { allowed: true, retryAfterMs: 0 }
            : limiter.take(`t:${tokenFingerprint(presented)}`);
        if (!tokenDecision.allowed) denied = tokenDecision;
      }
      if (denied !== null) {
        incCounter("rate_limited_total");
        logger.warn(
          `请求过于频繁，已限流: ${req.method ?? ""} ${maskSensitiveUrl(url)} from ${sanitizeLogText(clientAddress(req, config.trustProxy), 100)}`,
        );
        res.writeHead(429, {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": String(Math.max(1, Math.ceil(denied.retryAfterMs / 1000))),
          ...SECURITY_HEADERS,
        });
        res.end(JSON.stringify({ ok: false, error: "too many requests" }));
        return;
      }
    }
    if (req.url !== undefined && isMcpPath(req.url)) {
      // MCP 按 handler Promise 追踪（工具执行真正结束才算完），不跟 GET SSE 长连接走
      const done = req.method === "GET" ? undefined : hooks.inFlight?.begin();
      handleMcp(req, res, db, config, store, resolveReqIdentity)
        .catch((e) => {
          logger.error(`MCP 请求处理失败: ${errorMessage(e)}`);
          if (!res.writableEnded) {
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "application/json", ...SECURITY_HEADERS });
              res.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  error: { code: -32603, message: "Internal error" },
                  id: null,
                }),
              );
            } else {
              res.end();
            }
          }
        })
        .finally(() => done?.());
      return;
    }
    // 其余（/healthz /readyz /metrics /api/jobs）都是短响应：按响应结束/连接关闭计
    const done = hooks.inFlight?.begin();
    if (done !== undefined) res.once("close", done);
    honoListener(req, res);
  }) as HttpHandler;
  handler.sweepSessions = (nowMs?: number) => store.sweep(nowMs);
  handler.closeStandaloneSse = () => store.closeStandaloneSse();
  handler.closeSessions = () => store.closeAll();
  return handler;
}

export interface DaemonHandle {
  /** 停止调度与投递、关闭 HTTP 与数据库（内嵌启动/测试用） */
  stop(): Promise<void>;
}

/**
 * 是否对该 job 开启 node-cron 的「错过触发回放」（`recoverMissedExecutions`）。
 *
 * 背景（P2-14）：node-cron 是 1s 轮询 + 秒级匹配，进程内出现 >60s 的同步阻塞
 * （大导入 / VACUUM / GC 长停顿）时，被跨过的那一分钟在 `recoverMissedExecutions: false`
 * （3.0.3 默认）下被**静默丢弃**：既没有 job_runs 行也没有日志，进程内不补发。
 *
 * 为什么只对 `CATCHUP_POLICY` 白名单开放：白名单里的 job 本来就是「允许迟到的补发」的
 * （启动补发已按同一份表判定，且都有 dedupeKey / 幂等实现）。开启回放后 node-cron 会把
 * 阻塞期间**每一个匹配到的秒**都回放一次（见 scheduler.js 的 i 循环），因此：
 * - 同一 job 名的回放不会重叠执行：`createJobRunner` 的 `busy` 是同步 check-and-set，
 *   同一轮里第 2..n 次触发直接记 `skipped`（有 job_runs 行，可查）；
 * - 通知类 job 的重复推送由 outbox 的 dedupeKey 兜住；清理/备份类本身幂等；
 * - 非白名单 job（含每分钟的 `tick`）保持默认 false —— 它们的语义不允许「迟到的补跑」，
 *   而且 tick 回放会在一次事件循环里堆出多次「补扫」。
 */
export function recoverMissedExecutionsFor(jobKey: string): boolean {
  return Object.hasOwn(CATCHUP_POLICY, jobKey);
}

/**
 * 把 node-cron 回调参数解析成「这次触发对应的原定时刻」：
 * - 返回 `null`：正常到点触发（匹配到的就是当前这一分钟）；
 * - 返回 DateTime（TZ 时区）：**回放的错过触发**，值是被跨过的那一分钟。
 *
 * node-cron 的 `TimeMatcher.apply()` 把瞬间按 `timezone` 格式化成墙钟字符串、再用
 * `new Date(...)` 按**系统本地时区**解析后交给回调，因此回调参数的「年月日时分」
 * 恰好是 TZ 墙钟 —— 用它们按 TZ 重新组装，才能与 `now()`（luxon，TZ）比较，
 * 不受进程 TZ 是否等于 TZ 常量影响（服务器跑 UTC 时直接比 epoch 会整体错 8 小时）。
 *
 * 5 段表达式的秒字段被 node-cron 补成 `0`，所以「匹配到的分钟 < 当前分钟」等价于
 * 「这次是补跑过去某一分钟」，不会把「同一分钟内晚 1 秒的检测」误判成补跑。
 */
export function matchedFireSlot(matched: unknown, firedAt: DateTime): DateTime | null {
  if (!(matched instanceof Date) || Number.isNaN(matched.getTime())) return null;
  const wall = DateTime.fromObject(
    {
      year: matched.getFullYear(),
      month: matched.getMonth() + 1,
      day: matched.getDate(),
      hour: matched.getHours(),
      minute: matched.getMinutes(),
    },
    { zone: TZ },
  );
  if (!wall.isValid) return null;
  return wall < firedAt.startOf("minute") ? wall : null;
}

/**
 * 注册一个 job 的 cron 任务。
 *
 * 抽成导出函数有两个目的：① 让 `startDaemon` 的循环只剩一行；② 测试可以直接驱动回调
 * （`task.now(<伪造的匹配时刻>)`）与断言注册选项，不必真的等到整分钟。
 * `opts.scheduled=false` 只注册不启动调度器，测试里不留定时器。
 */
export function scheduleJobCron(
  module: string,
  def: JobDef,
  expr: string,
  jobRunner: JobRunner,
  opts: { scheduled?: boolean } = {},
): cron.ScheduledTask {
  const recover = recoverMissedExecutionsFor(`${module}.${def.name}`);
  /**
   * 已处理过的触发时刻（分钟粒度，毫秒）。
   *
   * node-cron 3.0.3 在开启回放后会把 `lastExecution` 归零到秒（`date_tmp.setMilliseconds(0)`），
   * 于是**同一个匹配秒**会在相邻两次轮询里各发一次（第 2 次走 i=1 的回放分支）——
   * 对 5 段表达式就是「同一分钟的触发跑两遍」，且两次相隔约 1s（同名互斥挡不住已经跑完的
   * 快任务）。这个守卫保证「同一个触发时刻最多执行一次」，是本项敢开回放的前提。
   */
  let lastSlotMs: number | null = null;
  return cron.schedule(
    expr,
    (matched?: unknown) => {
      const firedAt = now();
      // 回放时才判「补跑」：非白名单 job 即便收到一个过去时刻的匹配（理论上不会发生），
      // 也按普通触发处理，语义与开启本特性前完全一致。
      const slot = recover ? matchedFireSlot(matched, firedAt) : null;
      // 补跑把**原定时刻**交给 handler 与 job_runs，与启动补发（runStartupCatchups）同口径：
      // 早报/晚报/调休都按这个时刻取业务日期，晚了 2 分钟不该换成另一天的数据。
      const at = slot ?? firedAt;
      const slotKey = at.startOf("minute").toMillis();
      if (lastSlotMs !== null && slotKey === lastSlotMs) {
        logger.debug(
          `定时任务 ${module}.${def.name} 忽略重复触发：同一分钟（${at.toFormat("yyyy-LL-dd HH:mm")}）已处理`,
        );
        return;
      }
      lastSlotMs = slotKey;
      if (slot !== null) {
        logger.info(
          `定时任务 ${module}.${def.name} 补跑错过的触发：原定 ${slot.toFormat("yyyy-LL-dd HH:mm")}，实际 ${firedAt.toFormat("HH:mm:ss")}`,
        );
      }
      void jobRunner.run(`job:${def.name}`, () => def.handler(at), {
        module,
        jobName: def.name,
        // job_runs.trigger 的 CHECK 只允许 cron/startup/catchup/manual（schema v5）：
        // 新增枚举值要重建表 + 升 schema 版本，超出本项范围，因此补跑复用 `catchup`
        // （语义就是「补上错过的触发」）。与普通触发靠 trigger 区分，与启动补发靠
        // scheduled_for（原定时刻）与 started_at 的间隔区分。
        trigger: slot === null ? "cron" : "catchup",
        // job_runs 的时间口径是 UTC ISO（字符串比较即时间比较）：本地 +08:00 偏移串
        // 与 Z 串做字典序会得出错误结论，必须显式转 UTC。
        scheduledFor: at.toUTC().toISO() ?? "",
      });
    },
    {
      timezone: TZ,
      recoverMissedExecutions: recover,
      ...(opts.scheduled === undefined ? {} : { scheduled: opts.scheduled }),
    },
  );
}

export async function startDaemon(env: NodeJS.ProcessEnv = process.env): Promise<DaemonHandle> {
  const config = loadConfig(env);
  setLogLevel(config.logLevel);
  // 若配置了 QWeather JWT，启动阶段立即校验私钥可读性与 Ed25519 PKCS8 格式，
  // 避免配错路径或权限后服务正常启动、直到次日早报才炸。
  if (config.qweatherAuth?.mode === "jwt") {
    config.qweatherAuth.signer.token();
  }
  mkdirSync(config.dataDir, { recursive: true });
  // 单实例锁必须在任何写库动作之前：两个 daemon 同时跑会让 outbox 重复投递、定时任务
  // 重复触发。历史上只靠「端口被占」兜底，但占端口之前的窗口已经能写库。
  const lock = acquireDaemonLock(config.dataDir);
  // 数据目录与库文件在写之前收紧权限：默认 umask 022 会留下 0644 的库/备份，
  // 同机其它用户可读个人账目与通知正文。
  applySecureUmask();
  let db: DatabaseSync;
  try {
    hardenDataDir(config.dataDir, config.dbPath, config.backupDir);
    // 老库升级 schema 前先 VACUUM 一份 pre-v 快照；备份失败宁可不启动（见 core/database）
    db = openDatabase(config.dbPath, { backupDir: config.backupDir });
  } catch (e) {
    lock.release();
    throw e;
  }

  let httpServer: ReturnType<typeof createServer>;
  let requestHandler: HttpHandler;
  let jobRunner: JobRunner;
  let inFlightHttp: InFlightTracker;
  let jobSpecs: { module: string; def: JobDef; expr: string }[];
  try {
    // 上次进程退出时仍处于 running 的记录一律标 failed，否则状态页会永远显示「运行中」
    const interruptedRuns = markInterruptedJobRuns(db);
    if (interruptedRuns > 0) logger.warn(`已把 ${interruptedRuns} 条中断的 job 运行记录标记为失败`);
    // QWeather 用量计量：先把今天的计数读回内存（重启不清零），之后每次出网自增并落库
    seedQweatherUsage(readQweatherUsage(db));
    setQweatherUsageSink((day) => bumpQweatherUsage(db, day));
    initRuntime({ db, config, services: createServices(db, config) });
    registerAllModules();

    // 在途 HTTP/MCP 请求追踪（P2-8）：停机时先拒绝新请求、再等在途收敛，最后才关库。
    // `httpServer.close()` 只停止 accept，keep-alive 上的 MCP 长连接仍能发新请求。
    inFlightHttp = createInFlightTracker();
    requestHandler = createHttpHandler(config, db, { inFlight: inFlightHttp });
    httpServer = createServer((req, res) => {
      if (inFlightHttp.closed) {
        // 停机窗口内的新请求直接 503，并明确 Connection: close，让客户端重试到新实例
        res.writeHead(503, {
          "Content-Type": "application/json; charset=utf-8",
          Connection: "close",
          ...SECURITY_HEADERS,
        });
        res.end(JSON.stringify({ ok: false, error: "shutting down" }));
        return;
      }
      try {
        requestHandler(req, res);
      } catch (e) {
        logger.error(`请求处理异常: ${errorMessage(e)}`);
        if (!res.writableEnded) {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json", ...SECURITY_HEADERS });
            res.end(JSON.stringify({ ok: false, error: "internal error" }));
          } else {
            res.end();
          }
        }
      }
    });

    // job 互斥执行 + 运行记录：见 core/job-runner.ts（P1-3 修 busy 泄漏）。
    // inFlightJobs 是停机时等待收敛的在途 Promise（按 name 存）。
    jobRunner = createJobRunner(db, { timeoutMs: config.jobTimeoutMs });

    // 先把所有 cron 表达式校验完（纯计算，不注册定时器）：配置错误必须在监听之前暴露。
    jobSpecs = allJobs().map(({ module, def }) => {
      const expr = typeof def.cron === "function" ? def.cron() : def.cron;
      if (!cron.validate(expr)) throw new Error(`Job ${def.name} 的 cron 不合法: ${expr}`);
      return { module, def, expr };
    });

    // 监听成功之前不得装配任何定时器（信号处理同理）：端口被占 —— systemd Restart=always
    // 重启时的常见情形 —— 会让旧实现留下一个「启动失败但不退出」的僵尸实例，它的 20s drain
    // 会把在跑实例正处于 sending 的投递复位重投（recoverStaleSending），同一条通知推两次。
    // listen 用主机必须剥掉 IPv6 方括号（`[::1]` → `::1`），否则 Node 解析失败拒绝启动
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.port, bindHost(config.host), () => resolve());
    });
  } catch (e) {
    setQweatherUsageSink(null);
    db.close();
    lock.release();
    throw e;
  }

  const inFlightJobs = jobRunner.inFlight;
  async function tickAll(at: DateTime): Promise<void> {
    for (const module of getModules()) {
      if (module.tick === undefined) continue;
      try {
        await module.tick(at);
      } catch (e) {
        logger.error(`模块 ${module.name} tick 失败: ${errorMessage(e)}`);
      }
    }
  }

  /**
   * node-cron 会把回调里抛出的同步异常吞掉（emit('task-failed')，没人监听就彻底静默，
   * 见 node_modules/node-cron/src/task.js）。jobRunner.run 已经不会向调用方抛出，
   * 这里再挂一个监听作为最后一道兜底：任何漏网异常至少进日志，而不是零痕迹。
   */
  const watchCronTask = (task: cron.ScheduledTask, label: string): cron.ScheduledTask => {
    task.on("task-failed", (e: unknown) => {
      logger.error(`定时任务 ${label} 触发异常: ${errorMessage(e)}`);
    });
    return task;
  };

  const tasks: cron.ScheduledTask[] = [];
  for (const { module, def, expr } of jobSpecs) {
    const task = scheduleJobCron(module, def, expr, jobRunner);
    tasks.push(watchCronTask(task, `${module}.${def.name}`));
    logger.info(
      `注册定时任务 ${module}.${def.name}: "${expr}" (${TZ})${
        recoverMissedExecutionsFor(`${module}.${def.name}`) ? "（开启错过触发回放）" : ""
      }`,
    );
  }
  tasks.push(
    watchCronTask(
      cron.schedule("* * * * *", () => void jobRunner.run("tick", () => tickAll(now())), {
        timezone: TZ,
      }),
      "tick",
    ),
  );
  const drainTimer = setInterval(() => {
    void drainDue(db, config).catch((e) => logger.error(`outbox drain 失败: ${errorMessage(e)}`));
    try {
      const pruned = pruneCache(db);
      if (pruned > 0) logger.debug(`清理过期缓存 ${pruned} 条`);
    } catch (e) {
      logger.warn(`清理缓存失败: ${errorMessage(e)}`);
    }
    requestHandler.sweepSessions();
  }, 20_000);

  logger.info(
    `life-assistant daemon v${VERSION} 就绪: http://${urlHost(config.host)}:${config.port}`,
  );
  logger.info(
    `MCP 端点: http://${urlHost(config.host)}:${config.port}/mcp  数据目录: ${config.dataDir}`,
  );
  const authEnabled =
    config.webApiToken !== undefined || Object.keys(config.profileTokens).length > 0;
  logger.info(
    `已注册 ${allTools().length} 个工具、${allJobs().length} 个定时任务、${getModules().length} 个模块` +
      (authEnabled ? "（已启用 token 鉴权）" : "（未启用鉴权，仅回环地址）"),
  );

  // onStart 是非阻塞引导（不挡启动），但必须在关库前收敛：否则 stop() 关掉数据库后
  // 它仍在写，日志会出现 "database is not open"，也可能留下半途而废的写入。
  const onStartTasks: Promise<void>[] = [];
  // 启动补发：停机期间错过的「每天必须发生一次」的 job（早报/晚报/补班/备份…）在这里
  // 补跑一次。是否该补由 core/jobs 的策略表 + 上一次成功运行记录决定；job 自身的
  // dedupeKey 保证同一天不会推两遍。非阻塞，与 onStart 一起在停机时收敛。
  onStartTasks.push(
    runStartupCatchups({
      db,
      jobs: allJobs(),
      runJob: (module, def, trigger, scheduledFor) =>
        // 补发时把该次「原本应触发」的时刻传给 handler（而不是 now()）：
        // 早报/晚报等按时刻取业务日期的 job 才能补对那一天的班。
        jobRunner.run(
          `job:${def.name}`,
          () => {
            const at = DateTime.fromISO(scheduledFor, { zone: "utc" }).setZone(TZ);
            return def.handler(at.isValid ? at : now());
          },
          {
            module,
            jobName: def.name,
            trigger,
            scheduledFor,
          },
        ),
    }).then(
      // 汇总日志由 core/jobs 的 runStartupCatchups 统一输出（区分尝试/成功/跳过/失败）
      () => undefined,
      (e: unknown) => logger.error(`启动补发失败: ${errorMessage(e)}`),
    ),
  );
  for (const module of getModules()) {
    if (module.onStart === undefined) continue;
    onStartTasks.push(
      Promise.resolve()
        .then(() => module.onStart?.())
        .then(() => logger.debug(`模块 ${module.name} onStart 完成`))
        .catch((e) => logger.error(`模块 ${module.name} onStart 失败: ${errorMessage(e)}`)),
    );
  }

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise;
    stopPromise = (async () => {
      try {
        // 先拒绝新请求（含 keep-alive 连接上的新请求），再停定时器
        inFlightHttp.close();
        for (const task of tasks) task.stop();
        clearInterval(drainTimer);
        // 先停止接受新连接（已建立的在途请求继续处理），避免更长的 job/drain 等待期间
        // 又冒出新请求写库。最后用 closeAllConnections 强制收敛。
        const serverClosed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
        // 先等 onStart / 启动补发收敛：它们可能在等待期间才把 job 放进 inFlightJobs。
        // 若先等 inFlightJobs 再等 onStart，补发刚启动的 job（如 daily_backup 的 VACUUM）
        // 会落在两次等待之间的缝隙里，db.close() 之后仍在写库。
        if (onStartTasks.length > 0) {
          await waitWithTimeout(Promise.allSettled(onStartTasks), 3000);
        }
        // 再等 cron job / tick 收敛：它们可能在 await 网络后发布通知并触发新一轮 drain。
        // 停止定时器后不会再有新 job 启动；循环是为了兜住「等待期间刚好进入 finally」的窗口。
        const jobDeadline = Date.now() + JOB_SHUTDOWN_WAIT_MS;
        while (inFlightJobs.size > 0 && Date.now() < jobDeadline) {
          await waitWithTimeout(
            Promise.allSettled([...inFlightJobs.values()]),
            Math.min(250, Math.max(0, jobDeadline - Date.now())),
          );
        }
        // 超时僵尸：已从 inFlight 摘掉、但 handler 仍在后台跑。给 2s grace 让它们收敛，
        // 收不回就 warn 后继续关库 —— 迟到写入会撞 "database is not open"（job-runner 里
        // 已被 catch 成 warn），但不能让停机无限等一个挂死 handler。
        if (jobRunner.zombies.size > 0) {
          const names = [...jobRunner.zombies.keys()].join(", ");
          logger.warn(
            `停机时仍有 ${jobRunner.zombies.size} 个超时任务在后台运行（${names}），最多再等 2s`,
          );
          await waitWithTimeout(Promise.allSettled([...jobRunner.zombies.values()]), 2000);
          if (jobRunner.zombies.size > 0) {
            logger.warn(
              `仍有 ${jobRunner.zombies.size} 个超时任务未收敛（${[...jobRunner.zombies.keys()].join(", ")}），继续关库`,
            );
          }
        }
        // 主动关掉每个活跃 MCP 会话的独立 GET SSE 流，避免长连接或后续等待期间拖住停机
        requestHandler.closeStandaloneSse();
        // 在途 HTTP/MCP 请求：写工具可能正在处理（甚至正在 await 外部服务），直接
        // db.close() 会让客户端 500、重试还可能重复写。给一个有界等待（8s），收不回的
        // 长连接由后面的 closeAllConnections 强制收敛，只 warn 不阻塞停机。
        const leftHttp = await inFlightHttp.waitForIdle(HTTP_SHUTDOWN_WAIT_MS);
        if (leftHttp > 0) {
          logger.warn(
            `停机时仍有 ${leftHttp} 个在途 HTTP/MCP 请求未收敛（最多等 ${HTTP_SHUTDOWN_WAIT_MS}ms），继续关库`,
          );
        }
        // job 可能刚刚通过 publish 排了一个 100ms drain；在关库前把它取消掉。
        // 已落库但未投出的行留着，下次启动会由 outbox 继续投递（不丢）。
        cancelPendingDrain();
        // 在途的 outbox 投递也有 10s 级网络超时：不等它收敛就会在关库后继续写。
        // 与 onStart 一样给个上界，避免停机被长时间拖住（没有在途投递时 waitForDrain 立即返回）。
        const drainGraceMs = 10_000;
        await waitWithTimeout(waitForDrain(), drainGraceMs);
        // onStart 理论上也可能发布；关库前再清一次可能新排的 drain（未投出的行留待下次启动）。
        cancelPendingDrain();
        requestHandler.closeSessions();
        httpServer.closeAllConnections();
        await serverClosed;
        setQweatherUsageSink(null);
        db.close();
      } finally {
        // 无论收尾是否失败都要摘掉信号监听：否则同进程内多次 startDaemon/stop
        // 会不断累积监听器（测试里尤其明显）。
        lock.release();
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
      }
    })();
    return stopPromise;
  };

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    logger.info(`收到 ${signal}，正在关闭…`);
    // stop() 里 db.close() 等步骤失败会 reject：必须接住，否则变成 unhandled rejection
    // 且进程按退出码 0 结束（丢掉了"关库失败"这个信号）。
    void stop()
      .then(() => {
        logger.info("已退出");
        process.exit(0);
      })
      .catch((e: unknown) => {
        logger.error(`关闭失败: ${errorMessage(e)}`);
        process.exit(1);
      });
    // 兜底硬退：必须大于 stop() 内部的等待上界（onStart ≤3s + job ≤10s + zombies ≤2s + http ≤8s + drain ≤10s = 33s），
    // 否则在途投递/job 的收敛等待会被这里提前打断，db.close() 也不会执行。
    setTimeout(() => process.exit(1), 45_000).unref();
  };
  const onSigint = (): void => shutdown("SIGINT");
  const onSigterm = (): void => shutdown("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  return { stop };
}

const isDirectRun = /daemon\.(?:ts|js)$/.test(process.argv[1]?.replace(/\\/g, "/") ?? "");
if (isDirectRun) {
  startDaemon().catch((e) => {
    logger.error(`启动失败: ${errorMessage(e)}`);
    process.exitCode = 1;
  });
}
