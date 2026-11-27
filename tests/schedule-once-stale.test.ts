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

/** 模拟存量行：创建时合法（今天），随后把开始日与 occurrence 一并推到给定偏移日 */
function makeStale(
  env: TestEnv,
  id: string,
  occurrenceStatus: "notified" | "pending",
  dayOffset = -2,
): void {
  const targetDay = day(dayOffset);
  const targetInstant = DateTime.fromISO(`${targetDay}T09:00:00`, { zone: TZ }).toUTC().toISO();
  env.db.prepare("UPDATE schedules SET start_date = ? WHERE id = ?").run(targetDay, id);
  env.db.prepare("DELETE FROM occurrences WHERE schedule_id = ?").run(id);
  env.db
    .prepare(
      `INSERT INTO occurrences (schedule_id, occurrence_key, event_at, due_at, status)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(id, `${targetDay}T09:00#0`, targetInstant, targetInstant, occurrenceStatus);
}

const statusOf = (env: TestEnv, id: string): string | undefined =>
  getSchedule(env.db, "default", id)?.status;

const nextRunOf = (env: TestEnv, id: string): string | null | undefined =>
  getSchedule(env.db, "default", id)?.next_run_at;

describe("一次性待办次日主动询问与过期收尾", () => {
  it("次日（D+1）：09:00 前保持 active；09:00 主动询问一次（幂等），且可直接 complete {recent:true} 结单", async () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput({ title: "去银行办卡" }));
      // 模拟昨天（day(-1)）的一次性待办已推送但当日未标记完成
      makeStale(env, created.id, "notified", -1);

      const morning8 = DateTime.fromISO(`${day(0)}T08:30:00`, { zone: TZ });
      await tickSchedules(morning8, services(env), env.db);
      assert.equal(statusOf(env, created.id), "active", "次日 09:00 前保持 active，不提前作废");
      assert.equal(env.published.length, 0, "09:00 前不提前打扰");

      const morning9 = DateTime.fromISO(`${day(0)}T09:00:00`, { zone: TZ });
      await tickSchedules(morning9, services(env), env.db);
      assert.equal(statusOf(env, created.id), "active", "次日询问后仍保持 active 等待回执");
      assert.equal(env.published.length, 1, "次日 09:00 应主动询问一次");
      const pushed = env.published[0]?.input as { title: string; blocks: { notes?: string[] } };
      assert.match(pushed.title, /昨天「去银行办卡」做完了吗？/);
      assert.match((pushed.blocks.notes ?? []).join("\n"), /做完了/);

      // 同一天再次 tick：幂等不重复询问
      const morning10 = DateTime.fromISO(`${day(0)}T10:00:00`, { zone: TZ });
      await tickSchedules(morning10, services(env), env.db);
      assert.equal(env.published.length, 1, "同日不得重复发送次日询问");

      // 用户直接回复「做完了」→ complete {recent:true} 命中次日询问的 occurrence 并结单
      const done = tool(env, { action: "complete", recent: true });
      assert.notEqual(done.isError, true, done.content[0]?.text);
      assert.match(done.content[0]?.text ?? "", /已完成/);
      assert.equal(statusOf(env, created.id), "done", "回复做完了后一次性待办应置 done");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("次日（D+1）仍有 pending（snooze 延后）→ 不发次日询问也不作废", async () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "pending", -1);
      const morning9 = DateTime.fromISO(`${day(0)}T09:00:00`, { zone: TZ });
      // 把 pending 推到未来，避免 fireDue 触发它
      env.db
        .prepare("UPDATE occurrences SET due_at = ? WHERE schedule_id = ?")
        .run(morning9.plus({ hours: 3 }).toUTC().toISO(), created.id);
      await tickSchedules(morning9, services(env), env.db);
      assert.equal(env.published.length, 0);
      assert.equal(statusOf(env, created.id), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("过了次日跟进（D+2 起）、提醒已发、已无待发 → 置 cancelled 并清空 next_run_at", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "notified", -2);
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
      makeStale(env, created.id, "pending", -2);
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
      makeStale(env, created.id, "notified", -2);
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
      makeStale(env, created.id, "notified", -2);
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, created.id), "active");
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("今天与昨天的一次性待办 → 均不被 expireStaleOnceTodos 提前作废", () => {
    const env = makeTestEnv();
    try {
      const todayTodo = createSchedule(env.db, "default", onceInput({ title: "今天待办" }));
      const yesterdayTodo = createSchedule(env.db, "default", onceInput({ title: "昨天待办" }));
      makeStale(env, yesterdayTodo.id, "notified", -1);
      assert.equal(expireStaleOnceTodos(env.db), 0);
      assert.equal(statusOf(env, todayTodo.id), "active");
      assert.equal(statusOf(env, yesterdayTodo.id), "active");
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

  it("作废是软删：list {status:'all', match} 可跨状态检索，改日期 + 置 active 可复活；只置 active 会被 P2-3 拦住", () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(
        env.db,
        "default",
        onceInput({ title: "提交报销单", note: "找财务核对发票" }),
      );
      const other = createSchedule(env.db, "default", onceInput({ title: "买牛奶" }));
      makeStale(env, created.id, "notified", -2);
      expireStaleOnceTodos(env.db);

      const listed = tool(env, { action: "list", status: "cancelled" });
      assert.match(
        listed.content[0]?.text ?? "",
        /提交报销单/,
        "作废后仍可用 status=cancelled 查到",
      );

      // status="all" + match 关键词可跨 active/done/cancelled 查标题与备注
      const byNote = tool(env, { action: "list", status: "all", match: "发票" });
      assert.notEqual(byNote.isError, true);
      const byNoteJson = JSON.parse(byNote.content[0]?.text ?? "{}") as {
        数量: number;
        日程: { id: string; 状态: string }[];
      };
      assert.equal(byNoteJson.数量, 1);
      assert.equal(byNoteJson.日程[0]?.id, created.id);
      assert.equal(byNoteJson.日程[0]?.状态, "cancelled");

      const allItems = tool(env, { action: "list", status: "all" });
      const allJson = JSON.parse(allItems.content[0]?.text ?? "{}") as {
        数量: number;
        日程: { id: string }[];
      };
      assert.equal(allJson.数量, 2);
      assert.ok(allJson.日程.some((item) => item.id === other.id));

      // update 明确拒绝 status="all"
      const badUpdate = tool(env, { action: "update", id: created.id, status: "all" });
      assert.equal(badUpdate.isError, true);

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

  it("由 tickSchedules 驱动：D+2 的 tick 自动收尾，不依赖手工调用", async () => {
    const env = makeTestEnv();
    try {
      const created = createSchedule(env.db, "default", onceInput());
      makeStale(env, created.id, "notified", -1);
      const dayAfterTomorrow = DateTime.fromISO(day(1), { zone: TZ }).startOf("day");
      await tickSchedules(dayAfterTomorrow, services(env), env.db);
      assert.equal(statusOf(env, created.id), "cancelled");
    } finally {
      cleanupTestEnv(env);
    }
  });
});
