/**
 * room-store.js -- ds-wan-net Phase 1 房间状态存储。
 *
 * 规则来源：docs/PROTOCOL.md §2.1
 *   - 房间码：6 位，字符集 ABCDEFGHJKLMNPQRSTUVWXYZ23456789
 *   - Peer ID：Host 固定 0，Guest 1..7（每房最多 8 人）
 *   - 房间/成员 30 秒无心跳自动清理，最大房间数默认 2000
 *   - token：crypto.randomBytes(16).toString('hex')
 *
 * 仅使用 Node.js 内置模块。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { DEFAULT_MODE_ID, normalizeModeId } from './game-catalog.js';

/** 房间码字符集（去掉易混淆的 0/O/1/I）。 */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
export const MAX_PEERS_PER_ROOM = 8;
export const MAX_GUESTS_PER_ROOM = MAX_PEERS_PER_ROOM - 1;
export const HOST_PEER_ID = 0;
export const BROADCAST_PEER_ID = 0xff;
export const DEFAULT_ROOM_TTL_MS = 30_000;
export const DEFAULT_MAX_ROOMS = 2_000;
export const TOKEN_BYTES = 16;
/** RELAY_HELLO 中 token_prefix 为 token 前 8 字节 ASCII。 */
export const TOKEN_PREFIX_BYTES = 8;
/** 定时清理的默认最大间隔。 */
export const MAX_CLEANUP_INTERVAL_MS = 1_000;
/** 公开大厅房间名最大长度（字符数，按码点计）。 */
export const MAX_ROOM_NAME_LENGTH = 32;
/** 房主昵称最大长度（字符数，按码点计）。 */
export const MAX_HOST_NAME_LENGTH = 24;
/** 未指定房间名时的默认值。 */
export const DEFAULT_ROOM_NAME = 'Room';

/**
 * 生成 peer token：16 字节随机数的十六进制串（32 字符）。
 * @returns {string}
 */
export function createToken() {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/**
 * 定长常量时间字符串比较。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 校验 token 的前 8 字节（RELAY_HELLO 的轻量鉴权）。
 * @param {string} token 完整 token
 * @param {string} prefix 报文中携带的 8 字节 ASCII
 * @returns {boolean}
 */
export function tokenPrefixEquals(token, prefix) {
  if (typeof token !== 'string' || typeof prefix !== 'string') return false;
  if (prefix.length !== TOKEN_PREFIX_BYTES) return false;
  if (token.length < TOKEN_PREFIX_BYTES) return false;
  return tokenEquals(token.slice(0, TOKEN_PREFIX_BYTES), prefix);
}

/**
 * @typedef {Object} PeerAddress
 * @property {string} ip    公网 IPv4（点分十进制）
 * @property {number} port  公网 UDP 端口
 * @property {string|null} lip  内网 IPv4，null 表示无内网地址
 * @property {number} lport 内网 UDP 端口，0 表示无内网地址
 */

/**
 * @typedef {Object} Peer
 * @property {number} peerId 0 = Host，1..7 = Guest
 * @property {string} token
 * @property {string} ip
 * @property {number} port
 * @property {string|null} lip
 * @property {number} lport
 * @property {number} lastSeen   最后一次心跳（毫秒时间戳）
 * @property {number} createdAt
 * @property {{ address: string, port: number, lastSeen: number }|null} udp 中继绑定
 */

/**
 * @typedef {Object} Room
 * @property {string} code
 * @property {string|null} version 创建时的协议版本字段 v
 * @property {boolean} isPublic 是否出现在公开大厅（默认 false，与原行为一致）
 * @property {string} name 大厅展示名（已过滤控制字符，默认 "Room"）
 * @property {number} createdAt
 * @property {number} lastActive Host 最后一次心跳
 * @property {Map<number, Peer>} peers
 */

export class RoomStore {
  /**
   * @param {{ roomTtlMs?: number, maxRooms?: number, cleanupIntervalMs?: number }} [options]
   */
  constructor(options = {}) {
    const ttl = Number(options.roomTtlMs);
    this.roomTtlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_ROOM_TTL_MS;

    const maxRooms = Number(options.maxRooms);
    this.maxRooms = Number.isFinite(maxRooms) && maxRooms > 0
      ? Math.floor(maxRooms)
      : DEFAULT_MAX_ROOMS;

    const interval = Number(options.cleanupIntervalMs);
    this.cleanupIntervalMs = Number.isFinite(interval) && interval > 0
      ? Math.floor(interval)
      : Math.max(50, Math.min(MAX_CLEANUP_INTERVAL_MS, Math.floor(this.roomTtlMs / 2)));

    /** @type {Map<string, Room>} */
    this.rooms = new Map();

    /** 已转发的中继包计数，供 GET /health 使用。 */
    this.relayPackets = 0;

    /** @type {NodeJS.Timeout|null} */
    this._cleanupTimer = null;
  }

  /** 当前房间数。 */
  get roomCount() {
    return this.rooms.size;
  }

  /** 当前全部 peer 数（含 Host）。 */
  get peerCount() {
    let total = 0;
    for (const room of this.rooms.values()) total += room.peers.size;
    return total;
  }

  /**
   * 生成一个未被占用的 6 位房间码。
   * @returns {string|null} 连续碰撞时返回 null
   */
  createCode() {
    const alphabetLength = ROOM_CODE_ALPHABET.length;
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const bytes = randomBytes(ROOM_CODE_LENGTH);
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
        code += ROOM_CODE_ALPHABET[bytes[i] % alphabetLength];
      }
      if (!this.rooms.has(code)) return code;
    }
    return null;
  }

  /**
   * 新建房间（调用者成为 Host，peer_id = 0）。
   * 不传 isPublic / name 时与 Phase 1 行为完全一致（私有、名称为 "Room"）。
   *
   * @param {PeerAddress & { version?: string|null, isPublic?: boolean, name?: string|null }} address
   * @returns {{ room: Room, peer: Peer }|null} 房间数达到 maxRooms 时返回 null
   */
  createRoom(address) {
    if (this.rooms.size >= this.maxRooms) return null;

    const code = this.createCode();
    if (code === null) return null;

    const now = Date.now();
    /** @type {Room} */
    const room = {
      code,
      version: normalizeVersion(address.version),
      isPublic: address.isPublic === true,
      name: normalizeRoomName(address.name),
      mode: normalizeModeId(address.mode),
      hostName: normalizeHostName(address.hostName),
      ruleSummary: '',
      rules: '',
      hostReady: false,
      hostSave: '',
      guestName: '',
      guestReady: false,
      guestSave: '',
      dsState: 'lobby',
      nextEventSeq: 0,
      events: [],
      createdAt: now,
      lastActive: now,
      peers: new Map(),
    };

    const host = this._createPeer(HOST_PEER_ID, address, now);
    room.peers.set(HOST_PEER_ID, host);
    this.rooms.set(code, room);

    return { room, peer: host };
  }

  /**
   * 加入房间，返回分配到的 Guest peer（1..7）。
   * @param {Room} room
   * @param {PeerAddress} address
   * @returns {Peer|null} 房间已满时返回 null
   */
  addGuest(room, address) {
    if (!room || room.peers.size >= MAX_PEERS_PER_ROOM) return null;

    let peerId = 1;
    while (peerId <= MAX_GUESTS_PER_ROOM && room.peers.has(peerId)) peerId += 1;
    if (peerId > MAX_GUESTS_PER_ROOM) return null;

    const now = Date.now();
    const peer = this._createPeer(peerId, address, now);
    room.peers.set(peerId, peer);
    return peer;
  }

  /**
   * @param {string} code
   * @returns {Room|null}
   */
  getRoom(code) {
    if (typeof code !== 'string') return null;
    return this.rooms.get(code) ?? null;
  }

  /**
   * 更新房间的扩展元数据（名称 / 玩法模式 / 房主昵称 / 公开标志）。
   * @param {string} code
   * @param {{ name?: unknown, mode?: unknown, hostName?: unknown, isPublic?: boolean }} meta
   * @returns {Room|null}
   */
  updateRoomMeta(code, meta = {}) {
    const room = this.getRoom(code);
    if (!room) return null;
    if (meta.name !== undefined) room.name = normalizeRoomName(meta.name);
    if (meta.mode !== undefined) room.mode = normalizeModeId(meta.mode);
    if (meta.hostName !== undefined) room.hostName = normalizeHostName(meta.hostName);
    if (meta.ruleSummary !== undefined) {
      room.ruleSummary = String(meta.ruleSummary ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 96);
    }
    if (meta.rules !== undefined) {
      room.rules = String(meta.rules ?? '').replace(/[\r\n\t]/g, '').trim().slice(0, 32);
    }
    if (typeof meta.isPublic === 'boolean') room.isPublic = meta.isPublic;
    return room;
  }

  /**
   * 写入房间大厅实时信令事件（解决 DS WM 连接前 dswan_mm3_send_chat 不可用的问题）。
   * action: guest_join | guest_ready | guest_unready | guest_leave | host_leave | host_ds_state | chat
   */
  postRoomSignal(code, signal = {}) {
    const room = this.getRoom(code);
    if (!room) return null;

    const action = String(signal.action ?? '').trim().toLowerCase();
    const sender = String(signal.sender ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 24) || '玩家';
    const text = String(signal.text ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 200);
    const rules = String(signal.rules ?? '').replace(/[\r\n\t]/g, '').trim().slice(0, 32);
    const ruleSummary = String(signal.ruleSummary ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 96);

    if (rules) room.rules = rules;
    if (ruleSummary) room.ruleSummary = ruleSummary;

    let evType = '';
    let evText = text;
    if (action === 'guest_join') {
      room.guestName = sender;
      room.guestReady = false;
      room.guestSave = '';
      evType = 'join';
    } else if (action === 'host_save') {
      room.hostSave = text.slice(0, 96);
      evType = 'save';
    } else if (action === 'guest_save') {
      room.guestName = sender;
      room.guestSave = text.slice(0, 96);
      evType = 'save';
    } else if (action === 'host_ready') {
      room.hostReady = true;
      if (text) room.hostSave = text.slice(0, 96);
      evType = 'ready';
      evText = 'host';
    } else if (action === 'host_unready') {
      room.hostReady = false;
      evType = 'unready';
      evText = 'host';
    } else if (action === 'guest_ready') {
      room.guestName = sender;
      room.guestReady = true;
      if (text) room.guestSave = text.slice(0, 96);
      evType = 'ready';
      evText = 'guest';
    } else if (action === 'guest_unready') {
      room.guestReady = false;
      evType = 'unready';
      evText = 'guest';
    } else if (action === 'guest_leave') {
      room.guestReady = false;
      room.guestName = '';
      room.guestSave = '';
      evType = 'leave';
    } else if (action === 'host_leave') {
      evType = 'leave';
    } else if (action === 'host_ds_state') {
      room.dsState = text || 'ds_open';
      evType = text === 'ds_open' ? 'ds_open' : 'ds_state';
      evText = rules || room.rules || text;
    } else if (action === 'chat' && text.length > 0) {
      evType = 'chat';
    } else {
      return null;
    }

    room.nextEventSeq = (room.nextEventSeq || 0) + 1;
    const ev = {
      seq: room.nextEventSeq,
      type: evType,
      sender,
      text: evText,
      ts: Date.now(),
    };
    if (!Array.isArray(room.events)) room.events = [];
    room.events.push(ev);
    if (room.events.length > 24) {
      room.events.splice(0, room.events.length - 24);
    }
    return { room, event: ev };
  }

  /**
   * 列出公开大厅中可加入的房间。
   *
   * 过滤条件：isPublic === true、未满（peers.size < 8）、Host 仍在、版本完全匹配。
   * 版本语义与 /join 一致：`versionMatches(room.version, version)`，
   * 因此不传 v（null）只匹配同样没有版本号的房间。
   *
   * @param {string|null|undefined} [version] 客户端请求的版本号
   * @param {string|null|undefined} [mode] 可选模式过滤
   * @returns {Room[]} 按创建时间、房间码排序（稳定顺序，便于缓存与断言）
   */
  listPublicRooms(version, mode) {
    const hasModeFilter = typeof mode === 'string' && mode.trim().length > 0;
    const modeFilter = hasModeFilter ? normalizeModeId(mode) : null;
    const result = [];
    for (const room of this.rooms.values()) {
      if (room.isPublic !== true) continue;
      if (room.peers.size >= MAX_PEERS_PER_ROOM) continue;
      if (!room.peers.has(HOST_PEER_ID)) continue;
      if (!versionMatches(room.version, version)) continue;
      if (modeFilter !== null && (room.mode ?? DEFAULT_MODE_ID) !== modeFilter) continue;
      result.push(room);
    }

    result.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      if (a.code === b.code) return 0;
      return a.code < b.code ? -1 : 1;
    });
    return result;
  }

  /**
   * @param {string} code
   * @returns {boolean} 是否真的删除了房间
   */
  deleteRoom(code) {
    return this.rooms.delete(code);
  }

  /**
   * 按 token 在房间内定位 peer（同时用于 HTTP 鉴权与 /leave）。
   * @param {Room} room
   * @param {string} token
   * @returns {Peer|null}
   */
  findPeerByToken(room, token) {
    if (!room || typeof token !== 'string' || token.length === 0) return null;
    for (const peer of room.peers.values()) {
      if (tokenEquals(peer.token, token)) return peer;
    }
    return null;
  }

  /**
   * @param {Room} room
   * @param {number} peerId
   * @returns {Peer|null}
   */
  getPeer(room, peerId) {
    if (!room) return null;
    return room.peers.get(peerId) ?? null;
  }

  /**
   * 刷新 peer（及房间）活跃时间。
   * @param {Room} room
   * @param {Peer} peer
   * @param {number} [now]
   */
  touch(room, peer, now = Date.now()) {
    peer.lastSeen = now;
    if (room) room.lastActive = now;
  }

  /**
   * 记录/更新 peer 的中继 UDP endpoint（RELAY_HELLO 成功后调用）。
   * @param {Room} room
   * @param {Peer} peer
   * @param {{ address: string, port: number }} endpoint
   * @param {number} [now]
   */
  bindRelayEndpoint(room, peer, endpoint, now = Date.now()) {
    peer.udp = { address: endpoint.address, port: endpoint.port, lastSeen: now };
    this.touch(room, peer, now);
  }

  /**
   * 清理过期房间与过期 Guest。
   * 房间是否存活只看 Host 的 lastSeen；Guest 各自独立超时。
   * @param {number} [now]
   * @returns {number} 被清理的条目数（房间 + Guest）
   */
  cleanup(now = Date.now()) {
    let removed = 0;

    for (const [code, room] of this.rooms) {
      const host = room.peers.get(HOST_PEER_ID);
      if (!host || now - host.lastSeen >= this.roomTtlMs) {
        this.rooms.delete(code);
        removed += 1;
        continue;
      }

      for (const [peerId, peer] of room.peers) {
        if (peerId === HOST_PEER_ID) continue;
        if (now - peer.lastSeen >= this.roomTtlMs) {
          room.peers.delete(peerId);
          removed += 1;
        }
      }
    }

    return removed;
  }

  /**
   * 启动定时清理（unref，不阻止进程退出）。
   * @param {number} [intervalMs]
   */
  startCleanup(intervalMs = this.cleanupIntervalMs) {
    if (this._cleanupTimer) return this._cleanupTimer;
    const period = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
      ? Math.floor(Number(intervalMs))
      : this.cleanupIntervalMs;

    this._cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch {
        /* 清理失败不应终止服务 */
      }
    }, period);

    if (typeof this._cleanupTimer.unref === 'function') this._cleanupTimer.unref();
    return this._cleanupTimer;
  }

  /** 停止定时清理。 */
  stopCleanup() {
    if (!this._cleanupTimer) return;
    clearInterval(this._cleanupTimer);
    this._cleanupTimer = null;
  }

  /**
   * @param {number} peerId
   * @param {PeerAddress} address
   * @param {number} now
   * @returns {Peer}
   * @private
   */
  _createPeer(peerId, address, now) {
    return {
      peerId,
      token: createToken(),
      ip: address.ip,
      port: address.port,
      lip: address.lip ?? null,
      lport: address.lport ?? 0,
      lastSeen: now,
      createdAt: now,
      udp: null,
    };
  }
}

/**
 * 房间名规范化：
 *   - 缺省/空串 -> "Room"
 *   - 过滤 \t \r \n 及其余 C0/C1 控制字符（防止纯文本行协议被注入换行）
 *   - 去掉首尾空白，最长 32 个字符（按码点计）
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRoomName(value) {
  if (typeof value !== 'string') return DEFAULT_ROOM_NAME;

  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();

  if (cleaned.length === 0) return DEFAULT_ROOM_NAME;

  const chars = Array.from(cleaned);
  if (chars.length <= MAX_ROOM_NAME_LENGTH) return cleaned;
  return chars.slice(0, MAX_ROOM_NAME_LENGTH).join('');
}

/**
 * 房主昵称规范化：过滤控制字符，截断至 24 个字符（缺省空串）。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeHostName(value) {
  if (typeof value !== 'string') return '';

  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();

  if (cleaned.length === 0) return '';

  const chars = Array.from(cleaned);
  if (chars.length <= MAX_HOST_NAME_LENGTH) return cleaned;
  return chars.slice(0, MAX_HOST_NAME_LENGTH).join('');
}

/**
 * 版本字段规范化：缺省与空串都视为无版本，其余按原始字符串保存。
 * @param {unknown} version
 * @returns {string|null}
 */
export function normalizeVersion(version) {
  if (version === undefined || version === null) return null;
  const text = String(version);
  return text.length === 0 ? null : text;
}

/**
 * 版本是否一致（协议要求"必须完全匹配"）。
 * @param {string|null} roomVersion
 * @param {unknown} version
 * @returns {boolean}
 */
export function versionMatches(roomVersion, version) {
  return normalizeVersion(roomVersion) === normalizeVersion(version);
}
