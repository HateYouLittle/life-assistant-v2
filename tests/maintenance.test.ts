import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openDatabase } from "../src/core/database.js";
import {
  bumpQweatherUsage,
  currentWeather,
  qweatherUsage,
  readQweatherUsage,
  seedQweatherUsage,
} from "../src/core/qweather.js";
import { allJobs } from "../src/core/registry.js";
import { retentionPreview, runRetention } from "../src/core/retention.js";
import { runDoctor } from "../src/doctor.js";
import { registerAllModules } from "../src/modules/index.js";
import { createStatusApp } from "../src/server/status.js";
import { now, todayIso } from "../src/time.js";
import { cleanupTestEnv, makeTestEnv, type TestEnv, v1Current } from "./helpers.js";

/** 保留策略：只删该删的（未读通知、仍有待投递的通知、count 日程都不许动） */
describe("保留策略", () => {
  function seedNotification(
    env: TestEnv,
    id: string,
    createdAt: string,
    read: 0 | 1,
    deliveryStatus?: string,
  ): void {
    env.db
      .prepare(
        "INSERT INTO notifications (id, profile_id, kind, title, body_md, read, created_at) VALUES (?, 'default', 'k', 't', 'b', ?, ?)",
      )
      .run(id, read, createdAt);
    if (deliveryStatus !== undefined) {
      env.db
        .prepare(
          `INSERT INTO deliveries (id, notification_id, route_name, status, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, 'r', ?, ?, ?, ?)`,
        )
        .run(`d-${id}`, id, deliveryStatus, createdAt, createdAt, createdAt);
    }
  }

  const OLD = "2020-01-01T00:00:00.000Z";
  const RECENT = new Date().toISOString();

  it("删已读且投递终结的老通知；未读、仍有待投递、新通知一律保留", () => {
    const env = makeTestEnv();
    try {
      seedNotification(env, "n-old-read-sent", OLD, 1, "sent");
      seedNotification(env, "n-old-read-none", OLD, 1);
      seedNotification(env, "n-old-read-queued", OLD, 1, "queued");
      seedNotification(env, "n-old-unread", OLD, 0);
      seedNotification(env, "n-new-read-sent", RECENT, 1, "sent");

      const preview = retentionPreview(env.db);
      assert.equal(preview.notifications, 2, "只应预演到两条老且已读且无待投递的通知");
      // 投递计数必须与实删同源：n-old-read-queued 仍有待投递、不会被删，
      // 它的投递记录也不该被计入（此前按「已读且超期」统计会虚报成 2）
      assert.equal(preview.deliveries, 1, "只统计真会被删的通知名下的投递记录");

      const result = runRetention(env.db);
      assert.equal(result.notifications, 2);
      const left = (
        env.db.prepare("SELECT id FROM notifications ORDER BY id").all() as { id: string }[]
      ).map((r) => r.id);
      assert.deepEqual(left, ["n-new-read-sent", "n-old-read-queued", "n-old-unread"]);
      const deliveries = env.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get() as {
        n: number;
      };
      assert.equal(deliveries.n, 2, "级联只影响被删通知的记录");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("审计日志按 180 天收敛：老行删、新行留，预演数与实删一致", () => {
    const env = makeTestEnv();
    try {
      const seedAudit = (action: string, createdAt: string): void => {
        env.db
          .prepare(
            "INSERT INTO audit_log (id, profile_id, action, target_kind, target_id, detail_json, created_at) VALUES (?, 'default', ?, 'expense', 'x', NULL, ?)",
          )
          .run(`a-${action}-${createdAt}`, action, createdAt);
      };
      seedAudit("old.done", OLD);
      seedAudit("old.snooze", OLD);
      seedAudit("recent.done", RECENT);

      const preview = retentionPreview(env.db);
      assert.equal(preview.auditLog, 2, "只预演到两条过期审计");

      const result = runRetention(env.db);
      assert.equal(result.auditLog, 2, "预演数与实删数必须一致");
      const left = (
        env.db.prepare("SELECT action FROM audit_log ORDER BY action").all() as {
          action: string;
        }[]
      ).map((r) => r.action);
      assert.deepEqual(left, ["recent.done"], "半年内的审计必须保留");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("已取消日程超期回收；使用 recurrence.count 的永不删", () => {
    const env = makeTestEnv();
    try {
      const insert = env.db.prepare(
        `INSERT INTO schedules (id, profile_id, title, kind, calendar, start_date, time, all_day,
           recurrence_json, remind_offsets_json, resend_minutes, workday_filter, status, version, created_at, updated_at)
         VALUES (?, 'default', ?, 'todo', 'solar', '2026-01-01', '09:00', 1, ?, '[0]', 0, 'any', 'cancelled', 1, ?, ?)`,
      );
      insert.run("s-old-cancelled", "旧已取消", '{"freq":"daily","interval":1}', OLD, OLD);
      insert.run(
        "s-old-count",
        "旧但有 count",
        '{"freq":"daily","interval":1,"count":5}',
        OLD,
        OLD,
      );
      insert.run("s-old-active", "仍活跃", '{"freq":"daily","interval":1}', OLD, OLD);
      env.db.prepare("UPDATE schedules SET status = 'active' WHERE id = 's-old-active'").run();

      const preview = retentionPreview(env.db);
      assert.equal(preview.cancelledSchedules, 1);

      const result = runRetention(env.db);
      assert.equal(result.cancelledSchedules, 1);
      const left = (
        env.db.prepare("SELECT id FROM schedules ORDER BY id").all() as { id: string }[]
      ).map((r) => r.id);
      assert.deepEqual(
        left,
        ["s-old-active", "s-old-count"],
        "count 日程删了会让已达上限的循环复活",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("recurrence_json 损坏时保守豁免，且预演数与实删数一致（与 occurrence 清理同口径）", () => {
    const env = makeTestEnv();
    try {
      const insert = env.db.prepare(
        `INSERT INTO schedules (id, profile_id, title, kind, calendar, start_date, time, all_day,
           recurrence_json, remind_offsets_json, resend_minutes, workday_filter, status, version, created_at, updated_at)
         VALUES (?, 'default', ?, 'todo', 'solar', '2026-01-01', '09:00', 1, ?, '[0]', 0, 'any', 'cancelled', 1, ?, ?)`,
      );
      // 回归：保留策略曾用 `NOT LIKE '%"count"%'` 判 count —— 这条损坏 JSON 里没有 "count"
      // 子串，会被当成「没用到 count」删掉；而 occurrence 清理（countProtectedScheduleIds）
      // 按解析结果保守豁免。改成共用 recurrenceDeclaresCount 后两处口径一致。
      insert.run("s-broken", "损坏规则", '{"freq":"daily"', OLD, OLD);
      insert.run("s-plain-cancelled", "普通已取消", '{"freq":"daily","interval":1}', OLD, OLD);

      const preview = retentionPreview(env.db);
      assert.equal(preview.cancelledSchedules, 1, "只预演能安全删除的那条");
      const result = runRetention(env.db);
      assert.equal(result.cancelledSchedules, 1, "预演数必须等于实删数");
      const left = (
        env.db.prepare("SELECT id FROM schedules ORDER BY id").all() as { id: string }[]
      ).map((r) => r.id);
      assert.deepEqual(left, ["s-broken"], "损坏规则保守保留，避免让已达上限的循环复活");
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("/healthz", () => {
  it("存活探针无需凭据，返回 ok 与版本；不影响 / 与 /api/*", async () => {
    const env = makeTestEnv({ WEB_API_TOKEN: "t".repeat(32), HOST: "0.0.0.0" });
    try {
      const app = createStatusApp(env.config, env.db);
      const health = await app.request("/healthz");
      assert.equal(health.status, 200);
      const body = (await health.json()) as { ok: boolean; version: string; uptime_s: number };
      assert.equal(body.ok, true);
      assert.equal(typeof body.version, "string");
      assert.ok(body.uptime_s >= 0);
      assert.equal((await app.request("/api/status")).status, 401, "健康检查不该放宽数据接口");
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("QWeather 用量计量", () => {
  it("落库后可从库里读回（daemon 重启不清零）", () => {
    const env = makeTestEnv();
    try {
      const day = todayIso();
      assert.equal(readQweatherUsage(env.db, day), 0, "没请求过就是 0");
      bumpQweatherUsage(env.db, day);
      bumpQweatherUsage(env.db, day);
      assert.equal(readQweatherUsage(env.db, day), 2);
      assert.equal(readQweatherUsage(env.db, "1999-01-01"), 0, "别的日子互不影响");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("旧库把用量寄存在 cache：打开时迁移到 qweather_usage 并清掉 cache 行", () => {
    const env = makeTestEnv();
    try {
      const day = todayIso();
      env.db
        .prepare("INSERT INTO cache (key, value_json, expires_at) VALUES (?, '7', ?)")
        .run(`qweather:usage:${day}`, new Date(Date.now() + 400 * 86_400_000).toISOString());
      env.db.close();

      const reopened = openDatabase(env.config.dbPath);
      try {
        assert.equal(readQweatherUsage(reopened, day), 7, "旧计数应迁移到独立表（重启不清零）");
        const cacheRows = reopened
          .prepare("SELECT COUNT(*) AS n FROM cache WHERE key LIKE 'qweather:usage:%'")
          .get() as { n: number };
        assert.equal(cacheRows.n, 0, "残留的 cache 用量行应被清理，避免两处口径并存");
      } finally {
        reopened.close();
      }
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("真实出网才计数：第二次走缓存不再增加", async () => {
    const env = makeTestEnv({ QWEATHER_API_HOST: "h.example.com", QWEATHER_KEY: "k" });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    try {
      seedQweatherUsage(0);
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(JSON.stringify(v1Current()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const loc = { city: "上海", cityId: "101020100", lat: 31.23, lon: 121.47 };
      await currentWeather(env.db, "h.example.com", "k", loc);
      await currentWeather(env.db, "h.example.com", "k", loc);
      assert.equal(calls, 1, "20 分钟缓存内的第二次不该再打上游");
      assert.equal(qweatherUsage().requests, 1, "计数必须与实际出网次数一致");
    } finally {
      globalThis.fetch = originalFetch;
      cleanupTestEnv(env);
    }
  });
});

describe("doctor 自检", () => {
  it("正常配置：全绿且能打开既有库", async () => {
    const env = makeTestEnv();
    try {
      const report = await runDoctor({
        DATA_DIR: env.dir,
        HERMES_PROFILE: "default",
        LOG_LEVEL: "error",
      });
      assert.equal(report.failed, 0, JSON.stringify(report.checks));
      assert.ok(
        report.checks.some((c) => c.name === "数据库" && c.level === "ok"),
        JSON.stringify(report.checks),
      );
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("配置写错：DATA_DIR 相对路径直接失败而不是抛异常", async () => {
    const report = await runDoctor({ DATA_DIR: "relative/path", LOG_LEVEL: "error" });
    assert.equal(report.failed, 1);
    assert.match(report.checks[0]?.detail ?? "", /绝对路径/);
  });

  it("--network：节假日数据源非 2xx 记为失败（此前 404/403 也报「通过」）", async () => {
    const env = makeTestEnv();
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(typeof input === "string" ? input : String(input));
      return {
        ok: false,
        status: 404,
        body: null,
        text: async () => "not found",
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;
    try {
      const report = await runDoctor({ DATA_DIR: env.dir, LOG_LEVEL: "error" }, { network: true });
      const check = report.checks.find((c) => c.name.startsWith("网络：节假日数据源"));
      assert.equal(check?.level, "fail", JSON.stringify(report.checks));
      // 年份取自 requiredYears()，不是写死的某一年
      const year = todayIso().slice(0, 4);
      assert.ok(
        calls.some((u) => u.includes(`/${year}.json`)),
        `应检查当年（${year}）的数据文件，实际请求 ${JSON.stringify(calls)}`,
      );
    } finally {
      globalThis.fetch = original;
      cleanupTestEnv(env);
    }
  });

  it("--network：10–11 月次年节假日数据未公布（全源 404）报 warn 而不是 fail（P0-9）", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-15T10:00:00+08:00") });
    const env = makeTestEnv();
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("/2026.json")) {
        return {
          ok: true,
          status: 200,
          body: null,
          json: async () => ({ year: 2026, days: [] }),
        } as unknown as Response;
      }
      return {
        ok: false,
        status: 404,
        body: null,
        text: async () => "not found",
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;
    try {
      const report = await runDoctor({ DATA_DIR: env.dir, LOG_LEVEL: "error" }, { network: true });
      const cur = report.checks.find((c) => c.name === "网络：节假日数据源 2026");
      const next = report.checks.find((c) => c.name === "网络：节假日数据源 2027");
      assert.equal(cur?.level, "ok", JSON.stringify(report.checks));
      assert.equal(next?.level, "warn", "次年 404 尚未公布应为 warn 而不是 fail");
      assert.equal(report.failed, 0, "次年未公布不应让 doctor --network 退出码变红");
    } finally {
      globalThis.fetch = original;
      cleanupTestEnv(env);
    }
  });

  it("JWT 私钥不可用：doctor 阶段就能发现（而不是等首次天气请求）", async () => {
    const env = makeTestEnv();
    try {
      const bogus = join(env.dir, "not-a-key.pem");
      writeFileSync(
        bogus,
        "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n",
      );
      const report = await runDoctor({
        DATA_DIR: env.dir,
        QWEATHER_API_HOST: "h.example.com",
        QWEATHER_JWT_KEY_ID: "kid",
        QWEATHER_JWT_PROJECT_ID: "proj",
        QWEATHER_JWT_DEVELOPER_ID: "dev",
        QWEATHER_JWT_PRIVATE_KEY_PATH: bogus,
        LOG_LEVEL: "error",
      });
      const check = report.checks.find((c) => c.name === "QWeather");
      assert.equal(check?.level, "fail", JSON.stringify(report.checks));
      assert.match(check?.detail ?? "", /PKCS8|Ed25519/);
      assert.ok(
        !readFileSync(bogus, "utf8").includes("secret"),
        "自检输出不得回显私钥内容（这里只是确认探针文件没被改动）",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("每日自动备份 job", () => {
  /** 幂等：modules/index.ts 的副作用 import 已完成注册，这里只是拿真实模块清单 */
  function dailyBackupJob() {
    registerAllModules();
    const job = allJobs().find((j) => j.module === "maintenance" && j.def.name === "daily_backup");
    assert.ok(job !== undefined, "应注册 maintenance.daily_backup job");
    return job;
  }

  it("已注册，cron 来自 BACKUP_CRON 配置", () => {
    const env = makeTestEnv({ BACKUP_CRON: "15 4 * * *" });
    try {
      const job = dailyBackupJob();
      const cron = typeof job.def.cron === "function" ? job.def.cron() : job.def.cron;
      assert.equal(cron, "15 4 * * *");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("直接执行 handler 生成备份，保留份数取 BACKUP_KEEP", async () => {
    const env = makeTestEnv({ BACKUP_KEEP: "1" });
    try {
      const job = dailyBackupJob();
      mkdirSync(env.config.backupDir, { recursive: true });
      writeFileSync(join(env.config.backupDir, "life-assistant-20260101-000000.db"), "old");
      await job.def.handler(now());

      const files = readdirSync(env.config.backupDir).filter((f) => f.endsWith(".db"));
      assert.equal(files.length, 1, "BACKUP_KEEP=1 时旧备份应被新备份挤掉");
      const latest = files[0] ?? "";
      assert.match(latest, /^life-assistant-\d{8}-\d{6}\.db$/);
      assert.ok(statSync(join(env.config.backupDir, latest)).size > 0, "备份不能是空文件");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("数据库文件缺失时只记日志跳过，不抛（daemon 不因备份失败崩溃）", async () => {
    const env = makeTestEnv();
    try {
      const job = dailyBackupJob();
      // 模拟 DATA_DIR 指错：runBackup 抛 MissingDatabaseError，handler 必须吞掉降级为 warn
      env.config.dbPath = join(env.dir, "missing", "life-assistant.db");
      await assert.doesNotReject(async () => job.def.handler(now()));
      assert.equal(existsSync(env.config.backupDir), false, "缺库时不应留下空备份目录");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("真正备份失败时 rethrow（让 job_runs 记 failed）", async () => {
    const env = makeTestEnv();
    try {
      const job = dailyBackupJob();
      // 用普通文件占住 backupDir 路径，导致 runBackup 创建备份目录失败
      writeFileSync(env.config.backupDir, "not-a-directory");
      await assert.rejects(async () => job.def.handler(now()));
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("日志轮转 job", () => {
  /** 幂等：modules/index.ts 的副作用 import 已完成注册，这里只是拿真实模块清单 */
  function logRotateJob() {
    registerAllModules();
    const job = allJobs().find((j) => j.module === "maintenance" && j.def.name === "log_rotate");
    assert.ok(job !== undefined, "应注册 maintenance.log_rotate job");
    return job;
  }

  it("已注册，cron 固定 04:55（错过的触发由 CATCHUP_POLICY 补）", () => {
    const env = makeTestEnv();
    try {
      const job = logRotateJob();
      const cron = typeof job.def.cron === "function" ? job.def.cron() : job.def.cron;
      assert.equal(cron, "55 4 * * *");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("执行 handler：超过阈值的日志被轮转、原文件归零、小文件不动", async () => {
    const env = makeTestEnv();
    try {
      // LOG_DIR 缺省是 macOS 的 ~/Library/Logs（真实用户目录）：测试必须改到临时目录，
      // 阈值/保留数也调小，避免为了造「超过 20MB」写几十 MB 临时文件
      const logDir = join(env.dir, "logs");
      mkdirSync(logDir, { recursive: true });
      env.config.logDir = logDir;
      env.config.logMaxBytes = 512;
      env.config.logKeep = 2;
      writeFileSync(join(logDir, "daemon.err.log"), "err".repeat(1024));
      writeFileSync(join(logDir, "daemon.log"), "small");

      const job = logRotateJob();
      await job.def.handler(now());

      assert.equal(statSync(join(logDir, "daemon.err.log")).size, 0, "原日志应被截断为 0");
      assert.equal(readFileSync(join(logDir, "daemon.log"), "utf8"), "small");
      const rotated = readdirSync(logDir).filter((name) => name.startsWith("daemon.err.log."));
      assert.equal(rotated.length, 1, "超过阈值的那一个文件应产生一份轮转产物");
      assert.match(rotated[0] ?? "", /^daemon\.err\.log\.\d{8}-\d{6}\.log$/);
      assert.equal(
        readFileSync(join(logDir, rotated[0] ?? ""), "utf8"),
        "err".repeat(1024),
        "轮转副本必须是完整内容（先 copy 再 truncate）",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("日志目录不存在：handler 正常返回（skipped 只进日志，不抛错）", async () => {
    const env = makeTestEnv();
    try {
      env.config.logDir = join(env.dir, "no-such-log-dir");
      const job = logRotateJob();
      await assert.doesNotReject(async () => job.def.handler(now()));
    } finally {
      cleanupTestEnv(env);
    }
  });
});
