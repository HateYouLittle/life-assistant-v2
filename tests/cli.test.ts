import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { envWithDataDir, parseCliFlags } from "../src/core/cli.js";

describe("core/cli：统一 CLI 参数解析", () => {
  it("解析布尔开关与带值选项（空格与 = 两种写法）", () => {
    const parsed = parseCliFlags(
      ["--live", "--data-dir", "/tmp/la", "--file=/tmp/bak.db", "--dry-run"],
      {
        booleans: ["live", "dry-run", "network"],
        values: ["data-dir", "file"],
      },
    );
    assert.deepEqual(parsed.booleans, { live: true, "dry-run": true, network: false });
    assert.deepEqual(parsed.values, { "data-dir": "/tmp/la", file: "/tmp/bak.db" });
  });

  it("未知参数与位置参数立即报错并给出可用提示", () => {
    assert.throws(
      () => parseCliFlags(["--liv"], { booleans: ["live", "network"], values: ["data-dir"] }),
      /未知参数: --liv.*--data-dir <value>.*--live/,
    );
    assert.throws(
      () => parseCliFlags(["positional"], { values: ["data-dir"] }),
      /未知参数: positional/,
    );
  });

  it("带值选项缺值或紧跟另一选项时报错；布尔开关带 = 值时报错", () => {
    assert.throws(() => parseCliFlags(["--data-dir"], { values: ["data-dir"] }), /需要一个非空值/);
    assert.throws(() => parseCliFlags(["--data-dir="], { values: ["data-dir"] }), /需要一个非空值/);
    assert.throws(
      () => parseCliFlags(["--data-dir", "--live"], { booleans: ["live"], values: ["data-dir"] }),
      /需要一个非空值/,
    );
    assert.throws(
      () => parseCliFlags(["--live=true"], { booleans: ["live"] }),
      /开关参数，不接受取值/,
    );
  });

  it("envWithDataDir：未传时原样返回，传入时覆盖 DATA_DIR 且不改原对象", () => {
    const base: NodeJS.ProcessEnv = { DATA_DIR: "/orig", PORT: "3080" };
    assert.equal(envWithDataDir(base, undefined), base);
    const next = envWithDataDir(base, "/override");
    assert.equal(next.DATA_DIR, "/override");
    assert.equal(next.PORT, "3080");
    assert.equal(base.DATA_DIR, "/orig");
  });
});
