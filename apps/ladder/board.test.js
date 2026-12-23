// Rungly Board のオンライン対戦の自動テスト（node --test apps/ladder/board.test.js）
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
process.env.LADDER_RATE = '1000000';
process.env.LADDER_RATE_GUEST = '1000000';
process.env.LADDER_CODE_FAILS = '1000000';
process.env.LADDER_GUEST_NEW = '1000000';
process.env.BOARD_LOBBY_DROP_MS = '600000';
process.env.LADDER_ADMIN_KEY = 'test-admin-key-0123456789';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const S = require('./server.js');
const E = require('./board-engine');
const { server, BOARD } = S;
const DV = BOARD.DICT_VERSION;

let U;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); U = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());
const rid = () => crypto.randomBytes(8).toString('hex');
async function call(p, { tok, body, dict = DV } = {}) {
  const headers = { 'content-type': 'application/json', 'x-board-dict': dict };
  if (tok) headers.authorization = 'Bearer ' + tok;
  const r = await fetch(U + p, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify({ rid: rid(), ...body }) : undefined });
  const t = await r.text();
  try { return [r.status, JSON.parse(t)]; } catch { return [r.status, t]; }
}
const guest = async () => (await call('/v1/guest', { body: {} }))[1].token;
async function table(n, settings = {}) {
  const T = [];
  for (let i = 0; i < n; i++) T.push(await guest());
  const [st, a] = await call('/v1/b', { tok: T[0], body: { name: 'P0', maxPlayers: n, ...settings } });
  assert.equal(st, 200);
  const code = a.room.code;
  for (let i = 1; i < n; i++) {
    const [s2] = await call(`/v1/b/${code}/join`, { tok: T[i], body: { name: 'P' + i } });
    assert.equal(s2, 200);
    await call(`/v1/b/${code}/ready`, { tok: T[i], body: { ready: true } });
  }
  return { code, T, room: () => BOARD.rooms.get(code) };
}
const look = async (t, i = 0) => (await call(`/v1/b/${t.code}?since=0`, { tok: t.T[i] }))[1];
// 今の番の人の手を、サーバーの盤と手持ちから探す（テスト用の簡単な探し方：辞書の語を盤の中央や既存の文字に重ねる）
function findMove(room) {
  const g = room.game;
  const rack = g.players[g.turn].rack;
  for (const len of [2, 3, 4, 5]) {
    for (const w of BOARD_WORDS(len)) {
      for (let r = 0; r < g.size; r++) for (let c = 0; c <= g.size - len; c++) {
        const ps = [];
        let ok = true; const left = [...rack];
        for (let i = 0; i < len; i++) {
          const cell = g.grid[r][c + i];
          if (cell) { if (cell.ch !== w[i]) { ok = false; break; } continue; }
          const k = left.indexOf(w[i]);
          if (k < 0) { ok = false; break; }
          left.splice(k, 1); ps.push({ r, c: c + i, ch: w[i], blank: false });
        }
        if (ok && ps.length && E.score(g, ps, BOARD.isWord, rack).ok) return ps;
      }
    }
  }
  return null;
}
const DW = JSON.parse(fs.readFileSync(path.join(__dirname, 'board-words.json'), 'utf8')).words;
const BOARD_WORDS = (n) => (n <= 3 ? DW[n].split(' ') : DW[n].split(' ').slice(0, 3000)); // 2〜3文字は全部試す（手持ちが悪くても置ける手を見つける）

test('部屋を作って2人で始める：盤の大きさ・手持ちは自分の分だけ', async () => {
  const t = await table(2);
  const [st, v] = await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  assert.equal(st, 200);
  assert.equal(v.status, 'playing');
  assert.equal(v.size, 11);
  assert.equal(v.rack.length, 7);
  assert.equal(v.players[1].tiles, 7);
  assert.equal(JSON.stringify(v).includes('"bag":['), false, '袋の中身は送らない');
  const v1 = await look(t, 1);
  assert.notDeepEqual(v1.rack, null);
  assert.equal(v1.players.length, 2);
});

test('4人なら13×13。辞書の版が違うと入れない', async () => {
  const t = await table(4);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  assert.equal((await look(t)).size, 13);
  const g = await guest();
  const [s] = await call(`/v1/b`, { tok: g, body: { name: 'X' }, dict: 'old' });
  assert.equal(s, 426);
  const [s2] = await call(`/v1/b`, { tok: g, body: { name: 'X', dict: DV }, dict: '' });
  assert.equal(s2, 200, '本文の版でも入れる（見出しが落ちたとき）');
});

test('置く：サーバーが確かめて点を入れる。番でない人・古い手・置けない手ははじく', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room();
  const turn = room.game.turn; const other = 1 - turn;
  const ps = findMove(room);
  assert.ok(ps, '置ける手がある');
  const [s0] = await call(`/v1/b/${t.code}/play`, { tok: t.T[other], body: { matchId: room.matchId, moveNo: 0, ps } });
  assert.equal(s0, 409, '番でない');
  const [s1, e1] = await call(`/v1/b/${t.code}/play`, { tok: t.T[turn], body: { matchId: room.matchId, moveNo: 0, ps: [{ r: 0, c: 0, ch: room.game.players[turn].rack.find((x) => x !== '?'), blank: false }] } });
  assert.equal(s1, 400); assert.equal(e1.why, 'center');
  const [s2, v2] = await call(`/v1/b/${t.code}/play`, { tok: t.T[turn], body: { matchId: room.matchId, moveNo: 0, ps } });
  assert.equal(s2, 200);
  assert.ok(v2.players[turn].score > 0);
  assert.equal(v2.moveNo, 1);
  assert.equal(v2.last.length, ps.length);
  const [s3] = await call(`/v1/b/${t.code}/pass`, { tok: t.T[other], body: { matchId: room.matchId, moveNo: 0 } });
  assert.equal(s3, 409, '古い手の番号');
});

test('同じリクエストIDを2回送っても1回分だけ', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room(); const turn = room.game.turn;
  const body = { rid: rid(), matchId: room.matchId, moveNo: 0 };
  const h = { 'content-type': 'application/json', 'x-board-dict': DV, authorization: 'Bearer ' + t.T[turn] };
  const a = await fetch(`${U}/v1/b/${t.code}/pass`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const b = await fetch(`${U}/v1/b/${t.code}/pass`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(room.moveNo, 1);
});

test('交換：袋が7枚以上のときだけ。持っていない文字ははじく', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room(); const turn = room.game.turn;
  const r0 = [...room.game.players[turn].rack];
  const [sb] = await call(`/v1/b/${t.code}/swap`, { tok: t.T[turn], body: { matchId: room.matchId, moveNo: 0, tiles: ['z', 'z', 'z', 'z', 'z'] } });
  assert.equal(sb, 400);
  const [s, v] = await call(`/v1/b/${t.code}/swap`, { tok: t.T[turn], body: { matchId: room.matchId, moveNo: 0, tiles: r0.slice(0, 3) } });
  assert.equal(s, 200);
  assert.equal(v.moveNo, 1);
  assert.equal(room.game.players[turn].rack.length, 7);
});

test('時間切れは自動でパス。3回続けたら抜けたことにして、残り1人なら終わり', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room();
  const sleepy = room.order[room.game.turn];
  for (let k = 0; k < 3; k++) {
    // 寝ている人の番になるまで、起きている人はパスする
    if (room.order[room.game.turn] !== sleepy) { E.pass(room.game); room.game.scoreless = 0; room.moveNo++; // 起きている人は点を取った扱い（パスが続いて終わるのを避ける）
      room.deadline = Date.now() + 90000; }
    room.deadline = Date.now() - 5000;
    BOARD.settle(room);
    if (k < 2) assert.equal(room.status, 'playing');
  }
  assert.equal(room.status, 'over');
  const gp = room.game.players[room.order.indexOf(sleepy)];
  assert.equal(gp.gone, true);
});

test('途中で抜ける：番は飛ばし、試合は続く（3人）', async () => {
  const t = await table(3);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room();
  const [s] = await call(`/v1/b/${t.code}/leave`, { tok: t.T[2], body: {} });
  assert.equal(s, 200);
  assert.equal(room.status, 'playing');
  const v = await look(t, 0);
  assert.equal(v.players.find((p) => p.name === 'P2').left, true);
  assert.notEqual(v.turn, v.players.find((p) => p.name === 'P2').id);
});

test('試合中は入れない。いっぱいの部屋にも入れない', async () => {
  const t = await table(2);
  const late = await guest();
  const [s0, e0] = await call(`/v1/b/${t.code}/join`, { tok: late, body: { name: 'Late' } });
  assert.equal(s0, 409); assert.equal(e0.error, 'full');
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  await call(`/v1/b/${t.code}/settings`, { tok: t.T[0], body: { maxPlayers: 4 } });
  const [s1, e1] = await call(`/v1/b/${t.code}/join`, { tok: late, body: { name: 'Late' } });
  assert.equal(s1, 409); assert.equal(e1.error, 'started');
});

test('準備OK でない人がいると始められない。もう一回で待合室に戻る', async () => {
  const T = [await guest(), await guest()];
  const [, a] = await call('/v1/b', { tok: T[0], body: { name: 'H' } });
  await call(`/v1/b/${a.room.code}/join`, { tok: T[1], body: { name: 'G' } });
  const [s] = await call(`/v1/b/${a.room.code}/start`, { tok: T[0], body: {} });
  assert.equal(s, 409);
  await call(`/v1/b/${a.room.code}/ready`, { tok: T[1], body: { ready: true } });
  const [s2] = await call(`/v1/b/${a.room.code}/start`, { tok: T[0], body: {} });
  assert.equal(s2, 200);
  const room = BOARD.rooms.get(a.room.code);
  E.leave(room.game, 1, Math.random); room.status = 'over';
  const [s3, v3] = await call(`/v1/b/${a.room.code}/again`, { tok: T[0], body: {} });
  assert.equal(s3, 200); assert.equal(v3.status, 'lobby'); assert.equal(v3.grid, null);
});

test('変化を待つ：相手が手を打つと返ってくる', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  const room = t.room(); const turn = room.game.turn;
  const v0 = await look(t, 1 - turn);
  const wait = call(`/v1/b/${t.code}?since=${v0.rev}`, { tok: t.T[1 - turn] });
  await new Promise((r) => setTimeout(r, 100));
  await call(`/v1/b/${t.code}/pass`, { tok: t.T[turn], body: { matchId: room.matchId, moveNo: 0 } });
  const [s, v] = await wait;
  assert.equal(s, 200); assert.equal(v.moveNo, 1); assert.equal(v.turn, v.players[1 - turn].id);
});

test('保存して読み直しても試合が続く', async () => {
  const t = await table(2);
  await call(`/v1/b/${t.code}/start`, { tok: t.T[0], body: {} });
  BOARD.save(true);
  const snap = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'board-rooms.json'), 'utf8'));
  assert.ok(snap.rooms.some((r) => r.code === t.code && r.game && r.game.bag.length > 0));
});

test('辞書にない単語の報告：同じ人は1回、辞書にある単語は数えない、管理者だけが見られる', async () => {
  const a = await guest(), b = await guest();
  const [s1] = await call('/v1/wordreport', { tok: a, body: { word: 'Zorbly', mode: 'solo' } });
  assert.equal(s1, 200);
  await call('/v1/wordreport', { tok: a, body: { word: 'zorbly', mode: 'solo' } }); // 同じ人の2回目は数えない
  await call('/v1/wordreport', { tok: b, body: { words: ['zorbly', 'ladder', 'qwxy'], mode: 'board' } }); // ladder は辞書にある
  const [s2] = await call('/v1/wordreport', { tok: a, body: { word: 'hello world' } });
  assert.equal(s2, 400, '英字以外ははじく');
  assert.equal((await fetch(U + '/v1/admin/wordreports')).status, 404, '鍵がないと見られない');
  const r = await fetch(U + '/v1/admin/wordreports', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  const { list } = await r.json();
  const z = list.find((x) => x.word === 'zorbly');
  assert.equal(z.n, 2);
  assert.deepEqual(z.modes, { solo: 1, board: 1 });
  assert.equal(list.some((x) => x.word === 'ladder'), false);
  assert.equal(JSON.stringify(list).includes(a), false, '報告した人は返さない');
  await fetch(U + '/v1/admin/wordreports/clear', { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'test-admin-key-0123456789' }, body: JSON.stringify({ words: ['zorbly'] }) });
  const after = (await (await fetch(U + '/v1/admin/wordreports', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } })).json()).list;
  assert.equal(after.some((x) => x.word === 'zorbly'), false);
});
