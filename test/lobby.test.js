/**
 * lobby.test.js -- 网页大厅（GET / 与 GET /api/lobby）与反向代理客户端 IP 识别的测试。
 *
 * 运行：node --test test/lobby.test.js
 */

import assert from 'node:assert/strict';
import { request } from 'node:http';
import test from 'node:test';

import { createServer, readEnvOptions } from '../src/index.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 极简 HTTP 客户端（禁用连接复用，便于服务端快速关闭）。
 * @param {number} port
 * @param {string} method
 * @param {string} path
 * @param {Record<string, string>} [headers]
 */
function httpRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method,
      path,
      agent: false,
      headers: { connection: 'close', ...headers },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function startServer(t, options = {}) {
  const server = createServer({ host: '127.0.0.1', httpPort: 0, udpPort: 0, ...options });
  const ports = await server.start();
  t.after(async () => { await server.stop(); });

  const http = (method, path, headers) => httpRequest(ports.httpPort, method, path, headers);
  const lobby = async (headers) => {
    const res = await http('GET', '/api/lobby', headers);
    assert.equal(res.status, 200, `GET /api/lobby -> ${res.status} ${res.body}`);
    return { res, data: JSON.parse(res.body) };
  };
  return { server, ports, http, lobby };
}

/**
 * 创建一个房间（POST /create），返回解析后的字段。
 */
async function createRoom(ctx, {
  ip = '203.0.113.10',
  port = 41000,
  v = 'mm3-ntrmodern-1.0',
  extra = '',
  headers,
} = {}) {
  const query = `ip=${encodeURIComponent(ip)}&port=${port}${v === null ? '' : `&v=${encodeURIComponent(v)}`}${extra}`;
  const res = await ctx.http('POST', `/create?${query}`, headers);
  assert.equal(res.status, 200, `create failed: ${res.status} ${res.body}`);
  const fields = {};
  for (const line of res.body.split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1);
  }
  return fields;
}

async function joinRoom(ctx, code, { ip = '203.0.113.50', port = 42000, v = 'mm3-ntrmodern-1.0' } = {}) {
  return ctx.http('POST', `/join?code=${code}&ip=${encodeURIComponent(ip)}&port=${port}&v=${encodeURIComponent(v)}`);
}

test('网页大厅: GET / 返回自包含 HTML 页面，HEAD 与 405 正确', async (t) => {
  const ctx = await startServer(t);

  const page = await ctx.http('GET', '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
  assert.match(String(page.headers['content-security-policy']), /connect-src 'self'/);
  assert.match(page.body, /^<!DOCTYPE html>/i);
  assert.match(page.body, /MM3 联机大厅/);
  assert.match(page.body, /重装机兵3 重编译版/);
  assert.match(page.body, /\/api\/lobby/);
  assert.equal(/<script[^>]+src=/i.test(page.body), false, '页面不应引用外部脚本');
  assert.equal(/<link[^>]+href=["']https?:/i.test(page.body), false, '页面不应引用外部资源');
  assert.equal(Number(page.headers['content-length']), Buffer.byteLength(page.body, 'utf8'));

  // /index.html 是同一页面的别名
  const alias = await ctx.http('GET', '/index.html');
  assert.equal(alias.status, 200);
  assert.equal(alias.body, page.body);

  // HEAD：同样的状态与头部，但没有响应体
  const head = await ctx.http('HEAD', '/');
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(head.body, '');
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(page.body, 'utf8'));

  // 只接受 GET / HEAD
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await ctx.http(method, '/');
    assert.equal(res.status, 405);
    assert.equal(res.body, 'error method\n');
  }

  // 其它未知路径仍是 404 error notfound（协议行为不变）
  const unknown = await ctx.http('GET', '/no-such-path');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body, 'error notfound\n');
});

test('网页大厅: GET /api/lobby 空大厅的 JSON 结构与游戏目录', async (t) => {
  const ctx = await startServer(t);

  const res = await ctx.http('GET', '/api/lobby');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');

  const data = JSON.parse(res.body);
  assert.equal(data.ok, true);
  assert.equal(data.schema, 1);
  assert.equal(Number.isFinite(Date.parse(data.serverTime)), true);
  assert.equal(Number.isFinite(data.serverTimeMs), true);
  assert.deepEqual(data.client, { ip: '127.0.0.1' });
  assert.deepEqual(data.stats, {
    rooms: 0,
    players: 0,
    relayPackets: 0,
    udpPort: ctx.ports.udpPort,
  });
  assert.deepEqual(data.rooms, []);

  assert.equal(data.games.length, 1);
  const mm3 = data.games[0];
  assert.equal(mm3.id, 'mm3-staticrecomp');
  assert.equal(mm3.title, '重装机兵3 重编译版');
  assert.deepEqual(mm3.versions, ['mm3-ntrmodern-1.0']);
  assert.deepEqual(mm3.platforms, ['PC (Windows)', 'Android']);
  assert.equal(mm3.maxPlayers, 8);
  assert.equal(mm3.rooms, 0);
  assert.equal(mm3.players, 0);
  assert.equal(typeof mm3.description, 'string');
  assert.equal(data.games.some((g) => g.id === 'unknown'), false, '没有未登记版本时不出现"其他游戏"');

  // HEAD：无响应体，Content-Length 与实际 JSON 一致
  const head = await ctx.http('HEAD', '/api/lobby');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(res.body, 'utf8'));

  for (const method of ['POST', 'PUT']) {
    const wrong = await ctx.http(method, '/api/lobby');
    assert.equal(wrong.status, 405);
    assert.equal(wrong.body, 'error method\n');
  }
});

test('网页大厅: 列出全部活跃房间（含私有），不泄露地址与 token', async (t) => {
  const ctx = await startServer(t);
  const { http, lobby } = ctx;

  // 按时间顺序创建：Old -> Alpha(公开) -> Hidden(私有) -> Mystery(未登记版本)
  const old = await createRoom(ctx, { ip: '203.0.113.21', port: 41001, extra: '&public=1&name=Old' });
  await delay(15);
  const alpha = await createRoom(ctx, { ip: '203.0.113.22', port: 41002, extra: '&public=1&name=Alpha' });
  await delay(15);
  const hidden = await createRoom(ctx, { ip: '203.0.113.23', port: 41003, extra: '&name=Hidden' });
  await delay(15);
  const mystery = await createRoom(ctx, {
    ip: '203.0.113.24', port: 41004, v: 'weird-v9', extra: '&name=Mystery',
  });

  // Alpha 加入 1 名访客 -> 2/8
  const joined = await joinRoom(ctx, alpha.code, { ip: '203.0.113.50', port: 42000 });
  assert.equal(joined.status, 200);

  const { data } = await lobby();

  // 全部活跃房间都在：包括 isPublic=false 的私有房间与未登记版本
  assert.equal(data.rooms.length, 4);
  // 排序：同状态内新房间在前
  assert.deepEqual(data.rooms.map((r) => r.code), [mystery.code, hidden.code, alpha.code, old.code]);

  const byCode = new Map(data.rooms.map((r) => [r.code, r]));
  const a = byCode.get(alpha.code);
  assert.equal(a.name, 'Alpha');
  assert.equal(a.version, 'mm3-ntrmodern-1.0');
  assert.equal(a.gameId, 'mm3-staticrecomp');
  assert.equal(a.gameTitle, '重装机兵3 重编译版');
  assert.equal(a.gameKnown, true);
  assert.equal(a.players, 2);
  assert.equal(a.maxPlayers, 8);
  assert.equal(a.status, 'open');
  assert.equal(a.isPublic, true);
  assert.equal(Number.isFinite(a.createdAt), true);
  assert.equal(Number.isFinite(a.lastActive), true);
  assert.equal(Number.isInteger(a.ageSeconds) && a.ageSeconds >= 0, true);

  const h = byCode.get(hidden.code);
  assert.equal(h.name, 'Hidden');
  assert.equal(h.isPublic, false);
  assert.equal(h.players, 1);
  assert.equal(h.gameId, 'mm3-staticrecomp');

  const m = byCode.get(mystery.code);
  assert.equal(m.version, 'weird-v9');
  assert.equal(m.gameId, 'unknown');
  assert.equal(m.gameTitle, '未知游戏');
  assert.equal(m.gameKnown, false);

  // 游戏聚合：mm3 3 个房间 4 人；未登记版本聚合成"其他游戏" 1 个房间 1 人
  const mm3 = data.games.find((g) => g.id === 'mm3-staticrecomp');
  assert.equal(mm3.rooms, 3);
  assert.equal(mm3.players, 4);
  const other = data.games.find((g) => g.id === 'unknown');
  assert.ok(other, '存在未登记版本时应出现"其他游戏"聚合');
  assert.equal(other.rooms, 1);
  assert.equal(other.players, 1);
  assert.deepEqual(data.games.map((g) => g.id), ['mm3-staticrecomp', 'unknown']);

  assert.equal(data.stats.rooms, 4);
  assert.equal(data.stats.players, 5);
  assert.equal(data.stats.udpPort, ctx.ports.udpPort);

  // 不泄露任何 peer 的 IP / 端口 / token
  const raw = JSON.stringify(data);
  for (const ip of ['203.0.113.21', '203.0.113.22', '203.0.113.23', '203.0.113.24', '203.0.113.50']) {
    assert.equal(raw.includes(ip), false, `大厅 JSON 不应包含 IP ${ip}`);
  }
  assert.equal(raw.includes('token'), false);
  assert.equal(JSON.stringify(data.rooms).includes('"ip"'), false, '房间列表里不应出现 ip 字段');
  assert.deepEqual(Object.keys(data.client), ['ip'], 'client 只暴露调用者自己的 IP');
  assert.equal(JSON.stringify(data.games).includes('"ip"'), false, '游戏聚合里不应出现 ip 字段');
  const roomKeys = Object.keys(data.rooms[0]).sort();
  assert.deepEqual(roomKeys, [
    'ageSeconds', 'code', 'createdAt', 'dsState', 'events', 'gameId', 'gameKnown', 'gameTitle',
    'guestName', 'guestReady', 'guestSave', 'hostName', 'hostReady', 'hostSave', 'isPublic',
    'lastActive', 'maxPlayers', 'mode', 'modeConstraints', 'modeLabel', 'modeRule',
    'modeShortLabel', 'name', 'players', 'ruleSummary', 'rules', 'status', 'version',
  ]);

  // 原有 /rooms 协议行为不变：只列公开、未满、版本匹配的房间
  const roomsText = await http('GET', '/rooms?v=mm3-ntrmodern-1.0');
  assert.equal(roomsText.status, 200);
  // 原有 /rooms 按房间创建顺序（Map 插入顺序）输出，未受大厅排序改动影响
  assert.equal(roomsText.body, `room ${old.code} 1/8 Old\nroom ${alpha.code} 2/8 Alpha\n`);
  assert.equal((await http('GET', '/rooms?v=weird-v9')).body, 'none\n');
});

test('网页大厅: 满员房间标记为 full 并排在可加入房间之后', async (t) => {
  const ctx = await startServer(t);
  const { lobby } = ctx;

  const first = await createRoom(ctx, { ip: '203.0.113.30', port: 41010, extra: '&name=WillFill' });
  for (let i = 1; i <= 7; i += 1) {
    const joined = await joinRoom(ctx, first.code, {
      ip: `203.0.113.${60 + i}`, port: 42100 + i,
    });
    assert.equal(joined.status, 200, `guest ${i} 应能加入: ${joined.body}`);
  }
  await delay(15);
  const second = await createRoom(ctx, { ip: '203.0.113.31', port: 41011, extra: '&name=Newer' });

  // 满员后再尝试加入：409 error full
  const overflow = await joinRoom(ctx, first.code, { ip: '203.0.113.99', port: 42999 });
  assert.equal(overflow.status, 409);

  const { data } = await lobby();
  assert.equal(data.rooms.length, 2);
  // 可加入的在前（即使更晚创建）；满员的在后
  assert.deepEqual(data.rooms.map((r) => r.code), [second.code, first.code]);

  const full = data.rooms.find((r) => r.code === first.code);
  assert.equal(full.players, 8);
  assert.equal(full.maxPlayers, 8);
  assert.equal(full.status, 'full');
  const open = data.rooms.find((r) => r.code === second.code);
  assert.equal(open.players, 1);
  assert.equal(open.status, 'open');

  // 统计仍计入满员房间与其中玩家
  assert.equal(data.stats.rooms, 2);
  assert.equal(data.stats.players, 9);
  const mm3 = data.games.find((g) => g.id === 'mm3-staticrecomp');
  assert.equal(mm3.rooms, 2);
  assert.equal(mm3.players, 9);
});

test('网页大厅: 过期房间与过期成员不再出现', async (t) => {
  const ctx = await startServer(t, { roomTtlMs: 90 });
  const { lobby } = ctx;

  const room = await createRoom(ctx, { ip: '203.0.113.40', port: 41020 });
  const guest = await joinRoom(ctx, room.code, { ip: '203.0.113.70', port: 42020 });
  assert.equal(guest.status, 200);

  let data = (await lobby()).data;
  assert.equal(data.rooms.length, 1);
  assert.equal(data.rooms[0].players, 2);

  // 等待超过 TTL：Host 心跳缺失 -> 整间房被清理
  await delay(170);
  data = (await lobby()).data;
  assert.deepEqual(data.rooms, []);
  assert.equal(data.stats.rooms, 0);
  assert.equal(data.stats.players, 0);
  const mm3 = data.games.find((g) => g.id === 'mm3-staticrecomp');
  assert.equal(mm3.rooms, 0);
  assert.equal(mm3.players, 0);
  assert.equal(data.games.some((g) => g.id === 'unknown'), false);
});

test('网页大厅: 默认不信任转发头（所有请求共享 socket IP 限流桶）', async (t) => {
  const ctx = await startServer(t, { httpRateLimitPerMin: 3 });
  const { http } = ctx;

  // 即使带上 CF-Connecting-IP，默认（trustProxy=false）也不采信：仍按 127.0.0.1 计数
  for (let i = 1; i <= 3; i += 1) {
    const res = await http('GET', '/api/lobby', { 'cf-connecting-ip': `198.51.100.${i}` });
    assert.equal(res.status, 200, `第 ${i} 次应放行`);
    assert.deepEqual(JSON.parse(res.body).client, { ip: '127.0.0.1' });
  }
  const limited = await http('GET', '/api/lobby', { 'cf-connecting-ip': '198.51.100.200' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body, 'error rate_limit\n');
});

test('网页大厅: trustProxy 下按真实客户端 IP 独立限流（CF-Connecting-IP / X-Forwarded-For）', async (t) => {
  const ctx = await startServer(t, { httpRateLimitPerMin: 2, trustProxy: true });
  const { http } = ctx;
  const clientOf = (res) => JSON.parse(res.body).client.ip;

  // 客户端 A：CF-Connecting-IP（Cloudflare 写入）优先
  const a1 = await http('GET', '/api/lobby', { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '10.9.9.9' });
  assert.equal(a1.status, 200);
  assert.equal(clientOf(a1), '198.51.100.7');
  const a2 = await http('GET', '/api/lobby', { 'cf-connecting-ip': '198.51.100.7' });
  assert.equal(a2.status, 200);
  const a3 = await http('GET', '/api/lobby', { 'cf-connecting-ip': '198.51.100.7' });
  assert.equal(a3.status, 429, 'A 的第 3 次请求应被限流');

  // 客户端 B：X-Forwarded-For 的第一个合法地址
  const b1 = await http('GET', '/api/lobby', { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' });
  assert.equal(b1.status, 200, 'B 不应受 A 的限流影响');
  assert.equal(clientOf(b1), '203.0.113.5');
  const b2 = await http('GET', '/api/lobby', { 'x-forwarded-for': '203.0.113.5' });
  assert.equal(b2.status, 200);
  const b3 = await http('GET', '/api/lobby', { 'x-forwarded-for': '203.0.113.5, 10.0.0.2' });
  assert.equal(b3.status, 429, 'B 的第 3 次请求应被限流');

  // 客户端 C：新的 CF-Connecting-IP 仍是独立桶
  const c1 = await http('GET', '/api/lobby', { 'cf-connecting-ip': '198.51.100.8' });
  assert.equal(c1.status, 200);
  assert.equal(clientOf(c1), '198.51.100.8');

  // 没有任何转发头（或头值非法）时回退到 socket 地址 127.0.0.1，独立计数
  const d1 = await http('GET', '/api/lobby');
  assert.equal(d1.status, 200);
  assert.equal(clientOf(d1), '127.0.0.1');
  const d2 = await http('GET', '/api/lobby', { 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': 'garbage' });
  assert.equal(d2.status, 200);
  assert.equal(clientOf(d2), '127.0.0.1');
  const d3 = await http('GET', '/api/lobby');
  assert.equal(d3.status, 429, '回退桶的第 3 次请求应被限流');

  // 只带 X-Real-IP 也能识别
  const e1 = await http('GET', '/api/lobby', { 'x-real-ip': '192.0.2.44' });
  assert.equal(e1.status, 200);
  assert.equal(clientOf(e1), '192.0.2.44');

  // 信号协议同样按真实 IP 独立限流：新客户端仍可建房
  const created = await http('POST', '/create?ip=203.0.113.80&port=43000&v=mm3-ntrmodern-1.0', {
    'cf-connecting-ip': '198.51.100.9',
  });
  assert.equal(created.status, 200);
});

test('TRUST_PROXY 环境变量解析', () => {
  assert.equal(readEnvOptions({}).trustProxy, false);
  assert.equal(readEnvOptions({ TRUST_PROXY: '0' }).trustProxy, false);
  assert.equal(readEnvOptions({ TRUST_PROXY: 'false' }).trustProxy, false);
  assert.equal(readEnvOptions({ TRUST_PROXY: '1' }).trustProxy, true);
  assert.equal(readEnvOptions({ TRUST_PROXY: 'true' }).trustProxy, true);
  assert.equal(readEnvOptions({ TRUST_PROXY: 'YES' }).trustProxy, true);
  assert.equal(readEnvOptions({ TRUST_PROXY: 'on' }).trustProxy, true);
});

test('联机模式目录与房间元数据更新 (/api/modes, /api/room/meta)', async (t) => {
  const ctx = await startServer(t, { trustProxy: true });
  const { http, lobby } = ctx;

  // 1. 获取模式列表
  const modesRes = await http('GET', '/api/modes');
  assert.equal(modesRes.status, 200);
  const modesJson = JSON.parse(modesRes.body);
  assert.equal(modesJson.ok, true);
  assert.deepEqual(modesJson.modes.map((m) => m.id), ['free', 'tank_100t', 'bike_only', 'on_foot', 'trade']);

  // 2. 创建房间时携带 mode 与 host
  const created = await createRoom(ctx, {
    ip: '198.51.100.10',
    port: 41010,
    extra: '&public=1&name=TankDuel&mode=tank_100t&host=%E7%8C%8E%E4%BA%BA%E7%94%B2',
    headers: { 'x-forwarded-for': '198.51.100.10' },
  });

  const snap1 = (await lobby()).data;
  assert.equal(Array.isArray(snap1.modes), true);
  const room1 = snap1.rooms.find((r) => r.code === created.code);
  assert.equal(room1.mode, 'tank_100t');
  assert.equal(room1.modeShortLabel, '战车100T');
  assert.equal(room1.hostName, '猎人甲');

  // 3. 房主通过同 IP（无 token）更新元数据成功
  const metaIp = await http(
    'POST',
    `/api/room/meta?code=${created.code}&mode=bike_only&host=Biker&name=MotoCup&public=1`,
    { 'x-forwarded-for': '198.51.100.10' },
  );
  assert.equal(metaIp.status, 200);
  const metaIpJson = JSON.parse(metaIp.body);
  assert.equal(metaIpJson.ok, true);
  assert.equal(metaIpJson.room.mode, 'bike_only');
  assert.equal(metaIpJson.room.hostName, 'Biker');
  assert.equal(metaIpJson.room.name, 'MotoCup');

  // 4. 非房主 IP（无 token）被拒绝 403
  const metaDenied = await http(
    'POST',
    `/api/room/meta?code=${created.code}&mode=on_foot`,
    { 'x-forwarded-for': '203.0.113.99' },
  );
  assert.equal(metaDenied.status, 403);

  // 5. 携带房主 token 即使不同 IP 也可更新
  const metaTok = await http(
    'POST',
    `/api/room/meta?code=${created.code}&mode=on_foot&token=${created.token}`,
    { 'x-forwarded-for': '203.0.113.99' },
  );
  assert.equal(metaTok.status, 200);
  assert.equal(JSON.parse(metaTok.body).room.mode, 'on_foot');

  // 6. 房间不存在返回 404
  const metaMissing = await http('POST', '/api/room/meta?code=ZZZZZZ&mode=free');
  assert.equal(metaMissing.status, 404);
});
