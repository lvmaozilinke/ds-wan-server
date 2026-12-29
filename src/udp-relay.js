/**
 * udp-relay.js -- ds-wan-net Phase 1 UDP 反射 + 中继。
 *
 * 协议来源：docs/PROTOCOL.md §3
 *   0x01 ECHO_REQ   -> 0x02 ECHO_RESP           （UDP 反射，替代 STUN）
 *   0x10 RELAY_HELLO-> 0x11 RELAY_ACK           （房间/peer 与 UDP 源地址绑定）
 *   0x12 RELAY_DATA -> 原样转发（单播 / 0xFF 广播）
 *
 * 所有报文以 4 字节魔数 "DSWN" 开头，5 字节 type，6 字节 version = 1。
 * 仅使用 Node.js 内置模块。
 */

import { createSocket } from 'node:dgram';

import {
  DEFAULT_UDP_RATE_LIMIT_PER_SEC,
  UDP_RATE_WINDOW_MS,
  createRateLimiter,
} from './rate-limit.js';
import { BROADCAST_PEER_ID, tokenPrefixEquals } from './room-store.js';

export const MAGIC = 'DSWN';
export const MAGIC_BYTES = Buffer.from(MAGIC, 'ascii');
export const VERSION = 1;

export const TYPE_ECHO_REQ = 0x01;
export const TYPE_ECHO_RESP = 0x02;
export const TYPE_RELAY_HELLO = 0x10;
export const TYPE_RELAY_ACK = 0x11;
export const TYPE_RELAY_DATA = 0x12;

/** RELAY_ACK status */
export const RELAY_STATUS_OK = 0;
export const RELAY_STATUS_ROOM_NOT_FOUND = 1;
export const RELAY_STATUS_AUTH_FAILED = 2;

/** 基础头：magic(4) + type(1) + version(1) */
export const BASE_HEADER_SIZE = 6;
export const ECHO_REQ_SIZE = 10;
export const ECHO_RESP_SIZE = 16;
export const ECHO_RESP_V6_SIZE = 28;
export const RELAY_HELLO_SIZE = 22;
export const RELAY_ACK_SIZE = 14;
/** RELAY_DATA 头：基础头(6) + room_code(6) + src(1) + dst(1) */
export const RELAY_DATA_HEADER_SIZE = 14;
/** 单包最大 14 + 1400 = 1414 字节，超长静默丢弃。 */
export const MAX_RELAY_PACKET_SIZE = 1414;
export const MAX_RELAY_PAYLOAD_SIZE = MAX_RELAY_PACKET_SIZE - RELAY_DATA_HEADER_SIZE;

/**
 * 严格的点分 IPv4 -> 4 字节数组。
 * @param {string} text
 * @returns {number[]|null}
 */
function dottedIpv4ToBytes(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    if (!/^[0-9]{1,3}$/.test(parts[i])) return null;
    const value = Number(parts[i]);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

/**
 * 把 UDP 源地址归一化为点分 IPv4，并返回 4 字节数组。
 * 兼容 udp6 socket 报出的 IPv4-mapped 形式：
 *   "::ffff:127.0.0.1" 与 "::ffff:7f00:1" 均映射为 127.0.0.1。
 *
 * @param {string} address
 * @returns {number[]|null} 无法表示为 IPv4 时返回 null
 */
export function ipv4BytesFromAddress(address) {
  if (typeof address !== 'string') return null;
  const text = address.trim();
  if (text.length === 0) return null;

  if (text.includes(':')) {
    const lower = text.toLowerCase();
    let tail = null;

    if (lower.startsWith('::ffff:')) {
      tail = text.slice(7);
    } else {
      // 完整形式 0:0:0:0:0:ffff:7f00:1
      const match = /^(?:[0-9a-f]{1,4}:){5}ffff:([0-9a-f]{1,4}:[0-9a-f]{1,4})$/i.exec(text);
      if (match) tail = match[1];
    }

    if (tail === null) return null;

    if (tail.includes('.')) return dottedIpv4ToBytes(tail);

    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (!hex) return null;
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return [high >> 8 & 0xff, high & 0xff, low >> 8 & 0xff, low & 0xff];
  }

  return dottedIpv4ToBytes(text);
}

/**
 * Parse pure IPv6 text into 16 bytes (network order). Returns null if invalid.
 * @param {string} address
 * @returns {number[]|null}
 */
function ipv6ToBytes(address) {
  if (typeof address !== 'string' || !address.includes(':')) return null;
  const zoneIdx = address.indexOf('%');
  const raw = zoneIdx >= 0 ? address.slice(0, zoneIdx) : address;
  const halves = raw.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups = [];
    for (const tok of tokens) {
      if (tok.includes('.')) {
        const v4 = dottedIpv4ToBytes(tok);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  let groups;
  if (halves.length === 2) {
    const right = parsePart(halves[1]);
    if (!right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  const out = new Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (groups[i] >> 8) & 0xff;
    out[i * 2 + 1] = groups[i] & 0xff;
  }
  return out;
}

/**
 * 归一化地址字符串，用于绑定一致性比较（IPv4-mapped -> 点分 IPv4）。
 * @param {string} address
 * @returns {string}
 */
export function normalizeAddress(address) {
  const bytes = ipv4BytesFromAddress(address);
  if (!bytes) return typeof address === 'string' ? address.trim() : '';
  return bytes.join('.');
}

export class UdpRelay {
  /**
   * @param {{
   *   store: import('./room-store.js').RoomStore,
   *   host?: string,
   *   port?: number,
   *   udpRateLimitPerSec?: number,
   * }} options
   *   udpRateLimitPerSec：每 IP 每秒允许的包数（<= 0 表示不限流），默认 300。
   */
  constructor(options = {}) {
    const { store } = options;
    if (!store) throw new TypeError('UdpRelay: store is required');

    this.store = store;
    this.host = options.host ?? '0.0.0.0';
    this.requestedPort = Number.isInteger(options.port) ? options.port : 0;

    /** @type {import('node:dgram').Socket|null} */
    this.socket = null;
    /** 实际监听端口（start 之后有效）。 */
    this.port = 0;
    this.started = false;
    this._isIpv6 = false;

    const rawLimit = options.udpRateLimitPerSec;
    if (rawLimit === undefined || rawLimit === null) {
      this.udpRateLimitPerSec = DEFAULT_UDP_RATE_LIMIT_PER_SEC;
    } else {
      const parsed = Number(rawLimit);
      this.udpRateLimitPerSec = Number.isFinite(parsed)
        ? Math.floor(Math.max(0, parsed))
        : DEFAULT_UDP_RATE_LIMIT_PER_SEC;
    }

    /** 每 IP 每秒包数限流（固定 1s 窗口；超限静默丢弃并计入 droppedPackets）。 */
    this.rateLimiter = createRateLimiter({
      limit: this.udpRateLimitPerSec,
      windowMs: UDP_RATE_WINDOW_MS,
    });

    // 统计：转发的 RELAY_DATA 包数（每个目标计一次）。
    this.relayPackets = 0;
    this.echoRequests = 0;
    this.helloRequests = 0;
    this.droppedPackets = 0;
  }

  /**
   * 绑定 UDP 端口。
   * @returns {Promise<number>} 实际端口
   */
  start() {
    if (this.started && this.socket) return Promise.resolve(this.port);

    return new Promise((resolve, reject) => {
      const useIpv6 = typeof this.host === 'string' && this.host.includes(':');
      this._isIpv6 = useIpv6;
      const socket = createSocket(useIpv6
        ? { type: 'udp6', ipv6Only: false, reuseAddr: false }
        : { type: 'udp4', reuseAddr: false });

      const onBindError = (error) => {
        socket.close();
        reject(error);
      };

      socket.once('error', onBindError);
      socket.once('listening', () => {
        socket.removeListener('error', onBindError);
        socket.on('error', () => {
          /* 单个发送失败不应影响服务 */
        });
        socket.on('message', (message, rinfo) => {
          try {
            this.handleMessage(message, rinfo);
          } catch {
            /* 处理异常不终止进程 */
          }
        });

        this.socket = socket;
        this.started = true;
        this.port = socket.address().port;
        resolve(this.port);
      });

      socket.bind(this.requestedPort, this.host);
    });
  }

  /**
   * 关闭 UDP socket。
   * @returns {Promise<void>}
   */
  stop() {
    const socket = this.socket;
    this.socket = null;
    this.started = false;
    this.port = 0;
    if (!socket) return Promise.resolve();

    return new Promise((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  /** 供 /health 使用的累计转发数。 */
  getStats() {
    return { relayPackets: this.relayPackets, udpPort: this.port };
  }

  /**
   * 处理一个 UDP 报文。
   * @param {Buffer} message
   * @param {{ address: string, port: number }} rinfo
   */
  handleMessage(message, rinfo) {
    if (!Buffer.isBuffer(message) || !rinfo) return;

    // 每 IP 每秒包限流（默认 300/s）：超限静默丢弃，只计入 droppedPackets。
    if (!this.rateLimiter.allow(normalizeAddress(rinfo.address))) {
      this.droppedPackets += 1;
      return;
    }

    if (message.length < BASE_HEADER_SIZE) {
      this.droppedPackets += 1;
      return;
    }
    if (!message.subarray(0, 4).equals(MAGIC_BYTES)) {
      this.droppedPackets += 1;
      return;
    }
    if (message[5] !== VERSION) {
      this.droppedPackets += 1;
      return;
    }

    const type = message[4];
    switch (type) {
      case TYPE_ECHO_REQ:
        this._handleEcho(message, rinfo);
        return;
      case TYPE_RELAY_HELLO:
        this._handleHello(message, rinfo);
        return;
      case TYPE_RELAY_DATA:
        this._handleRelayData(message, rinfo);
        return;
      default:
        this.droppedPackets += 1;
    }
  }

  /**
   * 0x01 ECHO_REQ -> 0x02 ECHO_RESP
   * @param {Buffer} message
   * @param {{ address: string, port: number }} rinfo
   */
  _handleEcho(message, rinfo) {
    if (message.length < ECHO_REQ_SIZE) {
      this.droppedPackets += 1;
      return;
    }

    const mappedBytes = ipv4BytesFromAddress(rinfo.address);
    const nonce = message.readUInt32BE(6);

    if (mappedBytes) {
      this.echoRequests += 1;
      const response = Buffer.alloc(ECHO_RESP_SIZE);
      MAGIC_BYTES.copy(response, 0);
      response[4] = TYPE_ECHO_RESP;
      response[5] = VERSION;
      response.writeUInt32BE(nonce, 6);
      response[10] = mappedBytes[0];
      response[11] = mappedBytes[1];
      response[12] = mappedBytes[2];
      response[13] = mappedBytes[3];
      response.writeUInt16BE(rinfo.port & 0xffff, 14);
      this._send(response, rinfo.port, rinfo.address);
      return;
    }

    const mappedV6 = ipv6ToBytes(rinfo.address);
    if (!mappedV6) {
      this.droppedPackets += 1;
      return;
    }

    this.echoRequests += 1;
    const response = Buffer.alloc(ECHO_RESP_V6_SIZE);
    MAGIC_BYTES.copy(response, 0);
    response[4] = TYPE_ECHO_RESP;
    response[5] = VERSION;
    response.writeUInt32BE(nonce, 6);
    for (let i = 0; i < 16; i += 1) response[10 + i] = mappedV6[i];
    response.writeUInt16BE(rinfo.port & 0xffff, 26);
    this._send(response, rinfo.port, rinfo.address);
  }

  /**
   * 0x10 RELAY_HELLO -> 0x11 RELAY_ACK
   * @param {Buffer} message
   * @param {{ address: string, port: number }} rinfo
   */
  _handleHello(message, rinfo) {
    if (message.length < RELAY_HELLO_SIZE) {
      this.droppedPackets += 1;
      return;
    }

    this.helloRequests += 1;

    const code = message.toString('ascii', 6, 12);
    const peerId = message[12];
    const tokenPrefix = message.toString('ascii', 14, 22);

    const room = this.store.getRoom(code);
    let status = RELAY_STATUS_OK;

    if (!room) {
      status = RELAY_STATUS_ROOM_NOT_FOUND;
    } else {
      const peer = room.peers.get(peerId);
      if (!peer || !tokenPrefixEquals(peer.token, tokenPrefix)) {
        status = RELAY_STATUS_AUTH_FAILED;
      } else {
        this.store.bindRelayEndpoint(room, peer, {
          address: normalizeAddress(rinfo.address),
          port: rinfo.port,
        });
      }
    }

    const ack = Buffer.alloc(RELAY_ACK_SIZE);
    MAGIC_BYTES.copy(ack, 0);
    ack[4] = TYPE_RELAY_ACK;
    ack[5] = VERSION;
    message.copy(ack, 6, 6, 12); // 房间码原样回显
    ack[12] = peerId;
    ack[13] = status;

    this._send(ack, rinfo.port, rinfo.address);
  }

  /**
   * 0x12 RELAY_DATA：校验后原样单播 / 广播。
   * @param {Buffer} message
   * @param {{ address: string, port: number }} rinfo
   */
  _handleRelayData(message, rinfo) {
    // 4. 单包最大 1414 字节，超长静默丢弃。
    if (message.length > MAX_RELAY_PACKET_SIZE) {
      this.droppedPackets += 1;
      return;
    }
    if (message.length < RELAY_DATA_HEADER_SIZE) {
      this.droppedPackets += 1;
      return;
    }

    const code = message.toString('ascii', 6, 12);
    const srcPeerId = message[12];
    const dstPeerId = message[13];

    const room = this.store.getRoom(code);
    if (!room) {
      this.droppedPackets += 1;
      return;
    }

    // 1. 发送方必须已通过 RELAY_HELLO 绑定。
    const sender = room.peers.get(srcPeerId);
    if (!sender || !sender.udp) {
      this.droppedPackets += 1;
      return;
    }

    // 2. 防止伪造 src_peer_id：UDP 源 IP:Port 必须与绑定一致。
    const sourceAddress = normalizeAddress(rinfo.address);
    if (sender.udp.address !== sourceAddress || sender.udp.port !== rinfo.port) {
      this.droppedPackets += 1;
      return;
    }

    sender.udp.lastSeen = Date.now();
    this.store.touch(room, sender);

    if (dstPeerId === BROADCAST_PEER_ID) {
      // 3. 广播给房内除自己外的所有已注册成员。
      for (const peer of room.peers.values()) {
        if (peer.peerId === sender.peerId) continue;
        if (!peer.udp) continue;
        if (this._send(message, peer.udp.port, peer.udp.address)) {
          this._countRelayPacket();
        }
      }
      return;
    }

    const target = room.peers.get(dstPeerId);
    if (!target || !target.udp) {
      this.droppedPackets += 1;
      return;
    }

    if (this._send(message, target.udp.port, target.udp.address)) {
      this._countRelayPacket();
    }
  }

  _countRelayPacket() {
    this.relayPackets += 1;
    this.store.relayPackets = (this.store.relayPackets ?? 0) + 1;
  }

  /**
   * @param {Buffer} buffer
   * @param {number} port
   * @param {string} address
   * @returns {boolean} 是否已交给操作系统发送
   */
  _send(buffer, port, address) {
    const socket = this.socket;
    if (!socket) return false;
    const dest = (this._isIpv6 && typeof address === 'string' && !address.includes(':'))
      ? `::ffff:${address}`
      : address;
    try {
      socket.send(buffer, port, dest, () => {
        /* 忽略目的不可达等异步错误 */
      });
      return true;
    } catch {
      return false;
    }
  }
}

export default UdpRelay;
