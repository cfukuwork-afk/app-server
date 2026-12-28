// node --test apps/geohide/server.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'geohide-'));
process.env.GEOHIDE_COUNT_MS = '50';
process.env.GEOHIDE_HIDE_MS = '400';
const { server, state } = require('./server.js');

let base;
test.before(() => new Promise((ok) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; ok(); })));
test.after(() => server.close());
const A = 'aaaaaaaaaaaaaaaaaaaaaaaa', B = 'bbbbbbbbbbbbbbbbbbbbbbbb', C = 'cccccccccccccccccccccccc';
const call = async (who, method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: 'Bearer ' + who, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json()) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('ゲストIDがないと使えない', async () => {
  const r = await fetch(base + '/v1/quick', { method: 'POST' });
  assert.equal(r.status, 401);
});

test('ランダム対戦：2人がそろうと同じ試合に入り、先に見つけた人が勝つ', async () => {
  assert.equal((await call(A, 'POST', '/v1/quick')).waiting, true);
  const b = await call(B, 'POST', '/v1/quick');
  assert.ok(b.game);
  const a = await call(A, 'GET', '/v1/quick');
  assert.equal(a.game, b.game);
  const id = b.game;
  await sleep(80);
  let v = await call(A, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.phase, 'play');
  assert.ok(v.photo0 && v.photo0.latitudeDelta > 0);
  assert.equal(v.result, undefined);
  assert.equal(JSON.stringify(v).includes('target'), false); // 試合中は隠れ場所を返さない
  // 質問は数えて、答えを返す
  const q = await call(A, 'POST', `/v1/g/${id}/ask`, { q: { kind: 'latAbove', lat: 0 } });
  assert.equal(q.status, 'ok'); assert.equal(q.checks, 1);
  assert.equal((await call(A, 'POST', `/v1/g/${id}/ask`, { q: { kind: 'nope' } })).status, 'cantAnswer');
  // ヒントは好きなものを選ぶ。同じものは1回。2人に同じものが出る
  assert.equal((await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'nope' })).status, 409);
  const h1 = await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'street3' });
  assert.ok(h1.street && h1.street.radiusM === 1500 && h1.photo);
  assert.equal((await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'street3' })).status, 409);
  const hb = await call(B, 'POST', `/v1/g/${id}/hint`, { key: 'street3' });
  assert.deepEqual(hb.street, h1.street);
  const h2 = await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'shape' });
  assert.equal(typeof h2.shape, 'string');
  await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'photo05' });
  assert.equal((await call(A, 'POST', `/v1/g/${id}/hint`, { key: 'photo2' })).status, 409); // 3回まで
  // 相手からは数だけ見える
  v = await call(B, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.opp.checks, 1); assert.equal(v.opp.hints, 3);
  // B が隠れ場所ちょうどに刺せば勝ち（テストなのでサーバーの中を見る）
  const t = state.games[id].target;
  const pb = await call(B, 'POST', `/v1/g/${id}/pin`, { p: t });
  assert.equal(pb.phase, 'done'); assert.equal(pb.result.youWin, true);
  const ra = await call(A, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(ra.result.youWin, false); assert.deepEqual(ra.result.target, t);
  // 終わったあとは質問もピンもできない
  assert.equal((await call(A, 'POST', `/v1/g/${id}/pin`, { p: [0, 0] })).error, 'over');
  // 他人は試合を見られない
  assert.equal((await call(C, 'GET', `/v1/g/${id}?since=0`)).status, 403);
});

test('どちらも見つけられなければ、ピンが近い人の勝ち。ピンは1回', async () => {
  await call(A, 'POST', '/v1/quick'); const { game: id } = await call(C, 'POST', '/v1/quick');
  await sleep(80);
  const t = state.games[id].target;
  const near = [t[0] + 0.01, t[1]], far = [t[0] + 0.5, t[1]];
  const a = await call(A, 'POST', `/v1/g/${id}/pin`, { p: far });
  assert.equal(a.phase, 'play'); assert.ok(a.me.pinM > 1000);
  assert.equal((await call(A, 'POST', `/v1/g/${id}/pin`, { p: t })).error, 'pinned');
  const c = await call(C, 'POST', `/v1/g/${id}/pin`, { p: near });
  assert.equal(c.phase, 'done'); assert.equal(c.result.youWin, true); assert.equal(c.result.why, 'pins');
});

test('友達と対戦（duel）：コードで入り、それぞれ隠れて相手の場所を探す', async () => {
  const r = await call(A, 'POST', '/v1/rooms', { mode: 'duel' });
  assert.match(r.code, /^\d{6}$/);
  assert.equal((await call(A, 'POST', `/v1/rooms/${r.code}/join`)).waiting, true);
  const j = await call(B, 'POST', `/v1/rooms/${r.code}/join`);
  assert.ok(j.game);
  assert.equal((await call(A, 'GET', `/v1/rooms/${r.code}`)).game, j.game);
  assert.equal((await call(C, 'POST', `/v1/rooms/${r.code}/join`)).status, 409); // 3人目は入れない
  const id = j.game;
  let v = await call(A, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.phase, 'hide');
  assert.equal((await call(A, 'POST', `/v1/g/${id}/hide`, { p: [-150, 0] })).error, 'onSea'); // 海の上には隠れられない
  assert.equal((await call(A, 'POST', `/v1/g/${id}/hide`, { p: [108, 53.5] })).error, 'onLake'); // バイカル湖
  assert.equal((await call(B, 'GET', `/v1/g/${id}?since=0`)).phase, 'hide');
  await call(A, 'POST', `/v1/g/${id}/hide`, { p: [139.7454, 35.6586] });
  v = await call(B, 'POST', `/v1/g/${id}/hide`, { p: [2.2945, 48.8584] });
  assert.equal(v.phase, 'count');
  await sleep(80);
  // A はパリ（B の場所）を探す
  const q = await call(A, 'POST', `/v1/g/${id}/ask`, { q: { kind: 'cc', cc: 'FR' } });
  assert.equal(q.shown, true);
  const pa = await call(A, 'POST', `/v1/g/${id}/pin`, { p: [2.2946, 48.8584] });
  assert.equal(pa.result.youWin, true);
});

test('duel：隠れる時間が切れたら、隠れていない人はコンピューターが隠す', async () => {
  const r = await call(A, 'POST', '/v1/rooms', { mode: 'duel' });
  const { game: id } = await call(C, 'POST', `/v1/rooms/${r.code}/join`);
  await call(A, 'POST', `/v1/g/${id}/hide`, { p: [0, 10] });
  await sleep(600);
  const v = await call(C, 'GET', `/v1/g/${id}?since=0`);
  assert.ok(v.phase === 'count' || v.phase === 'play');
  assert.ok(Array.isArray(v.me.hidden));
});

test('途中でやめた人の負け', async () => {
  await call(B, 'POST', '/v1/quick'); const { game: id } = await call(C, 'POST', '/v1/quick');
  await sleep(80);
  await call(B, 'POST', `/v1/g/${id}/leave`);
  const v = await call(C, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.result.youWin, true); assert.equal(v.result.why, 'left');
});

test('質問回数：答えられない・決められない質問は数えない。数えるのは答えたときだけ・15回まで', async () => {
  const D = 'dddddddddddddddddddddddd', E = 'eeeeeeeeeeeeeeeeeeeeeeee';
  await call(D, 'POST', '/v1/quick');
  const id = (await call(E, 'POST', '/v1/quick')).game;
  await sleep(80);
  const ask = (q) => call(D, 'POST', `/v1/g/${id}/ask`, { q });
  // 隠れ場所をセルビア（キリル文字が主・ラテン文字も使う）に置いて、決められない答えを出させる
  state.games[id].target = [20.46, 44.82];
  assert.equal((await ask({ kind: 'nope' })).status, 'cantAnswer');
  assert.equal((await ask({ kind: 'coastKm' })).status, 'cantAnswer'); // 距離が無い
  assert.equal((await call(D, 'POST', `/v1/g/${id}/ask`, {})).status, 400);
  const u = await ask({ kind: 'latin' });
  assert.equal(u.status, 'unsure'); assert.equal(u.checks, undefined);
  let v = await call(E, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.opp.checks, 0); // ここまで1回も数えていない
  const ok = await ask({ kind: 'latAbove', lat: 0 });
  assert.equal(ok.status, 'ok'); assert.equal(ok.checks, 1);
  for (let i = 2; i <= 15; i++) assert.equal((await ask({ kind: 'latAbove', lat: i })).checks, i);
  assert.equal((await ask({ kind: 'latAbove', lat: 0 })).status, 409); // 16回目は受け付けない
  v = await call(E, 'GET', `/v1/g/${id}?since=0`);
  assert.equal(v.opp.checks, 15);
});
