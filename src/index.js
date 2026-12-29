/**
 * index.js -- ds-wan-net Phase 1 一体化服务端入口。
 *
 * 组合 HTTP 房间信令（默认 :8787）与 UDP 反射/中继（默认 :8788）。
 *
 * 用法：
 *   node src/index.js
 *   HTTP_PORT=8787 UDP_PORT=8788 HOST=0.0.0.0 ROOM_TTL_MS=30000 MAX_ROOMS=2000 node src/index.js
 *   HTTP_RATE_LIMIT_PER_MIN=120 UDP_RATE_LIMIT_PER_SEC=300 node src/index.js   # 0 = 不限流
 *   TRUST_PROXY=1 node src/index.js   # 位于反向代理之后时，用 X-Forwarded-For / CF-Connecting-IP 识别客户端 IP
 *
 * 仅使用 Node.js 内置模块。
 */

import { createServer as createHttpServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { createSignalingHandler } from './http-signaling.js';
import {
  DEFAULT_HTTP_RATE_LIMIT_PER_MIN,
  DEFAULT_UDP_RATE_LIMIT_PER_SEC,
  HTTP_RATE_WINDOW_MS,
  createRateLimiter,
} from './rate-limit.js';
import {
  DEFAULT_MAX_ROOMS,
  DEFAULT_ROOM_TTL_MS,
  RoomStore,
} from './room-store.js';
import { UdpRelay } from './udp-relay.js';

/**
 * @typedef {Object} ServerOptions
 * @property {number} [httpPort]  0 表示由系统分配（测试用）
 * @property {number} [udpPort]   0 表示由系统分配（测试用）
 * @property {string} [host]
 * @property {number} [roomTtlMs]
 * @property {number} [maxRooms]
 * @property {number} [cleanupIntervalMs]
 * @property {number} [httpRateLimitPerMin] 每 IP 每分钟 HTTP 请求上限（<= 0 不限流，默认 120）
 * @property {number} [udpRateLimitPerSec]  每 IP 每秒 UDP 包上限（<= 0 不限流，默认 300）
 * @property {boolean} [trustProxy] 是否信任反向代理转发的客户端 IP 头（仅在 socket 对端为回环/内网地址时生效）
 */

/**
 * 创建一体化服务端（尚未监听）。
 *
 * @param {ServerOptions} [options]
 * @returns {{
 *   start: () => Promise<{ httpPort: number, udpPort: number }>,
 *   stop: () => Promise<void>,
 *   store: RoomStore,
 *   relay: UdpRelay,
 *   httpServer: import('node:http').Server,
 *   httpRateLimiter: import('./rate-limit.js').RateLimiter,
 *   getPorts: () => { httpPort: number, udpPort: number },
 * }}
 */
export function createServer(options = {}) {
  const host = options.host ?? '0.0.0.0';
  const httpPort = normalizePort(options.httpPort, 0);
  const udpPort = normalizePort(options.udpPort, 0);

  const httpRateLimitPerMin = normalizeRateLimit(
    options.httpRateLimitPerMin,
    DEFAULT_HTTP_RATE_LIMIT_PER_MIN,
  );
  const udpRateLimitPerSec = normalizeRateLimit(
    options.udpRateLimitPerSec,
    DEFAULT_UDP_RATE_LIMIT_PER_SEC,
  );

  const store = new RoomStore({
    roomTtlMs: normalizePositiveInt(options.roomTtlMs, DEFAULT_ROOM_TTL_MS),
    maxRooms: normalizePositiveInt(options.maxRooms, DEFAULT_MAX_ROOMS),
    cleanupIntervalMs: options.cleanupIntervalMs,
  });

  const relay = new UdpRelay({
    store,
    host,
    port: udpPort,
    udpRateLimitPerSec,
  });

  const httpRateLimiter = createRateLimiter({
    limit: httpRateLimitPerMin,
    windowMs: HTTP_RATE_WINDOW_MS,
  });

  const httpServer = createHttpServer(createSignalingHandler({
    store,
    rateLimiter: httpRateLimiter,
    getStats: () => ({ relayPackets: relay.relayPackets, udpPort: relay.port }),
    trustProxy: options.trustProxy === true,
  }));

  const ports = { httpPort: 0, udpPort: 0 };
  let started = false;
  let stopped = false;

  /**
   * 依次绑定 UDP 与 HTTP，返回实际端口。
   * @returns {Promise<{ httpPort: number, udpPort: number }>}
   */
  async function start() {
    if (started) return { ...ports };
    if (stopped) throw new Error('server has been stopped');

    ports.udpPort = await relay.start();

    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          httpServer.removeListener('error', onError);
          reject(error);
        };
        httpServer.once('error', onError);
        httpServer.listen(httpPort, host, () => {
          httpServer.removeListener('error', onError);
          resolve();
        });
      });
    } catch (error) {
      // HTTP 监听失败（端口占用等）时必须回收已绑定的 UDP socket，避免句柄泄漏。
      await relay.stop().catch(() => {});
      ports.udpPort = 0;
      throw error;
    }

    const address = httpServer.address();
    ports.httpPort = address && typeof address === 'object' ? address.port : httpPort;
    store.startCleanup();
    started = true;

    return { ...ports };
  }

  /**
   * 关闭 HTTP 与 UDP，并停止定时清理。
   * @returns {Promise<void>}
   */
  async function stop() {
    if (stopped) return;
    stopped = true;

    store.stopCleanup();

    const httpClosed = started && httpServer.listening
      ? new Promise((resolve) => {
        httpServer.close(() => resolve());
      })
      : Promise.resolve();

    // 强制断开 keep-alive 连接，避免 close() 挂起。
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }

    await Promise.all([httpClosed, relay.stop()]);

    started = false;
    ports.httpPort = 0;
    ports.udpPort = 0;
  }

  /**
   * 当前实际端口（未启动时为 0）。
   * @returns {{ httpPort: number, udpPort: number }}
   */
  function getPorts() {
    return { ...ports };
  }

  return { start, stop, store, relay, httpServer, httpRateLimiter, getPorts };
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePort(value, fallback) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return fallback;
  return port;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInt(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

/**
 * 限流参数规范化：缺省取默认值；显式 0 或负数表示不限流（0）。
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeRateLimit(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * @param {string|undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function readEnvInt(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/**
 * 读取限流环境变量：允许 0 / 负数表示"不限流"。
 * @param {string|undefined} value
 * @param {number} fallback
 * @returns {number}
 */
function readEnvRateLimit(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 0) return 0;
  return parsed;
}

/**
 * 从环境变量读取启动参数。
 * @param {NodeJS.ProcessEnv} [env]
 */
export function readEnvOptions(env = process.env) {
  return {
    httpPort: readEnvInt(env.HTTP_PORT, 8787),
    udpPort: readEnvInt(env.UDP_PORT, 8788),
    host: env.HOST && env.HOST.length > 0 ? env.HOST : '0.0.0.0',
    roomTtlMs: readEnvInt(env.ROOM_TTL_MS, DEFAULT_ROOM_TTL_MS),
    maxRooms: readEnvInt(env.MAX_ROOMS, DEFAULT_MAX_ROOMS),
    httpRateLimitPerMin: readEnvRateLimit(
      env.HTTP_RATE_LIMIT_PER_MIN,
      DEFAULT_HTTP_RATE_LIMIT_PER_MIN,
    ),
    udpRateLimitPerSec: readEnvRateLimit(
      env.UDP_RATE_LIMIT_PER_SEC,
      DEFAULT_UDP_RATE_LIMIT_PER_SEC,
    ),
    trustProxy: readEnvBool(env.TRUST_PROXY),
  };
}

/**
 * 读取布尔型环境变量："1" / "true" / "yes" / "on"（不区分大小写）为 true。
 * @param {string|undefined} value
 * @returns {boolean}
 */
function readEnvBool(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim().toLowerCase();
  return text === '1' || text === 'true' || text === 'yes' || text === 'on';
}

/**
 * 直接运行入口：启动、打印端口、处理 SIGINT/SIGTERM。
 * @returns {Promise<{ stop: () => Promise<void> }>}
 */
export async function main(env = process.env) {
  const options = readEnvOptions(env);
  const server = createServer(options);
  const ports = await server.start();

  console.log(`[ds-wan-net] HTTP signaling on :${ports.httpPort}`);
  console.log(`[ds-wan-net] UDP echo/relay on :${ports.udpPort}`);
  console.log(`[ds-wan-net] lobby page: GET /  api: GET /api/lobby  trust_proxy=${options.trustProxy === true}`);
  console.log(`[ds-wan-net] room_ttl_ms=${options.roomTtlMs} max_rooms=${options.maxRooms}`);
  console.log(
    `[ds-wan-net] rate_limit http=${options.httpRateLimitPerMin}/min ip ` +
    `udp=${options.udpRateLimitPerSec}/s ip (0 = unlimited)`,
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[ds-wan-net] received ${signal}, shutting down...`);
    try {
      await server.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });

  return {
    stop: () => server.stop(),
  };
}

/**
 * ESM 下判断是否为本模块被直接执行。
 * @returns {boolean}
 */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('[ds-wan-net] failed to start:', error);
    process.exit(1);
  });
}
