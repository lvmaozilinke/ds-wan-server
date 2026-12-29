/**
 * lobby.js -- 网页大厅的数据快照（GET /api/lobby 的 JSON 数据来源）。
 *
 * 与 /rooms（游戏内公开大厅，纯文本行协议）不同，网页大厅面向浏览器：
 *   - 返回 JSON，包含服务器上当前全部活跃房间（含 isPublic=false 的私有房间）；
 *   - 附带游戏目录（游戏名、平台）与在线统计；
 *   - 不输出任何 peer 的 IP/端口/token 等敏感字段，只给房间码、房间名、
 *     游戏、人数、状态与时间。
 *
 * 仅使用 Node.js 内置模块。
 */

import { GAME_CATALOG, MM3_BATTLE_MODES, UNKNOWN_GAME, resolveGame, resolveMode } from './game-catalog.js';
import { HOST_PEER_ID, MAX_PEERS_PER_ROOM } from './room-store.js';

/** 快照结构版本号（字段增减时递增，便于前端/脚本判断）。 */
export const LOBBY_SCHEMA_VERSION = 1;

/**
 * @typedef {Object} LobbyRoom
 * @property {string} code         6 位房间码
 * @property {string} name         房间展示名（默认 "Room"）
 * @property {string|null} version 客户端上报的协议版本号
 * @property {string} gameId       游戏 id（未登记为 "unknown"）
 * @property {string} gameTitle    游戏中文名
 * @property {boolean} gameKnown   版本是否已在游戏目录中登记
 * @property {number} players      当前人数（含 Host）
 * @property {number} maxPlayers   人数上限
 * @property {'open'|'full'} status 是否还能加入
 * @property {boolean} isPublic    是否出现在游戏内公开大厅（/rooms）
 * @property {number} createdAt    创建时间（毫秒时间戳）
 * @property {number} lastActive   最近活跃时间（毫秒时间戳）
 * @property {number} ageSeconds   已存在秒数
 */

/**
 * 生成大厅快照。
 *
 * @param {import('./room-store.js').RoomStore} store
 * @param {{
 *   getStats?: () => ({ relayPackets?: number, udpPort?: number }),
 *   now?: number,
 *   clientIp?: string,
 * }} [options]
 * @returns {{
 *   ok: true,
 *   schema: number,
 *   serverTime: string,
 *   serverTimeMs: number,
 *   client: { ip: string } | null,
 *   stats: { rooms: number, players: number, relayPackets: number, udpPort: number },
 *   games: Array<{ id: string, title: string, subtitle: string, versions: string[], platforms: string[], maxPlayers: number, description: string, rooms: number, players: number }>,
 *   rooms: LobbyRoom[],
 * }}
 */
export function buildLobbySnapshot(store, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const getStats = typeof options.getStats === 'function' ? options.getStats : () => ({});

  // 先清理过期房间/成员，保证大厅看到的是当前真实状态。
  store.cleanup(now);

  /** @type {LobbyRoom[]} */
  const rooms = [];
  /** @type {Map<string, { rooms: number, players: number }>} */
  const perGame = new Map();

  for (const room of store.rooms.values()) {
    // 没有 Host 的房间视为无效（正常流程不会出现，防御性跳过）。
    if (!room.peers.has(HOST_PEER_ID)) continue;

    const { game, known } = resolveGame(room.version);
    const modeInfo = resolveMode(room.mode);
    const players = room.peers.size;
    const full = players >= MAX_PEERS_PER_ROOM;

    rooms.push({
      code: room.code,
      name: room.name,
      mode: modeInfo.id,
      modeLabel: modeInfo.label,
      modeShortLabel: modeInfo.shortLabel,
      modeRule: room.ruleSummary || modeInfo.rule,
      modeConstraints: modeInfo.constraints,
      ruleSummary: room.ruleSummary || '',
      rules: room.rules || '',
      hostName: room.hostName || '',
      hostReady: room.hostReady === true,
      hostSave: room.hostSave || '',
      guestName: room.guestName || '',
      guestReady: room.guestReady === true,
      guestSave: room.guestSave || '',
      dsState: room.dsState || 'lobby',
      events: Array.isArray(room.events) ? room.events.slice(-16) : [],
      version: room.version,
      gameId: game.id,
      gameTitle: game.title,
      gameKnown: known,
      players,
      maxPlayers: MAX_PEERS_PER_ROOM,
      status: full ? 'full' : 'open',
      isPublic: room.isPublic === true,
      createdAt: room.createdAt,
      lastActive: room.lastActive,
      ageSeconds: Math.max(0, Math.round((now - room.createdAt) / 1000)),
    });

    const bucket = perGame.get(game.id) ?? { rooms: 0, players: 0 };
    bucket.rooms += 1;
    bucket.players += players;
    perGame.set(game.id, bucket);
  }

  // 排序：可加入的在前；同状态内新房间在前；最后按房间码稳定排序。
  rooms.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return a.code < b.code ? -1 : (a.code > b.code ? 1 : 0);
  });

  /** @type {Array<{ id: string, title: string, subtitle: string, versions: string[], platforms: string[], maxPlayers: number, description: string, rooms: number, players: number }>} */
  const games = GAME_CATALOG.map((game) => {
    const bucket = perGame.get(game.id) ?? { rooms: 0, players: 0 };
    return {
      id: game.id,
      title: game.title,
      subtitle: game.subtitle,
      versions: [...game.versions],
      platforms: [...game.platforms],
      maxPlayers: game.maxPlayers,
      description: game.description,
      rooms: bucket.rooms,
      players: bucket.players,
    };
  });

  // 未登记版本聚合为"其他游戏"（仅当真的存在时才出现）。
  const unknown = perGame.get(UNKNOWN_GAME.id);
  if (unknown && unknown.rooms > 0) {
    games.push({
      id: UNKNOWN_GAME.id,
      title: '其他游戏',
      subtitle: '未登记的协议版本',
      versions: [],
      platforms: [],
      maxPlayers: MAX_PEERS_PER_ROOM,
      description: UNKNOWN_GAME.description,
      rooms: unknown.rooms,
      players: unknown.players,
    });
  }

  const stats = getStats() ?? {};
  const relayPackets = Number.isFinite(stats.relayPackets) ? stats.relayPackets : 0;
  const udpPort = Number.isFinite(stats.udpPort) ? stats.udpPort : 0;

  return {
    ok: true,
    schema: LOBBY_SCHEMA_VERSION,
    serverTime: new Date(now).toISOString(),
    serverTimeMs: now,
    client: typeof options.clientIp === 'string' && options.clientIp.length > 0
      ? { ip: options.clientIp }
      : null,
    stats: {
      rooms: rooms.length,
      players: store.peerCount,
      relayPackets,
      udpPort,
    },
    games,
    modes: MM3_BATTLE_MODES,
    rooms,
  };
}
