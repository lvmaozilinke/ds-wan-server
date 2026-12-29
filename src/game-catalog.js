/**
 * game-catalog.js -- 大厅用的"游戏目录"。
 *
 * 联机协议里客户端只在 /create、/join 时上报一个协议版本号 `v`
 * （例如 `mm3-ntrmodern-1.0`），服务器本身并不知道"这是哪款游戏"。
 * 本模块维护一张 协议版本 -> 游戏信息 的登记表，供网页大厅把版本号
 * 翻译成人类可读的游戏名、平台与说明；未登记的版本归入"未知游戏"，
 * 不影响正常联机。
 *
 * 仅使用 Node.js 内置模块。
 */

/** 未登记版本使用的兜底游戏信息。 */
export const UNKNOWN_GAME = Object.freeze({
  id: 'unknown',
  title: '未知游戏',
  subtitle: '未登记的协议版本',
  versions: Object.freeze([]),
  platforms: Object.freeze([]),
  maxPlayers: 8,
  description: '服务器尚未登记该协议版本；房间仍可正常联机。',
});

/**
 * 已登记的游戏。新增游戏时在这里追加一项即可（versions 可列多个别名版本）。
 * @type {ReadonlyArray<{ id: string, title: string, subtitle: string, versions: ReadonlyArray<string>, platforms: ReadonlyArray<string>, maxPlayers: number, description: string }>}
 */
export const GAME_CATALOG = Object.freeze([
  Object.freeze({
    id: 'mm3-staticrecomp',
    title: '重装机兵3 重编译版',
    subtitle: 'Metal Max 3 · Static Recomp',
    versions: Object.freeze(['mm3-ntrmodern-1.0']),
    platforms: Object.freeze(['PC (Windows)', 'Android']),
    maxPlayers: 8,
    description: 'NDS《重装机兵3》静态重编译版。PC 与 Android 跨平台联机，支持 P2P 打洞与 UDP 中继。',
  }),
]);

/**
 * 按协议版本号查找游戏。
 * @param {unknown} version
 * @returns {typeof GAME_CATALOG[number] | null}
 */
export function findGameByVersion(version) {
  if (typeof version !== 'string' || version.length === 0) return null;
  for (const game of GAME_CATALOG) {
    if (game.versions.includes(version)) return game;
  }
  return null;
}

/**
 * 解析房间版本对应的游戏；未登记时返回 UNKNOWN_GAME 且 known=false。
 * @param {unknown} version
 * @returns {{ game: { id: string, title: string, subtitle: string, versions: ReadonlyArray<string>, platforms: ReadonlyArray<string>, maxPlayers: number, description: string }, known: boolean }}
 */
export function resolveGame(version) {
  const game = findGameByVersion(version);
  if (game) return { game, known: true };
  return { game: UNKNOWN_GAME, known: false };
}

/** 默认联机对战模式 id。 */
export const DEFAULT_MODE_ID = 'free';

/**
 * MM3 联机模式目录。供大厅展示、房间筛选与客户端存档校验共用。
 */
export const MM3_BATTLE_MODES = Object.freeze([
  Object.freeze({
    id: 'free',
    label: '无限制战',
    shortLabel: '无限制',
    rule: '无特殊限制，任意队伍与战车均可参战',
    constraints: Object.freeze({ type: 'none' }),
  }),
  Object.freeze({
    id: 'tank_100t',
    label: '战车 100T 限制战',
    shortLabel: '战车100T',
    rule: '参战战车总重量不得超过 100.00t',
    constraints: Object.freeze({ type: 'max_total_tank_weight_t', maxTons: 100 }),
  }),
  Object.freeze({
    id: 'bike_only',
    label: '摩托限定战',
    shortLabel: '摩托限定',
    rule: '仅允许摩托车类载具参战',
    constraints: Object.freeze({ type: 'bike_only' }),
  }),
  Object.freeze({
    id: 'on_foot',
    label: '白刃战（徒步）',
    shortLabel: '白刃战',
    rule: '禁止乘车，全员徒步参战',
    constraints: Object.freeze({ type: 'on_foot' }),
  }),
  Object.freeze({
    id: 'trade',
    label: '道具 / 战车交换',
    shortLabel: '通信交换',
    rule: '联机交换道具或战车',
    constraints: Object.freeze({ type: 'trade' }),
  }),
]);

/**
 * 规范化模式 id；未知值统一回落到 DEFAULT_MODE_ID。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeModeId(raw) {
  if (typeof raw !== 'string') return DEFAULT_MODE_ID;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length === 0) return DEFAULT_MODE_ID;
  for (const mode of MM3_BATTLE_MODES) {
    if (mode.id === cleaned) return mode.id;
  }
  return DEFAULT_MODE_ID;
}

/**
 * 按模式 id 获取完整模式定义；未知值返回默认模式。
 * @param {unknown} modeId
 */
export function resolveMode(modeId) {
  const id = normalizeModeId(modeId);
  return MM3_BATTLE_MODES.find((m) => m.id === id) ?? MM3_BATTLE_MODES[0];
}
