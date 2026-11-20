import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DateTime } from "luxon";
import { now, TZ } from "../src/time.js";
import {
  createSchedule,
  expireStaleOnceTodos,
  getSchedule,
  tickSchedules,
  updateSchedule,
  type ScheduleInput,
} from "../src/modules/schedule/service.js";
import { scheduleTool } from "../src/modules/schedule/index.js";
import { cleanupTestEnv, makeTestEnv, type TestEnv } from "./helpers.js";

/**
 * 一次性待办过期收尾：过了当天仍未处理、且已无任何待发提醒的一次性待办置 `cancelled`。
 *
 * 背景：P2-3 只拦**新写入**，存量行会永远停在 active、不再产出提醒，只能靠
 * `doctor --live` 的 warn 让用户手工收尾（真实库里一周就积了 2 条）。本文件锁定新契约：
 * ① 过期 + 无 pending → 自动作废（cancelled），next_run_at 清空；
 * ② 还有 pending（snooze/延后的提醒）→ 不动 —— 用户明确说过还要提醒；
 * ③ 截止型（escalation）、循环待办、农历一次性、今天及以后 → 一律不碰；
 * ④ 作废是软删：`list {status:"cancelled"}` 能查到，改日期 + 置 active 可复活；
 * ⑤ 真正由 tick 驱动（不是只有测试里直接调）。
 *
 * 有牙齿：把 `NOT EXISTS (pending)` 守卫删掉时「snooze 中不动」用例变红；
 * 把终态改成 `done` 时「可复活」用例变红（update 拒绝从 done 重新激活待办）。
 */

const day = (offset: number): string => now().plus({ days: offset }).toISODate() as string;

function onceInput(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    title: "一次性待办",
    note: null,
    kind: "todo",
    calendar: "solar",
    startDate: day(0),
    lunarMonth: null,
    lunarDay: null,
    leapPolicy: "follow",
    lunarClamp: true,
    time: "09:00",
    allDay: false,
    recurrence: null,
    remindOffsets: [0],
    resendMinutes: 0,
    escalation: null,
    workdayFilter: "any",
    ...overrides,
  };
}

function services(env: TestEnv) {
  return {
    publishProfile: async (profileId: string, input: { kind: string }) => {
      env.published.push({ profileId, input: input as never });
      return { id: `n-${env.published.length}`, deduped: false };
    },
    publishGlobal: async () => ({ materialized: 0 }),
  };
}

function tool(env: TestEnv, args: Record<string, unknown>) {
  return scheduleTool(args, {
    profileId: "default",
    db: env.db,
    config: env.config,
    services: services(env),
  }) as { isError?: boolean; content: { text: string }[] };
}

/** 模拟存量行：创建时合法（今天），随后把开始日推到昨天、把已发提醒置成给定状态 */
function makeStale(env: TestEnv, id: string, occurrenceStatus: "notified" | "pending"): void {
  env.db.prepare("UPDATE schedules SET start_date = ? WHERE id = ?").run(day(-1), id);
  env.db
    .prepare("UPDATE occurrences SET status = ? WHERE schedule_id = ?")
    .run(occurrenceStatus, id);
}

const statusOf = (env: TestEnv, id: string): string | undefined =>
  getSchedule(env.db, "default", id)?.status;

const nextRunOf = (env: TestEnv, id: string): string | null | undefined =>
  getSchedule(env.db, "default", id)?.next_run_at;

describe("一次性待办过期收尾", () => {
  it("过了当天、提醒已发、已无待发 → 置 cancelled 并清空 next_run_at", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "notified");
      assert.equal(expireStaleOnceTodos(env.db), 1);
      assert.equal(statusOf(env, created.id), "cancelled");
      assert.equal(nextRunOf(env, created.id), null, "作废后不得再挂着下次提醒时间");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("还有 pending（snooze 到明天 / 延后提醒）→ 不动", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "pending");
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, created.id), "active", "用户明确要的提醒不能被收尾");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("截止型（escalation）→ 不动，逾期升级链路仍归 complete 管", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput({ escalation: [0, 60] }));
      makeStale(env, created.id, "notified");
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, created.id), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("循环待办 → 不在此处收尾（它作废的是单次发生）", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(
        env.db,
        "default",
        onceInput({ recurrence: { freq: "daily", interval: 1 } }),
      );
      makeStale(env, created.id, "notified");
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, created.id), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("今天的一次性待办 → 不动", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, created.id), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("农历一次性（start_date 为 NULL）→ 不判定过期，不动", () => {
    const env = makeTestEnv();
    try {
      // 农历行没有公历 start_date（且写入侧已不允许「农历 + 无循环」），只能按存量死行直接落库
      env.db
        .prepare(
          `INSERT INTO schedules (id, profile_id, title, kind, calendar, lunar_month, lunar_day,
             leap_policy, lunar_clamp, time, all_day, recurrence_json, remind_offsets_json,
             resend_minutes, workday_filter, status, version, created_at, updated_at)
           VALUES ('lunar-once', 'default', '农历一次性', 'todo', 'lunar', 8, 15,
             'follow', 1, '09:00', 0, NULL, '[0]', 0, 'any', 'active', 1,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run();
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, "lunar-once"), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("作废是软删：list 能查到，改日期 + 置 active 可复活；只置 active 会被 P2-3 拦住", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "notified");
      expireStaleOnceTodos(env.db);

      const listed = tool(env, { action: "list", status: "cancelled" }) as {
        content: { text: string }[];
      };
      assert.match(
        listed.content[0]?.text ?? "",
        /一次性待办/,
        "作废后仍可用 status=cancelled 查到",
      );

      assert.throws(
        () => updateSchedule(env.db, "default", created.id, { status: "active" }),
        /已过期/,
        "不先改日期就复活会立刻成为死行，必须被 P2-3 守卫拦住",
      );
      const revived = updateSchedule(env.db, "default", created.id, {
        startDate: day(1),
        status: "active",
      });
      assert.equal(revived.status, "active");
      assert.notEqual(revived.next_run_at, null, "复活后必须重新物化出待发提醒");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("由 tickSchedules 驱动：daemon 每分钟的 tick 就会收尾，不依赖手工调用", async () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "notified");
      const tomorrow = DateTime.fromISO(day(1), { zone: TZ }).startOf("day");
      await tickSchedules(tomorrow, services(env), env.db);
      assert.equal(statusOf(env, created.id), "cancelled");
    } finally {
      cleanupTestEnv(env);
    }
  });
});
