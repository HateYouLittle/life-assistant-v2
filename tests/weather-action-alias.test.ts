import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allTools, type ToolContext } from "../src/core/registry.js";
import { weatherTool } from "../src/modules/weather/index.js";
import { todayIso } from "../src/time.js";
import {
  cleanupTestEnv,
  localDayStart,
  makeTestEnv,
  SECRET,
  v1Current,
  v1Daily,
  v1Day,
  type TestEnv,
} from "./helpers.js";

/**
 * 功能 P2-20 回归：参数化统一（action 为规范名，view 为兼容别名）+ 空气质量单一实现。
 * 覆盖：① air_quality / view=air / action=air 三路输出逐字一致；② action 与 view 等价；
 * ③ 同时传且冲突 → 明确报错；④ 未知取值统一 `未知 action: …` 前缀；
 * ⑤ 既有 travel（view=travel + action=set/show/clear）语义不变。
 */

const ENV = {
  QWEATHER_API_HOST: "test.example.com",
  QWEATHER_KEY: "test-key",
  DEFAULT_CITY: "北京",
  PROFILE_ROUTE_SECRETS_JSON: JSON.stringify({ default: SECRET }),
};

const GEO = { code: "200", location: [{ id: "101020100", lat: "31.23", lon: "121.47" }] };

function handlerFor(url: string): unknown {
  if (url.includes("/geo/v2/city/lookup")) return GEO;
  if (url.includes("/weather/v1/current")) return v1Current();
  if (url.includes("/weather/v1/daily")) {
    return v1Daily([v1Day({ start: localDayStart(todayIso()) })]);
  }
  if (url.includes("/weatheralert/v1/current")) return { code: "200", alerts: [] };
  if (url.includes("/airquality/v1/current")) {
    return {
      indexes: [{ code: "cn-mee", aqi: 42, category: "优", primaryPollutant: { name: "NA" } }],
      pollutants: [{ code: "pm2p5", concentration: { value: 15, unit: "μg/m³" } }],
    };
  }
  throw new Error(`unexpected url ${url}`);
}

async function withMockFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return {
      ok: true,
      status: 200,
      json: async () => handlerFor(url),
      body: null,
    } as unknown as Response;
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function ctxOf(env: TestEnv): ToolContext {
  return {
    profileId: "default",
    db: env.db,
    config: env.config,
    services: {
      publishProfile: async () => ({ id: "x", deduped: false }),
      publishGlobal: async () => ({ materialized: 0 }),
    },
  };
}

function tool(env: TestEnv, args: Record<string, unknown>) {
  return weatherTool(args, ctxOf(env));
}

function textOf(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]?.text ?? "").trim();
}

function isErrorOf(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

describe("P1-4 空气质量统一入口（移除冗余 air_quality 工具）", () => {
  it("不再注册冗余的 air_quality 工具；weather action=air 与 view=air 逐字一致", async () => {
    const env = makeTestEnv(ENV);
    try {
      assert.equal(
        allTools().find((t) => t.def.name === "air_quality"),
        undefined,
        "冗余的 air_quality 工具应已移除",
      );
      await withMockFetch(async () => {
        const viaView = textOf(await tool(env, { view: "air", city: "上海" }));
        const viaAction = textOf(await tool(env, { action: "air", city: "上海" }));
        assert.equal(viaAction, viaView, "action=air 与 view=air 输出应逐字一致");
        const payload = JSON.parse(viaView) as { 城市: string; 空气质量: { rows: string[][] } };
        assert.equal(payload.城市, "上海");
        assert.deepEqual(
          payload.空气质量.rows.find((r) => r[0] === "AQI（国标）"),
          ["AQI（国标）", "42（优）"],
        );
      });
    } finally {
      cleanupTestEnv(env);
    }
  });
});

describe("weather action/view 兼容与字段白名单", () => {
  it("action 与 view 等价（current / forecast / alert / air / travel_show）", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        for (const view of ["current", "forecast", "alert", "air"]) {
          const viaView = textOf(await tool(env, { view, city: "上海" }));
          const viaAction = textOf(await tool(env, { action: view, city: "上海" }));
          assert.equal(viaAction, viaView, `${view}: action 与 view 应等价`);
        }
        assert.equal(
          textOf(await tool(env, { action: "travel_show" })),
          textOf(await tool(env, { view: "travel_show" })),
        );
      });
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("action 与 view 同时传且一致时正常工作；冲突明确报错", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        const both = textOf(await tool(env, { action: "current", view: "current", city: "上海" }));
        const single = textOf(await tool(env, { view: "current", city: "上海" }));
        assert.equal(both, single);

        for (const args of [
          { action: "air", view: "current", city: "上海" },
          { action: "travel_show", view: "air" },
        ]) {
          const result = await tool(env, args);
          assert.equal(isErrorOf(result), true);
          assert.match(textOf(result), /冲突/);
        }
      });
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("旧 travel/set/clear/show 与未知取值统一报 `未知 action: …`；两者都不给明确报缺", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        for (const bad of ["bogus", "travel", "set", "clear", "show"]) {
          const result = await tool(env, { action: bad });
          assert.equal(isErrorOf(result), true, `${bad} 应被拒绝`);
          assert.equal(textOf(result), `错误：未知 action: ${bad}`);
        }
        const empty = await tool(env, {});
        assert.equal(isErrorOf(empty), true);
        assert.match(textOf(empty), /缺少 action/);
      });
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("travel_set / travel_show / travel_clear 完整往返（无计划返回结构化 JSON）", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        const start = todayIso();
        const end = todayIso();
        const setRes = await tool(env, {
          action: "travel_set",
          city: "上海",
          start,
          end,
        });
        assert.equal(isErrorOf(setRes), false, textOf(setRes));
        const shown = JSON.parse(textOf(await tool(env, { action: "travel_show" }))) as {
          出行模式: { 城市: string } | null;
          生效: boolean;
        };
        assert.equal(shown.出行模式?.城市, "上海");
        assert.equal(shown.生效, true);

        const cleared = await tool(env, { action: "travel_clear" });
        assert.equal(isErrorOf(cleared), false);
        const afterClear = JSON.parse(textOf(await tool(env, { action: "travel_show" }))) as {
          出行模式: null;
          生效: boolean;
          今天: string;
        };
        assert.equal(afterClear.出行模式, null);
        assert.equal(afterClear.生效, false);
        assert.equal(afterClear.今天, todayIso());
      });
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("必填参数表集中校验：locate 缺 city、travel_set 缺 start/end", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        const noCity = await tool(env, { action: "locate" });
        assert.equal(isErrorOf(noCity), true);
        assert.match(textOf(noCity), /locate 需要 city 参数/);

        const noDates = await tool(env, { action: "travel_set", city: "上海" });
        assert.equal(isErrorOf(noDates), true);
        assert.match(textOf(noDates), /start\/end/);

        const blankCity = await tool(env, { action: "locate", city: "   " });
        assert.equal(isErrorOf(blankCity), true);
        assert.match(textOf(blankCity), /locate 需要 city 参数/);
      });
    } finally {
      cleanupTestEnv(env);
    }
  });

  it("字段白名单：拒绝当前 action 不接受的多余字段", async () => {
    const env = makeTestEnv(ENV);
    try {
      await withMockFetch(async () => {
        const cases: Array<[Record<string, unknown>, string, string]> = [
          [{ action: "current", days: 3 }, "days", "current"],
          [{ action: "air", start: "2026-01-01" }, "start", "air"],
          [{ action: "locate", city: "上海", days: 7 }, "days", "locate"],
          [{ action: "travel_show", city: "上海" }, "city", "travel_show"],
          [{ action: "travel_clear", city: "上海" }, "city", "travel_clear"],
          [
            {
              action: "travel_set",
              city: "上海",
              start: todayIso(),
              end: todayIso(),
              days: 3,
            },
            "days",
            "travel_set",
          ],
        ];
        for (const [args, field, action] of cases) {
          const result = await tool(env, args);
          assert.equal(isErrorOf(result), true, `${JSON.stringify(args)} 应拒绝`);
          assert.equal(textOf(result), `错误：未知字段: ${field}（action=${action} 不接受）`);
        }
      });
    } finally {
      cleanupTestEnv(env);
    }
  });
});
