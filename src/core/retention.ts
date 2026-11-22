import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "./database.js";
import { logger } from "./logger.js";
import { recurrenceDeclaresCount } from "./recurrence.js";

/**
 * 保留策略：状态页与 outbox 的三张只增不减的表需要定期收敛。
 *
 * 这里刻意不做"一刀切删老行"：
 * - notifications：只删**已读**且其投递已终结（无 queued/sending/failed）的行；
 *   未读通知是 `notify.pull` 的兜底数据源，删掉就是静默丢通知。
 * - deliveries：随通知级联删除（外键 ON DELETE CASCADE），不必单独处理。
 * - schedules：只删**已取消**且超过保留期的行。使用 `recurrence.count` 的日程永不删 ——
 *   发生次数上限依赖历史 occurrence 行数，删掉会让已达上限的循环复活（与
 *   occurrence 清理同一豁免口径）。
 */

export const NOTIFICATION_RETENTION_DAYS = 180;
export const CANCELLED_SCHEDULE_RETENTION_DAYS = 180;
/**
 * 审计日志保留期：只增不减，且每次写接口都留痕，长期运行必然膨胀。
 * 与通知同口径 180 天——出问题时能对上「最近半年谁改了什么」，更早的靠备份里的库。
 */
export const AUDIT_RETENTION_DAYS = 180;

/** 未终结的投递状态：这些通知不能删（删了推送就永远发不出去） */
const PENDING_DELIVERY_STATUSES = ["queued", "sending", "failed"] as const;

export interface RetentionPreview {
  notifications: number;
  deliveries: number;
  cancelledSchedules: number;
  auditLog: number;
}

function cutoffIso(days: number, now: number = Date.now()): string {
  return new Date(now - days * 24 * 3600 * 1000).toISOString();
}

/**
 * 可清理的「已取消」日程 id（唯一来源）：已取消 + 超期 + 未声明 `recurrence.count`。
 * count 判定经 core/recurrence 的 `recurrenceDeclaresCount`（与 schedule 的 occurrence
 * 清理同一口径，解析失败保守豁免）；删掉 count 日程会让已达上限的循环复活。
 *
 * 返回 id 列表而不是 SQL 片段：count 是 JSON 字段，SQL 里只能靠 `LIKE '%"count"%'` 猜，
 * 与按解析结果的判定会在畸形 JSON 上给出相反结论 —— 改为按解析结果判定后两者一致。
 * 预演与实删必须共用它，否则会出现「预演数 ≠ 实删数」。
 */
function cancelledScheduleCleanupIds(db: DatabaseSync, cutoff: string): string[] {
  const rows = db
    .prepare(
      "SELECT id, recurrence_json FROM schedules WHERE status = 'cancelled' AND updated_at < ?",
    )
    .all(cutoff) as { id: string; recurrence_json: string | null }[];
  return rows.filter((row) => !recurrenceDeclaresCount(row.recurrence_json)).map((row) => row.id);
}

/**
 * 可清理通知的判定（唯一来源）：已读 + 超期 + 没有任何未终结的投递。
 * 预演的「几条通知/几条投递」与实删必须共用它 —— 否则预演数字会大于实删
 * （按「已读且超期」统计时，会把「仍有待投递所以不会删」的通知的投递也算进去）。
 */
function notificationCleanupWhere(table: string): string {
  const statuses = PENDING_DELIVERY_STATUSES.map((s) => `'${s}'`).join(",");
  return `${table}.read = 1 AND ${table}.created_at < ?
    AND NOT EXISTS (
      SELECT 1 FROM deliveries d
      WHERE d.notification_id = ${table}.id AND d.status IN (${statuses})
    )`;
}

export function notificationRetentionPlan(
  db: DatabaseSync,
  days: number = NOTIFICATION_RETENTION_DAYS,
  now: number = Date.now(),
): { count: number; cutoff: string } {
  const cutoff = cutoffIso(days, now);
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM notifications n WHERE ${notificationCleanupWhere("n")}`)
    .get(cutoff) as { n: number };
  return { count: row.n, cutoff };
}

export function cancelledScheduleRetentionPlan(
  db: DatabaseSync,
  days: number = CANCELLED_SCHEDULE_RETENTION_DAYS,
  now: number = Date.now(),
): { count: number; cutoff: string; ids: string[] } {
  const cutoff = cutoffIso(days, now);
  const ids = cancelledScheduleCleanupIds(db, cutoff);
  return { count: ids.length, cutoff, ids };
}

/** 审计日志：按 created_at 收敛（写接口每次成功都留一行，长期必然膨胀） */
export function auditRetentionPlan(
  db: DatabaseSync,
  days: number = AUDIT_RETENTION_DAYS,
  now: number = Date.now(),
): { count: number; cutoff: string } {
  const cutoff = cutoffIso(days, now);
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE created_at < ?")
    .get(cutoff) as { n: number };
  return { count: row.n, cutoff };
}

export function retentionPreview(db: DatabaseSync, now: number = Date.now()): RetentionPreview {
  const notifications = notificationRetentionPlan(db, NOTIFICATION_RETENTION_DAYS, now);
  const cancelledSchedules = cancelledScheduleRetentionPlan(
    db,
    CANCELLED_SCHEDULE_RETENTION_DAYS,
    now,
  ).count;
  // 投递随通知级联删除：只统计「判定为可删」的那些通知名下的投递行，
  // 与实删口径一致（仍有待投递的通知不会删，其投递也不该计入）
  const deliveries = db
    .prepare(
      `SELECT COUNT(*) AS n FROM deliveries d
       WHERE d.notification_id IN (
         SELECT n.id FROM notifications n WHERE ${notificationCleanupWhere("n")}
       )`,
    )
    .get(notifications.cutoff) as { n: number };
  return {
    notifications: notifications.count,
    deliveries: deliveries.n,
    cancelledSchedules,
    auditLog: auditRetentionPlan(db, AUDIT_RETENTION_DAYS, now).count,
  };
}

/** 执行保留策略；返回各表删除行数。与 preview 共用同一份判定，避免预演与实删不一致。 */
export function runRetention(db: DatabaseSync, now: number = Date.now()): RetentionPreview {
  const result = withTransaction(db, () => {
    const notifCutoff = cutoffIso(NOTIFICATION_RETENTION_DAYS, now);
    const deliveriesRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM deliveries d
         WHERE d.notification_id IN (
           SELECT n.id FROM notifications n WHERE ${notificationCleanupWhere("n")}
         )`,
      )
      .get(notifCutoff) as { n: number };

    const deletedNotifications = db
      .prepare(`DELETE FROM notifications WHERE ${notificationCleanupWhere("notifications")}`)
      .run(notifCutoff);

    // count 判定必须与预演同源（cancelledScheduleCleanupIds）；按 id 删除，
    // 因为判定走 JS 解析而不是 SQL 片段。
    const scheduleIds = cancelledScheduleCleanupIds(
      db,
      cutoffIso(CANCELLED_SCHEDULE_RETENTION_DAYS, now),
    );
    const deletedSchedules =
      scheduleIds.length === 0
        ? 0
        : Number(
            db
              .prepare("DELETE FROM schedules WHERE id IN (SELECT value FROM json_each(?))")
              .run(JSON.stringify(scheduleIds)).changes,
          );

    // 审计日志：最近半年可查即可，更早的留在备份库里
    const deletedAudit = db
      .prepare("DELETE FROM audit_log WHERE created_at < ?")
      .run(cutoffIso(AUDIT_RETENTION_DAYS, now));

    return {
      notifications: Number(deletedNotifications.changes),
      deliveries: deliveriesRow.n,
      cancelledSchedules: deletedSchedules,
      auditLog: Number(deletedAudit.changes),
    };
  });
  if (result.notifications > 0 || result.cancelledSchedules > 0 || result.auditLog > 0) {
    logger.info(
      `保留策略清理：通知 ${result.notifications} 条（含投递 ${result.deliveries} 条）、已取消日程 ${result.cancelledSchedules} 条、审计 ${result.auditLog} 条`,
    );
  }
  return result;
}
