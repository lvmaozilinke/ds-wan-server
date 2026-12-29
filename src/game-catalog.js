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
