import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error scripts/*.mjs 无类型声明
import { installPath } from "../scripts/skill-sync.mjs";

/**
 * `scripts/skill-sync.mjs` 的端到端契约（跑真实脚本，不 mock）。
 *
 * 背景：技能安装副本曾被直接编辑，仓库源与 default/bestie 两份副本互相分叉，
 * 「真正驱动生产行为的文本」成了第三份事实源。现在安装副本必须由 base + overlay 生成，
 * 本文件锁定：① 拼接结果可重复（幂等）；② 安装副本被手改后 `--check` 必须变红；
 * ③ 没有安装副本/overlay 的环境（CI）安静跳过，不能让流水线红。
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts", "skill-sync.mjs");

interface Fixture {
  dir: string;
  home: string;
  overlays: string;
  root: string;
}

const BASE = `---\nname: demo\ndescription: 演示\n---\n\n# Base\n\n通用内容\n`;
const OVERLAY = `## 本机\n\n- 只属于这台机器的事实\n`;

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "skill-sync-"));
  const root = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(join(root, "skill"), { recursive: true });
  mkdirSync(join(home, "skills", "life-assistant"), { recursive: true });
  mkdirSync(join(home, "profiles", "bestie", "skills", "life-assistant"), { recursive: true });
  const overlays = join(home, "skill-overlays");
  writeFileSync(join(root, "skill", "SKILL.md"), BASE);
  writeFileSync(join(home, "skills", "life-assistant", "SKILL.md"), "旧副本\n");
  writeFileSync(
    join(home, "profiles", "bestie", "skills", "life-assistant", "SKILL.md"),
    "旧副本\n",
  );
  return { dir, home, overlays, root };
}

function run(fx: Fixture, args: string[] = []) {
  return spawnSync(
    process.execPath,
    [SCRIPT, "--root", fx.root, "--home", fx.home, "--overlays", fx.overlays, ...args],
    { encoding: "utf8" },
  );
}

const installed = (fx: Fixture, profile: string): string =>
  readFileSync(
    profile === "default"
      ? join(fx.home, "skills", "life-assistant", "SKILL.md")
      : join(fx.home, "profiles", profile, "skills", "life-assistant", "SKILL.md"),
    "utf8",
  );

describe("skill:sync 安装副本生成", () => {
  it("无 overlay 的 profile 只安装 base；有 overlay 的追加在分隔符之后", () => {
    const fx = makeFixture();
    try {
      mkdirSync(fx.overlays, { recursive: true });
      writeFileSync(join(fx.overlays, "bestie.md"), OVERLAY);
      const result = run(fx);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(installed(fx, "default"), BASE, "default 没有 overlay，应逐字等于 base");
      const bestie = installed(fx, "bestie");
      assert.ok(bestie.startsWith(BASE), "overlay 只能追加，不能改写 base");
      assert.match(bestie, /\n---\n\n> 本机补充（profile: bestie）/);
      assert.ok(bestie.endsWith(OVERLAY), "overlay 正文原样保留");
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("幂等：连跑两次内容不变；--check 一致时退出码 0", () => {
    const fx = makeFixture();
    try {
      assert.equal(run(fx).status, 0);
      const first = installed(fx, "default");
      assert.equal(run(fx).status, 0);
      assert.equal(installed(fx, "default"), first);
      const check = run(fx, ["--check"]);
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stdout, /全部 2 个安装副本与源一致/);
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("安装副本被手改（这正是 11-15/11-18 发生的事）→ --check 退出码 1", () => {
    const fx = makeFixture();
    try {
      assert.equal(run(fx).status, 0);
      writeFileSync(join(fx.home, "skills", "life-assistant", "SKILL.md"), "手改了一行\n");
      const check = run(fx, ["--check"]);
      assert.equal(check.status, 1, "--check 必须让漂移变红");
      assert.match(check.stdout, /✗ default: .*不一致/);
      assert.match(check.stderr, /npm run skill:sync/);
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("只有 overlay、没有安装副本的 profile 不凭空创建目录", () => {
    const fx = makeFixture();
    try {
      mkdirSync(fx.overlays, { recursive: true });
      writeFileSync(join(fx.overlays, "ghost.md"), OVERLAY);
      const result = run(fx);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ghost: 有 overlay 但没有安装副本，跳过/);
      assert.equal(existsSync(join(fx.home, "profiles", "ghost")), false, "不许造孤儿目录");
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("Hermes 迁移残留的 *.migrated-* 目录不是活跃 profile，不写入", () => {
    const fx = makeFixture();
    try {
      const migrated = join(
        fx.home,
        "profiles",
        "bestie.migrated-2026-11-20",
        "skills",
        "life-assistant",
      );
      mkdirSync(migrated, { recursive: true });
      writeFileSync(join(migrated, "SKILL.md"), "迁移前快照，不许动\n");
      assert.equal(run(fx).status, 0);
      assert.equal(
        readFileSync(join(migrated, "SKILL.md"), "utf8"),
        "迁移前快照，不许动\n",
        "迁移备份目录必须原样保留",
      );
      assert.equal(installed(fx, "default"), BASE, "正常 profile 仍要同步");
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("--dry-run 不落盘", () => {
    const fx = makeFixture();
    try {
      const before = installed(fx, "default");
      const result = run(fx, ["--dry-run"]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /将写入/);
      assert.equal(installed(fx, "default"), before, "dry-run 绝不能改文件");
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("干净环境（CI：无安装副本、无 overlay）安静跳过，退出码 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-sync-empty-"));
    try {
      const root = join(dir, "repo");
      mkdirSync(join(root, "skill"), { recursive: true });
      writeFileSync(join(root, "skill", "SKILL.md"), BASE);
      const result = run({ dir, home: join(dir, "home"), overlays: join(dir, "none"), root });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /跳过/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("未传 --overlays 时，默认从 --home 推导 <home>/skill-overlays", () => {
    const fx = makeFixture();
    try {
      mkdirSync(fx.overlays, { recursive: true });
      writeFileSync(join(fx.overlays, "bestie.md"), OVERLAY);
      const result = spawnSync(process.execPath, [SCRIPT, "--root", fx.root, "--home", fx.home], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      const bestie = installed(fx, "bestie");
      assert.ok(
        bestie.endsWith(OVERLAY),
        "不传 --overlays 也应自动读取 --home 下的 skill-overlays",
      );
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("拒绝未知 CLI 参数及缺失参数值的标志（退出码 2）", () => {
    const unknown = spawnSync(process.execPath, [SCRIPT, "--chekc"], { encoding: "utf8" });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /未知选项: --chekc/);

    const missingVal = spawnSync(process.execPath, [SCRIPT, "--home", "--check"], {
      encoding: "utf8",
    });
    assert.equal(missingVal.status, 2);
    assert.match(missingVal.stderr, /缺少参数值/);

    const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /用法:/);
  });

  it("installPath 拒绝路径穿越等非法 profile 名", () => {
    assert.throws(() => installPath("/tmp/home", "../outside"), /非法的 profile 名称/);
    assert.throws(() => installPath("/tmp/home", "a/b"), /非法的 profile 名称/);
    assert.throws(() => installPath("/tmp/home", "a\\b"), /非法的 profile 名称/);
    assert.throws(() => installPath("/tmp/home", ""), /非法的 profile 名称/);
  });

  it("拒绝写入指向仓库或其他文件的符号链接 SKILL.md", () => {
    const fx = makeFixture();
    try {
      const dest = join(fx.home, "skills", "life-assistant", "SKILL.md");
      unlinkSync(dest);
      symlinkSync(join(fx.root, "skill", "SKILL.md"), dest);
      mkdirSync(fx.overlays, { recursive: true });
      writeFileSync(join(fx.overlays, "default.md"), OVERLAY);

      const result = run(fx);
      assert.notEqual(result.status, 0, "符号链接目标必须被拒绝");
      assert.match(result.stderr, /符号链接/);
      assert.equal(
        readFileSync(join(fx.root, "skill", "SKILL.md"), "utf8"),
        BASE,
        "仓库源文件不得被覆写",
      );
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });
});
