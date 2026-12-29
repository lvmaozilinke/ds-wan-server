/**
 * server.test.js -- ds-wan-net Phase 1 集成测试。
 *
 * 覆盖 docs/PROTOCOL.md §2（HTTP 信令）与 §3（UDP 反射/中继），
 * 使用 node:test + node:assert/strict，端口一律传 0 由系统分配。
 *
 * 运行：node --test server/test/server.test.js
 */

import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { request } from 'node:http';
import test from 'node:test';

import { createServer } from '../src/index.js';

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 极简 HTTP 客户端（禁用连接复用，便于服务端快速关闭）。
 * @param {number} port
 * @param {string} method
 * @param {string} path
 */
function httpRequest(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method,
      path,
      agent: false,
      headers: { connection: 'close' },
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

/**
 * 解析纯文本行协议。
 * @param {string} body
 */
function parseBody(body) {
  const lines = body.split('\n').filter((line) => line.length > 0);
  const fields = Object.create(null);
  const peers = [];
  let error = null;

  for (const line of lines) {
    if (line === 'ok' || line === 'none') continue;
    const parts = line.split(' ');
    if (parts[0] === 'peer' && parts.length >= 6) {
      peers.push({
        peerId: Number(parts[1]),
        ip: parts[2],
        port: Number(parts[3]),
        lip: parts[4],
        lport: Number(parts[5]),
      });
      continue;
    }
    if (parts[0] === 'error') {
      error = parts.slice(1).join(' ');
      fields.error = error;
      continue;
    }
    fields[parts[0]] = parts.slice(1).join(' ');
  }

  return { lines, fields, peers, error };
}

/**
 * 启动一个测试服务端，测试结束自动关闭。
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} [options]
 */
async function startServer(t, options = {}) {
  const server = createServer({ host: '127.0.0.1', httpPort: 0, udpPort: 0, ...options });
  const ports = await server.start();
  t.after(async () => { await server.stop(); });

  const http = async (method, path) => {
    const res = await httpRequest(ports.httpPort, method, path);
    res.parsed = parseBody(res.body);
    return res;
  };

  return { server, ports, http };
}

/**
 * @param {{ http: Function }} ctx
 * @param {{ ip?: string, port?: number, lip?: string, lport?: number|string, v?: string }} [addr]
 */
async function createRoom(ctx, addr = {}) {
  const ip = addr.ip ?? '203.0.113.10';
  const port = addr.port ?? 41000;
  const lip = addr.lip ?? '192.168.1.10';
  const lport = addr.lport ?? 41000;
  const v = addr.v ?? '1';

  const res = await ctx.http(
    'POST',
    `/create?ip=${encodeURIComponent(ip)}&port=${port}&lip=${encodeURIComponent(String(lip))}&lport=${lport}&v=${encodeURIComponent(v)}`,
  );
  assert.equal(res.status, 200, `create failed: ${res.status} ${res.body}`);
  return res.parsed.fields;
}

/**
 * @param {{ http: Function }} ctx
 * @param {string} code
 * @param {{ ip?: string, port?: number, lip?: string, lport?: number|string, v?: string }} [addr]
 */
async function joinRoom(ctx, code, addr = {}) {
  const ip = addr.ip ?? '203.0.113.20';
  const port = addr.port ?? 42000;
  const lip = addr.lip ?? '192.168.1.20';
  const lport = addr.lport ?? 42000;
  const v = addr.v ?? '1';

  const res = await ctx.http(
    'POST',
    `/join?code=${encodeURIComponent(code)}&ip=${encodeURIComponent(ip)}&port=${port}` +
    `&lip=${encodeURIComponent(String(lip))}&lport=${lport}&v=${encodeURIComponent(v)}`,
  );
  return { res, fields: res.parsed.fields };
}

/**
 * 创建一个绑定到 127.0.0.1 的 UDP 客户端 socket。
 * @param {import('node:test').TestContext} t
 */
async function udpClient(t) {
  const socket = createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });
  socket.on('error', () => { /* 忽略 ICMP 相关异步错误 */ });
  t.after(() => { try { socket.close(); } catch { /* already closed */ } });
  return socket;
}

/**
 * 等待一个 UDP 报文；超时返回 null。
 * @param {import('node:dgram').Socket} socket
 * @param {number} [timeoutMs]
 */
function recv(socket, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.removeListener('message', onMessage);
      resolve(null);
    }, timeoutMs);

    function onMessage(message) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.from(message));
    }

    socket.once('message', onMessage);
  });
}

/**
 * 发送并等待一个响应报文。
 * @param {import('node:dgram').Socket} socket
 * @param {Buffer} packet
 * @param {number} port
 * @param {number} [timeoutMs]
 */
function sendAndRecv(socket, packet, port, timeoutMs = 2000) {
  const pending = recv(socket, timeoutMs);
  socket.send(packet, port, '127.0.0.1');
  return pending;
}

/**
 * 从 sendSocket 发送，在 recvSocket 上等待响应（中继转发场景）。
 * @param {import('node:dgram').Socket} sendSocket
 * @param {import('node:dgram').Socket} recvSocket
 * @param {Buffer} packet
 * @param {number} port
 * @param {number} [timeoutMs]
 */
function sendAndRecvOn(sendSocket, recvSocket, packet, port, timeoutMs = 2000) {
  const pending = recv(recvSocket, timeoutMs);
  sendSocket.send(packet, port, '127.0.0.1');
  return pending;
}

/** 断言在 timeoutMs 内没有收到任何报文。 */
async function assertNoPacket(socket, timeoutMs = 300) {
  const packet = await recv(socket, timeoutMs);
  assert.equal(packet, null, '预期不收到任何 UDP 报文');
}

// ---------------------------------------------------------------------------
// UDP 报文构造
// ---------------------------------------------------------------------------

function buildEchoReq(nonce) {
  const buffer = Buffer.alloc(10);
  buffer.write('DSWN', 0, 'ascii');
  buffer[4] = 0x01;
  buffer[5] = 1;
  buffer.writeUInt32BE(nonce >>> 0, 6);
  return buffer;
}

function buildRelayHello(code, peerId, tokenPrefix) {
  const buffer = Buffer.alloc(22);
  buffer.write('DSWN', 0, 'ascii');
  buffer[4] = 0x10;
  buffer[5] = 1;
  buffer.write(code, 6, 6, 'ascii');
  buffer[12] = peerId;
  buffer[13] = 0;
  buffer.write(tokenPrefix, 14, 8, 'ascii');
  return buffer;
}

function buildRelayData(code, srcPeerId, dstPeerId, payload) {
  const header = Buffer.alloc(14);
  header.write('DSWN', 0, 'ascii');
  header[4] = 0x12;
  header[5] = 1;
  header.write(code, 6, 6, 'ascii');
  header[12] = srcPeerId;
  header[13] = dstPeerId;
  return Buffer.concat([header, payload]);
}

function parseRelayAck(packet) {
  assert.ok(packet, '预期收到 RELAY_ACK');
  assert.equal(packet.length, 14);
  assert.equal(packet.toString('ascii', 0, 4), 'DSWN');
  assert.equal(packet[4], 0x11);
  assert.equal(packet[5], 1);
  return {
    code: packet.toString('ascii', 6, 12),
    peerId: packet[12],
    status: packet[13],
  };
}

// ---------------------------------------------------------------------------
// a) HTTP /health、/create、/join
// ---------------------------------------------------------------------------

test('HTTP: /health 返回运行统计且 /create 建立房间', async (t) => {
  const ctx = await startServer(t);
  const { ports, http } = ctx;

  const health = await http('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(
    health.body,
    new RegExp(`^ok rooms=0 peers=0 relay_packets=0 udp_port=${ports.udpPort}\\n$`),
  );

  const created = await createRoom(ctx);
  assert.equal(created.code.length, 6);
  assert.match(created.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  assert.equal(created.peer_id, '0');
  assert.match(created.token, /^[0-9a-f]{32}$/);
  assert.equal(Number(created.relay_port), ports.udpPort);

  const afterCreate = await http('GET', '/health');
  assert.match(afterCreate.body, /^ok rooms=1 peers=1 relay_packets=0 /);

  // 房间码不含易混淆字符 0/O/1/I
  assert.doesNotMatch(created.code, /[01OI]/);
});

test('HTTP: /create 非法地址 400、房间数上限 503', async (t) => {
  const ctx = await startServer(t, { maxRooms: 1 });
  const { http } = ctx;

  const badIp = await http('POST', '/create?ip=999.1.1.1&port=41000&v=1');
  assert.equal(badIp.status, 400);
  assert.equal(badIp.body, 'error addr\n');

  const badPort = await http('POST', '/create?ip=203.0.113.10&port=0&v=1');
  assert.equal(badPort.status, 400);
  assert.equal(badPort.body, 'error addr\n');

  const noPort = await http('POST', '/create?ip=203.0.113.10&v=1');
  assert.equal(noPort.status, 400);

  const badLocal = await http('POST', '/create?ip=203.0.113.10&port=41000&lip=10.0.0.999&lport=41000&v=1');
  assert.equal(badLocal.status, 400);

  const ok = await http('POST', '/create?ip=203.0.113.10&port=41000&lip=-&lport=0&v=1');
  assert.equal(ok.status, 200);

  const full = await http('POST', '/create?ip=203.0.113.11&port=41001&v=1');
  assert.equal(full.status, 503);
  assert.equal(full.body, 'error full\n');
});

test('HTTP: /join 正常返回 Host 地址与 Guest peer_id', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { ip: '203.0.113.10', port: 41000, lip: '192.168.1.10', lport: 41000 });

  const first = await joinRoom(ctx, host.code, {
    ip: '203.0.113.20', port: 42000, lip: '192.168.1.20', lport: 42000,
  });
  assert.equal(first.res.status, 200);
  assert.match(first.fields.token, /^[0-9a-f]{32}$/);
  assert.equal(first.fields.peer_id, '1');
  assert.equal(first.fields.host, '203.0.113.10 41000 192.168.1.10 41000');

  const second = await joinRoom(ctx, host.code);
  assert.equal(second.res.status, 200);
  assert.equal(second.fields.peer_id, '2');

  // 无内网地址时 loc 部分为 "- 0"
  const third = await joinRoom(ctx, host.code, { ip: '203.0.113.22', port: 42002, lip: '-', lport: 0 });
  assert.equal(third.res.status, 200);
  assert.equal(third.res.parsed.fields.host, '203.0.113.10 41000 192.168.1.10 41000');
});

test('HTTP: /join 版本不匹配 409、房间不存在 404、非法地址 400、满房 409', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { v: '7' });
  const { http } = ctx;

  const versionMismatch = await http(
    'POST',
    `/join?code=${host.code}&ip=203.0.113.20&port=42000&v=6`,
  );
  assert.equal(versionMismatch.status, 409);
  assert.equal(versionMismatch.body, 'error version\n');

  const missingRoom = await joinRoom(ctx, 'ZZZZZZ');
  assert.equal(missingRoom.res.status, 404);
  assert.equal(missingRoom.res.body, 'error room\n');

  const malformedCode = await http('POST', '/join?code=ABC&ip=203.0.113.20&port=42000&v=7');
  assert.equal(malformedCode.status, 404);

  const badAddress = await http(
    'POST',
    `/join?code=${host.code}&ip=203.0.113.300&port=42000&v=7`,
  );
  assert.equal(badAddress.status, 400);
  assert.equal(badAddress.body, 'error addr\n');

  const badPort = await http(
    'POST',
    `/join?code=${host.code}&ip=203.0.113.20&port=70000&v=7`,
  );
  assert.equal(badPort.status, 400);

  // 满房：Host + 7 个 Guest 后第 8 个 Guest 返回 409 error full
  for (let i = 1; i <= 7; i += 1) {
    const joined = await joinRoom(ctx, host.code, {
      ip: `203.0.113.${30 + i}`,
      port: 43000 + i,
      lip: '-',
      lport: 0,
      v: '7',
    });
    assert.equal(joined.res.status, 200, `guest ${i} should join`);
    assert.equal(joined.fields.peer_id, String(i));
  }

  const overflow = await joinRoom(ctx, host.code, {
    ip: '203.0.113.99', port: 44000, lip: '-', lport: 0, v: '7',
  });
  assert.equal(overflow.res.status, 409);
  assert.equal(overflow.res.body, 'error full\n');
});

// ---------------------------------------------------------------------------
// b) /heartbeat 与 /leave
// ---------------------------------------------------------------------------

test('HTTP: /heartbeat Host 获取 Guest 列表、Guest 获取 Host 地址、鉴权失败 403', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { ip: '203.0.113.10', port: 41000, lip: '-', lport: 0 });

  const guest1 = await joinRoom(ctx, host.code, {
    ip: '203.0.113.21', port: 42001, lip: '10.0.0.21', lport: 42001,
  });
  const guest2 = await joinRoom(ctx, host.code, {
    ip: '203.0.113.22', port: 42002, lip: '-', lport: 0,
  });

  const hostBeat = await ctx.http('POST', `/heartbeat?code=${host.code}&token=${host.token}`);
  assert.equal(hostBeat.status, 200);
  assert.equal(hostBeat.parsed.peers.length, 2);
  assert.deepEqual(hostBeat.parsed.peers[0], {
    peerId: 1, ip: '203.0.113.21', port: 42001, lip: '10.0.0.21', lport: 42001,
  });
  assert.deepEqual(hostBeat.parsed.peers[1], {
    peerId: 2, ip: '203.0.113.22', port: 42002, lip: '-', lport: 0,
  });

  const guestBeat = await ctx.http(
    'POST',
    `/heartbeat?code=${host.code}&token=${guest1.fields.token}`,
  );
  assert.equal(guestBeat.status, 200);
  assert.equal(guestBeat.parsed.fields.host, '203.0.113.10 41000 - 0');

  const badToken = await ctx.http('POST', `/heartbeat?code=${host.code}&token=deadbeef`);
  assert.equal(badToken.status, 403);
  assert.equal(badToken.body, 'error auth\n');

  const missingRoom = await ctx.http('POST', '/heartbeat?code=ZZZZZZ&token=deadbeef');
  assert.equal(missingRoom.status, 404);
  assert.equal(missingRoom.body, 'error room\n');

  // Guest2 的 token 不能冒用 Guest1 身份
  const crossToken = await ctx.http(
    'POST',
    `/heartbeat?code=${host.code}&token=${guest2.fields.token}`,
  );
  assert.equal(crossToken.status, 200);

  const health = await ctx.http('GET', '/health');
  assert.match(health.body, /^ok rooms=1 peers=3 /);
});

test('HTTP: /heartbeat Host 无 Guest 时返回 none', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx);

  const beat = await ctx.http('POST', `/heartbeat?code=${host.code}&token=${host.token}`);
  assert.equal(beat.status, 200);
  assert.equal(beat.body, 'none\n');
});

test('HTTP: /leave Guest 退出与 Host 关房', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx);
  const guest = await joinRoom(ctx, host.code);
  const { http } = ctx;

  assert.equal(guest.res.status, 200);

  const guestLeave = await http(
    'POST',
    `/leave?code=${host.code}&token=${guest.fields.token}`,
  );
  assert.equal(guestLeave.status, 200);
  assert.equal(guestLeave.body, 'ok\n');

  const hostBeat = await http('POST', `/heartbeat?code=${host.code}&token=${host.token}`);
  assert.equal(hostBeat.body, 'none\n');

  // Guest 已离开，房间仍存活
  const healthAfterGuestLeave = await http('GET', '/health');
  assert.match(healthAfterGuestLeave.body, /^ok rooms=1 peers=1 /);

  const guestBeat = await http(
    'POST',
    `/heartbeat?code=${host.code}&token=${guest.fields.token}`,
  );
  assert.equal(guestBeat.status, 403);

  const hostLeave = await http('POST', `/leave?code=${host.code}&token=${host.token}`);
  assert.equal(hostLeave.status, 200);
  assert.equal(hostLeave.body, 'ok\n');

  const healthAfterRoomClose = await http('GET', '/health');
  assert.match(healthAfterRoomClose.body, /^ok rooms=0 peers=0 /);

  const rejoin = await joinRoom(ctx, host.code);
  assert.equal(rejoin.res.status, 404);

  const badLeave = await http('POST', `/leave?code=${host.code}&token=${host.token}`);
  assert.equal(badLeave.status, 404);
});

// ---------------------------------------------------------------------------
// c) 过期自动清理
// ---------------------------------------------------------------------------

test('HTTP: Guest 与房间按 roomTtlMs 自动过期清理', async (t) => {
  const ttl = 400;
  const ctx = await startServer(t, { roomTtlMs: ttl });
  const { http } = ctx;

  const host = await createRoom(ctx);
  const guest = await joinRoom(ctx, host.code);
  assert.equal(guest.res.status, 200);

  // Host 持续心跳保持房间存活（Guest 不心跳）
  await delay(250);
  const firstBeat = await http('POST', `/heartbeat?code=${host.code}&token=${host.token}`);
  assert.equal(firstBeat.status, 200);
  assert.equal(firstBeat.parsed.peers.length, 1, 'Guest 尚在 TTL 内');

  // 再等 250ms：Guest 的 lastSeen 已超过 400ms，应被清理
  await delay(250);
  const secondBeat = await http('POST', `/heartbeat?code=${host.code}&token=${host.token}`);
  assert.equal(secondBeat.status, 200);
  assert.equal(secondBeat.body, 'none\n', '过期 Guest 已被清理');

  const guestBeat = await http(
    'POST',
    `/heartbeat?code=${host.code}&token=${guest.fields.token}`,
  );
  assert.equal(guestBeat.status, 403, '过期 Guest token 不再有效');

  const roomAlive = await http('GET', '/health');
  assert.match(roomAlive.body, /^ok rooms=1 peers=1 /);

  // Host 停止心跳后整间房过期
  await delay(600);
  const afterRoomExpired = await http('GET', '/health');
  assert.match(afterRoomExpired.body, /^ok rooms=0 peers=0 /);

  const hostBeatAfterExpire = await http(
    'POST',
    `/heartbeat?code=${host.code}&token=${host.token}`,
  );
  assert.equal(hostBeatAfterExpire.status, 404);
  assert.equal(hostBeatAfterExpire.body, 'error room\n');
});

// ---------------------------------------------------------------------------
// d) UDP 反射
// ---------------------------------------------------------------------------

test('UDP: ECHO_REQ -> ECHO_RESP 回显 nonce 与公网映射', async (t) => {
  const { ports } = await startServer(t);
  const socket = await udpClient(t);

  const nonce = 0xdeadbeef;
  const response = await sendAndRecv(socket, buildEchoReq(nonce), ports.udpPort);

  assert.ok(response, '预期收到 ECHO_RESP');
  assert.equal(response.length, 16);
  assert.equal(response.toString('ascii', 0, 4), 'DSWN');
  assert.equal(response[4], 0x02);
  assert.equal(response[5], 1);
  assert.equal(response.readUInt32BE(6), nonce);
  assert.deepEqual([...response.subarray(10, 14)], [127, 0, 0, 1]);
  assert.equal(response.readUInt16BE(14), socket.address().port);
});

test('UDP: 非 DSWN 魔数/错误版本被静默丢弃', async (t) => {
  const { ports } = await startServer(t);
  const socket = await udpClient(t);

  const badMagic = buildEchoReq(1);
  badMagic.write('XXXX', 0, 'ascii');
  assert.equal(await sendAndRecv(socket, badMagic, ports.udpPort, 300), null);

  const badVersion = buildEchoReq(2);
  badVersion[5] = 9;
  assert.equal(await sendAndRecv(socket, badVersion, ports.udpPort, 300), null);
});

// ---------------------------------------------------------------------------
// e) RELAY_HELLO / RELAY_ACK
// ---------------------------------------------------------------------------

test('UDP: RELAY_HELLO 成功绑定并返回 status=0', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { lip: '-', lport: 0 });
  const socket = await udpClient(t);

  const ack = parseRelayAck(
    await sendAndRecv(
      socket,
      buildRelayHello(host.code, 0, host.token.slice(0, 8)),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(ack.code, host.code);
  assert.equal(ack.peerId, 0);
  assert.equal(ack.status, 0);
});

test('UDP: RELAY_HELLO 鉴权失败 status=2、房间不存在 status=1', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { lip: '-', lport: 0 });
  const socket = await udpClient(t);

  // 错误的 token prefix
  const wrongToken = parseRelayAck(
    await sendAndRecv(
      socket,
      buildRelayHello(host.code, 0, '00000000'),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(wrongToken.status, 2);

  // 不存在的 peer_id
  const wrongPeer = parseRelayAck(
    await sendAndRecv(
      socket,
      buildRelayHello(host.code, 5, host.token.slice(0, 8)),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(wrongPeer.status, 2);

  // 不存在的房间
  const missingRoom = parseRelayAck(
    await sendAndRecv(
      socket,
      buildRelayHello('ZZZZZZ', 0, host.token.slice(0, 8)),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(missingRoom.status, 1);
});

// ---------------------------------------------------------------------------
// f) RELAY_DATA 转发
// ---------------------------------------------------------------------------

test('UDP: RELAY_DATA 单播、广播、伪造源与超长包处理', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { lip: '-', lport: 0 });
  const guestInfo = await joinRoom(ctx, host.code, { lip: '-', lport: 0 });
  assert.equal(guestInfo.res.status, 200);

  const hostSocket = await udpClient(t);
  const guestSocket = await udpClient(t);

  const hostAck = parseRelayAck(
    await sendAndRecv(
      hostSocket,
      buildRelayHello(host.code, 0, host.token.slice(0, 8)),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(hostAck.status, 0);

  const guestAck = parseRelayAck(
    await sendAndRecv(
      guestSocket,
      buildRelayHello(host.code, 1, guestInfo.fields.token.slice(0, 8)),
      ctx.ports.udpPort,
    ),
  );
  assert.equal(guestAck.status, 0);

  // --- 单播：Guest(1) -> Host(0)
  const payload = Buffer.from('single-cast-payload', 'utf8');
  const unicast = buildRelayData(host.code, 1, 0, payload);
  const hostReceived = await sendAndRecvOn(guestSocket, hostSocket, unicast, ctx.ports.udpPort);
  assert.ok(hostReceived, 'Host 应收到中继单播');
  assert.equal(hostReceived.length, unicast.length);
  assert.equal(hostReceived.toString('ascii', 0, 4), 'DSWN');
  assert.equal(hostReceived[4], 0x12);
  assert.equal(hostReceived[5], 1);
  assert.equal(hostReceived.toString('ascii', 6, 12), host.code);
  assert.equal(hostReceived[12], 1);
  assert.equal(hostReceived[13], 0);
  assert.deepEqual(hostReceived.subarray(14), payload);

  // --- 广播：Host(0) -> 0xFF，Guest 收到，Host 自己收不到
  const broadcastPayload = Buffer.from('broadcast-payload', 'utf8');
  const broadcast = buildRelayData(host.code, 0, 0xff, broadcastPayload);
  const guestReceived = await sendAndRecvOn(hostSocket, guestSocket, broadcast, ctx.ports.udpPort);
  assert.ok(guestReceived, 'Guest 应收到广播中继');
  assert.equal(guestReceived[13], 0xff);
  assert.deepEqual(guestReceived.subarray(14), broadcastPayload);
  await assertNoPacket(hostSocket, 200);

  // --- 伪造 src_peer_id：Guest 的 socket 声明自己是 Host(0)
  const spoofed = buildRelayData(host.code, 0, 1, Buffer.from('spoofed', 'utf8'));
  guestSocket.send(spoofed, ctx.ports.udpPort, '127.0.0.1');
  await assertNoPacket(hostSocket, 300);
  await assertNoPacket(guestSocket, 100);

  // --- 超长包（14 + 1401 = 1415 > 1414）静默丢弃
  const oversize = buildRelayData(host.code, 0, 1, Buffer.alloc(1401, 0x41));
  assert.equal(oversize.length, 1415);
  hostSocket.send(oversize, ctx.ports.udpPort, '127.0.0.1');
  await assertNoPacket(guestSocket, 300);

  // --- 边界合法包（14 + 1400 = 1414）应转发
  const boundary = buildRelayData(host.code, 0, 1, Buffer.alloc(1400, 0x42));
  assert.equal(boundary.length, 1414);
  const boundaryReceived = await sendAndRecvOn(hostSocket, guestSocket, boundary, ctx.ports.udpPort);
  assert.ok(boundaryReceived, '1414 字节的包应被转发');
  assert.equal(boundaryReceived.length, 1414);

  // --- 统计计数：单播 1 + 广播 1 + 边界 1
  const health = await ctx.http('GET', '/health');
  const match = /^ok rooms=1 peers=2 relay_packets=(\d+) udp_port=(\d+)$/.exec(health.body.trim());
  assert.ok(match, `health 行格式异常: ${health.body}`);
  assert.equal(Number(match[1]), 3);
});

test('UDP: 未注册 RELAY_HELLO 的发送方被丢弃', async (t) => {
  const ctx = await startServer(t);
  const host = await createRoom(ctx, { lip: '-', lport: 0 });
  await joinRoom(ctx, host.code, { lip: '-', lport: 0 });

  const stranger = await udpClient(t);
  const target = await udpClient(t);

  // 直接发送 RELAY_DATA，未做 RELAY_HELLO 绑定
  const packet = buildRelayData(host.code, 0, 1, Buffer.from('no-hello', 'utf8'));
  const received = await sendAndRecv(stranger, packet, ctx.ports.udpPort, 400);
  assert.equal(received, null);
  await assertNoPacket(target, 100);
});

// ---------------------------------------------------------------------------
// g) Phase 4：公开大厅 GET /rooms（新增用例，不影响上述 Phase 1 用例）
// ---------------------------------------------------------------------------

/**
 * 带扩展 query 的建房辅助（public/name 等），仅新增用例使用。
 * @param {{ http: Function }} ctx
 * @param {string} extra 追加到 query 末尾的片段（以 & 开头）
 * @param {{ ip?: string, port?: number, v?: string }} [addr]
 */
async function createRoomEx(ctx, extra = '', addr = {}) {
  const ip = addr.ip ?? '203.0.113.10';
  const port = addr.port ?? 41000;
  const v = addr.v ?? '1';

  const res = await ctx.http(
    'POST',
    `/create?ip=${encodeURIComponent(ip)}&port=${port}&v=${encodeURIComponent(v)}${extra}`,
  );
  assert.equal(res.status, 200, `create failed: ${res.status} ${res.body}`);
  return res.parsed.fields;
}

/**
 * 从 /rooms 响应中取出指定房间码所在行的名称（保持原样，含空格）。
 * @param {string} body
 * @param {string} code
 */
function roomNameOf(body, code) {
  const line = body.split('\n').find((item) => item.startsWith(`room ${code} `));
  assert.ok(line, `大厅响应中缺少房间 ${code}: ${JSON.stringify(body)}`);
  const parts = line.split(' ');
  assert.equal(parts.length >= 4, true, `大厅行格式异常: ${line}`);
  return parts.slice(3).join(' ');
}

test('HTTP: GET /rooms 只列公开、未满、版本匹配的房间', async (t) => {
  const ctx = await startServer(t);
  const { http } = ctx;

  // 无任何房间 -> none
  const empty = await http('GET', '/rooms?v=1');
  assert.equal(empty.status, 200);
  assert.equal(empty.body, 'none\n');
  assert.equal(empty.headers['content-type'], 'text/plain; charset=utf-8');

  const publicV1 = await createRoomEx(ctx, '&public=1&name=Alpha', { v: '1' });
  const privateV1 = await createRoomEx(ctx, '&name=Hidden', { v: '1' });
  const publicV2 = await createRoomEx(ctx, '&public=1&name=Bravo', { v: '2' });
  // 只有字面 "1" 才算公开：public=0 / public=true 均按私有处理
  const zeroV1 = await createRoomEx(ctx, '&public=0&name=Zero', { v: '1' });
  const textV1 = await createRoomEx(ctx, '&public=true&name=Text', { v: '1' });

  // 私有房间 / 其它版本 / 非 "1" 的 public 都不应出现
  const listingV1 = await http('GET', '/rooms?v=1');
  assert.equal(listingV1.status, 200);
  assert.equal(listingV1.body, `room ${publicV1.code} 1/8 Alpha\n`);
  for (const code of [privateV1.code, publicV2.code, zeroV1.code, textV1.code]) {
    assert.equal(listingV1.body.includes(code), false, `不应列出 ${code}`);
  }

  // 版本过滤：v=2 只看到 Bravo
  const listingV2 = await http('GET', '/rooms?v=2');
  assert.equal(listingV2.body, `room ${publicV2.code} 1/8 Bravo\n`);

  // 不传 v 只匹配无版本号的房间（本用例房间都有版本号）-> none
  assert.equal((await http('GET', '/rooms')).body, 'none\n');
  // 未出现过的版本 -> none
  assert.equal((await http('GET', '/rooms?v=99')).body, 'none\n');

  // Guest 加入后人数从 1/8 变为 2/8
  const joined = await joinRoom(ctx, publicV1.code, { v: '1' });
  assert.equal(joined.res.status, 200);
  assert.equal((await http('GET', '/rooms?v=1')).body, `room ${publicV1.code} 2/8 Alpha\n`);

  // 灌满（Host + 7 Guest = 8/8）后从大厅消失
  for (let i = 2; i <= 7; i += 1) {
    const extraGuest = await joinRoom(ctx, publicV1.code, {
      ip: `203.0.113.${40 + i}`,
      port: 45000 + i,
      lip: '-',
      lport: 0,
      v: '1',
    });
    assert.equal(extraGuest.res.status, 200, `guest ${i} should join`);
  }

  assert.equal((await http('GET', '/rooms?v=1')).body, 'none\n');

  // 只接受 GET / HEAD
  const wrongMethod = await http('PUT', '/rooms?v=1');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.body, 'error method\n');
});

test('HTTP: /create 房间名过滤控制字符、截断 32 字符、缺省 Room', async (t) => {
  const ctx = await startServer(t);
  const { http } = ctx;

  // \t \r \n 被过滤，不会注入额外响应行
  const injected = await createRoomEx(ctx, `&public=1&name=${encodeURIComponent('A\tB\r\nC')}`);
  // 完全不传 name -> 默认 "Room"
  const defaulted = await createRoomEx(ctx, '&public=1');
  // 超长名截断到 32 个字符
  const truncated = await createRoomEx(ctx, `&public=1&name=${'X'.repeat(40)}`);
  // 纯空白 -> 默认 "Room"
  const blank = await createRoomEx(ctx, `&public=1&name=${encodeURIComponent('   ')}`);
  // 含空格的名字原样保留
  const spaced = await createRoomEx(ctx, `&public=1&name=${encodeURIComponent('My Room')}`);

  const listing = await http('GET', '/rooms?v=1');
  assert.equal(listing.status, 200);

  // 每个房间仍是一行，没有被 \r\n 拆行
  assert.equal(listing.body.trimEnd().split('\n').length, 5);

  assert.equal(roomNameOf(listing.body, injected.code), 'ABC');
  assert.equal(roomNameOf(listing.body, defaulted.code), 'Room');
  assert.equal(roomNameOf(listing.body, truncated.code), 'X'.repeat(32));
  assert.equal(roomNameOf(listing.body, blank.code), 'Room');
  assert.equal(roomNameOf(listing.body, spaced.code), 'My Room');

  // 行格式严格为 `room <code> <peers>/<max> <name>`
  const firstLine = listing.body.split('\n')[0];
  assert.match(firstLine, /^room [A-Z2-9]{6} 1\/8 /);
});

test('HTTP: 超过 httpRateLimitPerMin 返回 429 error rate_limit', async (t) => {
  // 独立实例（限流 3 次/分钟），不影响其它用例的默认 120 次配额
  const server = createServer({
    host: '127.0.0.1',
    httpPort: 0,
    udpPort: 0,
    httpRateLimitPerMin: 3,
  });
  const ports = await server.start();
  t.after(async () => { await server.stop(); });

  const http = (method, path) => httpRequest(ports.httpPort, method, path);

  for (let i = 0; i < 3; i += 1) {
    const allowed = await http('POST', `/create?ip=203.0.113.${10 + i}&port=${41000 + i}&v=1`);
    assert.equal(allowed.status, 200, `第 ${i + 1} 次请求应放行: ${allowed.body}`);
  }

  // 第 4 次起超限：任意路径都是 429 error rate_limit
  const limited = await http('POST', '/create?ip=203.0.113.99&port=41999&v=1');
  assert.equal(limited.status, 429);
  assert.equal(limited.body, 'error rate_limit\n');
  assert.equal(limited.headers['content-type'], 'text/plain; charset=utf-8');

  const healthLimited = await http('GET', '/health');
  assert.equal(healthLimited.status, 429);

  // 被拒的请求没有创建房间
  assert.equal(server.store.roomCount, 3);
  assert.equal(server.store.peerCount, 3);
  assert.equal(server.httpRateLimiter.rejected, 2);
  assert.equal(server.httpRateLimiter.allowed, 3);
});
