/**
 * 轻量 CLI 参数解析器：所有运维子命令（db:backup / db:restore / db:fingerprint /
 * db:cleanup:preview / doctor）共用同一套口径：
 * - 统一支持 `--flag`（布尔开关）与 `--flag <值>` / `--flag=<值>`（带值选项）；
 * - 未知参数或缺失参数值立即报错，并列出可用选项（杜绝拼错 `--liv` 被静默忽略）。
 */

export interface CliFlagSpec {
  /** 开关型参数名（不带前导 `--`，例如 `"live"`、`"dry-run"`） */
  booleans?: readonly string[];
  /** 带值参数名（不带前导 `--`，例如 `"data-dir"`、`"file"`） */
  values?: readonly string[];
}

export interface ParsedCliFlags {
  booleans: Record<string, boolean>;
  values: Record<string, string | undefined>;
}

function usageList(spec: CliFlagSpec): string {
  const parts: string[] = [];
  for (const name of spec.values ?? []) parts.push(`--${name} <value>`);
  for (const name of spec.booleans ?? []) parts.push(`--${name}`);
  return parts.length > 0 ? parts.join("、") : "无参数";
}

export function parseCliFlags(argv: readonly string[], spec: CliFlagSpec): ParsedCliFlags {
  const boolSet = new Set(spec.booleans ?? []);
  const valueSet = new Set(spec.values ?? []);
  const booleans: Record<string, boolean> = {};
  for (const name of boolSet) booleans[name] = false;
  const values: Record<string, string | undefined> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i] ?? "";
    if (!raw.startsWith("--") || raw.length <= 2) {
      throw new Error(`未知参数: ${raw}（可用：${usageList(spec)}）`);
    }
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    const inlineValue = eq >= 0 ? raw.slice(eq + 1) : undefined;

    if (boolSet.has(name)) {
      if (inlineValue !== undefined) {
        throw new Error(`--${name} 是开关参数，不接受取值（收到 ${raw}）`);
      }
      booleans[name] = true;
      continue;
    }

    if (valueSet.has(name)) {
      if (inlineValue !== undefined) {
        if (inlineValue === "") throw new Error(`--${name} 需要一个非空值`);
        values[name] = inlineValue;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next === "" || next.startsWith("--")) {
        throw new Error(`--${name} 需要一个非空值`);
      }
      values[name] = next;
      i += 1;
      continue;
    }

    throw new Error(`未知参数: ${raw}（可用：${usageList(spec)}）`);
  }

  return { booleans, values };
}

/** 根据可选 `--data-dir` 构造供 `loadConfig` 使用的环境变量副本 */
export function envWithDataDir(
  baseEnv: NodeJS.ProcessEnv,
  dataDir: string | undefined,
): NodeJS.ProcessEnv {
  if (dataDir === undefined) return baseEnv;
  return { ...baseEnv, DATA_DIR: dataDir };
}
