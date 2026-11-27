import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Token 鉴权（/mcp、/metrics、/api/jobs 共用）。
 * WEB_API_TOKEN 未配置时不启用鉴权（默认只绑定回环地址）；
 * 绑定非回环地址时 config 层强制要求该 token，避免裸露入口。
 */

/** 从 Authorization 头取 Bearer token */
export function bearerToken(authorization: string | undefined): string | undefined {
  const prefix = "Bearer ";
  if (authorization === undefined || !authorization.startsWith(prefix)) return undefined;
  const value = authorization.slice(prefix.length).trim();
  return value === "" ? undefined : value;
}

/**
 * 请求身份：master（运维/Hermes stdio 壳，允许 X-Hermes-Profile 自报）或某个 Profile（每人一个 token）。
 * 未配置任何 token 时返回 master，保持「回环地址零配置可用」的旧行为。
 */
export type Identity = { kind: "master" } | { kind: "profile"; profileId: string };

export interface IdentityInput {
  masterToken?: string;
  profileTokens?: Record<string, string>;
  authorization?: string;
  queryToken?: string;
}

export interface IdentityResolver {
  /** 解析身份（单次请求只哈希传入凭据一次，配置侧 token 摘要在构造时已预计算） */
  resolve(authorization: string | undefined, queryToken?: string): Identity | null;
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

/** token 指纹（日志/限流 key 用）：不泄漏 token 本身，又能把同一凭据的请求归并 */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * 构造预计算摘要的身份解析器：在构造时一次性对 master/profile token 计算 SHA-256 摘要，
 * 避免每个请求重复哈希全部配置 token。对比仍遍历全部候选（不提前 return），防止时序泄漏。
 */
export function createIdentityResolver(
  masterToken?: string,
  profileTokens?: Record<string, string>,
): IdentityResolver {
  const masterDigest = masterToken === undefined ? null : digest(masterToken);
  const profileDigests = Object.entries(profileTokens ?? {}).map(([profileId, token]) => ({
    profileId,
    digest: digest(token),
  }));
  const hasTokens = masterDigest !== null || profileDigests.length > 0;

  return {
    resolve(authorization: string | undefined, queryToken?: string): Identity | null {
      if (!hasTokens) return { kind: "master" };
      const presented = bearerToken(authorization) ?? queryToken;
      if (presented === undefined) return null;
      const presentedDigest = digest(presented);
      let matched: Identity | null = null;
      if (masterDigest !== null && timingSafeEqual(presentedDigest, masterDigest)) {
        matched = { kind: "master" };
      }
      for (const entry of profileDigests) {
        if (timingSafeEqual(presentedDigest, entry.digest)) {
          matched = { kind: "profile", profileId: entry.profileId };
        }
      }
      return matched;
    },
  };
}

/**
 * 一次性身份解析便捷函数（主要用于单测/无状态调用方）。
 * 热路径（HTTP 服务）请优先复用 `createIdentityResolver`。
 */
export function resolveIdentity(input: IdentityInput): Identity | null {
  return createIdentityResolver(input.masterToken, input.profileTokens).resolve(
    input.authorization,
    input.queryToken,
  );
}
