import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { envWithDataDir, parseCliFlags } from "./core/cli.js";
import { openDatabase } from "./core/database.js";
import { countPrunableJobRuns, JOB_RUN_KEEP_DAYS } from "./core/jobs.js";
import {
  AUDIT_RETENTION_DAYS,
  CANCELLED_SCHEDULE_RETENTION_DAYS,
  NOTIFICATION_RETENTION_DAYS,
  retentionPreview,
} from "./core/retention.js";
import { applyCliSecurityBaseline } from "./core/security.js";
import { OCCURRENCE_CLEANUP_DAYS, previewOccurrenceCleanup } from "./modules/schedule/service.js";

/**
 * 清理预演（零删除）：occurrence 与保留策略（通知/投递/已取消日程/任务运行记录）都会删什么。
 * 判定与每日 job 共用同一份谓词（schedule/service.ts、core/retention.ts 与 core/jobs.ts），
 * 因此这里的结论与 job 实际行为一致。
 * 注意「零删除」不等于「零写入」：库经 openDatabase 打开，老库会被附加式升级 schema
 * （与 daemon 启动同一路径），需要数据目录可写。
 */

function main(): void {
  const parsed = parseCliFlags(process.argv.slice(2), { values: ["data-dir"] });
  const config = loadConfig(envWithDataDir(process.env, parsed.values["data-dir"]));
  // 与 backup 同理：sqlite 会顺手建出空库，「预演成功、0 行」会掩盖 DATA_DIR 指错。
  // 校验必须放在安全基线之前：DATA_DIR 写错时不能先 chmod 那个无关目录（Round2 R2-2）。
  if (!existsSync(config.dbPath)) {
    throw new Error(`数据库不存在: ${config.dbPath}（检查 DATA_DIR 是否指向真实数据目录）`);
  }
  // 安全基线必须在 openDatabase（可能做迁移前快照）和任何 mkdir 之前
  applyCliSecurityBaseline(config);
  // 与 daemon 同参数：老库升级前先落一份 pre-v 快照，预演也不该在无备份的情况下改库
  const db = openDatabase(config.dbPath, { backupDir: config.backupDir });
  try {
    const preview = previewOccurrenceCleanup(db);
    console.log(
      `保留策略：早于 ${preview.cutoff} 的已结束 occurrence（${OCCURRENCE_CLEANUP_DAYS} 天前）`,
    );
    console.log(
      `将删除 ${preview.deletable} 行；因 recurrence.count 整条豁免的日程：${preview.protectedByCount} 个`,
    );
    for (const row of preview.bySchedule) {
      console.log(`  - ${row.title}（${row.schedule_id}）：${row.rows} 行`);
    }
    if (preview.deletable === 0) console.log("当前没有可清理的历史行。");

    const retention = retentionPreview(db);
    const prunableJobRuns = countPrunableJobRuns(db);
    console.log("");
    console.log(
      `保留策略（通知 ${NOTIFICATION_RETENTION_DAYS} 天 / 已取消日程 ${CANCELLED_SCHEDULE_RETENTION_DAYS} 天 / 审计 ${AUDIT_RETENTION_DAYS} 天 / 任务运行记录 ${JOB_RUN_KEEP_DAYS} 天）：`,
    );
    console.log(
      `将删除已读通知 ${retention.notifications} 条（其中投递记录 ${retention.deliveries} 条随外键级联）、` +
        `已取消日程 ${retention.cancelledSchedules} 条、审计日志 ${retention.auditLog} 条、` +
        `任务运行记录 ${prunableJobRuns} 条`,
    );
    console.log("未读通知与仍有待投递的通知不会删；使用 recurrence.count 的日程不删。");
  } finally {
    db.close();
  }
}

const isDirectRun = /cleanup-preview\.(?:ts|js)$/.test(process.argv[1]?.replace(/\\/g, "/") ?? "");
if (isDirectRun) {
  try {
    main();
  } catch (e) {
    console.error(`预演失败：${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
