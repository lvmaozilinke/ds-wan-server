/**
 * http-signaling.js -- ds-wan-net Phase 1 HTTP 房间信令。
 *
 * 协议来源：docs/PROTOCOL.md §2
 *   GET  /health
 *   POST /create    ?ip&port&lip&lport&v[&public=1][&name=...]
 *   POST /join      ?code&ip&port&lip&lport&v
 *   POST /heartbeat ?code&token
 *   POST /leave     ?code&token
 *   GET  /rooms     ?v=<ver>             （Phase 4 公开大厅）
 *   GET  /                               （网页大厅前端页面，text/html）
 *   GET  /api/lobby                      （网页大厅 JSON 数据）
 *
 * 所有响应均为 text/plain; charset=utf-8 的纯文本行格式，行尾 \n。
 * 例外：`/` 返回 HTML 页面，`/api/lobby` 返回 JSON（均 no-store）。
 * 仅使用 Node.js 内置模块。
 */

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { MM3_BATTLE_MODES, resolveMode } from './game-catalog.js';
import { buildLobbySnapshot } from './lobby.js';
import {
  HOST_PEER_ID,
  MAX_GUESTS_PER_ROOM,
  MAX_PEERS_PER_ROOM,
  ROOM_CODE_LENGTH,
  versionMatches,
} from './room-store.js';

const TEXT_PLAIN = 'text/plain; charset=utf-8';
const TEXT_HTML = 'text/html; charset=utf-8';
const APPLICATION_JSON = 'application/json; charset=utf-8';
const IPV4_PART = /^[0-9]{1,3}$/;
const PORT_TEXT = /^[0-9]{1,5}$/;
const ROOM_CODE_SHAPE = /^[A-Z0-9]{6}$/;

/** 网页大厅前端页面（server/public/index.html），首次请求时读取并缓存。 */
const LOBBY_HTML_URL = new URL('../public/index.html', import.meta.url);
/** 页面安全头：只允许同源 fetch 与内联样式/脚本（页面为单文件自包含，无外部资源）。 */
const LOBBY_HTML_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** @type {string|null} */
let lobbyHtmlCache = null;

/**
 * 读取网页大厅 HTML（带缓存；文件缺失时返回 null）。
 * @returns {string|null}
 */
function loadLobbyHtml() {
  if (lobbyHtmlCache !== null) return lobbyHtmlCache;
  try {
    lobbyHtmlCache = readFileSync(LOBBY_HTML_URL, 'utf8');
  } catch {
    lobbyHtmlCache = '';
  }
  return lobbyHtmlCache.length > 0 ? lobbyHtmlCache : null;
}

/**
 * 严格校验 IPv4：4 段，每段 0..255。
 * @param {unknown} value
 * @returns {number[]|null} 4 字节数组，非法返回 null
 */
export function parseIpv4(value) {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > 15) return null;

  const parts = value.split('.');
  if (parts.length !== 4) return null;

  const bytes = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i];
    if (!IPV4_PART.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    bytes[i] = byte;
  }
  return bytes;
}

/**
 * 解析端口，范围 [min, 65535]。
 * @param {unknown} value
 * @param {number} min
 * @returns {number|null}
 */
export function parsePort(value, min = 1) {
  if (typeof value !== 'string' || !PORT_TEXT.test(value)) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < min || port > 65535) return null;
  return port;
}

/**
 * 从 query 中解析一个 peer 的地址：
 *   ip/port 必填；lip/lport 可选，'-' 与 0 表示无内网地址。
 * @param {URLSearchParams} params
 * @returns {{ ip: string, port: number, lip: string|null, lport: number }|null}
 */
export function readPeerAddress(params) {
  const ip = params.get('ip');
  const portText = params.get('port');
  if (ip === null || portText === null) return null;

  if (parseIpv4(ip) === null && isIP(ip) !== 6) return null;
  const port = parsePort(portText, 1);
  if (port === null) return null;

  const lipRaw = params.get('lip');
  const lportRaw = params.get('lport');

  let lip = null;
  let lport = 0;

  if (lipRaw !== null && lipRaw !== '' && lipRaw !== '-') {
    if (parseIpv4(lipRaw) === null) return null;
    lip = lipRaw;
    if (lportRaw !== null && lportRaw !== '') {
      const parsed = parsePort(lportRaw, 0);
      if (parsed === null) return null;
      lport = parsed;
    }
  } else if (lportRaw !== null && lportRaw !== '') {
    // 允许省略 lip 但给出 lport 的写法；无内网 IP 时端口仍保持 0。
    const parsed = parsePort(lportRaw, 0);
    if (parsed === null) return null;
    lport = 0;
  }

  return { ip, port, lip, lport };
}

/**
 * 规范化房间码（大小写宽容，但只接受 6 位字母数字）。
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  if (code.length !== ROOM_CODE_LENGTH) return null;
  if (!ROOM_CODE_SHAPE.test(code)) return null;
  return code;
}

/**
 * 一行地址描述：`<pub_ip> <pub_port> <loc_ip_or_-> <loc_port_or_0>`
 * @param {{ ip: string, port: number, lip: string|null, lport: number }} peer
 * @returns {string}
 */
export function formatPeerAddress(peer) {
  const lip = peer.lip && peer.lip.length > 0 ? peer.lip : '-';
  const lport = Number.isInteger(peer.lport) ? peer.lport : 0;
  return `${peer.ip} ${peer.port} ${lip} ${lport}`;
}

/**
 * 发送纯文本响应（自动补齐行尾换行）。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} text
 */
function sendText(res, status, text) {
  if (res.headersSent || res.writableEnded) return;
  const body = text.endsWith('\n') ? text : `${text}\n`;
  res.writeHead(status, {
    'Content-Type': TEXT_PLAIN,
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 发送网页大厅 HTML。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} html
 * @param {boolean} [headOnly]
 */
function sendHtml(res, status, html, headOnly = false) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    'Content-Type': TEXT_HTML,
    'Content-Length': body.length,
    'Cache-Control': 'no-store, max-age=0',
    'Content-Security-Policy': LOBBY_HTML_CSP,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(headOnly ? undefined : body);
}

/**
 * 发送 JSON 响应（网页大厅 API）。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {boolean} [headOnly]
 */
function sendJson(res, status, payload, headOnly = false) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': APPLICATION_JSON,
    'Content-Length': body.length,
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(headOnly ? undefined : body);
}

/** @param {string[]} lines */
function joinLines(lines) {
  return lines.join('\n');
}

/**
 * 归一化 IP 文本："::ffff:127.0.0.1" -> "127.0.0.1"，其余转小写返回。
 * @param {string} raw
 * @returns {string}
 */
function normalizeIpText(raw) {
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith('::ffff:') && lower.length > 7) return lower.slice(7);
  return lower;
}

/**
 * 是否为本机回环或内网地址（用于判断 socket 对端是否可能是可信反代）。
 * @param {string} ip
 * @returns {boolean}
 */
function isLoopbackOrPrivate(ip) {
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true; // IPv6 ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // IPv6 link-local fe80::/10
  return false;
}

/**
 * 从反向代理请求头里取客户端 IP：优先 CF-Connecting-IP（Cloudflare 写入，
 * 会覆盖客户端自带的同名头），其次 X-Forwarded-For 的第一个合法地址。
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {string|null}
 */
function forwardedClientIp(headers) {
  const candidates = [headers['cf-connecting-ip'], headers['x-forwarded-for'], headers['x-real-ip']];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const first = raw.split(',')[0].trim();
    if (first.length === 0 || first.length > 64) continue;
    const ip = normalizeIpText(first);
    if (isIP(ip) !== 0) return ip;
  }
  return null;
}

/**
 * 归一化客户端 IP，作为限流计数键：
 *   "::ffff:127.0.0.1" -> "127.0.0.1"；其余原样返回。
 *
 * 线上部署时 Node 位于反向代理之后（Lucky :2053 -> 本机 :8787），
 * socket 对端永远是代理的局域网地址，所有玩家会共享同一个限流桶。
 * 打开 trustProxy 后，若 socket 对端是回环/内网地址，则改用
 * CF-Connecting-IP / X-Forwarded-For 里的真实客户端 IP 作为计数键。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {boolean} [trustProxy]
 * @returns {string}
 */
function clientIp(req, trustProxy = false) {
  const raw = req.socket && typeof req.socket.remoteAddress === 'string'
    ? req.socket.remoteAddress
    : '';
  if (raw.length === 0) return 'unknown';
  const ip = normalizeIpText(raw);
  if (trustProxy && isLoopbackOrPrivate(ip)) {
    const forwarded = forwardedClientIp(req.headers ?? {});
    if (forwarded !== null) return forwarded;
  }
  return ip;
}

/**
 * 创建 http.createServer 的请求处理函数。
 *
 * @param {{
 *   store: import('./room-store.js').RoomStore,
 *   getStats?: () => ({ relayPackets?: number, udpPort?: number }),
 *   rateLimiter?: { allow: (ip: string, now?: number) => boolean } | null,
 *   trustProxy?: boolean,
 * }} options
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createSignalingHandler(options) {
  const { store } = options ?? {};
  if (!store) throw new TypeError('createSignalingHandler: store is required');

  const getStats = typeof options.getStats === 'function'
    ? options.getStats
    : () => ({ relayPackets: 0, udpPort: 0 });

  const rateLimiter = options.rateLimiter
    && typeof options.rateLimiter.allow === 'function'
    ? options.rateLimiter
    : null;

  const trustProxy = options.trustProxy === true;

  return function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendText(res, 400, 'error request');
      return;
    }

    // 请求体不使用（参数全在 query 中），仍需排空以免连接挂起。
    req.resume();

    const ip = clientIp(req, trustProxy);

    // 限流放在路由之前：任意路径超限都返回 429 error rate_limit（每 IP 固定窗口计数）。
    if (rateLimiter && !rateLimiter.allow(ip)) {
      sendText(res, 429, 'error rate_limit');
      return;
    }

    try {
      store.cleanup();

      switch (url.pathname) {
        case '/health':
          handleHealth(req, res, store, getStats);
          return;
        case '/create':
          handleCreate(req, res, store, url.searchParams, getStats);
          return;
        case '/join':
          handleJoin(req, res, store, url.searchParams, getStats);
          return;
        case '/heartbeat':
          handleHeartbeat(req, res, store, url.searchParams);
          return;
        case '/leave':
          handleLeave(req, res, store, url.searchParams);
          return;
        case '/rooms':
          handleRooms(req, res, store, url.searchParams);
          return;
        case '/':
        case '/index.html':
          handleLobbyPage(req, res);
          return;
        case '/api/lobby':
          handleLobbyApi(req, res, store, getStats, ip);
          return;
        case '/api/modes':
          handleModesApi(req, res);
          return;
        case '/api/room/meta':
          handleRoomMeta(req, res, store, url.searchParams, ip);
          return;
        case '/api/room/signal':
          handleRoomSignal(req, res, store, url.searchParams);
          return;
        default:
          sendText(res, 404, 'error notfound');
      }
    } catch {
      sendText(res, 500, 'error internal');
    }
  };
}

/**
 * GET /health
 * `ok rooms=<N> peers=<M> relay_packets=<K> udp_port=<P>`
 */
function handleHealth(req, res, store, getStats) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'error method');
    return;
  }

  const stats = getStats() ?? {};
  const relayPackets = Number.isFinite(stats.relayPackets) ? stats.relayPackets : 0;
  const udpPort = Number.isFinite(stats.udpPort) ? stats.udpPort : 0;

  sendText(
    res,
    200,
    `ok rooms=${store.roomCount} peers=${store.peerCount} relay_packets=${relayPackets} udp_port=${udpPort}`,
  );
}

/**
 * GET / （网页大厅前端页面，单文件自包含 HTML）
 * 405: error method  500: error internal（public/index.html 缺失）
 */
function handleLobbyPage(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'error method');
    return;
  }
  const html = loadLobbyHtml();
  if (html === null) {
    sendText(res, 500, 'error internal');
    return;
  }
  sendHtml(res, 200, html, req.method === 'HEAD');
}

/**
 * GET /api/lobby （网页大厅 JSON 数据）
 * 返回当前全部活跃房间（含 isPublic=false 的私有房间）、游戏目录与统计；
 * 不包含任何 peer 的 IP/端口/token。
 * 405: error method
 */
function handleLobbyApi(req, res, store, getStats, ip) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'error method');
    return;
  }
  const snapshot = buildLobbySnapshot(store, { getStats, clientIp: ip });
  sendJson(res, 200, snapshot, req.method === 'HEAD');
}

/**
 * GET /api/modes （联机对战模式列表）
 */
function handleModesApi(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'error method');
    return;
  }
  sendJson(res, 200, { ok: true, modes: MM3_BATTLE_MODES }, req.method === 'HEAD');
}

/**
 * POST /api/room/meta?code=...&name=...&mode=...&host=...&public=1|0[&token=...]
 * 房主更新房间元数据（供 mm3.exe 在 dswan.dll 建房后补充模式、房主昵称和公开状态）。
 */
function handleRoomMeta(req, res, store, params, ip) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method' });
    return;
  }

  const code = normalizeCode(params.get('code'));
  const room = code === null ? null : store.getRoom(code);
  if (!room) {
    sendJson(res, 404, { ok: false, error: 'room' });
    return;
  }

  const host = store.getPeer(room, HOST_PEER_ID);
  if (!host) {
    sendJson(res, 404, { ok: false, error: 'room' });
    return;
  }

  const token = params.get('token');
  if (token !== null && token.length > 0) {
    const peer = store.findPeerByToken(room, token);
    if (!peer || peer.peerId !== HOST_PEER_ID) {
      sendJson(res, 403, { ok: false, error: 'auth' });
      return;
    }
  } else {
    const samePublic = ip === host.ip;
    const sameLocal = Boolean(host.lip && ip === host.lip);
    const loopbackAllowed = ip === '127.0.0.1' || ip === '::1';
    const bothPrivate = isLoopbackOrPrivate(ip) && isLoopbackOrPrivate(host.ip);
    if (!samePublic && !sameLocal && !loopbackAllowed && !bothPrivate) {
      sendJson(res, 403, { ok: false, error: 'auth' });
      return;
    }
  }

  const meta = {};
  if (params.has('name')) meta.name = params.get('name');
  if (params.has('mode')) meta.mode = params.get('mode');
  if (params.has('host')) meta.hostName = params.get('host');
  if (params.has('ruleSummary')) meta.ruleSummary = params.get('ruleSummary');
  if (params.has('rules')) meta.rules = params.get('rules');
  if (params.has('public')) {
    const pub = params.get('public');
    if (pub === '1' || pub === 'true') meta.isPublic = true;
    else if (pub === '0' || pub === 'false') meta.isPublic = false;
  }

  store.updateRoomMeta(room.code, meta);
  const modeInfo = resolveMode(room.mode);
  sendJson(res, 200, {
    ok: true,
    room: {
      code: room.code,
      name: room.name,
      mode: modeInfo.id,
      modeLabel: modeInfo.label,
      modeShortLabel: modeInfo.shortLabel,
      modeRule: room.ruleSummary || modeInfo.rule,
      ruleSummary: room.ruleSummary || '',
      rules: room.rules || '',
      hostName: room.hostName || '',
      isPublic: room.isPublic === true,
    },
  });
}

/**
 * POST /api/room/signal?code=...&action=...&sender=...[&text=...&rules=...&ruleSummary=...]
 * 房间大厅轻量实时信令（join / ready / unready / leave / host_ds_state / chat）。
 */
function handleRoomSignal(req, res, store, params) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method' });
    return;
  }

  const code = normalizeCode(params.get('code'));
  const room = code === null ? null : store.getRoom(code);
  if (!room) {
    sendJson(res, 404, { ok: false, error: 'room' });
    return;
  }

  const result = store.postRoomSignal(room.code, {
    action: params.get('action') ?? '',
    sender: params.get('sender') ?? '',
    text: params.get('text') ?? '',
    rules: params.get('rules') ?? '',
    ruleSummary: params.get('ruleSummary') ?? '',
  });
  if (!result) {
    sendJson(res, 400, { ok: false, error: 'action' });
    return;
  }

  sendJson(res, 200, { ok: true, seq: result.event.seq, event: result.event });
}

/**
 * POST /create?ip&port&lip&lport&v[&public=1][&name=...]
 * 200: code/token/peer_id 0/relay_port
 * 400: error addr  503: error full  429: error rate_limit
 *
 * public=1 表示出现在 GET /rooms 公开大厅；name 为大厅展示名（过滤控制字符，最长 32）。
 * 两者均可省略，此时房间为私有、名称为 "Room"，响应与 Phase 1 完全一致。
 */
function handleCreate(req, res, store, params, getStats) {
  if (req.method !== 'POST') {
    sendText(res, 405, 'error method');
    return;
  }

  const address = readPeerAddress(params);
  if (!address) {
    sendText(res, 400, 'error addr');
    return;
  }

  const created = store.createRoom({
    ...address,
    version: params.get('v'),
    isPublic: params.get('public') === '1',
    name: params.get('name'),
    mode: params.get('mode'),
    hostName: params.get('host'),
  });
  if (!created) {
    sendText(res, 503, 'error full');
    return;
  }

  const stats = getStats() ?? {};
  const udpPort = Number.isFinite(stats.udpPort) ? stats.udpPort : 0;

  sendText(res, 200, joinLines([
    `code ${created.room.code}`,
    `token ${created.peer.token}`,
    `peer_id ${HOST_PEER_ID}`,
    `relay_port ${udpPort}`,
  ]));
}

/**
 * POST /join?code&ip&port&lip&lport&v
 * 200: token/peer_id/relay_port/host ...
 * 404: error room  409: error version | error full  400: error addr
 */
function handleJoin(req, res, store, params, getStats) {
  if (req.method !== 'POST') {
    sendText(res, 405, 'error method');
    return;
  }

  const code = normalizeCode(params.get('code'));
  const room = code === null ? null : store.getRoom(code);
  if (!room) {
    sendText(res, 404, 'error room');
    return;
  }

  const address = readPeerAddress(params);
  if (!address) {
    sendText(res, 400, 'error addr');
    return;
  }

  if (!versionMatches(room.version, params.get('v'))) {
    sendText(res, 409, 'error version');
    return;
  }

  const guest = store.addGuest(room, address);
  if (!guest) {
    sendText(res, 409, 'error full');
    return;
  }

  const host = store.getPeer(room, HOST_PEER_ID);
  const stats = getStats() ?? {};
  const udpPort = Number.isFinite(stats.udpPort) ? stats.udpPort : 0;

  sendText(res, 200, joinLines([
    `token ${guest.token}`,
    `peer_id ${guest.peerId}`,
    `relay_port ${udpPort}`,
    `host ${host ? formatPeerAddress(host) : '- 0 - 0'}`,
  ]));
}

/**
 * POST /heartbeat?code&token
 * Host：`peer ...` 若干行或 `none`；Guest：`host ...`
 * 404: error room  403: error auth
 */
function handleHeartbeat(req, res, store, params) {
  if (req.method !== 'POST') {
    sendText(res, 405, 'error method');
    return;
  }

  const code = normalizeCode(params.get('code'));
  const room = code === null ? null : store.getRoom(code);
  if (!room) {
    sendText(res, 404, 'error room');
    return;
  }

  const peer = store.findPeerByToken(room, params.get('token') ?? '');
  if (!peer) {
    sendText(res, 403, 'error auth');
    return;
  }

  store.touch(room, peer);

  if (peer.peerId === HOST_PEER_ID) {
    const lines = [];
    for (let peerId = 1; peerId <= MAX_GUESTS_PER_ROOM; peerId += 1) {
      const guest = room.peers.get(peerId);
      if (!guest) continue;
      lines.push(`peer ${guest.peerId} ${formatPeerAddress(guest)}`);
    }
    sendText(res, 200, lines.length > 0 ? joinLines(lines) : 'none');
    return;
  }

  const host = store.getPeer(room, HOST_PEER_ID);
  if (!host) {
    sendText(res, 404, 'error room');
    return;
  }

  sendText(res, 200, `host ${formatPeerAddress(host)}`);
}

/**
 * POST /leave?code&token
 * Host 关房 / Guest 退出，均返回 `ok`
 * 404: error room  403: error auth
 */
function handleLeave(req, res, store, params) {
  if (req.method !== 'POST') {
    sendText(res, 405, 'error method');
    return;
  }

  const code = normalizeCode(params.get('code'));
  const room = code === null ? null : store.getRoom(code);
  if (!room) {
    sendText(res, 404, 'error room');
    return;
  }

  const peer = store.findPeerByToken(room, params.get('token') ?? '');
  if (!peer) {
    sendText(res, 403, 'error auth');
    return;
  }

  if (peer.peerId === HOST_PEER_ID) {
    // Host 关房：整间房与全部中继绑定一并清除。
    store.deleteRoom(room.code);
  } else {
    room.peers.delete(peer.peerId);
  }

  sendText(res, 200, 'ok');
}

/**
 * GET /rooms?v=<ver>
 *
 * 公开大厅：只返回 public=1、未满（< 8 人）、Host 存活且版本匹配的房间。
 * 每行：`room <code> <peers>/<max> <name>`；无结果返回 `none`。
 * 405: error method  429: error rate_limit
 */
function handleRooms(req, res, store, params) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'error method');
    return;
  }

  const rooms = store.listPublicRooms(params.get('v'), params.get('mode'));
  if (rooms.length === 0) {
    sendText(res, 200, 'none');
    return;
  }

  const lines = rooms.map((room) => (
    `room ${room.code} ${room.peers.size}/${MAX_PEERS_PER_ROOM} ${room.name}`
  ));
  sendText(res, 200, joinLines(lines));
}
