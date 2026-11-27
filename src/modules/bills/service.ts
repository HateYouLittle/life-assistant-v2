import type { DatabaseSync } from "node:sqlite";
import { DATE_RE, isDate, TIME_RE, instantToLocalDate, nowIso, todayIso } from "../../time.js";
import { withTransaction } from "../../core/database.js";
import type { Recurrence } from "../../core/recurrence.js";
import { ensureProfile, newId } from "../../core/settings.js";
import { errorMessage, type ToolContext } from "../../core/registry.js";
import {
  addExpenseChecked,
  categoryScopeForLedger,
  centsToYuan,
  getLedger,
  getVisibleLedger,
  normalizeCategory,
  writableLedgers,
  type ExpenseRow,
  type LedgerRow,
} from "../bookkeeping/service.js";
import {
  completeSchedule,
  createSchedule,
  deleteSchedule,
  getSchedule,
  materializeSchedule,
  pendingOccurrences,
  updateSchedule,
  type ScheduleInput,
  type ScheduleRow,
} from "../schedule/service.js";

/**
 * 周期账模板（固定周期支出：话费、订阅、会员……）。
 *
 * 不另起调度器：每个开启提醒的模板挂一条 schedules 循环待办（schedule_id），到期提醒、
 * 通道、notify prefs 全部沿用 schedule.reminder 的既有链路；本模块只负责
 * ① 给这条提醒换上「该交话费了 ¥50（通讯）」的标题与回复提示（见 index.ts 的装饰器），
 * ② 用户说「交了」时按模板入账，幂等键 = 模板 id + 期次日期（同一期只入一笔）。
 */

export interface BillRow {
  id: string;
  profile_id: string;
  name: string;
  amount_cents: number;
  category: string;
  ledger_id: string;
  start_date: string;
  recurrence_json: string;
  time: string;
  auto_remind: number;
  schedule_id: string | null;
  note: string | null;
  status: "active" | "paused";
  created_at: string;
  updated_at: string;
  client_token: string | null;
}

export interface BillInput {
  name: string;
  amountCents: number;
  category: string;
  ledgerId: string;
  /** 下次到期日（本地日历日），也是循环的相位锚点：每月 31 日的模板在小月夹到月末 */
  startDate: string;
  recurrence: Recurrence;
  time: string;
  autoRemind: boolean;
  note: string | null;
}

export interface BillPatch {
  name?: string;
  amountCents?: number;
  category?: string;
  ledgerId?: string;
  startDate?: string;
  freq?: Recurrence["freq"];
  interval?: number;
  time?: string;
  autoRemind?: boolean;
  note?: string | null;
}

const NAME_MAX = 40;
const CATEGORY_MAX = 20;
const NOTE_MAX = 200;
const CLIENT_TOKEN_MAX = 128;

/** 金额展示：整元不带 .00（「¥50」），否则两位小数 */
export function yuanText(cents: number): string {
  return cents % 100 === 0 ? `¥${cents / 100}` : `¥${centsToYuan(cents)}`;
}

/** 「话费」→「该交话费了」；名称本身以「交」开头时不再重复（「交物业费」→「该交物业费了」） */
export function dueTitle(bill: Pick<BillRow, "name" | "amount_cents" | "category">): string {
  const subject = bill.name.startsWith("交") ? bill.name.slice(1) : bill.name;
  return `该交${subject}了 ${yuanText(bill.amount_cents)}（${bill.category}）`;
}

/** 关联日程的标题：带上名称，schedule complete {match:"话费"} 才能命中 */
function scheduleTitleOf(name: string): string {
  return name.startsWith("交") ? name : `交${name}`;
}

/**
 * 期次的入账幂等键：同一模板同一期（以到期日为准）只能入账一次。
 * 直接落 expenses.client_token，复用 expense add 的分范围唯一索引与「撞键查回」机制。
 */
export function billRequestId(billId: string, period: string): string {
  return `bill:${billId}:${period}`;
}

function assertName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > NAME_MAX) throw new Error(`名称需为 1-${NAME_MAX} 个字符`);
  return trimmed;
}

function assertAmount(cents: number): void {
  if (!Number.isInteger(cents) || cents <= 0 || cents > 100_000_000) {
    throw new Error(`金额不合法: ${String(cents / 100)}`);
  }
}

function assertCategory(db: DatabaseSync, scope: string | null, input: string): string {
  const value = normalizeCategory(db, scope, input);
  if (value === "") throw new Error("周期账必须给 category（如「通讯」），入账时按它记");
  if (value.length > CATEGORY_MAX) throw new Error(`分类过长（≤${CATEGORY_MAX} 字符）`);
  return value;
}

function assertNote(note: string | null): string | null {
  if (note === null || note.trim() === "") return null;
  if (note.trim().length > NOTE_MAX) throw new Error(`备注过长（≤${NOTE_MAX} 字符）`);
  return note.trim();
}

function assertDate(date: string): void {
  if (!DATE_RE.test(date) || !isDate(date)) {
    throw new Error(`日期不合法: ${date}`);
  }
}

function assertTime(time: string): void {
  if (!TIME_RE.test(time)) throw new Error(`时刻不合法: ${time}`);
}

function assertInterval(interval: number): void {
  if (!Number.isInteger(interval) || interval < 1 || interval > 36) {
    throw new Error(`间隔不合法: ${String(interval)}（需为 1-36 的整数）`);
  }
}

/** 模板账本必须是当前 Profile 可写的活动账本（家庭 + 自己的个人账本，未归档） */
function assertWritableLedger(db: DatabaseSync, profileId: string, ledgerId: string): LedgerRow {
  const ledger = writableLedgers(db, profileId).find((row) => row.id === ledgerId);
  if (ledger === undefined) throw new Error(`账本不存在或不可写: ${ledgerId}`);
  return ledger;
}

export function getBill(db: DatabaseSync, profileId: string, id: string): BillRow | undefined {
  return db
    .prepare("SELECT * FROM recurring_bills WHERE id = ? AND profile_id = ?")
    .get(id, profileId) as BillRow | undefined;
}

export function billBySchedule(db: DatabaseSync, scheduleId: string): BillRow | undefined {
  return db
    .prepare("SELECT * FROM recurring_bills WHERE schedule_id = ? AND status = 'active'")
    .get(scheduleId) as BillRow | undefined;
}

export function listBills(
  db: DatabaseSync,
  profileId: string,
  status: "active" | "paused" | "all" = "active",
): BillRow[] {
  return (status === "all"
    ? db
        .prepare("SELECT * FROM recurring_bills WHERE profile_id = ? ORDER BY created_at")
        .all(profileId)
    : db
        .prepare(
          "SELECT * FROM recurring_bills WHERE profile_id = ? AND status = ? ORDER BY created_at",
        )
        .all(profileId, status)) as unknown as BillRow[];
}

function getBillByToken(db: DatabaseSync, profileId: string, token: string): BillRow | undefined {
  return db
    .prepare("SELECT * FROM recurring_bills WHERE profile_id = ? AND client_token = ?")
    .get(profileId, token) as BillRow | undefined;
}

/**
 * 启用中且开启自动提醒的周期账，若关联日程已被外部删除（schedule_id 置 NULL）或不再 active，
 * 判为提醒已断开。
 */
export function isReminderBroken(db: DatabaseSync, bill: BillRow): boolean {
  if (bill.status !== "active" || bill.auto_remind !== 1) return false;
  if (bill.schedule_id === null) return true;
  const schedule = getSchedule(db, bill.profile_id, bill.schedule_id);
  return schedule === undefined || schedule.status !== "active";
}

function scheduleInputOf(bill: {
  name: string;
  startDate: string;
  recurrence: Recurrence;
  time: string;
}): ScheduleInput {
  return {
    title: scheduleTitleOf(bill.name),
    note: null,
    kind: "todo",
    calendar: "solar",
    startDate: bill.startDate,
    lunarMonth: null,
    lunarDay: null,
    leapPolicy: "follow",
    lunarClamp: true,
    time: bill.time,
    allDay: false,
    recurrence: bill.recurrence,
    remindOffsets: [0],
    resendMinutes: 0,
    escalation: null,
    workdayFilter: "any",
  };
}

export interface CreateBillOutcome {
  bill: BillRow;
  existed: boolean;
}

/**
 * 新建模板：在单个原子事务（SAVEPOINT 嵌套）内同时建关联提醒日程与插入模板行；
 * 任一步失败整笔回滚，不留孤儿提醒日程。幂等键撞车时回滚后查回原模板。
 */
export function createBill(
  db: DatabaseSync,
  profileId: string,
  input: BillInput,
  clientToken: string | null = null,
): CreateBillOutcome {
  if (clientToken !== null) {
    if (clientToken.trim() === "" || clientToken.length > CLIENT_TOKEN_MAX) {
      throw new Error(`request_id 不合法（需为 1-${CLIENT_TOKEN_MAX} 个非空白字符）`);
    }
    const existing = getBillByToken(db, profileId, clientToken);
    if (existing !== undefined) return { bill: existing, existed: true };
  }
  const name = assertName(input.name);
  assertAmount(input.amountCents);
  const ledger = assertWritableLedger(db, profileId, input.ledgerId);
  const category = assertCategory(db, categoryScopeForLedger(ledger, profileId), input.category);
  const note = assertNote(input.note);
  assertDate(input.startDate);
  assertTime(input.time);
  assertInterval(input.recurrence.interval ?? 1);

  try {
    const bill = withTransaction(db, () => {
      ensureProfile(db, profileId);
      const schedule = input.autoRemind
        ? createSchedule(db, profileId, scheduleInputOf({ ...input, name }))
        : null;
      const id = newId();
      const ts = nowIso();
      db.prepare(
        `INSERT INTO recurring_bills (id, profile_id, name, amount_cents, category, ledger_id, start_date,
           recurrence_json, time, auto_remind, schedule_id, note, status, created_at, updated_at, client_token)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      ).run(
        id,
        profileId,
        name,
        input.amountCents,
        category,
        input.ledgerId,
        input.startDate,
        JSON.stringify(input.recurrence),
        input.time,
        input.autoRemind ? 1 : 0,
        schedule?.id ?? null,
        note,
        ts,
        ts,
        clientToken,
      );
      return getBill(db, profileId, id) as BillRow;
    });
    return { bill, existed: false };
  } catch (e) {
    if (clientToken !== null && errorMessage(e).includes("client_token")) {
      const existing = getBillByToken(db, profileId, clientToken);
      if (existing !== undefined) return { bill: existing, existed: true };
    }
    throw e;
  }
}

/**
 * 更新模板（原子事务）：支持改名称、金额、分类、账本、备注，以及到期日/周期/提醒时刻/提醒开关。
 * 启用状态下若修改了日程节奏字段或开启/重建提醒，会原子取消旧关联日程并新建同步的循环提醒。
 */
export function updateBill(
  db: DatabaseSync,
  profileId: string,
  id: string,
  patch: BillPatch,
): BillRow {
  return withTransaction(db, () => {
    const bill = getBill(db, profileId, id);
    if (bill === undefined) throw new Error(`周期账不存在: ${id}`);
    const name = patch.name === undefined ? bill.name : assertName(patch.name);
    if (patch.amountCents !== undefined) assertAmount(patch.amountCents);
    const targetLedger =
      patch.ledgerId !== undefined
        ? assertWritableLedger(db, profileId, patch.ledgerId)
        : getLedger(db, bill.ledger_id);
    const categoryScope =
      targetLedger === undefined ? profileId : categoryScopeForLedger(targetLedger, profileId);
    const category =
      patch.category === undefined
        ? bill.category
        : assertCategory(db, categoryScope, patch.category);
    const note = patch.note === undefined ? bill.note : assertNote(patch.note);

    const oldRec = JSON.parse(bill.recurrence_json) as Recurrence;
    const startDate = patch.startDate ?? bill.start_date;
    const freq = patch.freq ?? oldRec.freq;
    const interval = patch.interval ?? oldRec.interval ?? 1;
    const time = patch.time ?? bill.time;
    const autoRemind = patch.autoRemind ?? bill.auto_remind === 1;

    if (patch.startDate !== undefined) assertDate(startDate);
    if (patch.time !== undefined) assertTime(time);
    if (patch.interval !== undefined) assertInterval(interval);

    const newRecurrence: Recurrence = { freq, interval };
    const newRecurrenceJson = JSON.stringify(newRecurrence);
    const timingChanged =
      startDate !== bill.start_date ||
      newRecurrenceJson !== bill.recurrence_json ||
      time !== bill.time;

    let nextScheduleId = bill.schedule_id;
    if (bill.status === "active") {
      const existing =
        bill.schedule_id === null ? undefined : getSchedule(db, profileId, bill.schedule_id);
      const hasActiveSchedule = existing !== undefined && existing.status === "active";

      if (!autoRemind) {
        if (hasActiveSchedule) deleteSchedule(db, profileId, existing.id);
        nextScheduleId = null;
      } else if (
        timingChanged ||
        (!hasActiveSchedule && (patch.autoRemind === true || timingChanged))
      ) {
        if (hasActiveSchedule) deleteSchedule(db, profileId, existing.id);
        const created = createSchedule(
          db,
          profileId,
          scheduleInputOf({ name, startDate, recurrence: newRecurrence, time }),
        );
        nextScheduleId = created.id;
      } else if (hasActiveSchedule && name !== bill.name) {
        updateSchedule(db, profileId, existing.id, { title: scheduleTitleOf(name) });
      }
    }

    db.prepare(
      `UPDATE recurring_bills
       SET name = ?, amount_cents = ?, category = ?, ledger_id = ?, start_date = ?,
           recurrence_json = ?, time = ?, auto_remind = ?, schedule_id = ?, note = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      name,
      patch.amountCents ?? bill.amount_cents,
      category,
      patch.ledgerId ?? bill.ledger_id,
      startDate,
      newRecurrenceJson,
      time,
      autoRemind ? 1 : 0,
      nextScheduleId,
      note,
      nowIso(),
      id,
    );
    return getBill(db, profileId, id) as BillRow;
  });
}

/**
 * 停用（原子事务）：模板置 paused，关联日程取消（deleteSchedule：status=cancelled，未发的 occurrence 清掉），
 * 之后不再产生提醒。历史 expenses 一行不动。已停用再停用幂等。
 */
export function pauseBill(db: DatabaseSync, profileId: string, id: string): BillRow {
  return withTransaction(db, () => {
    const bill = getBill(db, profileId, id);
    if (bill === undefined) throw new Error(`周期账不存在: ${id}`);
    if (bill.status === "paused") return bill;
    if (bill.schedule_id !== null) {
      const schedule = getSchedule(db, profileId, bill.schedule_id);
      if (schedule !== undefined && schedule.status === "active") {
        deleteSchedule(db, profileId, schedule.id);
      }
    }
    db.prepare("UPDATE recurring_bills SET status = 'paused', updated_at = ? WHERE id = ?").run(
      nowIso(),
      id,
    );
    return getBill(db, profileId, id) as BillRow;
  });
}

/**
 * 恢复（原子事务）：按原到期日相位与周期重建一条关联日程（物化从今天起，过去的期次不补提醒）。
 * 若模板已处于 active 但关联提醒日程已断开，同样重建并重新绑定提醒。
 */
export function resumeBill(db: DatabaseSync, profileId: string, id: string): BillRow {
  return withTransaction(db, () => {
    const bill = getBill(db, profileId, id);
    if (bill === undefined) throw new Error(`周期账不存在: ${id}`);
    const broken = isReminderBroken(db, bill);
    if (bill.status === "active" && !broken) return bill;
    assertWritableLedger(db, profileId, bill.ledger_id);
    let scheduleId: string | null = bill.schedule_id;
    if (bill.auto_remind === 1) {
      const schedule = createSchedule(
        db,
        profileId,
        scheduleInputOf({
          name: bill.name,
          startDate: bill.start_date,
          recurrence: JSON.parse(bill.recurrence_json) as Recurrence,
          time: bill.time,
        }),
      );
      scheduleId = schedule.id;
    } else {
      scheduleId = null;
    }
    db.prepare(
      "UPDATE recurring_bills SET status = 'active', schedule_id = ?, updated_at = ? WHERE id = ?",
    ).run(scheduleId, nowIso(), id);
    return getBill(db, profileId, id) as BillRow;
  });
}

/**
 * 删除模板（原子事务）：删除 recurring_bills 行并取消关联的活跃提醒日程；
 * 历史已入账的 expenses 记录完全保留。
 */
export function deleteBill(db: DatabaseSync, profileId: string, id: string): BillRow {
  return withTransaction(db, () => {
    const bill = getBill(db, profileId, id);
    if (bill === undefined) throw new Error(`周期账不存在: ${id}`);
    if (bill.schedule_id !== null) {
      const schedule = getSchedule(db, profileId, bill.schedule_id);
      if (schedule !== undefined && schedule.status === "active") {
        deleteSchedule(db, profileId, schedule.id);
      }
    }
    db.prepare("DELETE FROM recurring_bills WHERE id = ? AND profile_id = ?").run(id, profileId);
    return bill;
  });
}

/** 下次到期（本地日期）：关联日程最早一个未完成发生；无提醒或提醒断开的模板返回 null */
export function nextDueDate(db: DatabaseSync, bill: BillRow): string | null {
  if (bill.schedule_id === null || bill.status !== "active") return null;
  const schedule = getSchedule(db, bill.profile_id, bill.schedule_id);
  if (schedule === undefined || schedule.status !== "active") return null;
  const first = pendingOccurrences(db, bill.schedule_id, 1)[0];
  return first === undefined ? null : instantToLocalDate(first.event_at);
}

export interface RecordOutcome {
  entry: ExpenseRow;
  reused: boolean;
  ledger: LedgerRow;
  period: string;
}

/**
 * 按模板为某一期入账（幂等）：request_id = bill:<id>:<期次日期>，spent_on = 期次日期。
 *
 * spent_on 取期次而不是「今天」：迟交（11-30 那期 12-01 才交）也记在 11 月，保证每期
 * 落在自己的月份、月度统计不出现「一个月两笔话费」；期次日期本身就是幂等键的一部分。
 * 入账不发推送通知（与 expense add 同口径）。
 */
export function recordBillPayment(
  db: DatabaseSync,
  _ctx: ToolContext,
  bill: BillRow,
  period: string,
): RecordOutcome {
  const ledger = getVisibleLedger(db, bill.ledger_id, bill.profile_id);
  if (ledger === undefined)
    throw new Error("模板账本已不可见（可能已转给他人），请 bill update 改账本");
  const result = addExpenseChecked(db, bill.profile_id, {
    ledgerId: ledger.id,
    amountCents: bill.amount_cents,
    category: bill.category,
    note: `周期账：${bill.name}（${period} 期）`,
    spentOn: period,
    clientToken: billRequestId(bill.id, period),
  });
  const actualLedger = result.reused ? (getLedger(db, result.entry.ledger_id) ?? ledger) : ledger;
  return { entry: result.entry, reused: result.reused, ledger: actualLedger, period };
}

export interface PayOutcome extends RecordOutcome {
  /** 本次是否把一条未完成的提醒标成了 done（false = 无提醒 / 之前已完成） */
  completedOccurrence: string | null;
  schedule: ScheduleRow | null;
}

/**
 * 该周期账最近一次已入账（或已完成）且到期日 <= today 的期次：
 * 用于 `pay` 未传 `date` 时防重复扣到下一期。如果今天刚交完当期（或刚完成 11-10 那期、
 * 且当天再次说「交了」），`open[0]` 会是下个月 `12-10`；此时命中最近已交期次并返回
 * `reused: true`（「已处理」），而不是默默把下个月交掉。
 */
function recentlyPaidDuePeriod(
  db: DatabaseSync,
  bill: BillRow,
  schedule: ScheduleRow | null,
  today: string,
): string | null {
  // 1) 查该周期账在 <= today 里最新一笔通过 bill 幂等键入账的记录
  const prefix = `bill:${bill.id}:`;
  const latestExpense = db
    .prepare(
      `SELECT client_token, created_at FROM expenses
       WHERE created_by_profile = ? AND substr(client_token, 1, ?) = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(bill.profile_id, prefix.length, prefix) as
    | { client_token: string; created_at: string }
    | undefined;
  if (latestExpense !== undefined) {
    const paidPeriod = latestExpense.client_token.slice(prefix.length);
    const paidDay = instantToLocalDate(latestExpense.created_at);
    // 当天刚交过（无论当期、迟交还是提前交）再次裸调 pay 视为重复确认同一期；
    // 若同一天确实要连交两期，请显式传 date。
    if (paidDay === today) return paidPeriod;
  }
  // 2) 若关联日程有 event_at 本地日期 <= today 的 done 发生、且其发生在今天或与今日相邻且无更晚 open，
  //    但 expenses 可能不是通过上面查到的（保底只匹配存在 expense 的期次）
  if (schedule !== null) {
    const doneRow = db
      .prepare(
        `SELECT event_at FROM occurrences
         WHERE schedule_id = ? AND status = 'done'
         ORDER BY event_at DESC LIMIT 1`,
      )
      .get(schedule.id) as { event_at: string } | undefined;
    if (doneRow !== undefined) {
      const doneDate = instantToLocalDate(doneRow.event_at);
      if (doneDate <= today) {
        const exp = db
          .prepare("SELECT 1 FROM expenses WHERE created_by_profile = ? AND client_token = ?")
          .get(bill.profile_id, billRequestId(bill.id, doneDate));
        if (exp !== undefined && doneDate === today) return doneDate;
      }
    }
  }
  return null;
}

/**
 * 「交了」的单次调用：定位期次 → 完成该期提醒（若还开着）→ 按模板入账（幂等）。
 *
 * 期次选择（未显式给 date 时）：
 * 1. 关联日程里**事件日 ≤ 今天**的最早未完成发生（最常见：提醒已到、用户回「交了」）；
 * 2. 没有则检查今天是否刚交过当期（若已交过则命中当期返回「已处理」，不误交下一期）；
 * 3. 否则取下一个未完成发生（提前交）；
 * 4. 都没有（无提醒模板）则按今天。
 * 显式 date 时期次 = date，并完成该日那次未完成的提醒（若有）。
 */
export function payBill(
  db: DatabaseSync,
  ctx: ToolContext,
  bill: BillRow,
  date: string | null,
): PayOutcome {
  return withTransaction(db, () => {
    if (bill.status !== "active") throw new Error(`周期账「${bill.name}」已停用，不能入账`);
    const today = todayIso();
    const schedule =
      bill.schedule_id === null
        ? null
        : (getSchedule(db, bill.profile_id, bill.schedule_id) ?? null);
    const open =
      schedule === null || schedule.status !== "active"
        ? []
        : pendingOccurrences(db, schedule.id, 50).map((o) => ({
            key: o.occurrence_key,
            date: instantToLocalDate(o.event_at),
          }));
    let target: { key: string; date: string } | undefined;
    let period: string;
    if (date !== null) {
      period = date;
      target = open.find((o) => o.date === date);
    } else {
      const dueNow = open.find((o) => o.date <= today);
      if (dueNow !== undefined) {
        target = dueNow;
        period = dueNow.date;
      } else {
        const recentPaid = recentlyPaidDuePeriod(db, bill, schedule, today);
        if (recentPaid !== null) {
          period = recentPaid;
          target = undefined;
        } else {
          target = open[0];
          period = target?.date ?? today;
        }
      }
    }
    const recorded = recordBillPayment(db, ctx, bill, period);
    let completedOccurrence: string | null = null;
    if (target !== undefined && schedule !== null) {
      const after = completeSchedule(db, bill.profile_id, schedule.id, target.key);
      completedOccurrence = target.key;
      // 补物化下一期：回执里的「下次到期」要立刻可见，不必等下一分钟的 tick
      materializeSchedule(db, after);
    }
    return {
      ...recorded,
      completedOccurrence,
      schedule: schedule === null ? null : (getSchedule(db, bill.profile_id, schedule.id) ?? null),
    };
  });
}
