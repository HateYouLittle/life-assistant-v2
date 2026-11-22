# 远程访问（局域网 + NAS Lucky 反代）

> 状态：**历史方案，当前未采用**。本文写于 2026-10-20（Mac 本机 + NAS Lucky 反代）；2026-11-20
> 主实例已迁到 VPS，daemon 只绑 `127.0.0.1` 与同机 Hermes 通信，不再有公网入口。保留本文作为
> 「以后想再从局域网/公网访问看板」的备选方案与安全检查清单；迁移/部署事实不写在这里。
> （历史）目标：daemon 只在局域网监听；公网入口由 NAS 上的 Lucky 终结 TLS 并反代；手机在任意网络
> 通过 HTTPS 查看状态看板（`/`、`/api/*`）。

## 拓扑

```
OPPO 手机（蜂窝 / 任意 Wi-Fi）──HTTPS──► 公网域名（Lucky 申请/续期证书）
                                              │
                                     NAS: Lucky 反向代理（TLS 终止、DDNS、路径控制）
                                              │  http://<Mac 局域网 IP>:3080
                                              ▼
                                 Mac: life-assistant daemon（绑 0.0.0.0，不直接暴露公网）
```

要点：Mac 不需要公网 IPv6、不需要 DDNS 或证书；这些全部由 NAS 上的 Lucky 负责。
daemon 只做「局域网内可信入口 + token 鉴权」；外网的攻击面收敛在 Lucky 一个站点上。

## 前置条件

1. **Mac 固定局域网 IP**（路由器 DHCP 绑定，如 `192.168.31.20`），否则 Lucky 后端地址会漂。
2. **daemon 改绑局域网**：`.env` 的 `HOST` 从 `127.0.0.1` 改为 `0.0.0.0`（或直接写 LAN IP）。
   注意：非回环绑定会强制要求 `WEB_API_TOKEN`（≥32 字符），这是安全底线，不要关。
3. **NAS 能访问 Mac**：同一局域网；macOS 防火墙允许 Node 接受入站（系统设置 → 网络 → 防火墙）。
4. **Lucky**：已部署在 NAS，负责公网域名、证书、反代与（可选）访问控制。

## daemon 配置（`.env`）

```dotenv
DATA_DIR=/Users/<you>/life-assistant-data
HOST=0.0.0.0                 # 允许 NAS 反代进来；不要写 127.0.0.1
PORT=3080
REQUIRE_AUTH=1               # 即使只绑局域网也强制鉴权
WEB_API_TOKEN=<master token，openssl rand -hex 32>
# 每人一个 token（服务端由 token 反查 Profile，不再信 X-Hermes-Profile）
PROFILE_TOKENS_JSON='{"default":"<token-default>","bestie":"<token-bestie>"}'
# Host/Origin 守卫放行名单：Lucky 前端域名 + Mac 的 LAN 地址都要有。
# 端口按 Lucky 实际使用写：443 可省略端口；非标准端口要写 <域名>:<端口>。
WEB_ALLOWED_HOSTS=life.example.com,life.example.com:8443,192.168.31.20:3080,192.168.31.20
```

改完重启 daemon（launchd）：

```bash
launchctl kickstart -k gui/$(id -u)/ai.life-assistant.daemon
curl -s http://192.168.31.20:3080/healthz          # 局域网内应通
```

> 绑定 `0.0.0.0` 后，**没有 token 的旧配置会拒绝启动**——这正是我们要的。
> 若只想让 NAS 访问、Mac 所在网络还有其他设备，也可把 `HOST` 写成 Mac 的 LAN IP。

## Lucky 反代配置要点

1. **前端地址**：`https://life.example.com`（Lucky 里配好域名 + 证书自动续期）。
2. **后端地址**：`http://192.168.31.20:3080`（HTTP 明文仅走局域网，TLS 在 Lucky 终止）。
3. **Host 头**（关键，二选一，取决于 Lucky 的设置项）：
   - **保留原 Host**（推荐）：Lucky 把 `Host: life.example.com` 原样转给后端 → 上面
     `WEB_ALLOWED_HOSTS` 已包含它；
   - **改写为后端地址**：Lucky 把 Host 改成 `192.168.31.20:3080` → 白名单里的 LAN 项生效。
   - 两者都在白名单里，任选其一都不会 403。
4. **响应缓冲**：`/`、`/api/*`、`/readyz`、`/healthz` 都是普通请求，无需特殊处理；
   **`/mcp` 是 Streamable HTTP + SSE，需要关闭 Lucky 的响应缓冲/超时改写**，否则 MCP 会卡住。
   建议公网**不要暴露 `/mcp`**（Hermes 走内网或 stdio 壳即可），只放 `/`、`/api/*`、`/readyz`、`/healthz`。
5. **可选加固**（Lucky 侧）：Basic Auth/访问控制作为第二道门；只反代必要路径；
   如果有多个家庭站点，给这个服务单独的子域名。
6. **HTTPS 强制**：Lucky 前端只开 HTTPS，HTTP 跳转或直接拒绝。

## 验证

```bash
# 局域网（Mac 上执行）
curl -s http://192.168.31.20:3080/healthz
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.31.20:3080/api/status          # 401（无 token）
curl -s -H "Authorization: Bearer $TOKEN" -o /dev/null -w '%{http_code}\n' \
     http://192.168.31.20:3080/api/status                                              # 200

# 手机蜂窝网络（关掉 Wi-Fi）
curl -sS https://life.example.com/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://life.example.com/api/status          # 401
# 浏览器打开 https://life.example.com/?token=<profile token> → 个人视图看板

# 守卫：伪造 Host / 跨站 Origin 必须 403（走 Lucky 时 Host 由 Lucky 决定）
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example.com' https://life.example.com/api/status
```

## 安全清单（Lucky 反代出去之前必须完成）

- [ ] `HOST=0.0.0.0` + `WEB_API_TOKEN`（≥32 字符）+ `REQUIRE_AUTH=1`，先验证无 token 时 401
- [ ] per-profile token：token → Profile，拒绝 `X-Hermes-Profile` 自报身份（公网入口下尤其重要）
- [ ] 全路径限流：除 `/healthz`、`/readyz` 豁免外（`/metrics` 与业务接口均参与限流；`RATE_LIMIT_PER_MINUTE=0` 关闭），按来源 IP（所有请求都计）+ 鉴权后 token 指纹（带 Bearer 且凭据有效才加一层）的两层固定窗口限流，超限 429；无效/伪造 token 只落 IP 桶，轮换 token 不能换桶绕过。`TRUST_PROXY=1` 时仅当 socket 对端为回环或私网/局域网地址才采信 `X-Forwarded-For`（取最右侧非私网 IP 作为真实客户端 IP）
- [ ] `WEB_ALLOWED_HOSTS` 精确覆盖 Lucky 前端域名（含端口）与 LAN 地址
- [ ] 公网只放必要路径：`/`、`/api/*`、`/readyz`、`/healthz`；`/mcp` 不暴露（或单独子域 + 关缓冲）
- [ ] 失败鉴权写 warn 日志并计入 `/metrics`（公网暴露后会立刻有扫描）
- [—] ~~审计日志与写 API 同批上线~~：写 API（`/api/quick/*`）与 `/a/*` 签名链接已于 2026-11-04 移除，
      `audit_log` 表保留但没有写入方/读取接口（`/api/audit` 于 2026-11-19 删除），公网暴露面也因此缩小
- [ ] 回滚：停用 Lucky 的这条反代规则即断开公网；daemon 与数据不受影响

## 附录：不走 Lucky 时（可选，不采用）

若以后没有 Lucky，可在 Mac 上直接做公网 IPv6 + Caddy/acme.sh（TLS 终止在 Mac）。
届时需要：公网 IPv6、DDNS 更新 AAAA、路由器只放行反代端口、固定 macOS IPv6 地址、
证书（80/443 可用走 Caddy 自动，否则 acme.sh DNS-01）。当前方案不涉及这些。

## 历史记录（Mac 时代）

- 2026-10-20～2026-11-19：daemon 在 Mac 上绑 `0.0.0.0:3080`，NAS 的 Lucky 反代
  `https://<域名>:<端口>` 提供看板入口；`WEB_ALLOWED_HOSTS` 同时放行域名与 LAN 地址。
- 2026-11-19 核查：该入口对 `/`、`/healthz`、`/readyz`、`/api/status` 全部返回 Lucky 自己的
  404 页（响应体是 `Lucky Warning`，TLS 证书本身正常），LAN 直连 200 —— 请求到了 Lucky
  但没转发到 daemon。当时未继续修，因为 2026-11-20 主实例迁到 VPS 且只绑回环，这套反代
  对当前实例已无效。
- 若以后重新采用本方案，按上面的「验证」逐层确认，并用下面的判读区分故障层：
  **Lucky 404 页** = 规则不命中/站点停用；**daemon 403** = Host 不在 `WEB_ALLOWED_HOSTS`；
  **daemon 401** = 链路通了、只是没带 token。

## 重新启用前要确认

1. 目标实例确实绑了可被 NAS 访问的地址（当前主实例只绑 `127.0.0.1`，Lucky 连不上）。
2. Lucky 反代时 **Host 头是保留还是改写**（决定白名单最终保留哪几项；两者都写也无害）。
3. **公网不暴露 `/mcp`**（只放 `/`、`/api/*`、`/readyz`、`/healthz`）。
4. 迁移后证书/DNS 仍指向新的前端地址。
