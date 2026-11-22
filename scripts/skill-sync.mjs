#!/usr/bin/env node
/**
 * skill:sync / skill:check —— 生成技能「安装副本」。
 *
 * 事实源分两层：
 *   1. 仓库里的 `skill/SKILL.md`：通用语义，进公开仓库、随代码评审；
 *   2. 仓库外的 overlay `~/.hermes/skill-overlays/<profile>.md`：本机专属（推送目标 ID、
 *      个人记账约定、真实域名等），**不进公开仓库**。
 * 安装副本（`~/.hermes/skills/life-assistant/SKILL.md`、
 * `~/.hermes/profiles/<p>/skills/life-assistant/SKILL.md`）永远由本脚本拼接生成。
 *
 * 起因：安装副本曾被直接编辑，仓库源与两份副本互相分叉（2026-11-15/11-18 实际发生），
 * 「真正驱动生产行为的文本」成了第三份没人管的版本。现在：改 base 或改 overlay，
 * 然后 `npm run skill:sync`；`npm run skill:check` 做漂移检测（CI/本机都能跑）。
 *
 * 用法：
 *   node scripts/skill-sync.mjs                  # 写入安装副本（默认）
 *   node scripts/skill-sync.mjs --check          # 只校验，有漂移退出码 1
 *   node scripts/skill-sync.mjs --dry-run        # 打印将要写什么，不落盘
 *   node scripts/skill-sync.mjs --home <dir> --overlays <dir> --root <dir>
 *   （默认 home = ~/.hermes，overlays = ~/.hermes/skill-overlays，root = 仓库根）
 *
 * 无 overlay、也没有已安装副本时（如 CI 干净环境）打印「跳过」并 exit 0。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL_NAME = "life-assistant";
const GLOBAL_PROFILE = "default";
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

/** 安装副本里 overlay 段的分隔头（改它等于改所有已安装副本的内容，谨慎） */
const OVERLAY_HEADER = (profile) =>
  `> 本机补充（profile: ${profile}）—— 由 \`npm run skill:sync\` 拼接，请改 overlay 源而不是安装副本。`;

function validateProfileName(profile) {
  if (
    typeof profile !== "string" ||
    profile.includes("/") ||
    profile.includes("\\") ||
    profile.includes("..") ||
    !PROFILE_NAME_RE.test(profile)
  ) {
    throw new Error(`非法的 profile 名称: ${String(profile)}`);
  }
}

/**
 * 拼接 base 与 overlay。纯函数，便于测试直接驱动真实实现。
 * base 必须自带 frontmatter；overlay 只允许追加正文（不允许再写 frontmatter）。
 */
export function composeSkill({ base, overlay, profile }) {
  const head = base.endsWith("\n") ? base : `${base}\n`;
  if (overlay === null || overlay.trim() === "") return head;
  const body = overlay.endsWith("\n") ? overlay : `${overlay}\n`;
  return `${head}\n---\n\n${OVERLAY_HEADER(profile)}\n\n${body}`;
}

/** 某 profile 的安装副本路径：default 用全局 skills 目录，其余用 profile 私有目录 */
export function installPath(home, profile) {
  validateProfileName(profile);
  return profile === GLOBAL_PROFILE
    ? join(home, "skills", SKILL_NAME, "SKILL.md")
    : join(home, "profiles", profile, "skills", SKILL_NAME, "SKILL.md");
}

function usageText() {
  return [
    "用法: node scripts/skill-sync.mjs [选项]",
    "",
    "选项:",
    "  --check            只校验，有漂移退出码 1",
    "  --dry-run          打印将要写什么，不落盘",
    "  --home <dir>       Hermes home 目录（默认 ~/.hermes）",
    "  --overlays <dir>   overlay 目录（默认 <home>/skill-overlays）",
    "  --root <dir>       仓库根目录（默认脚本上级目录）",
    "  -h, --help         显示本帮助并退出",
  ].join("\n");
}

function parseArgs(argv) {
  let check = false;
  let dryRun = false;
  let help = false;
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // Hermes home 是 ~/.hermes（安装副本在 <hermes-home>/skills/... 与 <hermes-home>/profiles/<p>/skills/...）
  let home = join(homedir(), ".hermes");
  let overlays;

  const readArgValue = (flag, index) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`选项 ${flag} 缺少参数值`);
    }
    return resolve(next);
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--home") {
      home = readArgValue("--home", i);
      i += 1;
    } else if (arg === "--overlays") {
      overlays = readArgValue("--overlays", i);
      i += 1;
    } else if (arg === "--root") {
      root = readArgValue("--root", i);
      i += 1;
    } else {
      throw new Error(`未知选项: ${arg}`);
    }
  }

  return {
    help,
    check,
    dryRun,
    root,
    home,
    overlays: overlays ?? join(home, "skill-overlays"),
  };
}

function isDirectoryPath(targetPath) {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/** overlay 目录里的 `<profile>.md`：profile 名即文件名（不带扩展名） */
function overlayProfiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .filter((name) => name !== "");
}

/** 已安装副本对应的 profile（`profiles/<p>/skills/...` 反推） */
function installedProfiles(home) {
  const profiles = isDirectoryPath(join(home, "skills", SKILL_NAME)) ? [GLOBAL_PROFILE] : [];
  const profilesDir = join(home, "profiles");
  if (!isDirectoryPath(profilesDir)) return profiles;
  for (const entry of readdirSync(profilesDir)) {
    // Hermes 迁移/删除后残留的 `bestie.migrated-2026-11-20`、隐藏目录都不是活跃 profile：
    // 它们只作备份，往里写安装副本等于悄悄改历史（而且下次没人会读）。
    // default 由全局 skills 目录承载，不从 profiles/default 重复收集以免冲突。
    if (entry === GLOBAL_PROFILE || entry.startsWith(".") || entry.includes(".migrated-")) continue;
    if (isDirectoryPath(join(profilesDir, entry, "skills", SKILL_NAME))) profiles.push(entry);
  }
  return profiles;
}

function displayPath(path, home) {
  const prefix = `${home}/`;
  return path === home ? "~" : path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path;
}

function isSymlink(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertSafeDestination(dest, baseDirReal) {
  const destDir = dirname(dest);
  if (isSymlink(dest)) {
    throw new Error(`拒绝写入符号链接目标: ${dest}（防止覆盖仓库或外部文件）`);
  }
  if (isSymlink(destDir)) {
    throw new Error(`拒绝写入符号链接目录: ${destDir}（防止覆盖仓库或外部文件）`);
  }
  if (existsSync(destDir) && realpathSync(destDir) === baseDirReal) {
    throw new Error(`拒绝写入权威源所在目录: ${destDir}（防止私有 overlay 覆盖仓库文件）`);
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${usageText()}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(usageText());
    return;
  }
  const basePath = join(options.root, "skill", "SKILL.md");
  if (!existsSync(basePath)) {
    console.error(`找不到权威源: ${basePath}`);
    process.exit(2);
  }
  const baseDirReal = realpathSync(dirname(basePath));
  const installed = installedProfiles(options.home);
  const profiles = [...new Set(installed)].sort();
  if (profiles.length === 0) {
    console.log("没有已安装的技能副本 —— 跳过（CI/干净环境属正常）");
    return;
  }
  // 只写「已经装过这个技能」的 profile：只有 overlay 没有安装副本时不凭空造目录
  // （Hermes 的 profile 可能已被迁移/删除，凭空创建只会留下没人读的孤儿副本）。
  for (const profile of overlayProfiles(options.overlays)) {
    if (!profiles.includes(profile)) {
      console.log(`… ${profile}: 有 overlay 但没有安装副本，跳过（该 profile 未安装本技能）`);
    }
  }
  const base = readFileSync(basePath, "utf8");
  const drifted = [];
  for (const profile of profiles) {
    const overlayPath = join(options.overlays, `${profile}.md`);
    const hasOverlay = existsSync(overlayPath);
    const expected = composeSkill({
      base,
      overlay: hasOverlay ? readFileSync(overlayPath, "utf8") : null,
      profile,
    });
    const dest = installPath(options.home, profile);
    const current = existsSync(dest) ? readFileSync(dest, "utf8") : null;
    const label = displayPath(dest, options.home);
    const overlayLabel = hasOverlay ? displayPath(overlayPath, options.home) : "（无 overlay）";
    if (current === expected) {
      console.log(`✓ ${profile}: ${label}（与 base + ${overlayLabel} 一致）`);
      continue;
    }
    drifted.push({ profile, dest, label, overlayLabel });
    if (options.check) {
      console.log(
        current === null
          ? `✗ ${profile}: ${label} 不存在（应为 base + ${overlayLabel}）`
          : `✗ ${profile}: ${label} 与 base + ${overlayLabel} 不一致`,
      );
      continue;
    }
    if (options.dryRun) {
      console.log(
        `… ${profile}: 将写入 ${label}（base + ${overlayLabel} 共 ${expected.length} 字符）`,
      );
      continue;
    }
    assertSafeDestination(dest, baseDirReal);
    mkdirSync(dirname(dest), { recursive: true });
    assertSafeDestination(dest, baseDirReal);
    const tmp = `${dest}.tmp-${process.pid}`;
    writeFileSync(tmp, expected);
    renameSync(tmp, dest);
    console.log(`✎ ${profile}: 已写入 ${label}（base + ${overlayLabel}）`);
  }
  if (drifted.length === 0) {
    console.log(`全部 ${profiles.length} 个安装副本与源一致`);
    return;
  }
  if (options.check) {
    console.error(`\n${drifted.length} 个安装副本漂移：先 npm run skill:sync（或修正 overlay）`);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
