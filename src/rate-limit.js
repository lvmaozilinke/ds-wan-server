/**
 * rate-limit.js -- ds-wan-net Phase 4 极简每 IP 限流器。
 *
 * 目标：
 *   - HTTP 防护：限制单 IP 每分钟请求数（刷房 / 刷心跳 / 扫版），默认 120/min。
 *   - UDP 防护：限制单 IP 每秒包数（反射/中继放大），默认 300/s。
 *
 * 实现要点：
 *   - 固定窗口计数（每条目只存 windowStart + count），O(1) 判断，零第三方依赖。
 *   - Map 有硬上限（默认 10000 条）：超限先清理过期条目，仍然超限则淘汰最早插入的条目，
 *     避免被海量伪造源地址撑爆内存。
 *   - 清理有两种触发：按时间间隔的惰性 sweep（不额外开定时器，不会泄漏句柄），
 *     以及 Map 达到上限时的强制清理。
 *   - `limit <= 0` 视为不限流：allow() 恒为 true 且不写入任何条目。
 *
 * 仅使用 Node.js 内置模块。
 */

/** HTTP 信令默认限流：每 IP 每分钟 120 次。 */
export const DEFAULT_HTTP_RATE_LIMIT_PER_MIN = 120;
/** UDP 反射/中继默认限流：每 IP 每秒 300 包。 */
export const DEFAULT_UDP_RATE_LIMIT_PER_SEC = 300;
/** 计数表默认条目上限。 */
export const DEFAULT_RATE_LIMIT_MAX_ENTRIES = 10_000;
/** HTTP 固定窗口长度。 */
export const HTTP_RATE_WINDOW_MS = 60_000;
/** UDP 固定窗口长度。 */
export const UDP_RATE_WINDOW_MS = 1_000;

/** 两次惰性清理之间的最小间隔，避免每个包都全表扫描。 */
const MIN_SWEEP_INTERVAL_MS = 1_000;

/**
 * @typedef {Object} RateLimitEntry
 * @property {number} windowStart 当前窗口起点（毫秒时间戳）
 * @property {number} count       当前窗口内已放行的请求数
 */

export class RateLimiter {
  /**
   * @param {{
   *   limit?: number,
   *   windowMs?: number,
   *   maxEntries?: number,
   * }} [options]
   *   limit：窗口内允许的次数，<= 0 表示不限流（默认 0，即未配置时不限流）。
   */
  constructor(options = {}) {
    const limit = Number(options.limit);
    this.limit = Number.isFinite(limit) ? Math.floor(Math.max(0, limit)) : 0;

    const windowMs = Number(options.windowMs);
    this.windowMs = Number.isFinite(windowMs) && windowMs > 0
      ? Math.floor(windowMs)
      : HTTP_RATE_WINDOW_MS;

    const maxEntries = Number(options.maxEntries);
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0
      ? Math.floor(maxEntries)
      : DEFAULT_RATE_LIMIT_MAX_ENTRIES;

    /** 惰性清理间隔：不超过一个窗口，也不低于 1s。 */
    this.sweepIntervalMs = Math.max(
      MIN_SWEEP_INTERVAL_MS,
      Math.min(this.windowMs, 30_000),
    );

    /** @type {Map<string, RateLimitEntry>} */
    this.entries = new Map();

    /** @type {number} */
    this._lastSweep = 0;

    /** 统计：放行 / 拒绝次数。 */
    this.allowed = 0;
    this.rejected = 0;
  }

  /** 是否处于限流状态（limit <= 0 时为 false）。 */
  get enabled() {
    return this.limit > 0;
  }

  /** 当前计数表条目数（调试与测试用）。 */
  get size() {
    return this.entries.size;
  }

  /**
   * 判断一次请求/报文是否放行，并在放行时计数。
   *
   * @param {string} ip 客户端标识（通常是归一化后的 IPv4）
   * @param {number} [now] 当前时间戳（毫秒），缺省用 Date.now()
   * @returns {boolean} true = 放行，false = 超限应拒绝
   */
  allow(ip, now = Date.now()) {
    if (!this.enabled) return true;

    const key = typeof ip === 'string' && ip.length > 0 ? ip : 'unknown';
    const current = Number.isFinite(now) ? now : Date.now();

    this._sweepIfDue(current);

    const entry = this.entries.get(key);
    if (entry === undefined) {
      if (this.entries.size >= this.maxEntries) this._makeRoom(current);
      this.entries.set(key, { windowStart: current, count: 1 });
      this.allowed += 1;
      return true;
    }

    // 窗口翻页：重新从 1 开始计数。
    if (current - entry.windowStart >= this.windowMs) {
      entry.windowStart = current;
      entry.count = 1;
      this.allowed += 1;
      return true;
    }

    if (entry.count >= this.limit) {
      this.rejected += 1;
      return false;
    }

    entry.count += 1;
    this.allowed += 1;
    return true;
  }

  /**
   * 清理过期条目（窗口已结束的 IP）。
   * @param {number} [now]
   * @returns {number} 清理掉的条目数
   */
  sweep(now = Date.now()) {
    const current = Number.isFinite(now) ? now : Date.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (current - entry.windowStart >= this.windowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    this._lastSweep = current;
    return removed;
  }

  /** 清空全部计数（限流配置热调整或测试用）。 */
  reset() {
    this.entries.clear();
    this._lastSweep = 0;
    this.allowed = 0;
    this.rejected = 0;
  }

  /**
   * 按间隔做一次惰性清理。
   * @param {number} now
   * @private
   */
  _sweepIfDue(now) {
    if (now - this._lastSweep < this.sweepIntervalMs) return;
    this.sweep(now);
  }

  /**
   * Map 已达上限时腾位置：先清过期条目，仍有压力则淘汰最早插入的一条。
   * @param {number} now
   * @private
   */
  _makeRoom(now) {
    if (this.sweep(now) > 0) return;
    if (this.entries.size < this.maxEntries) return;

    const oldest = this.entries.keys().next();
    if (!oldest.done) this.entries.delete(oldest.value);
  }
}

/**
 * 便捷工厂。
 * @param {{ limit?: number, windowMs?: number, maxEntries?: number }} [options]
 * @returns {RateLimiter}
 */
export function createRateLimiter(options = {}) {
  return new RateLimiter(options);
}

export default RateLimiter;
