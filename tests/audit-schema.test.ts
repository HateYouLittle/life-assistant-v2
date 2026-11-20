import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { getSchemaVersion, openDatabase, SCHEMA_VERSION } from "../src/core/database.js";
import { schemaFingerprint, storedSchemaFingerprint } from "../src/core/fingerprint.js";
import { cleanupTestEnv, makeTestEnv } from "./helpers.js";

/**
 * 审计表（schema v5）的迁移契约。
 *
 * audit_log 的**写入方与读取接口**已随手机快捷入口一起移除（2026-11-04 移除 `/api/quick/*`，
 * 2026-11-19 删除 recordAudit/listAudit 与 `/api/audit`），但表本身仍在 schema v5 里：
 * 老库升级、存量行保留、迁移前快照这些行为不能因为删了代码就悄悄变掉。保留策略
 * （每日 04:50，180 天）仍会按已取消/过期口径清理这张表的旧行。
 */

describe("schema v4 -> v5 迁移（审计表）", () => {
  it("升级后 audit_log 表与索引存在、旧数据保留、留了 pre-v4 快照、重复打开幂等", () => {
    const env = makeTestEnv();
    try {
      // 升级前既有业务数据：必须原样保留
      env.db
        .prepare(
          "INSERT INTO ledgers (id, name, created_at) VALUES ('l1', '家庭账本', '2026-01-01T00:00:00.000Z')",
        )
        .run();
      env.db.close();

      // 还原成 v4 形状：没有 audit_log、没有结构指纹、版本号写回 4
      const raw = new DatabaseSync(env.config.dbPath);
      raw.exec("DROP TABLE audit_log");
      raw.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run();
      raw.prepare("DELETE FROM meta WHERE key = 'schema_fingerprint'").run();
      raw.close();

      const upgraded = openDatabase(env.config.dbPath, { backupDir: env.config.backupDir });
      try {
        assert.equal(getSchemaVersion(upgraded), SCHEMA_VERSION);
        const table = upgraded
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'")
          .get() as { sql: string } | undefined;
        assert.ok(table !== undefined, "v5 必须建出 audit_log");
        assert.match(table.sql, /STRICT/, "审计表也必须 STRICT");
        const columns = (
          upgraded.prepare("PRAGMA table_info(audit_log)").all() as { name: string }[]
        ).map((row) => row.name);
        assert.deepEqual(columns, [
          "id",
          "profile_id",
          "action",
          "target_kind",
          "target_id",
          "detail_json",
          "created_at",
        ]);
        const indexes = (
          upgraded
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .all() as { name: string }[]
        ).map((row) => row.name);
        assert.deepEqual(indexes, ["idx_audit_log_created_at", "idx_audit_log_profile"]);

        const ledgers = upgraded.prepare("SELECT COUNT(*) AS n FROM ledgers").get() as {
          n: number;
        };
        assert.equal(ledgers.n, 1, "升级不得丢既有数据");
        // 迁移完成后 openDatabase 会对账指纹：v4 老库没有指纹，首写
        assert.equal(storedSchemaFingerprint(upgraded), schemaFingerprint(upgraded));
      } finally {
        upgraded.close();
      }

      // 升级前快照：stored=4 < 5，必须留 pre-v4（供回滚）
      const snapshots = readdirSync(env.config.backupDir).filter((name) =>
        /^life-assistant-pre-v4-\d{8}-\d{6}\.db$/.test(name),
      );
      assert.equal(snapshots.length, 1, "v4 升级到 v5 前必须留一份 pre-v4 快照");

      // 幂等：重复打开不重复备份、版本不漂移、数据不丢
      for (let i = 0; i < 2; i += 1) {
        const again = openDatabase(env.config.dbPath, { backupDir: env.config.backupDir });
        try {
          assert.equal(getSchemaVersion(again), SCHEMA_VERSION);
          const ledgers = again.prepare("SELECT COUNT(*) AS n FROM ledgers").get() as { n: number };
          assert.equal(ledgers.n, 1);
        } finally {
          again.close();
        }
      }
      assert.equal(
        readdirSync(env.config.backupDir).filter((name) => name.includes("-pre-v")).length,
        1,
        "已是最新版本时不得重复生成迁移前快照",
      );
    } finally {
      cleanupTestEnv(env);
    }
  });
});
