// Word Ladder 対戦サーバーの自動テスト（node --test apps/ladder/server.test.js）
// 時間は短くして動かす。全モード × 2〜8人と、ルールの細かい場面を確かめる
'use strict';
process.env.LADDER_START_MS = '30';
process.env.LADDER_NEXT_MS = '30';
process.env.LADDER_DROP_MS = '700';
process.env.LADDER_RATE = '1000000';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { server, rooms, autoSec } = require('./server.js');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const ACC = {}; for (const n of Object.keys(DATA.words)) ACC[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACC[w.length] && ACC[w.length].has(w);
function nbrs(w) { const o = []; for (let i = 0; i < w.length; i++) for (const c of 'abcdefghijklmnopqrstuvwxyz') { if (c === w[i]) continue; const v = w.slice(0, i) + c + w.slice(i + 1); if (isWord(v)) o.push(v); } return o; }
function shortest(a, b, avoid = []) {
  const bad = new Set(avoid); const prev = new Map([[a, null]]); const q = [a];
  while (q.length) { const u = q.shift(); if (u === b) break; for (const v of nbrs(u)) if (!prev.has(v) && (!bad.has(v) || v === b)) { prev.set(v, u); q.push(v); } }
  if (!prev.has(b)) return null; const p = []; for (let x = b; x; x = prev.get(x)) p.unshift(x); return p;
}
const fake = (w) => w.slice(0, -1) + (w.at(-1) === 'q' ? 'z' : 'q'); // 1文字違いの、辞書にない語
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let B;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); B = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());

async function call(p, { tok, body, method } = {}) {
  const r = await fetch(B + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return [r.status, await r.json()];
}
// 部屋を作って n 人入れる
async function party(n, settings) {
  const [, a] = await call('/v1/rooms', { body: { name: 'P0', ...settings } });
  const code = a.room.code; const T = [a.token];
  for (let i = 1; i < n; i++) { const [, b] = await call(`/v1/r/${code}/join`, { body: { name: 'P' + i } }); T.push(b.token); }
  return { code, T, room: () => rooms.get(code) };
}
const look = async (g, i = 0) => (await call(`/v1/r/${g.code}?since=0`, { tok: g.T[i] }))[1];
async function readyAll(g) { for (let i = 1; i < g.T.length; i++) await call(`/v1/r/${g.code}/ready`, { tok: g.T[i], body: {} }); }
const tokOf = (g, id) => g.T.find((t) => g.room().players.find((p) => p.token === t)?.id === id);
async function waitPlaying(g) { for (let k = 0; k < 200; k++) { const v = await look(g); if (v.matchOver || (v.status === 'playing' && v.startIn === 0)) return v; await sleep(10); } throw new Error('not playing'); }
// 試合を最後まで動かす。bad：失敗させたい人（名前）
async function playOut(g, { bad = [], limit = 2000 } = {}) {
  let v;
  for (let k = 0; k < limit; k++) {
    v = await waitPlaying(g);
    if (v.matchOver) return v;
    if (v.settings.mode === 'speed') {
      for (const p of v.players) {
        const t = tokOf(g, p.id); if (!t) continue;
        const mv = (await call(`/v1/r/${g.code}?since=0`, { tok: t }))[1];
        if (!mv.chain || mv.status !== 'playing' || (mv.finished || []).includes(p.id)) continue;
        const pa = shortest(mv.chain.at(-1).w, mv.to, mv.chain.map((c) => c.w));
        if (pa) await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: pa[1] } });
      }
      continue;
    }
    const t = tokOf(g, v.turn); const cur = v.chain.at(-1).w;
    const name = v.players.find((p) => p.id === v.turn).name;
    if (bad.includes(name)) { await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: fake(cur) } }); continue; }
    const pa = shortest(cur, v.to, v.chain.map((c) => c.w));
    await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: pa ? pa[1] : nbrs(cur).find((w) => !v.chain.some((c) => c.w === w)) || fake(cur) } });
  }
  throw new Error('match did not end');
}

// ── 全モード × 人数 ──
for (const mode of ['turn', 'survival', 'speed', 'team']) {
  for (let n = 2; n <= 8; n++) {
    if (mode === 'team' && (n < 4 || n % 2)) continue;
    test(`${mode} ${n}人：開始から試合終了まで進む`, async () => {
      const strict = mode === 'survival' ? 'strict' : 'normal';
      const g = await party(n, { mode, maxPlayers: n, len: 4, level: 1, rounds: 3, rule: strict });
      const [s0, e] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
      assert.equal(s0, 409); assert.equal(e.error, 'notReady');
      await readyAll(g);
      const [s1, v1] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
      assert.equal(s1, 200, JSON.stringify(v1));
      assert.equal(v1.turnSec, autoSec(n));
      // survival は全員が完璧だと終わらないので、P1 以外は辞書にない語を出す（Strict なので失敗）
      const bad = mode === 'survival' ? Array.from({ length: n }, (_, i) => 'P' + i).filter((x) => x !== 'P1') : [];
      const v = await playOut(g, { bad });
      assert.ok(v.matchOver);
      if (mode === 'survival') assert.deepEqual(v.winner.ids, [v.players.find((p) => p.name === 'P1').id]);
      else assert.ok(v.winner.ids.length >= 1);
      if (mode === 'team') assert.ok(v.winner.team === 0 || v.winner.team === 1 || v.winner.team === 'both');
      if (mode !== 'survival') assert.ok(v.round >= 3, `round ${v.round}`); // 全ラウンドを遊ぶ
    });
  }
}

// ── ルールの細かい場面 ──
test('人数で標準の持ち時間が変わり、ホストは変えられる', async () => {
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map(autoSec), [30, 20, 20, 15, 15, 10, 10]);
  const g = await party(3, { mode: 'turn', maxPlayers: 3, turnSec: 60 });
  await readyAll(g);
  const [, v] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  assert.equal(v.turnSec, 60);
});

test('設定やチームが変わると Ready が外れる。試合中は外せない', async () => {
  const g = await party(4, { mode: 'team', maxPlayers: 4 });
  await readyAll(g);
  assert.ok((await look(g)).players.slice(1).every((p) => p.ready));
  await call(`/v1/r/${g.code}/settings`, { tok: g.T[0], body: { rounds: 5 } });
  assert.ok((await look(g)).players.slice(1).every((p) => !p.ready));
  await readyAll(g);
  const v0 = await look(g);
  await call(`/v1/r/${g.code}/team`, { tok: g.T[0], body: { id: v0.players[1].id, team: 0 } });
  const v1 = await look(g);
  assert.equal(v1.settings.teamPick, 'manual');
  assert.ok(v1.players.slice(1).every((p) => !p.ready));
  // 手動でチームがそろっていないと始められない
  await readyAll(g);
  const [s, e] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  assert.equal(s, 409); assert.equal(e.error, 'unevenTeams');
  for (const [i, t] of [[0, 0], [1, 0], [2, 1], [3, 1]]) await call(`/v1/r/${g.code}/team`, { tok: g.T[0], body: { id: v0.players[i].id, team: t } });
  await readyAll(g);
  const [s2] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  assert.equal(s2, 200);
  const [s3] = await call(`/v1/r/${g.code}/kick`, { tok: g.T[0], body: { id: v0.players[1].id } });
  assert.equal(s3, 403);
  const v2 = await look(g);
  assert.deepEqual(v2.players.map((p) => p.team), [0, 0, 1, 1]);
});

test('問題のない組み合わせは選べない（3文字の難易度5 → 選べる難易度に直る）', async () => {
  const g = await party(2, { len: 3, level: 5 });
  const v = await look(g);
  assert.ok(v.levels[3].includes(v.settings.level));
  assert.ok(!v.levels[3].includes(5));
});

test('Speed Race では Strict を選べない', async () => {
  const g = await party(2, { mode: 'speed', rule: 'strict' });
  assert.equal((await look(g)).settings.rule, 'normal');
});

test('Normal：辞書にない語は入れ直しで残り時間 −2秒。Strict：即失敗', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, turnSec: 30, rule: 'normal' });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  let v = await waitPlaying(g);
  const t = tokOf(g, v.turn);
  const before = g.room().deadline;
  const [s, e] = await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: fake(v.chain.at(-1).w) } });
  assert.equal(s, 400); assert.equal(e.error, 'notWord'); assert.equal(e.penalty, 2000);
  assert.equal(g.room().deadline, before - 2000);
  const [s2, e2] = await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: v.chain.at(-1).w } });
  assert.equal(s2, 400); assert.equal(e2.error, 'oneLetter'); // 同じ語（変えていない）は送れない形
  assert.equal(g.room().deadline, before - 2000); // こちらは罰なし
  v = await look(g); assert.equal(v.turn, g.room().turn); // 手番は変わらない

  const h = await party(3, { mode: 'turn', maxPlayers: 3, rule: 'strict' });
  await readyAll(h); await call(`/v1/r/${h.code}/start`, { tok: h.T[0], body: {} });
  const w = await waitPlaying(h);
  await call(`/v1/r/${h.code}/move`, { tok: tokOf(h, w.turn), body: { word: fake(w.chain.at(-1).w) } });
  const w2 = await look(h);
  assert.ok(w2.players.find((p) => p.id === w.turn).out);
  assert.notEqual(w2.turn, w.turn);
});

test('Speed Race：誤回答で記録時間 +2秒。罰も含めて一番早い人が勝つ', async () => {
  const g = await party(2, { mode: 'speed', maxPlayers: 2, rounds: 1 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room(); const [a, b] = R.players;
  // a は3回まちがえてから解く。b は少しあとに解く → 罰を足すと b が早い
  for (let i = 0; i < 3; i++) { const [s, e] = await call(`/v1/r/${g.code}/move`, { tok: a.token, body: { word: fake(R.chains[a.id].at(-1).w) } }); assert.equal(e.penalty, 2000); }
  assert.equal(R.pen[a.id], 6000);
  for (const w of shortest(R.from, R.to).slice(1)) await call(`/v1/r/${g.code}/move`, { tok: a.token, body: { word: w } });
  assert.ok(R.fin[a.id]);
  await sleep(150);
  for (const w of shortest(R.from, R.to).slice(1)) await call(`/v1/r/${g.code}/move`, { tok: b.token, body: { word: w } });
  for (let k = 0; k < 100 && !R.matchOver && R.playoff === 0; k++) await sleep(20);
  assert.equal(R.result.winner, b.id);
});

test('Speed Race：全員時間切れのラウンドは勝者なし', async () => {
  const g = await party(2, { mode: 'speed', maxPlayers: 2, rounds: 3 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room(); R.deadline = Date.now() - 1000; R.limitMs = 1; // 時間切れにする
  await look(g);
  assert.equal(R.status, 'between');
  assert.equal(R.result.winner, null);
  assert.ok(R.players.every((p) => p.score === 0));
});

// 使える手がない単語（4文字）を探す
function deadEnd(len = 4) { for (const w of ACC[len]) { const nb = nbrs(w); if (nb.length === 1) return [nb[0], w]; } return null; }

test('Survival：行き止まりでは手番の人だけハートを失い、新しい問題になる', async () => {
  const g = await party(3, { mode: 'survival', maxPlayers: 3, len: 4 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  const v = await waitPlaying(g);
  const R = g.room(); const [x, dead] = deadEnd(4);
  // 今の語を x にして、手番の人に dead（行き止まり）を打たせる
  R.chain = [{ w: x, by: null, at: -1 }]; R.to = 'zzzz';
  const mover = v.turn; const no = R.puzzleNo;
  await call(`/v1/r/${g.code}/move`, { tok: tokOf(g, mover), body: { word: dead } });
  const lives = Object.fromEntries(R.players.map((p) => [p.id, p.lives]));
  const victim = R.lastFail.id;
  assert.equal(R.lastFail.reason, 'stuck');
  assert.equal(lives[victim], 2);
  assert.equal(Object.values(lives).filter((l) => l === 3).length, 2); // ほかの2人は減らない
  assert.equal(R.puzzleNo, no + 1); // 新しい問題
  assert.notEqual(R.turn, victim);
});

test('Turn Battle：行き止まりの人は休み、残りで新しい問題・同じラウンドを続ける', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, len: 4 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  const v = await waitPlaying(g);
  const R = g.room(); const [x, dead] = deadEnd(4);
  R.chain = [{ w: x, by: null, at: -1 }]; R.to = 'zzzz';
  const round = R.round;
  await call(`/v1/r/${g.code}/move`, { tok: tokOf(g, v.turn), body: { word: dead } });
  assert.equal(R.round, round);
  assert.equal(R.status, 'playing');
  assert.equal(R.players.filter((p) => p.out).length, 1);
  assert.equal(R.chain.length, 1); // 新しい問題
});

test('同点なら同点の人だけで決勝（最大3回、決まらなければ同率優勝）', async () => {
  const g = await party(3, { mode: 'speed', maxPlayers: 3, rounds: 1 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room();
  // 1ラウンド目を勝者なしにする → 3人とも0勝で同点 → 決勝
  R.deadline = Date.now() - 1000; R.limitMs = 1; await look(g);
  assert.equal(R.playoff, 1);
  assert.equal(R.playoffIds.length, 3);
  for (let k = 2; k <= 4; k++) {
    await waitPlaying(g);
    R.deadline = Date.now() - 1000; R.limitMs = 1; await look(g);
  }
  assert.ok(R.matchOver);
  assert.equal(R.winner.ids.length, 3); // 同率優勝
});

test('Turn Battle：勝ち数が同じ2人だけが決勝に出る', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, rounds: 3 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room(); const [a, b, c] = R.players;
  a.score = 1; b.score = 1; c.score = 0; R.round = 3;
  // このラウンドを c が勝つと 1-1-1 の三つ巴になるので、a に勝たせて a 2勝で優勝……ではなく同点を作る
  a.score = 1; b.score = 2; c.score = 0; // b が勝つと3勝で単独、ここでは a が勝って 2-2 にする
  R.chain = [{ w: R.from, by: null, at: -1 }];
  const path = shortest(R.from, R.to);
  // a が最後の1手を打てるように、手番を a にして1手前の語から始める
  R.chain = path.slice(0, -1).map((w) => ({ w, by: null, at: -1 })); R.turn = a.id;
  await call(`/v1/r/${g.code}/move`, { tok: a.token, body: { word: path.at(-1) } });
  assert.equal(R.playoff, 1);
  assert.deepEqual(R.playoffIds.sort(), [a.id, b.id].sort());
  await waitPlaying(g);
  assert.ok(!c.out && !c.elim && !R.playoffIds.includes(c.id)); // c は観戦
  const v = await call(`/v1/r/${g.code}/move`, { tok: c.token, body: { word: 'abcd' } });
  assert.equal(v[0], 409);
});

test('30秒（テストでは0.7秒）を超えて通信のない人は途中退出。Team は残りで続け、0人で相手チームの勝ち', async () => {
  const g = await party(4, { mode: 'team', maxPlayers: 4, rounds: 10 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room();
  const teamB = R.players.filter((p) => p.team === 1);
  // チームBの1人目だけ黙る
  const quiet = teamB[0];
  for (let k = 0; k < 12; k++) { for (const p of R.players) if (p !== quiet) await call(`/v1/r/${g.code}?since=${R.rev}`.replace(/since=\d+/, 'since=0'), { tok: p.token }); await sleep(100); }
  assert.ok(quiet.dropped && quiet.elim);
  assert.ok(!R.matchOver);
  // 残りのBも黙る → Bが0人 → Aの勝ち
  const quiet2 = teamB[1];
  for (let k = 0; k < 12; k++) { for (const p of R.players) if (p.team === 0) await call(`/v1/r/${g.code}?since=0`, { tok: p.token }); await sleep(100); }
  assert.ok(quiet2.dropped);
  assert.ok(R.matchOver);
  assert.equal(R.winner.team, 0);
});

test('30秒以内に戻れば同じ席で続けられる', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, rounds: 10 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room(); const p1 = R.players[1];
  for (let k = 0; k < 4; k++) { await call(`/v1/r/${g.code}?since=0`, { tok: g.T[0] }); await sleep(100); }
  const [s, v] = await call(`/v1/r/${g.code}?since=0`, { tok: g.T[1] }); // 0.4秒後に戻る
  assert.equal(s, 200); assert.equal(v.me, p1.id); assert.ok(!p1.dropped);
});

test('Speed Race：通信が切れた人は失格', async () => {
  const g = await party(3, { mode: 'speed', maxPlayers: 3, rounds: 3 });
  await readyAll(g); await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  await waitPlaying(g);
  const R = g.room(); const q = R.players[2];
  for (let k = 0; k < 10; k++) { for (const t of g.T.slice(0, 2)) await call(`/v1/r/${g.code}?since=0`, { tok: t }); await sleep(100); }
  assert.ok(q.elim && q.dropped);
  assert.ok(!(q.id in R.chains));
});
