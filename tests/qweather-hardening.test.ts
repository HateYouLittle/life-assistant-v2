import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, it } from "node:test";
import { migrate } from "../src/core/database.js";
import {
  BACKOFF_MAX_EXPONENT,
  BACKOFF_MAX_WAIT_MS,
  CACHE_TTL_MS,
  type LocationInfo,
  QWEATHER_MAX_CONCURRENCY,
  airQuality,
  alerts,
  backoffDelayMs,
  currentWeather,
  dailyForecastTtlMs,
  forecast,
  geoLookup,
  resetQweatherStateForTests,
  setQweatherDepsForTests,
} from "../src/core/qweather.js";
import { DateTime } from "luxon";
import { TZ, todayIso } from "../src/time.js";
import { localDayStart, v1Current, v1Daily, v1Day } from "./helpers.js";

/**
 * 阶段 B1：QWeather 客户端加固 —— 短 TTL 缓存 / 并发上限 / 指数退避 / GeoAPI 合规。
 * 全部使用注入的假 fetch、假时钟（node:test mock.timers）、假 sleep，绝不打真实外网。
 */

const HOST = "test.example.com";
const KEY = "test-key";
const LOC: LocationInfo = { city: "上海", cityId: "101020100", lat: 31.23, lon: 121.47 };

const NOW_BODY = v1Current();

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return db;
}

function countCache(db: DatabaseSync, like = "%"): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM cache WHERE key LIKE ?").get(like) as {
    n: number;
  };
  return row.n;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

type Responder = (url: string, call: number) => Response | Promise<Response>;

async function withFetch(
  responder: Responder,
  fn: (calls: string[]) => Promise<void>,
): Promise<void> {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return responder(url, calls.length);
  }) as unknown as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

/** 收集退避 sleep 的毫秒数并注入固定随机数，避免真实等待 */
function captureSleeps(): number[] {
  const sleeps: number[] = [];
  setQweatherDepsForTests({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    maxAttempts: 3,
    maxWaitMs: Number.POSITIVE_INFINITY,
  });
  return sleeps;
}

beforeEach(() => {
  resetQweatherStateForTests();
});

describe("QWeather：缓存 TTL 常量（官方推荐区间的中间值）", () => {
  it("实时天气 20min / 逐天预报 2h / 预警 10min / 空气质量 45min", () => {
    assert.equal(CACHE_TTL_MS.now, 20 * 60_000);
    assert.equal(CACHE_TTL_MS.daily, 2 * 3_600_000);
    assert.equal(CACHE_TTL_MS.alerts, 10 * 60_000);
    assert.equal(CACHE_TTL_MS.air, 45 * 60_000);
  });
});

describe("QWeather：短 TTL 缓存", () => {
  it("命中不请求：同参数两次只打一次上游；TTL 过期后重新请求", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(NOW_BODY),
      async (calls) => {
        await currentWeather(db, HOST, KEY, LOC);
        await currentWeather(db, HOST, KEY, LOC);
        assert.equal(calls.length, 1, "第二次应命中缓存");
      },
    );
    assert.equal(countCache(db, "qweather:now:101020100"), 1);

    // 直接把过期时间拨到过去，模拟 TTL 到期
    db.prepare("UPDATE cache SET expires_at = ? WHERE key = ?").run(
      new Date(Date.now() - 1000).toISOString(),
      "qweather:now:101020100",
    );
    await withFetch(
      () => jsonResponse(NOW_BODY),
      async (calls) => {
        await currentWeather(db, HOST, KEY, LOC);
        assert.equal(calls.length, 1, "过期后应重新请求");
      },
    );
    db.close();
  });

  it("缓存键区分城市与数据类型", async () => {
    const db = makeDb();
    const daily = () => v1Daily([v1Day({ start: localDayStart(todayIso()) })]);
    await withFetch(
      (url) => {
        if (url.includes("/weather/v1/current")) return jsonResponse(NOW_BODY);
        if (url.includes("/weather/v1/daily")) return jsonResponse(daily());
        if (url.includes("/weatheralert/")) return jsonResponse({ code: "200", alerts: [] });
        if (url.includes("/airquality/"))
          return jsonResponse({
            indexes: [
              { code: "cn-mee", aqi: 42, category: "优", primaryPollutant: { name: "NA" } },
            ],
            pollutants: [],
          });
        throw new Error(`unexpected url ${url}`);
      },
      async () => {
        await currentWeather(db, HOST, KEY, LOC);
        await forecast(db, HOST, KEY, LOC, 3);
        await forecast(db, HOST, KEY, LOC, 7);
        await alerts(db, HOST, KEY, LOC);
        await airQuality(db, HOST, KEY, LOC);
      },
    );
    const keys = (db.prepare("SELECT key FROM cache ORDER BY key").all() as { key: string }[]).map(
      (r) => r.key,
    );
    assert.deepEqual(keys, [
      "qweather:air:31.23,121.47",
      "qweather:alerts:31.23,121.47",
      "qweather:daily:3:101020100",
      "qweather:daily:7:101020100",
      "qweather:now:101020100",
    ]);
    db.close();
  });

  it("7 天预报缓存可直接满足 3 天预报，零上游请求并截取前 3 天", async () => {
    const db = makeDb();
    const base = DateTime.fromISO(todayIso(), { zone: TZ });
    const sevenDays = Array.from({ length: 7 }, (_, idx) => {
      const date = base.plus({ days: idx }).toISODate() as string;
      return v1Day({ start: localDayStart(date), tMax: 20 + idx, tMin: 10 + idx });
    });
    await withFetch(
      () => jsonResponse(v1Daily(sevenDays)),
      async (calls) => {
        const res7 = await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(res7.length, 7);
        assert.equal(calls.length, 1);

        const res3 = await forecast(db, HOST, KEY, LOC, 3);
        assert.equal(calls.length, 1, "3 天预报应直接复用未过期的 7 天缓存，不得穿透上游");
        assert.equal(res3.length, 3);
        assert.deepEqual(res3, JSON.parse(JSON.stringify(res7.slice(0, 3))));
      },
    );
    db.close();
  });

  it("跨日边界：本地 23:59 取预报，次日 00:01 必须重新请求", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    t.mock.timers.setTime(Date.parse("2026-09-18T15:59:00.000Z")); // 2026-09-18 23:59 +08
    const db = makeDb();
    const daily = () => v1Daily([v1Day({ start: localDayStart(todayIso()) })]);

    await withFetch(
      () => jsonResponse(daily()),
      async (calls) => {
        await forecast(db, HOST, KEY, LOC, 7);
        await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(calls.length, 1, "23:59 内两次调用应命中缓存");
      },
    );

    t.mock.timers.setTime(Date.parse("2026-09-18T16:01:00.000Z")); // 次日 00:01 +08
    await withFetch(
      () => jsonResponse(daily()),
      async (calls) => {
        await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(calls.length, 1, "过 00:00 后旧缓存必须失效");
      },
    );
    db.close();
  });

  it("dailyForecastTtlMs 取 min(2h, 距次日 00:00)", () => {
    assert.equal(dailyForecastTtlMs(Date.parse("2026-09-18T15:59:00.000Z")), 60_000);
    assert.equal(dailyForecastTtlMs(Date.parse("2026-09-18T04:00:00.000Z")), CACHE_TTL_MS.daily);
  });

  it("错误响应不写缓存：业务错误码连打两次请求数为 2", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ code: "402" }),
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
        assert.equal(calls.length, 2);
      },
    );
    assert.equal(countCache(db), 0, "失败结果不得入库");
    db.close();
  });

  it("错误响应不写缓存：HTTP 500 连打两次请求数为 2", async () => {
    const db = makeDb();
    setQweatherDepsForTests({ maxAttempts: 1 }); // 隔离重试，只看缓存语义
    await withFetch(
      () => jsonResponse({}, 500),
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
        assert.equal(calls.length, 2);
      },
    );
    assert.equal(countCache(db), 0, "失败结果不得入库");
    db.close();
  });

  it("结构不完整的成功响应也不写缓存", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ code: "200" }), // 缺 daily
      async (calls) => {
        await assert.rejects(() => forecast(db, HOST, KEY, LOC, 7));
        await assert.rejects(() => forecast(db, HOST, KEY, LOC, 7));
        assert.equal(calls.length, 2);
      },
    );
    assert.equal(countCache(db), 0);
    db.close();
  });
});

describe("QWeather：并发上限", () => {
  it("同时发起 4 个请求，任意时刻在飞数 ≤ 3", async () => {
    const db = makeDb();
    let inFlight = 0;
    let maxInFlight = 0;
    let finished = 0;
    const pending: Array<() => void> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => pending.push(resolve));
      inFlight -= 1;
      finished += 1;
      return jsonResponse(NOW_BODY);
    }) as unknown as typeof fetch;

    try {
      const locs = ["C0", "C1", "C2", "C3"].map((id) => ({ ...LOC, cityId: id }));
      const all = locs.map((l) => currentWeather(db, HOST, KEY, l));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(maxInFlight, QWEATHER_MAX_CONCURRENCY, "同时只应有 3 个在飞");

      while (finished < 4) {
        for (const resolve of pending.splice(0)) resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assert.equal((await Promise.all(all)).length, 4);
      assert.ok(maxInFlight <= QWEATHER_MAX_CONCURRENCY);
    } finally {
      globalThis.fetch = original;
      db.close();
    }
  });
});

describe("QWeather：指数退避", () => {
  it("等待时长落在 [2^c, 2^c + 2^c - 1] 秒区间内", () => {
    for (let c = 1; c <= BACKOFF_MAX_EXPONENT; c += 1) {
      for (const r of [0, 0.25, 0.5, 0.999]) {
        const ms = backoffDelayMs(c, () => r, Number.POSITIVE_INFINITY);
        const lo = 2 ** c * 1000;
        const hi = (2 ** c + 2 ** c - 1) * 1000;
        assert.ok(ms >= lo && ms <= hi, `c=${c} r=${r} 得到 ${ms}ms，应落在 [${lo}, ${hi}]`);
      }
    }
  });

  it("单次等待受 maxWaitMs 上限约束", () => {
    assert.equal(
      backoffDelayMs(10, () => 0, BACKOFF_MAX_WAIT_MS),
      BACKOFF_MAX_WAIT_MS,
    );
    assert.equal(BACKOFF_MAX_WAIT_MS, 15 * 60_000);
    assert.equal(
      backoffDelayMs(99, () => 0.999, BACKOFF_MAX_WAIT_MS),
      BACKOFF_MAX_WAIT_MS,
    );
  });

  it("连续 429：c 递增、成功后重置、到上限不再增长", async () => {
    const db = makeDb();
    const sleeps = captureSleeps();
    const delay = (c: number) => backoffDelayMs(c, () => 0.5, Number.POSITIVE_INFINITY);

    // 第 1 次调用：attempt1→c=1、attempt2→c=2，第 3 次尝试后抛出
    await withFetch(
      () => jsonResponse({}, 429),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
      },
    );
    assert.deepEqual(sleeps, [delay(1), delay(2)]);

    // 第 2 次调用：c 从 3 继续递增（退避状态跨调用保留），下次等待用 c=4、c=5
    await withFetch(
      () => jsonResponse({}, 429),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC));
      },
    );
    assert.deepEqual(sleeps, [delay(1), delay(2), delay(4), delay(5)]);

    // 一次成功即重置 c（用独立 cityId，避免把 LOC 的成功结果缓存住）
    await withFetch(
      () => jsonResponse(NOW_BODY),
      async () => {
        await currentWeather(db, HOST, KEY, { ...LOC, cityId: "OK" });
      },
    );
    sleeps.length = 0;
    const afterLoc = { ...LOC, cityId: "AFTER" };
    await withFetch(
      () => jsonResponse({}, 429),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, afterLoc));
      },
    );
    assert.deepEqual(sleeps, [delay(1), delay(2)], "成功后退避应重置");

    // 持续失败直到 c 封顶：末两次等待相等且为 delay(10)
    // 用独立 cityId，避免上面「成功」那步已把 LOC 的结果写入缓存
    const capLoc = { ...LOC, cityId: "CAP" };
    sleeps.length = 0;
    for (let i = 0; i < 5; i += 1) {
      await withFetch(
        () => jsonResponse({}, 429),
        async () => {
          await assert.rejects(() => currentWeather(db, HOST, KEY, capLoc));
        },
      );
    }
    const tail = sleeps.slice(-2);
    assert.deepEqual(tail, [delay(BACKOFF_MAX_EXPONENT), delay(BACKOFF_MAX_EXPONENT)]);
    for (const ms of sleeps) {
      assert.ok(ms <= delay(BACKOFF_MAX_EXPONENT), `等待 ${ms}ms 不应超过 c 封顶值`);
    }
    db.close();
  });

  it("业务错误码：429 重试、402 不重试", async () => {
    const db = makeDb();
    const sleeps = captureSleeps();
    await withFetch(
      () => jsonResponse({ code: "429" }),
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, { ...LOC, cityId: "R1" }));
        assert.equal(calls.length, 3, "业务 429 应重试满 3 次");
      },
    );
    assert.equal(sleeps.length, 2);
    sleeps.length = 0;
    await withFetch(
      () => jsonResponse({ code: "402" }),
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, { ...LOC, cityId: "R2" }));
        assert.equal(calls.length, 1, "业务 402 属 4xx，绝不重试");
      },
    );
    assert.deepEqual(sleeps, []);
    db.close();
  });

  it("4xx 不重试：400/403/404 只请求一次即抛错", async () => {
    const db = makeDb();
    const sleeps = captureSleeps();
    for (const [i, status] of [400, 403, 404].entries()) {
      await withFetch(
        () => jsonResponse({}, status),
        async (calls) => {
          await assert.rejects(() => currentWeather(db, HOST, KEY, { ...LOC, cityId: `S${i}` }));
          assert.equal(calls.length, 1, `HTTP ${status} 不得重试`);
        },
      );
    }
    assert.deepEqual(sleeps, [], "4xx 不应触发任何退避等待");
    db.close();
  });
});

describe("QWeather：GeoAPI 合规（不落盘）", () => {
  const GEO = { code: "200", location: [{ id: "101020100", lat: "31.23", lon: "121.47" }] };

  it("同城两次只打一次上游，且 cache 表无 qweather:geo: 行", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(GEO),
      async (calls) => {
        await geoLookup(db, HOST, KEY, "上海");
        await geoLookup(db, HOST, KEY, "上海");
        assert.equal(calls.length, 1, "进程内 memo 应命中断第二次");
      },
    );
    assert.equal(countCache(db, "qweather:geo:%"), 0);
    assert.equal(countCache(db), 0);
    db.close();
  });

  it("清理老库残留的 qweather:geo: 键", async () => {
    const db = makeDb();
    db.prepare("INSERT INTO cache (key, value_json, expires_at) VALUES (?, ?, ?)").run(
      "qweather:geo:上海",
      JSON.stringify({ id: "101020100", lat: 31.23, lon: 121.47 }),
      new Date(Date.now() + 3600_000).toISOString(),
    );
    assert.equal(countCache(db, "qweather:geo:%"), 1);
    await withFetch(
      () => jsonResponse(GEO),
      async () => {
        await geoLookup(db, HOST, KEY, "上海");
      },
    );
    assert.equal(countCache(db, "qweather:geo:%"), 0, "历史 geo 缓存行应被清理");
    db.close();
  });
});

const AIR_BODY = {
  indexes: [{ code: "cn-mee", aqi: 42, category: "优", primaryPollutant: { name: "NA" } }],
};

describe("QWeather：v1 错误体（HTTP 200 + body.error）不被当成空结果", () => {
  it("预警端点返回错误体时抛错，而不是答「无生效预警」并把空结果缓存 10 分钟", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ error: { status: 401, title: "UNAUTHORIZED" } }),
      async (calls) => {
        await assert.rejects(
          () => alerts(db, HOST, KEY, LOC),
          (e: unknown) =>
            e instanceof Error &&
            /UNAUTHORIZED|401/.test(e.message) &&
            /API KEY 认证失败/.test(e.message),
          "v1 body.error 的 401 也必须附带认证排查提示（不能只对 HTTP 401 生效）",
        );
        assert.equal(countCache(db, "qweather:alerts:%"), 0, "错误结果绝不能写缓存");
        assert.equal(calls.length, 1, "401 不可重试");
      },
    );
    db.close();
  });

  it("预警响应结构不合法（既无 alerts 也无 metadata/code）时抛错", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ unexpected: true }),
      async () => {
        await assert.rejects(() => alerts(db, HOST, KEY, LOC), /结构不合法/);
      },
    );
    db.close();
  });

  it("正常的零结果（带 metadata）仍视为无预警", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ metadata: { zeroResult: true } }),
      async () => {
        assert.deepEqual(await alerts(db, HOST, KEY, LOC), []);
      },
    );
    db.close();
  });

  it("alerts 存在但不是数组时抛错，不得当成「当前无预警」", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ metadata: { zeroResult: true }, alerts: null }),
      async () => {
        await assert.rejects(() => alerts(db, HOST, KEY, LOC), /结构不合法/);
      },
    );
    db.close();
  });

  it("空气质量污染物为 null/空串时不产出 0（0 会被当成实测值展示）", async () => {
    const db = makeDb();
    await withFetch(
      () =>
        jsonResponse({
          ...AIR_BODY,
          pollutants: [
            { code: "pm2p5", concentration: { value: null, unit: "μg/m³" } },
            { code: "pm10", concentration: { value: "", unit: "μg/m³" } },
          ],
        }),
      async () => {
        const air = await airQuality(db, HOST, KEY, LOC);
        assert.equal(air.pm25, undefined, "null 不得被读成 0");
        assert.equal(air.pm10, undefined, "空串不得被读成 0");
      },
    );
    db.close();
  });

  it("污染物为 0 时仍如实保留（0 是合法读数）", async () => {
    const db = makeDb();
    await withFetch(
      () =>
        jsonResponse({
          ...AIR_BODY,
          pollutants: [
            { code: "pm2p5", concentration: { value: 0, unit: "μg/m³" } },
            { code: "pm10", concentration: { value: "0", unit: "μg/m³" } },
          ],
        }),
      async () => {
        const air = await airQuality(db, HOST, KEY, LOC);
        assert.equal(air.pm25, 0);
        assert.equal(air.pm10, 0);
      },
    );
    db.close();
  });
});

describe("QWeather：逐天预报的跨日边界", () => {
  it("过滤后没有可用预报日时抛错且不写缓存（避免简报缺今日气温却照发）", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(v1Daily([v1Day({ start: localDayStart("2020-01-01") })])),
      async () => {
        await assert.rejects(() => forecast(db, HOST, KEY, LOC, 7), /没有可用的预报日/);
        assert.equal(countCache(db, "qweather:daily:%"), 0);
      },
    );
    db.close();
  });

  it("零点前发起的预报在零点后即失效（过期时刻按请求发起时刻换算，不随响应延迟顺延）", async (t) => {
    // 23:59 +08 发起，响应在 00:00:30 +08 才回来
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-09-18T15:59:00.000Z") });
    const db = makeDb();
    await withFetch(
      () => {
        t.mock.timers.setTime(Date.parse("2026-09-18T16:00:30.000Z"));
        return jsonResponse(v1Daily([v1Day({ start: localDayStart(todayIso()) })]));
      },
      async (calls) => {
        await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(calls.length, 1);
        // 旧实现把 ttl 在调用时算成 60s、到写入时才加，过期时刻会变成 00:01:30，
        // 于是零点后仍命中「昨天」的预报
        await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(calls.length, 2, "零点前发起的预报过了零点必须重新请求");
      },
    );
    db.close();
  });

  it("并发同一查询只打一次上游（single-flight，省配额）", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(NOW_BODY),
      async (calls) => {
        const [a, b, c] = await Promise.all([
          currentWeather(db, HOST, KEY, LOC),
          currentWeather(db, HOST, KEY, LOC),
          currentWeather(db, HOST, KEY, LOC),
        ]);
        assert.equal(calls.length, 1, "并发相同 key 应合并为一次上游请求");
        assert.deepEqual(b, a);
        assert.deepEqual(c, a);
      },
    );
    db.close();
  });
});

describe("QWeather：v1 字段/单位映射（迁移回归）", () => {
  it("humidity [0,1] → 百分数；wind m/s → km/h；且不再有观测时刻", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(v1Current({ humidity: 0.69, windMs: 4.74 })),
      async () => {
        const cur = await currentWeather(db, HOST, KEY, LOC);
        assert.equal(cur.humidity, 69, "0.69 应换算成 69%");
        assert.equal(cur.windSpeed, 17.1, "4.74 m/s 应换算成约 17.1 km/h");
        assert.equal(cur.text, "多云");
        assert.equal(cur.obsTime, undefined, "v1 不提供观测时刻");
        assert.equal(typeof cur.fetchedAt, "string", "应以数据获取时刻表达新鲜度");
      },
    );
    db.close();
  });

  it("humidity 若像 v7 那样是百分数（>1）必须报错，而不是输出 7000%", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse(v1Current({ humidity: 70 })),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /humidity/);
      },
    );
    db.close();
  });

  it("风速单位无法识别时报错，而不是把 m/s 当 km/h", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ ...v1Current(), wind: { speed: { value: 5, unit: "mph" } } }),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /wind\.speed/);
      },
    );
    db.close();
  });

  it("缺少温度度量对象时报错（不把缺字段读成 0/NaN）", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ ...v1Current(), temperature: undefined }),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /temperature/);
      },
    );
    db.close();
  });

  it("温度单位不是 °C 时报错，而不是把 °F 静默标成 °C", async () => {
    const db = makeDb();
    await withFetch(
      () => jsonResponse({ ...v1Current(), temperature: { value: 80, unit: "°F" } }),
      async () => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /单位不支持/);
      },
    );
    db.close();
  });

  it("降水量单位不是 mm 时报错，而不是把英寸静默标成 mm", async () => {
    const db = makeDb();
    const day = v1Day({ start: localDayStart(todayIso()) });
    const daytime = day.daytime as {
      precipitation: { amount: { value: number; unit: string } };
    };
    daytime.precipitation.amount.unit = "in";
    await withFetch(
      () => jsonResponse(v1Daily([day])),
      async () => {
        await assert.rejects(() => forecast(db, HOST, KEY, LOC, 7), /单位不支持/);
      },
    );
    db.close();
  });

  it("逐日预报：白天+夜间降水相加，forecastStartTime 换算本地日历日", async () => {
    const db = makeDb();
    await withFetch(
      () =>
        jsonResponse(
          v1Daily([
            v1Day({
              start: localDayStart(todayIso()),
              text: "小雨",
              precipDay: 1.2,
              precipNight: 0.3,
            }),
          ]),
        ),
      async () => {
        const days = await forecast(db, HOST, KEY, LOC, 7);
        assert.equal(days[0]?.date, todayIso(), "forecastStartTime 应换算为本地日历日");
        assert.equal(days[0]?.textDay, "小雨");
        assert.equal(days[0]?.precipMm, 1.5, "白天 1.2 + 夜间 0.3");
      },
    );
    db.close();
  });
});

describe("QWeather：确定性失败不重试（账号冻结红线）", () => {
  it("3xx 重定向（redirect: error 产生的 TypeError）只请求一次，不白耗配额", async () => {
    const db = makeDb();
    const sleeps = captureSleeps();
    await withFetch(
      () => {
        const err = new TypeError("fetch failed");
        (err as { cause?: unknown }).cause = new Error("unexpected redirect");
        throw err;
      },
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /fetch failed/);
        assert.equal(calls.length, 1, "重定向重试多少次都是同一结果，必须立即抛出");
        assert.deepEqual(sleeps, [], "不应发生退避等待");
      },
    );
    db.close();
  });

  it("瞬时网络故障（连接被拒）仍然重试 3 次", async () => {
    const db = makeDb();
    const sleeps = captureSleeps();
    await withFetch(
      () => {
        const err = new TypeError("fetch failed");
        (err as { cause?: unknown }).cause = new Error("connect ECONNREFUSED 127.0.0.1:443");
        throw err;
      },
      async (calls) => {
        await assert.rejects(() => currentWeather(db, HOST, KEY, LOC), /fetch failed/);
        assert.equal(calls.length, 3, "瞬时故障应退避重试到上限");
        assert.equal(sleeps.length, 2);
      },
    );
    db.close();
  });
});
