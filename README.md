# 重装机兵 3 静态重编译版 — 独立联机服务器部署包

零外部依赖，仅需 **Node.js 18+** 即可运行，提供房间信令（HTTP，默认 `8787`）、NAT 反射/UDP 中继（UDP，默认 `8788`），以及一个可直接用浏览器打开的**网页房间大厅**。

## 功能一览

| 能力 | 地址 | 说明 |
| --- | --- | --- |
| 网页大厅 | `GET /` | 浏览器打开即可看到当前所有活跃房间（含私有房间）、人数、游戏与版本，可一键复制房间码 |
| 大厅数据 | `GET /api/lobby` | 网页大厅使用的 JSON 接口，字段见下文 |
| 健康检查 | `GET /health` | 纯文本 `ok rooms=N peers=N relay_packets=N udp_port=N` |
| 房间信令 | `POST /create` `/join` `/heartbeat` `/leave` `/rooms` | PC / Android 客户端使用（协议未改动） |
| UDP 反射/中继 | `UDP 8788` | `ECHO` 打洞探测 + `RELAY` 中继 |

> 大厅只做**展示**：不会向浏览器暴露任何玩家的 IP、端口或房间 token。加入房间仍然只能在游戏内进行（复制房间码 → 游戏内「加入房间」）。

## 快速启动

### Windows
1. 安装 Node.js 18 或更高版本。
2. 双击 `start.bat`（或在终端运行 `node src/index.js`）。
3. 在防火墙放行 **TCP 8787** 与 **UDP 8788**。
4. 浏览器打开 `http://127.0.0.1:8787/` 查看网页大厅。

### Linux / NAS / 云服务器
```bash
chmod +x start.sh
./start.sh
```
如需后台常驻，可将 `ds-wan-net.service` 复制到 `/etc/systemd/system/`，按需修改 `WorkingDirectory` 后执行：
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ds-wan-net.service
```

## 常用环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HTTP_PORT` | `8787` | HTTP 信令 + 网页大厅端口 |
| `UDP_PORT` | `8788` | UDP 打洞反射与中继端口 |
| `HOST` | `::` | 监听地址（`::` 同时支持 IPv4/IPv6；仅 IPv4 可设为 `0.0.0.0`） |
| `ROOM_TTL_MS` | `30000` | 房间心跳超时毫秒数 |
| `MAX_ROOMS` | `2000` | 最大同时在线房间数 |
| `HTTP_RATE_LIMIT_PER_MIN` | `120` | 每个客户端 IP 每分钟 HTTP 请求上限（`0` = 不限流） |
| `UDP_RATE_LIMIT_PER_SEC` | `300` | 每个客户端 IP 每秒 UDP 包上限（`0` = 不限流） |
| `TRUST_PROXY` | 关闭 | 置 `1` 时按反向代理转发的真实客户端 IP 限流（见下文） |

## 网页大厅

### 页面（`GET /`）
- 单文件、自包含的 HTML（无外部 CDN/字体/图片），桌面与手机浏览器均可使用，深色主题。
- 顶部状态：服务器在线状态、请求延迟、手动刷新按钮、自动刷新倒计时（每 5 秒请求一次 `/api/lobby`；页面隐藏时暂停）。
- 统计卡：在线房间数、在线玩家数、游戏 / 版本数。
- 游戏卡片：按 `game-catalog.js` 的目录展示（`重装机兵3 重编译版`，平台 PC / Android，版本 `mm3-ntrmodern-1.0`，最多 8 人），点击可筛选房间；存在未登记版本时额外出现「其他游戏」聚合。
- 房间列表：**所有活跃房间**（`isPublic` 为 false 的私有房间也展示，并带「仅邀请/未公开」标记），每张卡片显示大号房间码 + 复制按钮、房间名、游戏名、版本、已创建时长、人数（1–8 个 pip 与 `N / 8 人`）、状态徽标（可加入 / 已满员）。房间码 6 位字母数字，不区分大小写。
- 排序：可加入（open）的房间在前，满员（full）的在后；同一状态内新建的房间在前。
- 页脚：服务器地址、UDP 中继端口、当前访问者 IP（仅本人可见）、上次更新时间。
- 所有动态文本使用 `textContent` 写入；页面响应带严格 CSP（`default-src 'none'`，仅允许内联样式/脚本与同源 `connect-src 'self'`）、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`。

### JSON 接口（`GET /api/lobby`）
`Content-Type: application/json; charset=utf-8`，`Cache-Control: no-store`。

```jsonc
{
  "ok": true,
  "schema": 1,
  "serverTime": "2026-12-20T05:02:27.093Z",
  "serverTimeMs": 1797742947093,
  "client": { "ip": "198.51.100.23" },          // 仅调用者自己的 IP
  "stats": { "rooms": 1, "players": 1, "relayPackets": 0, "udpPort": 8788 },
  "games": [
    {
      "id": "mm3-staticrecomp", "title": "重装机兵3 重编译版",
      "subtitle": "Metal Max 3 · Static Recomp",
      "versions": ["mm3-ntrmodern-1.0"], "platforms": ["PC (Windows)", "Android"],
      "maxPlayers": 8, "description": "…", "rooms": 1, "players": 1
    }
  ],
  "rooms": [
    {
      "code": "MLXVPN", "name": "SmokeTest", "version": "mm3-ntrmodern-1.0",
      "gameId": "mm3-staticrecomp", "gameTitle": "重装机兵3 重编译版", "gameKnown": true,
      "players": 1, "maxPlayers": 8, "status": "open", "isPublic": true,
      "createdAt": 1797742946842, "lastActive": 1797742946842, "ageSeconds": 0
    }
  ]
}
```

- `status`：`open`（可加入）或 `full`（8 人已满）。
- `players` 含房主本人（房主 1 人时显示 `1 / 8`）。
- `gameId` / `gameTitle` / `gameKnown`：按客户端上报的 `v`（协议版本）在 `src/game-catalog.js` 中查找；未登记的版本归入 `unknown`（`未知游戏` / `其他游戏`）。
- 列表由 `room-store` 的活跃房间实时生成（读取前先清理过期房间/过期成员），因此与客户端 `/rooms`、`/heartbeat` 看到的状态一致。
- `client.ip` 在 `TRUST_PROXY` 关闭时是 TCP 对端地址；开启且对端为内网/回环时取转发头中的真实客户端 IP。
- 房间列表不含 IP、端口、token 等敏感字段（有自动化测试断言）。

### 反向代理与真实 IP（重要）
把 `https://mm3.ffzsws.top:2053/` 反代到本服务时（Lucky / Nginx / Cloudflare 等），Node 看到的 TCP 对端通常是代理的内网地址。若不处理，所有玩家会共用同一个限流桶（每 IP 120 次/分钟），而客户端每 1–3 秒就发一次心跳，人多时可能被 429 误伤。

1. 在 systemd unit 或启动环境里设置 `TRUST_PROXY=1`；
2. 建议同时把 `HTTP_RATE_LIMIT_PER_MIN` 提高到 `240` 或更高（留出余量）；
3. 仅当反向代理**会覆盖/清洗**客户端发来的 `CF-Connecting-IP` / `X-Forwarded-For` / `X-Real-IP` 头时才可开启 `TRUST_PROXY`，否则客户端可伪造 IP 绕过限流。
4. 识别顺序：`CF-Connecting-IP` → `X-Forwarded-For` 的第一个合法 IP → `X-Real-IP`；没有合法值或未开启 `TRUST_PROXY` 时回退到 socket 地址。

```ini
# /etc/systemd/system/ds-wan-net.service（关键片段）
[Service]
WorkingDirectory=/vol1/MM
Environment=HTTP_PORT=8787
Environment=UDP_PORT=8788
Environment=HOST=::
Environment=TRUST_PROXY=1
Environment=HTTP_RATE_LIMIT_PER_MIN=240
ExecStart=/usr/bin/node /vol1/MM/src/index.js
Restart=always
RestartSec=3
```

> 修改 unit 后必须 `sudo systemctl daemon-reload && sudo systemctl restart ds-wan-net`，并用 `systemctl show ds-wan-net -p MainPID` / `ss -ltnp` 确认新进程已替换旧进程、工作目录为 `WorkingDirectory` 指向的代码。

## 健康检查
浏览器或 curl 访问 `http://<服务器IP或域名>:8787/health`（公网入口：`https://mm3.ffzsws.top:2053/health`），返回 `ok rooms=… peers=… relay_packets=… udp_port=…` 即表示正常。

## 游戏内配置
打开游戏菜单 → **联机** → 修改 **服务器地址**（如 `https://mm3.ffzsws.top:2053`）与 **UDP 端口**（如 `8788`），配置会自动保存到 `mm3.ini`（PC）/ `android.ini`（Android）。默认服务器地址已内置为 `https://mm3.ffzsws.top:2053`。

## 测试
```bash
npm test
# 等价于：node --test test/server.test.js test/lobby.test.js
```
- `test/server.test.js`：原有信令 / UDP / 房间生命周期测试（25 项中的 18 项）。
- `test/lobby.test.js`：网页大厅页面、`/api/lobby` 字段与隐私、排序、满员、过期清理、`TRUST_PROXY` 真实 IP 限流等。

## 目录结构
```
src/index.js           入口：读取环境变量、启动 HTTP + UDP、优雅退出
src/http-signaling.js  HTTP 信令路由 + 网页大厅页面/接口 + 客户端 IP 识别
src/lobby.js           大厅快照构建（房间列表、游戏聚合、排序）
src/game-catalog.js    游戏/版本目录
src/room-store.js      房间与成员状态
src/rate-limit.js      滑动窗口限流
src/udp-relay.js       UDP ECHO 反射 + RELAY 中继
public/index.html      网页大厅（单文件自包含）
test/                  node:test 测试
```
