import { z } from "zod";
import { DateTime } from "luxon";
import type { DatabaseSync } from "node:sqlite";
import { DATE_RE, TIME_RE, TZ, instantToLocalDate } from "../../time.js";
import { defineActionTool } from "../../core/action-tool.js";
import { describeRecurrence, lunarMonthDayProblem } from "../../core/recurrence.js";
import type { Recurrence } from "../../core/recurrence.js";
import {
  fail,
  ok,
  okJson,
  registerModule,
  runtime,
  errorMessage,
  type ToolContext,
  type ToolResult,
} from "../../core/registry.js";
import { logger } from "../../core/logger.js";
import {
  completeSchedule,
  createScheduleIdempotent,
  deleteSchedule,
  getSchedule,
  KIND_LABEL,
  listSchedules,
  occurrenceEventAt,
  parseEscalation,
  parseOffsets,
  parseRecurrence,
  pendingOccurrences,
  resolveCompletionTarget,
  runCompletionHooks,
  runOccurrenceCleanup,
  skipSchedule,
  snoozeSchedule,
  tickSchedules,
  upcoming,
  updateSchedule,
  validateEscalation,
  type CompletionCandidate,
  type ScheduleInput,
  type SchedulePatch,
  type ScheduleRow,
} from "./service.js";
import { defaultRemindOffsets } from "./anniversary.js";

const recurrenceInput = z.object({
  freq: z.enum(["daily", "weekly", "monthly", "yearly"]).describe("循环频率"),
  interval: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(1)
    .describe("间隔（默认 1）；calendar=lunar 时只支持 1，填 >1 会报错（农历循环不按间隔跳年）"),
  byweekday: z
    .array(z.number().int().min(0).max(6))
    .max(7)
    .optional()
    .describe("weekly 时生效：0=周一…6=周日，默认开始日期的星期"),
  until: z.string().regex(DATE_RE).optional().describe("最后一次发生的日期（含）"),
  count: z.number().int().min(1).max(9999).optional().describe("最多发生次数"),
});

/**
 * MCP 入口的 escalation schema：只做「数组 / 元素范围 / 最多 5 项」的形状校验，
 * 长度下限与首元素/升序等语义规则留给 service 层（validateEscalation），
 * 否则 update 传 `[]`（清除阶梯）会在进入 handler 之前就被拒。
 */
export const scheduleEscalationInput = z
  .array(z.number().int().min(0).max(43200))
  .max(5)
  .optional()
  .describe(
    "逾期升级阶梯（分钟偏移数组，严格升序；首元素必须为 0 = 截止时刻本身，后续为逾期后的分钟偏移，如 [0,60,360,1440] 表示截止/1h/6h/24h 各提醒一次；仅 kind=todo 可用，设置后忽略 resend_minutes）",
  );

function parseRecurrenceInput(value: unknown): Recurrence {
  const parsed = recurrenceInput.parse(value) as Recurrence;
  // 显式传空数组会让 recurrence 引擎无候选日可产出（历史上导致同步死循环），
  // 在入口处直接拒绝，而不是留到物化阶段。
  if (parsed.freq === "weekly" && parsed.byweekday !== undefined && parsed.byweekday.length === 0) {
    throw new Error("weekly 循环的 byweekday 不能为空数组；省略该字段表示使用开始日期的星期");
  }
  return parsed;
}

/** 只收集显式提供的字段：add 时补默认值，update 时未提供的字段保持原值 */
function buildPartial(
  args: Record<string, unknown>,
  mode: "add" | "update" = "update",
): SchedulePatch {
  const patch: SchedulePatch = {};
  if (args.title !== undefined) patch.title = String(args.title);
  if (args.note !== undefined) patch.note = String(args.note);
  if (args.kind !== undefined) patch.kind = args.kind as ScheduleInput["kind"];
  if (args.calendar !== undefined) patch.calendar = args.calendar as ScheduleInput["calendar"];
  if (args.date !== undefined) patch.startDate = String(args.date);
  if (args.lunar_month !== undefined) patch.lunarMonth = Number(args.lunar_month);
  if (args.lunar_day !== undefined) patch.lunarDay = Number(args.lunar_day);
  if (args.leap_policy !== undefined) patch.leapPolicy = args.leap_policy as "follow" | "regular";
  if (args.lunar_clamp !== undefined) patch.lunarClamp = Boolean(args.lunar_clamp);
  if (args.time !== undefined) patch.time = String(args.time);
  if (args.all_day !== undefined) patch.allDay = Boolean(args.all_day);
  if (args.recurrence !== undefined) patch.recurrence = parseRecurrenceInput(args.recurrence);
  if (args.remind_offsets !== undefined) {
    patch.remindOffsets = args.remind_offsets as number[];
  }
  if (args.resend_minutes !== undefined) patch.resendMinutes = Number(args.resend_minutes);
  // escalation：undefined/null 视为未提供；update 传空数组 [] = 清除阶梯；add 传 [] 非法
  if (args.escalation !== undefined && args.escalation !== null) {
    if (!Array.isArray(args.escalation)) throw new Error("escalation 需要是分钟偏移数组");
    const value = (args.escalation as unknown[]).map((v) => Number(v));
    if (mode === "update" && value.length === 0) {
      patch.escalation = null;
    } else {
      validateEscalation(value);
      patch.escalation = value;
    }
  }
  if (args.workday_filter !== undefined) {
    patch.workdayFilter = args.workday_filter as ScheduleInput["workdayFilter"];
  }
  return patch;
}

/** UTC 瞬间的本地时区文本（yyyy-LL-dd HH:mm，Asia/Shanghai）；无效/空值返回 null */
function localStampText(iso: string | null): string | null {
  if (iso === null) return null;
  const dt = DateTime.fromISO(iso, { zone: TZ });
  return dt.isValid ? dt.toFormat("yyyy-LL-dd HH:mm") : null;
}

/** list 的「待办发生」：给 agent 直接可用的 occurrence_key（complete/snooze/skip 都要它） */
function rowWithPendingOccurrences(db: DatabaseSync, row: ScheduleRow): Record<string, unknown> {
  const published = rowToPublic(row);
  const pending = pendingOccurrences(db, row.id, 5);
  if (pending.length === 0) return published;
  return {
    ...published,
    待办发生: pending.map((item) => {
      // 事件时刻与提醒时刻都给本地文本，与 list/upcoming 的「(本地)」口径一致；
      // 脏数据（event_at 不是合法 ISO）时整键省略，绝不让 null 漏进 list 的字符串输出
      const eventAt = localStampText(item.event_at);
      const dueAt = localStampText(item.due_at);
      return {
        occurrence_key: item.occurrence_key,
        ...(eventAt === null ? {} : { 事件时间: eventAt }),
        ...(dueAt === null ? {} : { 提醒时间: dueAt }),
      };
    }),
  };
}

/**
 * 「日历」栏文本：公历行回显 start_date；农历行回显「农历M月D日」。
 * 畸形农历存量行（NULL/越界月日）改为与「重复」栏同口径的说明——裸插值会漏出
 * 「农历null月null日」，那是模板漏洞而非用户能懂的信息（N15，与 describeRecurrence 共用判定）。
 */
function calendarText(row: ScheduleRow): string | null {
  if (row.calendar !== "lunar") return row.start_date;
  return (
    lunarMonthDayProblem(row.calendar, row.lunar_month, row.lunar_day) ??
    `农历${row.lunar_month}月${row.lunar_day}日`
  );
}

function rowToPublic(row: ScheduleRow): Record<string, unknown> {
  // 逐行容错：一条损坏的 recurrence_json 只应让该行显示「规则损坏」，
  // 而不是让整个 list/upcoming 工具报错（脏数据由导入或手改库引入）。
  let rec: ReturnType<typeof parseRecurrence> = null;
  let recurrenceBroken = false;
  try {
    rec = parseRecurrence(row.recurrence_json);
  } catch {
    recurrenceBroken = true;
  }
  const escalation = parseEscalation(row.escalation_json);
  return {
    id: row.id,
    标题: row.title,
    类型: escalation === null ? KIND_LABEL[row.kind] : "截止",
    日历: calendarText(row),
    时间: row.all_day === 1 ? `${row.time}（全天）` : row.time,
    重复: recurrenceBroken
      ? "（循环规则损坏，需修复）"
      : describeRecurrence(
          {
            calendar: row.calendar,
            recurrence: rec,
            lunarMonth: row.lunar_month,
            lunarDay: row.lunar_day,
            leapPolicy: (row.leap_policy ?? "follow") as "follow" | "regular",
            lunarClamp: row.lunar_clamp === 1,
          },
          row.start_date,
        ),
    提醒: parseOffsets(row.remind_offsets_json),
    ...(escalation === null ? {} : { 升级提醒: escalation }),
    工作日筛选: workdayFilterLabel(row.workday_filter),
    重发分钟: row.resend_minutes,
    ...(row.note === null ? {} : { 备注: row.note }),
    状态: row.status,
    下次提醒: row.next_run_at,
    // 原「下次提醒」是 UTC ISO（差 8 小时易误读），补本地时区文本；原键保留不动
    "下次提醒(本地)": localStampText(row.next_run_at),
    版本: row.version,
  };
}

/** 回执里的单次发生描述：本地事件时间 + key（多候选时让 agent 原样列给用户选） */
function candidateToPublic(c: CompletionCandidate): Record<string, unknown> {
  return {
    id: c.schedule.id,
    标题: c.schedule.title,
    occurrence_key: c.occurrenceKey,
    事件时间: localStampText(c.eventAt),
    ...(c.schedule.note === null ? {} : { 备注: c.schedule.note }),
  };
}

/**
 * 单次完成后的模块回调（如周期账自动入账）：只在「完成了某一次发生」时触发，
 * all=true 结束系列不算交了某一期。回调字段并进回执。
 */
function completionExtras(
  ctx: ToolContext,
  row: ScheduleRow,
  occurrenceKey: string,
  eventAt: string | null,
): Record<string, unknown> {
  if (eventAt === null) return {};
  return runCompletionHooks({ db: ctx.db, ctx, schedule: row, occurrenceKey, eventAt });
}

function completeByDescription(ctx: ToolContext, args: Record<string, unknown>) {
  const db = ctx.db;
  const profileId = ctx.profileId;
  const resolution = resolveCompletionTarget(db, profileId, {
    match: args.match === undefined || args.match === null ? null : String(args.match),
    date: args.date === undefined || args.date === null ? null : String(args.date),
    recent: args.recent === true,
  });
  switch (resolution.kind) {
    case "single": {
      const { candidate } = resolution;
      const row = completeSchedule(db, profileId, candidate.schedule.id, candidate.occurrenceKey);
      return okJson({
        结果: "已完成",
        已完成: candidateToPublic(candidate),
        状态: row.status,
        "下次提醒(本地)": localStampText(row.next_run_at),
        ...completionExtras(ctx, row, candidate.occurrenceKey, candidate.eventAt),
      });
    }
    case "candidates":
      return okJson({
        结果: "多个候选",
        说明: "匹配到多个待完成的发生，请让用户确认是哪一个，再用 id + occurrence_key 完成",
        候选: resolution.candidates.map(candidateToPublic),
      });
    case "already":
      return okJson({
        结果: "已处理",
        说明: `「${resolution.schedule.title}」${resolution.eventDate} 那次已经完成，无需重复操作`,
        id: resolution.schedule.id,
        "下次提醒(本地)": localStampText(resolution.schedule.next_run_at),
      });
    case "none":
      return okJson({ 结果: "未找到", 说明: resolution.reason });
  }
}

function workdayFilterLabel(value: ScheduleRow["workday_filter"]): string {
  if (value === "workday") return "仅工作日";
  if (value === "holiday") return "仅节假日";
  return "不限";
}

function scheduleAdd(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db;
  if (args.title === undefined) return fail("add 需要 title");
  const patch = buildPartial(args, "add");
  const kind = patch.kind ?? "todo";
  const input: ScheduleInput = {
    title: patch.title as string,
    note: patch.note ?? null,
    kind,
    calendar: patch.calendar ?? "solar",
    startDate: patch.startDate ?? null,
    lunarMonth: patch.lunarMonth ?? null,
    lunarDay: patch.lunarDay ?? null,
    leapPolicy: patch.leapPolicy ?? "follow",
    lunarClamp: patch.lunarClamp ?? true,
    time: patch.time ?? "09:00",
    // 未显式指定时按"有具体时刻"处理（对齐 v1 的 allDay 可空语义）；
    // 否则即使传了 time，也会被展示成"全天"。
    allDay: patch.allDay ?? false,
    recurrence: patch.recurrence ?? (kind === "todo" ? null : { freq: "yearly", interval: 1 }),
    // 未显式给 remind_offsets 时按 kind 取默认：生日/纪念日「提前 7 天 + 前 1 天 + 当天」，
    // 待办到点提醒。只影响新建；存量日程的 remind_offsets_json 不回写。
    remindOffsets: patch.remindOffsets ?? defaultRemindOffsets(kind),
    resendMinutes: patch.resendMinutes ?? 0,
    escalation: patch.escalation ?? null,
    workdayFilter: patch.workdayFilter ?? "any",
  };
  // request_id 是 add 的幂等键（写 schedules.client_token）：MCP 超时重试带同一个值
  // 会返回首次创建的**原日程**，不重建 occurrence、不重复发提醒。
  const requestId =
    args.request_id === undefined || args.request_id === null ? null : String(args.request_id);
  const { row, existed } = createScheduleIdempotent(db, ctx.profileId, input, requestId);
  return okJson({ 已创建: rowToPublic(row), ...(existed ? { 已存在: true } : {}) });
}

function scheduleList(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db;
  const status = (args.status as string) ?? "active";
  const limit = (args.limit as number) ?? 20;
  const match = args.match === undefined || args.match === null ? undefined : String(args.match);
  const rows = listSchedules(db, ctx.profileId, status, limit, match);
  return okJson({
    日程: rows.map((row) => rowWithPendingOccurrences(db, row)),
    数量: rows.length,
  });
}

function scheduleUpdate(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db;
  const id = args.id as string;
  if (id === undefined) return fail("update 需要 id");
  const patch = buildPartial(args);
  if (args.status !== undefined) {
    if (args.status === "all") return fail("update 的 status 只能是 active / done / cancelled");
    const status = args.status as ScheduleRow["status"];
    if (status === "active" || status === "done" || status === "cancelled") patch.status = status;
  }
  if (Object.keys(patch).length === 0) return fail("没有提供要更新的字段");
  const row = updateSchedule(db, ctx.profileId, id, patch);
  return okJson({ 已更新: rowToPublic(row) });
}

function scheduleComplete(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db;
  const id = args.id as string;
  const byDescription = (args.match !== undefined && args.match !== null) || args.recent === true;
  if (byDescription) {
    if (id !== undefined) return fail("complete 的 id 与 match/recent 不能同时提供");
    if (args.occurrence_key !== undefined && args.occurrence_key !== null) {
      return fail("complete 的 occurrence_key 只能配合 id 使用");
    }
    if (args.all === true) return fail("按描述完成不支持 all=true（结束系列请用 id + all）");
    return completeByDescription(ctx, args);
  }
  if (id === undefined) return fail("complete 需要 id，或用 match / recent:true 按描述完成");
  // null / 未提供都表示「不指定单次」（HTTP JSON 里 null 很常见，不要落成字符串 "null"）
  const occurrenceKey =
    args.occurrence_key === undefined || args.occurrence_key === null
      ? null
      : String(args.occurrence_key);
  const eventAt =
    occurrenceKey === null || args.all === true
      ? null
      : occurrenceEventAt(db, String(id), occurrenceKey);
  // all=true 才结束整个系列（循环日程裸调 complete 会在 service 层被拒，防误点终止系列）
  const row = completeSchedule(db, ctx.profileId, id, occurrenceKey, {
    all: args.all === true,
  });
  const extras = occurrenceKey === null ? {} : completionExtras(ctx, row, occurrenceKey, eventAt);
  // P2-1：all=true 现在对任意 kind（含生日/纪念日）都置终态 done，回执必须说清「系列已结束」，
  // 不能只给一个「已完成」让调用方以为系列还在。状态字段仍与库内真实值同源（rowToPublic）。
  return okJson({
    已完成: rowToPublic(row),
    ...(args.all === true
      ? { 说明: "已结束整个系列（状态置 done），不会再物化或提醒后续发生" }
      : {}),
    ...extras,
  });
}

function scheduleSnooze(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const id = args.id as string;
  if (id === undefined) return fail("snooze 需要 id");
  const result = snoozeSchedule(ctx.db, ctx.profileId, id, {
    occurrenceKey:
      args.occurrence_key === undefined || args.occurrence_key === null
        ? null
        : String(args.occurrence_key),
    minutes: args.minutes === undefined || args.minutes === null ? null : Number(args.minutes),
    until: args.until === undefined || args.until === null ? null : String(args.until),
  });
  return okJson({
    已推迟: {
      id: result.row.id,
      标题: result.row.title,
      occurrence_key: result.occurrenceKey,
      // 与 list/upcoming 同口径：「提醒时间」是 UTC ISO，另给本地文本
      提醒时间: result.dueAt,
      "提醒时间(本地)": localStampText(result.dueAt),
      状态: "pending",
      版本: result.row.version,
    },
  });
}

function scheduleSkip(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const id = args.id as string;
  if (id === undefined) return fail("skip 需要 id");
  const result = skipSchedule(
    ctx.db,
    ctx.profileId,
    id,
    args.occurrence_key === undefined || args.occurrence_key === null
      ? null
      : String(args.occurrence_key),
  );
  return okJson({
    已跳过: {
      id: result.row.id,
      标题: result.row.title,
      occurrence_key: result.occurrenceKey,
      剩余未完成: result.remaining,
      // 回执必须与真实状态一致：一次性待办 skip 后整条日程已收尾（done），
      // 只写「已跳过」会让调用方以为系列还在（P2-2 / C-03）。
      状态: result.row.status,
      已结束该待办: result.ended,
      ...(result.ended
        ? { 说明: "已跳过并结束该待办（一次性待办没有后续发生，日程已置为 done）" }
        : {}),
      版本: result.row.version,
    },
  });
}

function scheduleDelete(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const id = args.id as string;
  if (id === undefined) return fail("delete 需要 id");
  if (getSchedule(ctx.db, ctx.profileId, id) === undefined) return fail(`日程不存在: ${id}`);
  deleteSchedule(ctx.db, ctx.profileId, id);
  return ok(`已删除日程 ${id}`);
}

function scheduleUpcoming(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const limit = (args.limit as number) ?? 10;
  const items = upcoming(ctx.db, ctx.profileId, limit);
  return okJson({
    即将到来: items.map((i) => {
      const escalation = parseEscalation(i.escalation_json);
      return {
        标题: i.title,
        类型: escalation === null ? KIND_LABEL[i.kind] : "截止",
        id: i.schedule_id,
        提醒时间: i.due_at,
        // 原「提醒时间」是 UTC ISO（差 8 小时易误读），补本地时区文本；原键保留不动
        "提醒时间(本地)": localStampText(i.due_at),
        事件日期: instantToLocalDate(i.event_at),
        工作日筛选: workdayFilterLabel(i.workday_filter),
        重发分钟: i.resend_minutes,
        ...(i.note === null ? {} : { 备注: i.note }),
        occurrence_key: i.occurrence_key,
        ...(escalation === null ? {} : { 升级提醒: escalation }),
      };
    }),
  });
}

/** buildPartial 读取的全部字段（add / update 共用） */
const PATCH_FIELDS = [
  "title",
  "note",
  "kind",
  "calendar",
  "date",
  "lunar_month",
  "lunar_day",
  "leap_policy",
  "lunar_clamp",
  "time",
  "all_day",
  "recurrence",
  "remind_offsets",
  "resend_minutes",
  "escalation",
  "workday_filter",
] as const;

/**
 * P2-21 同口径：inputSchema 由所有 action 共享，与当前 action 无关的字段过去被静默忽略。
 * schedule 本轮补上字段白名单，表外字段显式失败（`未知字段: <名>（action=<action> 不接受）`；
 * 值为 undefined 的键不算传了。白名单必须与各分支真正读取的字段一一对应，不得扩大既有契约。
 * complete 的 date 只在 match/recent 路径读取，但保留在白名单里避免误伤。
 */
const scheduleDispatch = defineActionTool({
  actions: {
    add: { fields: [...PATCH_FIELDS, "request_id"], handler: scheduleAdd },
    list: { fields: ["status", "limit", "match"], handler: scheduleList },
    update: { fields: ["id", ...PATCH_FIELDS, "status"], handler: scheduleUpdate },
    complete: {
      fields: ["id", "occurrence_key", "all", "match", "recent", "date"],
      handler: scheduleComplete,
    },
    snooze: { fields: ["id", "occurrence_key", "minutes", "until"], handler: scheduleSnooze },
    skip: { fields: ["id", "occurrence_key"], handler: scheduleSkip },
    delete: { fields: ["id"], handler: scheduleDelete },
    upcoming: { fields: ["limit"], handler: scheduleUpcoming },
  },
});

export function scheduleTool(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  try {
    return scheduleDispatch.handler(args, ctx);
  } catch (e) {
    return fail(errorMessage(e));
  }
}

registerModule({
  name: "schedule",
  tools: [
    {
      name: "schedule",
      description:
        "Profile 私有日程：待办/生日/纪念日，支持公历与农历（闰月策略、腊月三十顺延）、循环（每天/每周/每月/每年 + until/count）、按法定工作日/节假日重复、多级提醒与到点重发。" +
        "带 escalation 的待办即「截止型日程」：到达截止时刻后按阶梯依次重发升级提醒（逾期越久提醒越频繁），直到 complete；阶梯首元素固定为 0（截止时刻本身），且仅 kind=todo 可设；设置 escalation 后 resend_minutes 被忽略（不再产生到点重发）。" +
        "action=add 创建（calendar=lunar 时需 lunar_month/lunar_day 且按年循环；生日/纪念日默认按年循环；可选 request_id 幂等键，重试不会重复创建）；" +
        "list 查询（支持 status=active/done/cancelled/all 与 match 关键词检索标题/备注；每行「待办发生」给出可用的 occurrence_key）；update 修改（escalation 传 [] 清除阶梯）；" +
        "complete 完成：一次性日程直接完成；循环日程必须带 occurrence_key 只完成该次，结束整个系列请显式传 all=true；" +
        "用户口头说某事做完了时，优先用 complete + match（关键词）或 recent:true（只说「交了/搞定了」时）由服务端定位，不必先 list；" +
        "snooze 推迟单次提醒（minutes 或 until）；skip 跳过单次发生（循环系列继续；一次性待办则跳过并结束该待办，回执的「状态」为 done）；delete 删除；upcoming 查即将提醒。",
      inputSchema: {
        action: scheduleDispatch.actionEnum(),
        id: z.string().optional().describe("update/complete/snooze/skip/delete 时必填"),
        title: z.string().min(1).max(120).optional(),
        note: z.string().max(500).optional(),
        kind: z.enum(["todo", "birthday", "anniversary"]).optional().describe("默认 todo"),
        calendar: z.enum(["solar", "lunar"]).optional().describe("默认 solar"),
        date: z
          .string()
          .regex(DATE_RE)
          .optional()
          .describe(
            "add/update：公历开始日期 YYYY-MM-DD；complete+match：要完成的那一天，缺省今天",
          ),
        lunar_month: z.number().int().min(1).max(12).optional(),
        lunar_day: z.number().int().min(1).max(30).optional(),
        leap_policy: z.enum(["follow", "regular"]).optional().describe("闰月策略，默认 follow"),
        lunar_clamp: z
          .boolean()
          .optional()
          .describe(
            "农历日越界（如腊月三十缺失）取当月最后一天，默认 true；关掉后遇到小月（如腊月三十）会整年跳过，不产生提醒",
          ),
        time: z.string().regex(TIME_RE).optional().describe("提醒时刻 HH:MM，默认 09:00"),
        all_day: z
          .boolean()
          .optional()
          .describe("默认 false（有具体时刻按时间提醒）；纯日期事件设 true"),
        recurrence: recurrenceInput.optional(),
        workday_filter: z
          .enum(["any", "workday", "holiday"])
          .optional()
          .describe("仅公历；节假日数据缺失时自动暂停"),
        remind_offsets: z
          .array(z.number().int().min(-43200).max(43200))
          .min(1)
          .max(5)
          .optional()
          .describe(
            "提醒偏移分钟（相对事件时间，负数=提前），1-5 项；新建时默认：待办 [0]，生日/纪念日 [-10080,-1440,0]（提前 7 天 + 前 1 天 + 当天）",
          ),
        resend_minutes: z
          .number()
          .int()
          .min(0)
          .max(1440)
          .optional()
          .describe("待办到点后 N 分钟重发一次，默认 0；设置 escalation 时被忽略"),
        escalation: scheduleEscalationInput,
        status: z
          .enum(["active", "done", "cancelled", "all"])
          .optional()
          .describe("list 过滤（all 含全部状态）/ update 修改（仅 active/done/cancelled）"),
        limit: z.number().int().min(1).max(100).optional(),
        occurrence_key: z
          .string()
          .optional()
          .describe(
            "complete/snooze/skip 可选：指定单次发生（形如 <日期>T<时刻>#N，可从 list 的「待办发生」或 upcoming 取）；缺省取该日程最早未完成的一次",
          ),
        all: z
          .boolean()
          .optional()
          .describe("complete 时结束整个系列（循环日程必须显式传 true 才会终止系列）"),
        match: z
          .string()
          .min(1)
          .max(60)
          .optional()
          .describe(
            "list 按标题/备注关键词筛选；complete 按描述完成（不传 id）：标题/备注关键词，如「巡检」「话费」，在 date（缺省今天）那天的未完成发生里定位，唯一则直接完成，多个返回候选，已完成返回「已处理」",
          ),
        recent: z
          .boolean()
          .optional()
          .describe(
            "complete 按最近推送完成（不传 id/match）：用户只说「交了/做完了/打了」而对话里没有对应提醒时用；取今天已推送且未处理的提醒，唯一则直接完成，多个返回候选",
          ),
        minutes: z
          .number()
          .int()
          .min(1)
          .max(10080)
          .optional()
          .describe("snooze 时必填（与 until 二选一）：顺延的分钟数，1-10080"),
        until: z
          .string()
          .regex(TIME_RE)
          .optional()
          .describe("snooze 时必填（与 minutes 二选一）：顺延到下一个该本地时刻 HH:mm"),
        request_id: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "add 的幂等键（1-128 字符）：MCP 超时重试时带同一个值不会重复创建日程，返回首次创建的原日程并附 已存在: true",
          ),
      },
      handler: scheduleTool,
    },
  ],
  jobs: [
    {
      name: "occurrence_cleanup",
      cron: "30 4 * * *",
      handler: () => {
        const { db } = runtime();
        const deleted = runOccurrenceCleanup(db);
        if (deleted > 0) logger.info(`日程 occurrence 清理：删除 ${deleted} 行`);
        else logger.debug("日程 occurrence 清理：没有到期的历史行");
      },
    },
  ],
  tick: async (at) => {
    const rt = runtime();
    await tickSchedules(at, rt.services, rt.db);
  },
});
