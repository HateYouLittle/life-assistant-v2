import assert from "node:assert/strict";
import { truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { runBackup } from "../src/core/backup.js";
import { sanitizeLogText } from "../src/core/logger.js";
import { allJobs } from "../src/core/registry.js";
import { createOpsApp, escapeLabelValue, READYZ_WAL_MAX_BYTES } from "../src/server/ops.js";
import { cleanupTestEnv, makeTestEnv, type TestEnv } from "./helpers.js";
// 副作用 import：注册全部模块，/metrics 的 job 行才有内容（与 daemon 同一份注册表）
import "../src/modules/index.js";

/** 按生产挂载方式驱动：子 app 挂在根路径，不起真实 HTTP 端口 */
function app(env: TestEnv, opts?: { readyzCacheMs?: number }): Hono {
  return new Hono().route("/", createOpsApp(env.config, env.db, opts));
}

function seedNotification(env: TestEnv, id: string, createdAt: string): void {
  env.db
    .prepare(
      `INSERT INTO notifications (id, profile_id, kind, title, body_md, read, created_at)
       VALUES (?, 'default', 'reminder', '测试通知', '正文', 0, ?)`,
    )
    .run(id, createdAt);
}

function seedDelivery(
  env: TestEnv,
  over: {
    id: string;
    notificationId: string;
    status: string;
    createdAt: string;
    /** 缺省 = createdAt；静默/退避中的行要显式给未来时刻 */
    nextAttemptAt?: string;
  },
): void {
  const next = over.nextAttemptAt ?? over.createdAt;
  env.db
    .prepare(
      `INSERT INTO deliveries (id, notification_id, route_name, status, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, 'r', ?, ?, ?, ?)`,
    )
    .run(over.id, over.notificationId, over.status, next, over.createdAt, over.createdAt);
}

/**
 * 取某个样本行的数值。用 startsWith 而不是正则：指标名与标签里含 `{`/`"`，
 * 拼进正则既要转义又容易把 `{status="queued"}` 误当量词。
 */
function metricValue(body: string, sample: string): number {
  const line = body.split("\n").find((l) => l.startsWith(`${sample} `));
  assert.ok(line !== undefined, `缺少指标样本行 ${sample}\n---\n${body}`);
  const raw = line.slice(sample.length + 1);
  const value = Number(raw);
  assert.ok(Number.isFinite(value), `指标 ${sample} 不是数字字面量: ${raw}`);
  return value;
}

const STATUSES = ["queued", "sending", "sent", "failed", "fallback", "cancelled"] as const;

describe("/metrics", () => {
  it("未配置 token 时直接放行（回环零配置），并输出关键指标", async () => {
    const env = makeTestEnv();
    try {
      const response = await app(env).request("/metrics");
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("content-type"),
        "text/plain; version=0.0.4; charset=utf-8",
        "Prometheus 抓取端按这个 content-type 识别文本格式",
      );
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.text();
      assert.match(body, /^life_assistant_up 1$/m);

      // 六个状态必须各一行：只有出现过的状态才会被 GROUP BY 返回，缺行会让曲线断开
      for (const status of STATUSES) {
        assert.ok(
          body.includes(`life_assistant_deliveries{status="${status}"} `),
          `缺少 ${status} 状态行`,
        );
      }

      // 每个注册 job 一行，从未成功过为 0（job 清单来自 allJobs()，与 daemon 一致）
      const jobs = allJobs();
      assert.ok(jobs.length > 0, "模块未注册：本文件需 import ../src/modules/index.js");
      for (const { module, def } of jobs) {
        const sample = `life_assistant_job_last_success_timestamp_seconds{job="${module}.${def.name}"}`;
        assert.equal(metricValue(body, sample), 0, `${sample} 从未运行过应为 0`);
      }

      assert.equal(metricValue(body, "life_assistant_outbox_oldest_pending_seconds"), 0);
      assert.equal(metricValue(body, "life_assistant_notifications_total"), 0);
      assert.equal(metricValue(body, "life_assistant_qweather_requests_today"), 0);
      // 没有备份目录 → -1（而不是 0：0 会被误读成「刚刚备份过」）
      assert.equal(metricValue(body, "life_assistant_backup_latest_age_seconds"), -1);
      // 新指标必须有样本（否则「指标消失」与「值为 0」分不清）
      assert.equal(metricValue(body, "life_assistant_outbox_failed_retrying"), 0);
      // 没有备份 → 也没有可信的校验旁车
      assert.equal(metricValue(body, "life_assistant_backup_latest_verified"), 0);
      // 没有超时僵尸：指标必须存在且为 0（缺失会让抓取端看不到「任务卡死」这个信号）
      assert.equal(metricValue(body, "life_assistant_job_zombies"), 0);
      assert.ok(metricValue(body, "life_assistant_db_bytes") > 0, "主库文件应已存在");
      assert.ok(metricValue(body, "life_assistant_wal_bytes") >= 0);
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("投递状态计数、最老排队秒数、通知总数、job 最近成功与备份年龄", async () => {
    const env = makeTestEnv();
    try {
      const now = Date.now();
      seedNotification(env, "n1", new Date(now - 3 * 3600 * 1000).toISOString());
      // queued 那条刻意放到 120 秒前：验证 outbox_oldest_pending_seconds 取的是最老的一条
      seedDelivery(env, {
        id: "d-queued",
        notificationId: "n1",
        status: "queued",
        createdAt: new Date(now - 120_000).toISOString(),
      });
      for (const status of STATUSES) {
        if (status === "queued") continue;
        seedDelivery(env, {
          id: `d-${status}`,
          notificationId: "n1",
          status,
          createdAt: new Date(now).toISOString(),
        });
      }
      // 重试 >=3 次仍失败的投递：永远「不到期」也不会让最老待投变旧，必须单独计数
      env.db.prepare("UPDATE deliveries SET attempts = 3 WHERE id = 'd-failed'").run();

      // 一次成功运行：时间戳口径是 finished_at（「跑完并成功」才算成功）
      const finished = new Date(now - 3600 * 1000);
      env.db
        .prepare(
          `INSERT INTO job_runs (job_name, module, trigger, scheduled_for, started_at, finished_at, status)
           VALUES ('daily_backup', 'maintenance', 'cron', ?, ?, ?, 'ok')`,
        )
        .run(
          new Date(now - 3660 * 1000).toISOString(),
          new Date(now - 3660 * 1000).toISOString(),
          finished.toISOString(),
        );

      // 真备份（带可信旁车）：mtime 就是生成时间，年龄应接近 0；verified 应为 2
      const backupPath = runBackup(env.config);

      const body = await (await app(env).request("/metrics")).text();
      for (const status of STATUSES) {
        assert.equal(
          metricValue(body, `life_assistant_deliveries{status="${status}"}`),
          1,
          `${status} 计数应为 1`,
        );
      }
      const oldest = metricValue(body, "life_assistant_outbox_oldest_pending_seconds");
      assert.ok(oldest >= 119 && oldest < 130, `最老排队应约 120 秒，实际 ${oldest}`);
      assert.equal(metricValue(body, "life_assistant_notifications_total"), 1);
      assert.equal(
        metricValue(
          body,
          'life_assistant_job_last_success_timestamp_seconds{job="maintenance.daily_backup"}',
        ),
        Math.floor(finished.getTime() / 1000),
        "job 最近成功时间戳应取 finished_at",
      );
      assert.equal(
        metricValue(body, "life_assistant_outbox_failed_retrying"),
        1,
        "attempts>=3 的 failed 行必须计入 failed_retrying",
      );
      const age = metricValue(body, "life_assistant_backup_latest_age_seconds");
      assert.ok(age >= 0 && age < 60, `备份年龄应接近 0，实际 ${age}`);
      assert.equal(
        metricValue(body, "life_assistant_backup_latest_verified"),
        2,
        "真备份的旁车可信 → 2",
      );

      // 旁车被写坏：存在但不可信 → 1（与「没有旁车」的 0 区分开，排障时能分清）
      writeFileSync(`${backupPath}.verified`, "{}");
      const untrustedBody = await (await app(env).request("/metrics")).text();
      assert.equal(metricValue(untrustedBody, "life_assistant_backup_latest_verified"), 1);

      // 旁车缺失 → 0
      unlinkSync(`${backupPath}.verified`);
      const missingBody = await (await app(env).request("/metrics")).text();
      assert.equal(metricValue(missingBody, "life_assistant_backup_latest_verified"), 0);
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("最近一次运行失败但此前成功过时，仍报出真正的最近成功时刻", async () => {
    const env = makeTestEnv();
    try {
      const now = Date.now();
      const insert = env.db.prepare(
        `INSERT INTO job_runs (job_name, module, trigger, scheduled_for, started_at, finished_at, status, error)
         VALUES ('daily_backup', 'maintenance', 'cron', ?, ?, ?, ?, ?)`,
      );
      const okAt = new Date(now - 26 * 3600 * 1000);
      insert.run(okAt.toISOString(), okAt.toISOString(), okAt.toISOString(), "ok", null);
      const failAt = new Date(now - 3600 * 1000);
      insert.run(
        failAt.toISOString(),
        failAt.toISOString(),
        failAt.toISOString(),
        "failed",
        "磁盘满",
      );

      const body = await (await app(env).request("/metrics")).text();
      assert.equal(
        metricValue(
          body,
          'life_assistant_job_last_success_timestamp_seconds{job="maintenance.daily_backup"}',
        ),
        Math.floor(okAt.getTime() / 1000),
        "只看最近一次运行会把「昨天成功、今天失败」误报成从未成功（0）",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("仅 master token：无 token 401、Profile token 403、master 200，并计入鉴权计数", async () => {
    const master = "m".repeat(64);
    const bestie = "b".repeat(64);
    const env = makeTestEnv({
      WEB_API_TOKEN: master,
      HOST: "0.0.0.0",
      PROFILE_TOKENS_JSON: JSON.stringify({ bestie }),
    });
    const logs: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const a = app(env);
      const denied = await a.request("/metrics");
      assert.equal(denied.status, 401, "无凭据必须拒绝");
      assert.equal(denied.headers.get("cache-control"), "no-store");
      // 与状态页同口径：失败鉴权既计数也写 warn 日志（公网扫描要可见）
      assert.ok(
        logs.some((line) => line.includes("鉴权失败: /metrics")),
        `应写鉴权失败日志：${logs.join("\n")}`,
      );
      assert.ok(!logs.join("\n").includes(master), "日志不得包含 token 原文");
      assert.equal(
        (await a.request("/metrics", { headers: { Authorization: `Bearer ${bestie}` } })).status,
        403,
        "Profile token 不得看运维指标",
      );
      const ok = await a.request("/metrics", { headers: { Authorization: `Bearer ${master}` } });
      assert.equal(ok.status, 200);
      const body = await ok.text();
      assert.match(body, /^life_assistant_up 1$/m);
      // 与状态页共用同一组进程内计数器：失败/越权各记一次
      assert.equal(metricValue(body, "life_assistant_auth_failed_total"), 1);
      assert.equal(metricValue(body, "life_assistant_auth_forbidden_total"), 1);
      assert.equal(
        metricValue(body, "life_assistant_rate_limited_total"),
        0,
        "未出现过的计数器键必须按 0 输出（缺样本与值为 0 要能区分）",
      );
    } finally {
      console.error = original;
      cleanupTestEnv(env);
    }
  });
});

describe("/readyz", () => {
  it("正常时 200 {ok:true}，且无需 token（外部监控不持有凭据）", async () => {
    const env = makeTestEnv({ WEB_API_TOKEN: "t".repeat(32), HOST: "0.0.0.0" });
    try {
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 200, "配了 token 也必须放行：探针给外部监控用");
      assert.deepEqual(await response.json(), { ok: true }, "正常时只回答健康，不带任何明细");
      assert.equal(response.headers.get("cache-control"), "no-store");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("outbox 最老 queued 超过 30 分钟 → 503 且 reasons 含 outbox", async () => {
    const env = makeTestEnv();
    try {
      seedNotification(env, "n1", new Date().toISOString());
      seedDelivery(env, {
        id: "d-old",
        notificationId: "n1",
        status: "queued",
        createdAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
      });
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 503);
      const body = (await response.json()) as { ok: boolean; reasons: string[] };
      assert.equal(body.ok, false);
      assert.ok(
        body.reasons.some((reason) => reason.includes("outbox")),
        `reasons 应含 outbox：${body.reasons.join(",")}`,
      );
      // 只给原因标识符：响应里不得出现计数/年龄/库路径这类主机与个人细节
      assert.deepEqual(Object.keys(body).sort(), ["ok", "reasons"]);
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("卡住的判定只算 queued：failed 行还在退避重试，不该让就绪探针报警", async () => {
    const env = makeTestEnv();
    try {
      seedNotification(env, "n1", new Date().toISOString());
      seedDelivery(env, {
        id: "d-failed",
        notificationId: "n1",
        status: "failed",
        createdAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
      });
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 200, "failed 由 drain 按 next_attempt_at 退避重试，不是卡住");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("静默/退避中的 queued（next_attempt_at 在未来）不算卡住（P2-7 回归）", async () => {
    const env = makeTestEnv();
    try {
      seedNotification(env, "n1", new Date().toISOString());
      // 创建于 40 分钟前、但被静默窗口推到 1 小时后才可投：旧口径（created_at）必然误报 503
      seedDelivery(env, {
        id: "d-quiet",
        notificationId: "n1",
        status: "queued",
        createdAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
        nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 200, "按设计等待静默窗口结束的行不是 outbox 卡死");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("/readyz 结论在缓存窗口内复用，避免每次请求都做写锁探针（P2-15）", async () => {
    const env = makeTestEnv();
    try {
      const cachedApp = app(env, { readyzCacheMs: 60 });
      assert.equal((await cachedApp.request("/readyz")).status, 200);
      // 缓存窗口内即使库已关闭也返回上次结论：探针要的是「最近一次健康状态」，
      // 1s 级的陈旧对可观测性没有影响，却能把每次请求的 BEGIN IMMEDIATE 省掉。
      env.db.close();
      assert.equal((await cachedApp.request("/readyz")).status, 200);
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(
        (await cachedApp.request("/readyz")).status,
        503,
        "缓存过期后必须重新探测（不能永远缓存健康）",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("db.close() 后 503（原因 db_not_writable，探针不得 500）", async () => {
    const env = makeTestEnv();
    try {
      env.db.close();
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 503, "库不可用必须是 503 而不是 500（否则监控把探针当故障）");
      const body = (await response.json()) as { ok: boolean; reasons: string[] };
      assert.equal(body.ok, false);
      assert.ok(body.reasons.includes("db_not_writable"), `reasons: ${body.reasons.join(",")}`);
    } finally {
      // cleanupTestEnv 对已关闭的库安全（helpers 里先判 isOpen 再 close）
      cleanupTestEnv(env);
    }
  });

  it("WAL 超过上限 → 503（原因 wal_too_large）", async () => {
    const env = makeTestEnv();
    try {
      // 用 sparse 文件模拟超大 WAL，不占真实磁盘空间
      const walPath = `${env.config.dbPath}-wal`;
      writeFileSync(walPath, Buffer.alloc(0));
      truncateSync(walPath, READYZ_WAL_MAX_BYTES + 1);
      const response = await app(env).request("/readyz");
      assert.equal(response.status, 503);
      const body = (await response.json()) as { ok: boolean; reasons: string[] };
      assert.equal(body.ok, false);
      assert.ok(body.reasons.includes("wal_too_large"), `reasons: ${body.reasons.join(",")}`);
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("stat 失败（例如无效路径/权限问题）不让 /readyz 或 /metrics 变成 500", async () => {
    const env = makeTestEnv();
    try {
      // 传入一个含 NUL 字节的路径让 statSync 同步抛 ERR_INVALID_ARG_VALUE（非 ENOENT）
      const brokenConfig = { ...env.config, dbPath: `${env.config.dbPath}\0broken` };
      const brokenApp = new Hono().route("/", createOpsApp(brokenConfig, env.db));
      const readyRes = await brokenApp.request("/readyz");
      assert.ok(
        readyRes.status === 200 || readyRes.status === 503,
        `stat 失败不得导致 500，实际 ${readyRes.status}`,
      );
      const metricsRes = await brokenApp.request("/metrics");
      assert.equal(metricsRes.status, 200, "stat 失败时 /metrics 仍应正常输出（字节数回退 0）");
      const text = await metricsRes.text();
      assert.equal(metricValue(text, "life_assistant_db_bytes"), 0);
      assert.equal(metricValue(text, "life_assistant_wal_bytes"), 0);
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("Prometheus 文本编码", () => {
  it("标签值转义反斜杠/双引号/换行（不转义会让抓取端整份响应解析失败）", () => {
    assert.equal(escapeLabelValue('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
    assert.equal(escapeLabelValue("weather.daily_brief"), "weather.daily_brief");
  });

  it("挂到根路径时不污染同级路由（no-store 只作用于自己的端点）", async () => {
    // 本 app 会被 .route("/", …) 与状态页并排挂载：若用 app.use("*") 设响应头，
    // Hono 会把它以 "/*" 合并进父路由，状态页会凭空多出 no-store。
    const env = makeTestEnv();
    try {
      const sibling = new Hono().get("/sibling", (c) => c.text("ok"));
      const parent = new Hono().route("/", createOpsApp(env.config, env.db)).route("/", sibling);
      const response = await parent.request("/sibling");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), null, "同级路由不该被加上 no-store");
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("日志净化（请求可控字段）", () => {
  it("sanitizeLogText：去掉 C0/DEL/C1 与 U+2028/U+2029 并截断", () => {
    assert.equal(sanitizeLogText("a\u001b[31mb\nc\rd\u007f", 200), "a[31mbcd");
    assert.equal(sanitizeLogText("a\u0085b\u2028c\u2029d", 200), "abcd");
    assert.equal(sanitizeLogText("x".repeat(300), 10), `${"x".repeat(10)}…`);
    assert.equal(sanitizeLogText("normal", 200), "normal");
  });

  it("/metrics 401 日志：来源里的控制字符/超长文本被净化，日志单行", async () => {
    const env = makeTestEnv({
      WEB_API_TOKEN: "t".repeat(32),
      HOST: "0.0.0.0",
      TRUST_PROXY: "1",
    });
    const logs: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      // c.env.incoming 由 @hono/node-server 注入（真实 HTTP 下 Node 会拒绝 C0 控制字符的头；
      // 这里直接给桩，覆盖 C0/C1（含 NEL U+0085）/U+2028/U+2029 混入来源文本的极端情况）。
      const bindings: Record<string, unknown> = {
        incoming: {
          headers: {
            "x-forwarded-for": `1.2.3.4\u001b[2J\u000afake\u0085\u2028\u2029\u000d${"9".repeat(200)}`,
          },
          socket: { remoteAddress: "127.0.0.1" },
        },
      };
      const res = await app(env).request("/metrics", {}, bindings);
      assert.equal(res.status, 401);
    } finally {
      console.error = original;
      cleanupTestEnv(env);
    }
    const line = logs.find((l) => l.includes("鉴权失败: /metrics")) ?? "";
    assert.ok(line !== "", `应记录鉴权失败日志：${logs.join("\n")}`);
    // 用码点判断而不是含控制字符的正则字面量（Biome noControlCharactersInRegex 会拦）
    const hasUnsafeCodepoint = [...line].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return (
        code < 0x20 ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029
      );
    });
    assert.ok(!hasUnsafeCodepoint, `C0/C1/DEL/U+2028/U+2029 必须被过滤：${JSON.stringify(line)}`);
    assert.ok(line.includes("1.2.3.4[2Jfake"), `可读部分应保留：${line}`);
    assert.ok(!line.includes("9".repeat(120)), `超长来源必须被截断：${line.length}`);
    assert.ok(line.length < 400, `日志长度受限：${line.length}`);
  });
});
