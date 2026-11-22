import type { IncomingMessage } from "node:http";

/**
 * 单进程内存限流：公网（经反代）暴露后，最基本的「不让一个来源把服务打满」的防线。
 * 固定窗口而非令牌桶：实现简单、内存有界，个人规模足够；窗口/上限都可配。
 *
 * 真正的爆破防护仍靠强 token + 失败日志/Metrics，限流只是兜底（避免日志/CPU 被打满）。
 */

export interface RateLimitDecision {
  allowed: boolean;
  /** 被拒时建议的 Retry-After（毫秒） */
  retryAfterMs: number;
}

export interface FixedWindowLimiterOptions {
  /**
   * 桶数量硬上限（默认 10_000）。key 来自请求（来源 IP / 鉴权后的 token 指纹），
   * 不设上限时可用大量不同 key 把 Map 撑大：达到上限先清过期桶，仍满则淘汰最旧的
   * 一批，保证内存有界。
   */
  maxBuckets?: number;
}

interface Bucket {
  start: number;
  count: number;
}

export const DEFAULT_MAX_BUCKETS = 10_000;

export class FixedWindowLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxBuckets: number;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    options: FixedWindowLimiterOptions = {},
  ) {
    const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
      throw new Error(`maxBuckets 必须是正整数: ${String(maxBuckets)}`);
    }
    this.maxBuckets = maxBuckets;
  }

  take(key: string): RateLimitDecision {
    if (this.limit <= 0) return { allowed: true, retryAfterMs: 0 };
    const at = this.now();
    const bucket = this.buckets.get(key);
    if (bucket === undefined || at - bucket.start >= this.windowMs) {
      if (bucket !== undefined) this.buckets.delete(key);
      this.buckets.set(key, { start: at, count: 1 });
      // 惰性清理 + 硬上限：只在 key 数量膨胀时动一次，避免每个请求都全表扫
      if (this.buckets.size > this.maxBuckets) {
        this.prune(at);
        if (this.buckets.size > this.maxBuckets) {
          this.evictOldest(this.buckets.size - this.maxBuckets);
        }
      }
      return { allowed: true, retryAfterMs: 0 };
    }
    bucket.count += 1;
    if (bucket.count <= this.limit) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: this.windowMs - (at - bucket.start) };
  }

  /** 按插入顺序 O(count) 淘汰最旧的一批（过期重置时已先 delete 再 set，单调时钟下即窗口起点升序） */
  private evictOldest(count: number): void {
    if (count <= 0) return;
    let remaining = count;
    for (const key of this.buckets.keys()) {
      if (remaining <= 0) break;
      this.buckets.delete(key);
      remaining -= 1;
    }
  }

  prune(at: number = this.now()): void {
    for (const [key, bucket] of this.buckets) {
      if (at - bucket.start >= this.windowMs) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** 判断 IP（含 ::ffff: 映射前缀）是否为回环或内网保留地址（RFC1918 / ULA / link-local） */
function isPrivateOrLoopbackIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  if (ip === "::1" || ip === "localhost") return true;
  if (ip.includes(".")) {
    const parts = ip.split(".");
    if (parts.length !== 4) return false;
    const nums = parts.map(Number);
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = nums as [number, number, number, number];
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    return false;
  }
  // IPv6：fc00::/7 (ULA: fc.. / fd..)、fe80::/10 (link-local: fe8../fe9../fea../feb..)
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  return false;
}

/**
 * 请求的来源地址。
 *
 * 只有 `TRUST_PROXY=1` **且**直接连过来的 socket 是回环/内网地址（说明确实经过了反代，
 * 公网直连哪怕开了 TRUST_PROXY 也不能让它伪造 XFF）时，才采信 `X-Forwarded-For`。
 * 从逗号分隔列表从右向左挑第一个非内网 IP（反代追加在右侧，防客户端左侧伪造）；
 * 全是内网 IP 时取最右侧条目。
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket?.remoteAddress;
  if (trustProxy && (remote === undefined || isPrivateOrLoopbackIp(remote))) {
    const forwarded = req.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof raw === "string" && raw.trim() !== "") {
      const entries = raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "");
      if (entries.length > 0) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i] as string;
          if (!isPrivateOrLoopbackIp(entry)) return entry;
        }
        return entries[entries.length - 1] as string;
      }
    }
  }
  return remote ?? "unknown";
}

/**
 * Hono 的 `c.env` → 来源地址。`@hono/node-server` 会把 Node 的 `incoming`/`outgoing`
 * 放进 env（见 getRequestListener），服务端路由据此拿到与 `createHttpHandler` 同一口径的
 * 客户端地址（同样遵守 TRUST_PROXY）。直接 `app.request()`（单元测试/非 node-server
 * 适配器）时拿不到 Node 请求，返回 "unknown"。
 */
export function envClientAddress(env: unknown, trustProxy: boolean): string {
  const incoming = (env as { incoming?: IncomingMessage } | null | undefined)?.incoming;
  return incoming === undefined ? "unknown" : clientAddress(incoming, trustProxy);
}
