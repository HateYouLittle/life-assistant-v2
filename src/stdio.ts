import { createInterface } from "node:readline";
import { parseProfileId, urlHost } from "./config.js";
import { logger } from "./core/logger.js";
import { isWildcardBindHost } from "./core/security.js";

/**
 * stdio 兼容壳：把 MCP stdio JSON-RPC 转发到常驻 daemon 的 /mcp 端点。
 * daemon 未启动时，对每个请求返回结构化错误（不会崩溃退出）。
 *
 * 作为纯客户端转发壳，只读取连接相关环境变量（HOST/PORT/MCP_DAEMON_URL/
 * MCP_DAEMON_TOKEN/WEB_API_TOKEN/HERMES_PROFILE），不依赖服务端 DATA_DIR、
 * QWeather 或定时任务配置。
 */

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 3080;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 3080;
}

const rawHost = process.env.HOST?.trim() || "127.0.0.1";
const port = parsePort(process.env.PORT);
const profile = parseProfileId(process.env.HERMES_PROFILE);
/**
 * 默认地址跟随 `HOST`：`HOST` 绑的是局域网 IP 时，127.0.0.1 根本没有监听，
 * 写死回环会让每个请求都报「daemon 不可达」。通配绑定（0.0.0.0/::）与回环本身仍用 127.0.0.1。
 * 与 `doctor` 的 liveBaseUrl 同一口径（使用 urlHost 为 IPv6 补方括号）。
 */
const defaultDaemonHost = isWildcardBindHost(rawHost) ? "127.0.0.1" : rawHost;
// 去掉尾斜杠：MCP_DAEMON_URL 写成 `http://127.0.0.1:3080/` 会拼出 `//mcp`，
// 而 daemon 只认 /mcp → 每个请求 404，报错却指向「daemon 不可达」。
const daemonUrl = (
  process.env.MCP_DAEMON_URL?.trim() || `http://${urlHost(defaultDaemonHost)}:${port}`
).replace(/\/+$/, "");
const endpoint = `${daemonUrl}/mcp`;
/** daemon 启用 WEB_API_TOKEN 时（绑定非回环地址必填），壳必须带同一个 token */
const daemonToken = process.env.MCP_DAEMON_TOKEN?.trim() || process.env.WEB_API_TOKEN?.trim();

let sessionId: string | null = null;
let reinitInFlight: Promise<boolean> | null = null;
let lastInitParams: Record<string, unknown> = {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "life-assistant-stdio-shim", version: "1.0.0" },
};
let inFlight = 0;
let stdinClosed = false;
let initGate: Promise<void> = Promise.resolve();

interface IncomingMessage {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
}

/** 不含会话头的公共头 */
function baseHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "X-Hermes-Profile": profile,
  };
  if (daemonToken !== undefined && daemonToken !== "") {
    headers.Authorization = `Bearer ${daemonToken}`;
  }
  return headers;
}

function requestHeaders(): Record<string, string> {
  const headers = baseHeaders();
  if (sessionId !== null) headers["mcp-session-id"] = sessionId;
  return headers;
}

/**
 * 标准 SSE 帧解析：兼容 `\r\n` / `\r` / `\n`，同事件内的多行 `data:` 按规范用 `\n` 拼接，
 * 去掉 `data:` 后最多一个可选空格；过滤空事件与注释行（`:` 开头）。
 */
function parseSseDataEvents(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const out: string[] = [];
  for (const block of normalized.split("\n\n")) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (payload !== "") out.push(payload);
  }
  return out;
}

/**
 * daemon 重启后旧会话即作废（404 Session not found）；重新 initialize 拿新会话并补发
 * initialized 通知。并发收到 404 时共用同一个 reinitInFlight，避免风暴式重复建会话。
 * 复放客户端首次 initialize 协商的 protocolVersion / capabilities。
 */
function reinitSession(): Promise<boolean> {
  if (reinitInFlight !== null) return reinitInFlight;
  reinitInFlight = (async (): Promise<boolean> => {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: baseHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "shim-initialize",
          method: "initialize",
          params: lastInitParams,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const sid = res.headers.get("mcp-session-id");
      if (res.body !== null) res.body.cancel().catch(() => {});
      if (!res.ok || sid === null || sid === "") return false;
      sessionId = sid;
      const initNotifyRes = await fetch(endpoint, {
        method: "POST",
        headers: { ...requestHeaders(), "mcp-session-id": sid },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
      initNotifyRes?.body?.cancel().catch(() => {});
      logger.warn(`daemon 会话失效，已重新初始化: ${sid}`);
      return true;
    } catch (e) {
      logger.error(`重新初始化会话失败: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      reinitInFlight = null;
    }
  })();
  return reinitInFlight;
}

/**
 * 读取 404 的响应体（读完即弃，不转发，避免污染 stdout）。
 * 用于判定这个 404 是不是真的「会话失效」：daemon 的会话失效体是 JSON-RPC 错误，
 * message 含 "Session not found"；其它 404（例如 MCP_DAEMON_URL 指错路径）
 * 若也按会话失效处理，就会把「地址写错」伪装成「自愈成功但工具全报 404」。
 */
async function bodyDetail(response: Response): Promise<string> {
  try {
    if (response.body === null) return "";
    return (await response.text()).slice(0, 2000);
  } catch {
    return "";
  }
}

function maybeExit(): void {
  if (stdinClosed && inFlight === 0) process.exit(0);
}

async function send(raw: string, message: IncomingMessage): Promise<void> {
  inFlight += 1;
  try {
    if (message.method === "initialize" && message.params !== undefined) {
      lastInitParams = message.params;
    }
    const usedSession = sessionId;
    let response = await fetch(endpoint, {
      method: "POST",
      headers: requestHeaders(),
      body: raw,
      signal: AbortSignal.timeout(120_000),
    });
    // 只有确认是「会话不存在」时才自愈：该请求并未被 daemon 执行，重试是安全的
    if (response.status === 404) {
      const detail = await bodyDetail(response);
      if (!detail.includes("Session not found")) {
        throw new Error(`daemon 返回 HTTP 404（非会话失效）：${detail.slice(0, 200)}`);
      }
      if (sessionId === usedSession) sessionId = null;
      if (await reinitSession()) {
        response = await fetch(endpoint, {
          method: "POST",
          headers: requestHeaders(),
          body: raw,
          signal: AbortSignal.timeout(120_000),
        });
      }
    }
    const headerSession = response.headers.get("mcp-session-id");
    if (headerSession !== null) sessionId = headerSession;
    if (response.status === 202) {
      response.body?.cancel().catch(() => {});
      return;
    }
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      throw new Error(`daemon 返回 HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const text = await response.text();
      for (const payload of parseSseDataEvents(text)) {
        process.stdout.write(`${payload}\n`);
      }
      return;
    }
    const body = await response.text();
    if (body !== "") process.stdout.write(`${body}\n`);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    logger.error(`daemon 请求失败（请确认 daemon 已启动: ${endpoint}）: ${detail}`);
    if (message.id !== undefined && message.id !== null) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32000,
            message: `life-assistant daemon 不可达（${endpoint}）：${detail}`,
          },
        })}\n`,
      );
    }
  } finally {
    inFlight -= 1;
    maybeExit();
  }
}

const readline = createInterface({ input: process.stdin });
readline.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed === "") return;
  let message: IncomingMessage;
  try {
    message = JSON.parse(trimmed) as IncomingMessage;
  } catch {
    logger.warn(`忽略非 JSON 行: ${trimmed.slice(0, 80)}`);
    return;
  }
  // 会话尚未建立或正在 initialize/initialized 时按顺序执行，建立后其余请求可并发转发
  if (
    sessionId === null ||
    message.method === "initialize" ||
    message.method === "notifications/initialized"
  ) {
    initGate = initGate.then(() => send(trimmed, message));
  } else {
    void initGate.then(() => send(trimmed, message));
  }
});
readline.on("close", () => {
  stdinClosed = true;
  maybeExit();
  // 等 in-flight 请求排空再退出，避免丢响应；5s 兜底
  setTimeout(() => process.exit(0), 5000).unref();
});

logger.info(`life-assistant stdio 壳就绪 → ${endpoint} (profile=${profile})`);
