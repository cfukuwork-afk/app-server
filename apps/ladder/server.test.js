// Word Ladder 対戦サーバーの自動テスト（node --test apps/ladder/server.test.js）
// 時間は短くして動かす。全モード × 2〜8人、ルールの細かい場面、通信・不正対策（段階4）を確かめる
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
process.env.LADDER_START_MS = '30';
process.env.LADDER_NEXT_MS = '30';
process.env.LADDER_DROP_MS = '700'; // 本番は30秒。テストでは0.7秒
process.env.LADDER_RATE = '1000000';
process.env.LADDER_RATE_GUEST = '1000000';
process.env.LADDER_CODE_FAILS = '1000000';
process.env.LADDER_GUEST_NEW = '1000000';
process.env.LADDER_ADMIN_KEY = 'test-admin-key-0123456789';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-'));
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const S = require('./server.js');
const { server, rooms, autoSec, DICT_VERSION } = S;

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
const rid = () => crypto.randomBytes(8).toString('hex');
function changedAtJs(a, b) { let at = -1; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { if (at >= 0) return -1; at = i; } return at; }

let B;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); B = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());

async function call(p, { tok, body, method, dict = DICT_VERSION, ip } = {}) {
  const headers = { 'content-type': 'application/json', 'x-dict-version': dict };
  if (tok) headers.authorization = 'Bearer ' + tok;
  if (ip) headers['x-forwarded-for'] = ip;
  const m = method || (body ? 'POST' : 'GET');
  const bb = m === 'POST' ? { rid: rid(), ...(body || {}) } : undefined;
  const r = await fetch(B + p, { method: m, headers, body: bb ? JSON.stringify(bb) : undefined });
  const t = await r.text();
  try { return [r.status, JSON.parse(t)]; } catch { return [r.status, t]; }
}
const guest = async () => (await call('/v1/guest', { body: {} }))[1].token;
async function party(n, settings) {
  const T = [];
  for (let i = 0; i < n; i++) T.push(await guest());
  const [, a] = await call('/v1/rooms', { tok: T[0], body: { name: 'P0', ...settings } });
  const code = a.room.code;
  for (let i = 1; i < n; i++) await call(`/v1/r/${code}/join`, { tok: T[i], body: { name: 'P' + i } });
  return { code, T, room: () => rooms.get(code) };
}
const look = async (g, i = 0) => (await call(`/v1/r/${g.code}?since=0`, { tok: g.T[i] }))[1];
const lookT = async (g, t) => (await call(`/v1/r/${g.code}?since=0`, { tok: t }))[1];
async function readyAll(g) { for (let i = 1; i < g.T.length; i++) await call(`/v1/r/${g.code}/ready`, { tok: g.T[i], body: {} }); }
const gidOf = (t) => t.split('.')[0];
const tokOf = (g, id) => { const p = g.room().players.find((x) => x.id === id); return p && g.T.find((t) => gidOf(t) === p.gid); };
const meta = (v) => ({ matchId: v.matchId, round: v.round, puzzleNo: v.puzzleNo, moveNo: (v.chain || []).length - 1 });
async function move(g, t, word, extra = {}) { const v = await lookT(g, t); return call(`/v1/r/${g.code}/move`, { tok: t, body: { word, ...meta(v), ...extra } }); }
async function start(g, hostTok = g.T[0]) { for (const t of g.T) if (t !== hostTok) await call(`/v1/r/${g.code}/ready`, { tok: t, body: {} }); return call(`/v1/r/${g.code}/start`, { tok: hostTok, body: {} }); }
async function waitPlaying(g) { for (let k = 0; k < 300; k++) { const v = await look(g); if (v.matchOver || (v.status === 'playing' && v.startIn === 0)) return v; await sleep(10); } throw new Error('not playing'); }
async function playOut(g, { bad = [], limit = 2000 } = {}) {
  let v;
  for (let k = 0; k < limit; k++) {
    v = await waitPlaying(g);
    if (v.matchOver) return v;
    if (v.settings.mode === 'speed') {
      for (const p of v.players) {
        const t = tokOf(g, p.id); if (!t) continue;
        const mv = await lookT(g, t);
        if (!mv.chain || mv.status !== 'playing' || (mv.finished || []).includes(p.id)) continue;
        const pa = shortest(mv.chain.at(-1).w, mv.to, mv.chain.map((c) => c.w));
        if (pa) await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: pa[1], ...meta(mv) } });
      }
      continue;
    }
    const t = tokOf(g, v.turn); const cur = v.chain.at(-1).w;
    const name = v.players.find((p) => p.id === v.turn).name;
    if (bad.includes(name)) { await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: fake(cur), ...meta(v) } }); continue; }
    const pa = shortest(cur, v.to, v.chain.map((c) => c.w));
    await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: pa ? pa[1] : nbrs(cur).find((w) => !v.chain.some((c) => c.w === w)) || fake(cur), ...meta(v) } });
  }
  throw new Error('match did not end');
}
function deadEnd(len = 4) { for (const w of ACC[len]) { const nb = nbrs(w); if (nb.length === 1) return [nb[0], w]; } return null; }

// ════════ 段階3：全モード × 人数 ════════
for (const mode of ['turn', 'survival', 'speed', 'team']) {
  for (let n = 2; n <= 8; n++) {
    if (mode === 'team' && (n < 4 || n % 2)) continue;
    test(`${mode} ${n}人：開始から試合終了まで進む`, async () => {
      const rule = mode === 'survival' ? 'strict' : 'normal';
      // Turn Battle は人数が多いと易しい難易度を選べないので、人数に合わせて難易度を上げる
      const level = mode === 'turn' ? Math.min(5, Math.max(1, n - 2)) : 1;
      const g = await party(n, { mode, maxPlayers: n, len: 4, level, rounds: 3, rule });
      const [s0, e] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
      assert.equal(s0, 409); assert.equal(e.error, 'notReady');
      const [s1, v1] = await start(g);
      assert.equal(s1, 200, JSON.stringify(v1).slice(0, 300));
      assert.equal(v1.turnSec, autoSec(n));
      const bad = mode === 'survival' ? Array.from({ length: n }, (_, i) => 'P' + i).filter((x) => x !== 'P1') : [];
      const v = await playOut(g, { bad });
      assert.ok(v.matchOver);
      if (mode === 'survival') assert.deepEqual(v.winner.ids, [v.players.find((p) => p.name === 'P1').id]);
      else assert.ok(v.winner.ids.length >= 1);
      if (mode === 'team') assert.ok(v.winner.team === 0 || v.winner.team === 1 || v.winner.team === 'both');
      if (mode !== 'survival') assert.ok(v.round >= 3, `round ${v.round}`);
    });
  }
}

// ════════ 段階3：ルールの細かい場面 ════════
test('人数で標準の持ち時間が変わり、ホストは変えられる', async () => {
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map(autoSec), [30, 20, 20, 15, 15, 10, 10]);
  const g = await party(3, { mode: 'turn', maxPlayers: 3, turnSec: 60, level: 3 });
  const [, v] = await start(g);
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
  await readyAll(g);
  const [s, e] = await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  assert.equal(s, 409); assert.equal(e.error, 'unevenTeams');
  for (const [i, t] of [[0, 0], [1, 0], [2, 1], [3, 1]]) await call(`/v1/r/${g.code}/team`, { tok: g.T[0], body: { id: v0.players[i].id, team: t } });
  const [s2] = await start(g);
  assert.equal(s2, 200);
  const [s3] = await call(`/v1/r/${g.code}/kick`, { tok: g.T[0], body: { id: v0.players[1].id } });
  assert.equal(s3, 403);
  assert.deepEqual((await look(g)).players.map((p) => p.team), [0, 0, 1, 1]);
});

test('問題のない組み合わせは選べない（3文字の難易度5 → 選べる難易度に直る）', async () => {
  const g = await party(2, { len: 3, level: 5 });
  const v = await look(g);
  assert.ok(v.levels[3].includes(v.settings.level));
  assert.ok(!v.levels[3].includes(5));
  assert.equal(v.levelInfo[5].ok, false); assert.equal(v.levelInfo[5].reason, 'notEnoughPuzzles');
});

test('Turn Battle：人数に対して易しすぎる難易度は理由つきで選べない。少しの調整は印つきで出す', async () => {
  const g = await party(8, { mode: 'turn', maxPlayers: 8, len: 4, level: 1 });
  const v = await look(g);
  assert.equal(v.levelInfo[1].ok, false); assert.equal(v.levelInfo[1].reason, 'tooManyForLevel');
  const [s, e] = await start(g);
  assert.equal(s, 409); assert.equal(e.error, 'levelUnavailable'); assert.equal(e.reason, 'tooManyForLevel');
  const h = await party(4, { mode: 'turn', maxPlayers: 4, len: 4, level: 2 });
  const w = await look(h);
  assert.equal(w.levelInfo[2].ok, true); assert.equal(w.levelInfo[2].adjusted, true); assert.deepEqual(w.levelInfo[2].par, [4, 4]);
});

test('Speed Race では Strict を選べない', async () => {
  const g = await party(2, { mode: 'speed', rule: 'strict' });
  assert.equal((await look(g)).settings.rule, 'normal');
});

test('Normal：辞書にない語は入れ直しで残り時間 −2秒。Strict：即失敗', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, turnSec: 30, rule: 'normal', level: 3 });
  await start(g);
  let v = await waitPlaying(g);
  const t = tokOf(g, v.turn);
  const before = g.room().deadline;
  const [s, e] = await move(g, t, fake(v.chain.at(-1).w));
  assert.equal(s, 400); assert.equal(e.error, 'notWord'); assert.equal(e.penalty, 2000);
  assert.equal(g.room().deadline, before - 2000);
  const [s2, e2] = await move(g, t, v.chain.at(-1).w);
  assert.equal(s2, 400); assert.equal(e2.error, 'oneLetter');
  assert.equal(g.room().deadline, before - 2000);
  v = await look(g); assert.equal(v.turn, g.room().turn);

  const h = await party(3, { mode: 'turn', maxPlayers: 3, rule: 'strict', level: 3 });
  await start(h);
  const w = await waitPlaying(h);
  await move(h, tokOf(h, w.turn), fake(w.chain.at(-1).w));
  const w2 = await look(h);
  assert.ok(w2.players.find((p) => p.id === w.turn).out);
  assert.notEqual(w2.turn, w.turn);
});

test('Speed Race：誤回答で記録 +2秒。実際の時間・罰・記録を分けて返し、罰込みで一番早い人が勝つ', async () => {
  const g = await party(2, { mode: 'speed', maxPlayers: 2, rounds: 1 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const [a, b] = R.players; const ta = tokOf(g, a.id), tb = tokOf(g, b.id);
  for (let i = 0; i < 3; i++) { const [, e] = await move(g, ta, fake(R.chains[a.id].at(-1).w)); assert.equal(e.penalty, 2000); }
  assert.equal(R.pen[a.id], 6000);
  const va = await lookT(g, ta); assert.equal(va.penalty, 6000); assert.ok(va.elapsed >= 0);
  for (const w of shortest(R.from, R.to).slice(1)) await move(g, ta, w);
  assert.ok(R.fin[a.id]);
  await sleep(150);
  for (const w of shortest(R.from, R.to).slice(1)) await move(g, tb, w);
  for (let k = 0; k < 100 && R.status === 'playing'; k++) await sleep(20);
  assert.equal(R.result.winner, b.id);
  const x = R.result.times[a.id];
  assert.equal(x.pen, 6000); assert.equal(x.total, x.real + x.pen);
});

test('Speed Race：全員時間切れのラウンドは勝者なし', async () => {
  const g = await party(2, { mode: 'speed', maxPlayers: 2, rounds: 3 });
  await start(g); await waitPlaying(g);
  const R = g.room(); R.deadline = Date.now() - 1000; R.limitMs = 1;
  await look(g);
  assert.equal(R.status, 'between');
  assert.equal(R.result.winner, null);
  assert.ok(R.players.every((p) => p.score === 0));
});

test('Survival：行き止まりでは手番の人だけハートを失い、新しい問題になる', async () => {
  const g = await party(3, { mode: 'survival', maxPlayers: 3, len: 4 });
  await start(g);
  const v = await waitPlaying(g);
  const R = g.room(); const [x, dead] = deadEnd(4);
  R.chain = [{ w: x, by: null, at: -1 }]; R.to = 'zzzz';
  const no = R.puzzleNo;
  await move(g, tokOf(g, v.turn), dead);
  const victim = R.lastFail.id;
  assert.equal(R.lastFail.reason, 'stuck');
  assert.equal(R.players.find((p) => p.id === victim).lives, 2);
  assert.equal(R.players.filter((p) => p.lives === 3).length, 2);
  assert.equal(R.puzzleNo, no + 1);
  assert.notEqual(R.turn, victim);
});

test('Turn Battle：行き止まりの人は休み、残りで新しい問題・同じラウンドを続ける', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, len: 4, level: 3 });
  await start(g);
  const v = await waitPlaying(g);
  const R = g.room(); const [x, dead] = deadEnd(4);
  R.chain = [{ w: x, by: null, at: -1 }]; R.to = 'zzzz';
  const round = R.round;
  await move(g, tokOf(g, v.turn), dead);
  assert.equal(R.round, round);
  assert.equal(R.status, 'playing');
  assert.equal(R.players.filter((p) => p.out).length, 1);
  assert.equal(R.chain.length, 1);
});

test('同点なら同点の人だけで決勝（最大3回、決まらなければ同率優勝）', async () => {
  const g = await party(3, { mode: 'speed', maxPlayers: 3, rounds: 1 });
  await start(g); await waitPlaying(g);
  const R = g.room();
  R.deadline = Date.now() - 1000; R.limitMs = 1; await look(g);
  assert.equal(R.playoff, 1); assert.equal(R.playoffIds.length, 3);
  for (let k = 2; k <= 4; k++) { await waitPlaying(g); R.deadline = Date.now() - 1000; R.limitMs = 1; await look(g); }
  assert.ok(R.matchOver);
  assert.equal(R.winner.ids.length, 3);
});

test('Turn Battle：勝ち数が同じ2人だけが決勝に出る', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, rounds: 3, level: 3 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const [a, b, c] = R.players;
  a.score = 1; b.score = 2; c.score = 0; R.round = 3;
  const pth = shortest(R.from, R.to);
  R.chain = pth.slice(0, -1).map((w) => ({ w, by: null, at: -1 })); R.turn = a.id;
  await move(g, tokOf(g, a.id), pth.at(-1));
  assert.equal(R.playoff, 1);
  assert.deepEqual(R.playoffIds.slice().sort(), [a.id, b.id].sort());
  await waitPlaying(g);
  assert.ok(!R.playoffIds.includes(c.id));
  const [s] = await move(g, tokOf(g, c.id), 'abcd');
  assert.equal(s, 409);
});

test('通信のない人は途中退出。Team は残りで続け、0人で相手チームの勝ち', async () => {
  const g = await party(4, { mode: 'team', maxPlayers: 4, rounds: 10 });
  await start(g); await waitPlaying(g);
  const R = g.room();
  const teamB = R.players.filter((p) => p.team === 1);
  const quiet = teamB[0];
  for (let k = 0; k < 12; k++) { for (const p of R.players) if (p !== quiet) await lookT(g, tokOf(g, p.id)); await sleep(100); }
  assert.ok(quiet.dropped && quiet.elim);
  assert.ok(!R.matchOver);
  for (let k = 0; k < 12; k++) { for (const p of R.players) if (p.team === 0) await lookT(g, tokOf(g, p.id)); await sleep(100); }
  assert.ok(teamB[1].dropped);
  assert.ok(R.matchOver);
  assert.equal(R.winner.team, 0);
});

test('Speed Race：通信が切れた人は失格', async () => {
  const g = await party(3, { mode: 'speed', maxPlayers: 3, rounds: 3 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const q = R.players[2];
  for (let k = 0; k < 10; k++) { for (const p of R.players.slice(0, 2)) await lookT(g, tokOf(g, p.id)); await sleep(100); }
  assert.ok(q.elim && q.dropped);
  assert.ok(!(q.id in R.chains));
});

// ════════ 段階4：認証 ════════
test('トークンがない・署名が違う・他人の ID は 401（なりすましできない）', async () => {
  const t = await guest();
  assert.equal((await call('/v1/wallet'))[0], 401);
  const [id, ver, exp, sig] = t.split('.');
  assert.equal((await call('/v1/wallet', { tok: `${id}.${ver}.${exp}.${'A'.repeat(32)}` }))[0], 401);
  const other = await guest();
  assert.equal((await call('/v1/wallet', { tok: `${other.split('.')[0]}.${ver}.${exp}.${sig}` }))[0], 401); // 他人の ID に自分の署名
  assert.equal((await call('/v1/wallet', { tok: `${id}.2.${exp}.${sig}` }))[0], 401); // 版だけ変えた
  assert.equal((await call('/v1/wallet', { tok: `${id}.${ver}.${Number(exp) + 86400 * 365}.${sig}` }))[0], 401); // 期限だけ延ばした
  assert.equal((await call('/v1/wallet', { tok: t }))[0], 200);
});

test('トークンの失効：版を上げると古いトークンは使えない。止めたゲストは新しいトークンも使えない', async () => {
  const t = await guest(); const id = gidOf(t);
  const t2 = S.revokeGuest(id);
  assert.equal((await call('/v1/wallet', { tok: t }))[0], 401);
  assert.equal((await call('/v1/wallet', { tok: t2 }))[0], 200);
  S.revokeGuest(id, true);
  assert.equal((await call('/v1/wallet', { tok: t2 }))[0], 401);
});

test('デイリー：通信が切れても同じ挑戦を続けられる。時間はサーバーで進み続ける', async () => {
  const t = await guest();
  const [, d] = await call('/v1/daily', { tok: t });
  await call('/v1/daily/start', { tok: t, body: { name: 'Re' } });
  const pth = shortest(d.from, d.to);
  await call('/v1/daily/move', { tok: t, body: { word: pth[1], moveNo: 0 } });
  await sleep(300); // ここで通信が切れた・アプリを閉じた
  const [, back] = await call('/v1/daily', { tok: t });
  assert.deepEqual(back.current.chain, [d.from, pth[1]]);
  assert.ok(back.current.elapsed >= 300); // 止まっていた間も時間は進んでいる
  let r;
  for (let i = 2; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.done, true); assert.equal(r.ranked, true); assert.ok(r.real >= 300);
});

test('同じゲストは同じ席に戻れる（アプリを開き直したとき）。部屋の外の人は見られない', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 3 });
  const v0 = await look(g, 1);
  const [s, j] = await call(`/v1/r/${g.code}/join`, { tok: g.T[1], body: { name: 'again' } });
  assert.equal(s, 200); assert.equal(j.back, true); assert.equal(j.room.me, v0.me);
  assert.equal(g.room().players.length, 2);
  const stranger = await guest();
  assert.equal((await call(`/v1/r/${g.code}?since=0`, { tok: stranger }))[0], 403);
});

test('IP ごと・ゲストごとの制限、部屋コードの総当たり（本番に近い値で別のサーバーを起動して確かめる）', async () => {
  const { spawnSync } = require('node:child_process');
  const code = `
    process.env.DATA_DIR=require('fs').mkdtempSync(require('os').tmpdir()+'/lr-');
    process.env.LADDER_RATE='20'; process.env.LADDER_RATE_GUEST='10'; process.env.LADDER_CODE_FAILS='3';
    const S=require(${JSON.stringify(path.join(__dirname, 'server.js'))});
    S.server.listen(0,'127.0.0.1',async()=>{
      const B='http://127.0.0.1:'+S.server.address().port; const out={};
      const g=await (await fetch(B+'/v1/guest',{method:'POST',headers:{'x-forwarded-for':'1.1.1.1'}})).json();
      let s=[]; for(let i=0;i<12;i++) s.push(await fetch(B+'/v1/wallet',{headers:{authorization:'Bearer '+g.token,'x-forwarded-for':'2.2.2.'+i}}).then(r=>r.status)); out.guest=s;
      const g2=await (await fetch(B+'/v1/guest',{method:'POST',headers:{'x-forwarded-for':'1.1.1.2'}})).json();
      s=[]; for(let i=0;i<5;i++) s.push(await fetch(B+'/v1/r/12345'+i,{headers:{authorization:'Bearer '+g2.token,'x-forwarded-for':'3.3.3.3'}}).then(r=>r.status)); out.codes=s;
      s=[]; for(let i=0;i<22;i++) s.push(await fetch(B+'/v1/nothing',{headers:{'x-forwarded-for':'4.4.4.4'}}).then(r=>r.status)); out.ip=s;
      console.log(JSON.stringify(out)); process.exit(0);
    });`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual(out.guest.slice(0, 10), Array(10).fill(200)); assert.ok(out.guest.slice(10).every((x) => x === 429), JSON.stringify(out.guest));
  assert.deepEqual(out.codes, [404, 404, 404, 429, 429]);
  assert.ok(out.ip.slice(0, 20).every((x) => x !== 429) && out.ip.slice(20).every((x) => x === 429), JSON.stringify(out.ip));
});

// ════════ 段階4：対戦通信 ════════
test('同じリクエストIDの連続送信は1回だけ処理し、同じ答えを返す', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, level: 3 });
  await start(g); const v = await waitPlaying(g);
  const t = tokOf(g, v.turn); const w = shortest(v.chain.at(-1).w, v.to)[1];
  const body = { rid: 'same-request-01', word: w, ...meta(v) };
  const [s1, a] = await call(`/v1/r/${g.code}/move`, { tok: t, body });
  const [s2, b] = await call(`/v1/r/${g.code}/move`, { tok: t, body });
  assert.equal(s1, 200); assert.equal(s2, 200); assert.equal(b.replay, true);
  assert.equal(g.room().chain.length, 2);
  assert.equal(a.rev, b.rev);
});

test('リクエストIDがない書き込みは受け付けない', async () => {
  const t = await guest();
  const r = await fetch(B + '/v1/wallet/spend', { method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'hint' }) });
  assert.equal(r.status, 400);
});

test('同じ人が別の端末から同時に送っても、通るのは1つだけ（手の番号で競合を防ぐ）', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, level: 3 });
  await start(g); const v = await waitPlaying(g);
  const t = tokOf(g, v.turn); const ws = nbrs(v.chain.at(-1).w).filter((w) => w !== v.to).slice(0, 2);
  const rs = await Promise.all(ws.map((w) => call(`/v1/r/${g.code}/move`, { tok: t, body: { word: w, ...meta(v) } })));
  assert.equal(rs.filter(([s]) => s === 200).length, 1);
  assert.equal(rs.filter(([s, b]) => s === 409 && (b.error === 'notYourTurn' || b.error === 'stale')).length, 1);
  assert.equal(g.room().chain.length, 2);
});

test('手番でない人・観戦者・古い試合やラウンドの回答・前のラウンドの再送ははじく', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, rounds: 3, level: 3 });
  await start(g); const v = await waitPlaying(g);
  const other = g.T.find((t) => t !== tokOf(g, v.turn));
  const w = shortest(v.chain.at(-1).w, v.to)[1];
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: other, body: { word: w, ...meta(v) } }))[1].error, 'notYourTurn');
  const t = tokOf(g, v.turn);
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: w, ...meta(v), matchId: 'old' } }))[1].error, 'stale');
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: w, ...meta(v), round: v.round - 1 } }))[1].error, 'stale');
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: w, ...meta(v), puzzleNo: v.puzzleNo + 1 } }))[1].error, 'stale');
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t, body: { word: w, ...meta(v), moveNo: 5 } }))[1].error, 'stale');
  const R = g.room(); const pth = shortest(R.from, R.to); R.chain = pth.slice(0, -1).map((x) => ({ w: x, by: null, at: -1 }));
  const v2 = await look(g); const t2 = tokOf(g, v2.turn);
  const oldBody = { word: pth.at(-1), ...meta(v2) };
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t2, body: oldBody }))[0], 200);
  await waitPlaying(g);
  assert.equal((await call(`/v1/r/${g.code}/move`, { tok: t2, body: oldBody }))[1].error, 'stale'); // 前のラウンドの回答の再送
  const w1 = await guest();
  const [, j] = await call(`/v1/r/${g.code}/join`, { tok: w1, body: { name: 'W' } });
  assert.equal(j.watching, true);
  const v3 = await look(g);
  for (const p of ['move', 'settings', 'ready', 'start', 'kick', 'team', 'again']) assert.equal((await call(`/v1/r/${g.code}/${p}`, { tok: w1, body: { word: 'abcd', ...meta(v3) } }))[0], 403, p);
});

test('締め切りを過ぎてから届いた回答は、サーバーの時刻で受け付けない', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, level: 3 });
  await start(g); const v = await waitPlaying(g);
  const R = g.room(); R.deadline = Date.now() - 2000;
  const [s] = await call(`/v1/r/${g.code}/move`, { tok: tokOf(g, v.turn), body: { word: shortest(v.chain.at(-1).w, v.to)[1], ...meta(v) } });
  assert.equal(s, 409);
  assert.ok(R.chain.length === 1 || R.round > v.round || R.puzzleNo > v.puzzleNo); // 回答は載っていない
});

test('勝敗の処理は1回だけ（同じゴールを同時に2回送っても点は1つ）', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, rounds: 5, level: 3 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const w = R.players[0];
  const pth = shortest(R.from, R.to); R.chain = pth.slice(0, -1).map((x) => ({ w: x, by: null, at: -1 })); R.turn = w.id;
  const v = await look(g);
  await Promise.all([1, 2].map(() => call(`/v1/r/${g.code}/move`, { tok: tokOf(g, w.id), body: { word: pth.at(-1), ...meta(v) } })));
  assert.equal(w.score, 1);
});

test('29秒・30秒・31秒（テストでは0.6・0.69・0.8秒）で戻る：30秒までは同じ席、それを超えると途中退出', async () => {
  for (const [ms, dropped] of [[600, false], [690, false], [800, true]]) {
    const g = await party(3, { mode: 'turn', maxPlayers: 3, rounds: 10, level: 3 });
    await start(g); await waitPlaying(g);
    const R = g.room(); const p = R.players[2];
    p.seen = Date.now() - ms;
    S.settle(R);
    const [s, v] = await lookT(g, tokOf(g, p.id)).then((x) => [200, x]);
    assert.equal(s, 200);
    assert.equal(!!v.players.find((x) => x.id === p.id).dropped, dropped, `${ms}ms`);
  }
});

test('同時に複数人が切れる・全員が切れる', async () => {
  const g = await party(5, { mode: 'survival', maxPlayers: 5 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const now = Date.now();
  R.players[1].seen = now - 5000; R.players[2].seen = now - 5000;
  S.settle(R, now);
  assert.equal(R.players.filter((p) => p.dropped).length, 2);
  assert.ok(!R.matchOver);
  for (const p of R.players) p.seen = now - 5000;
  S.settle(R, now);
  assert.ok(R.matchOver);
  assert.equal(R.winner.ids.length, 0); // 全員いない → 勝者なしで終わる
});

test('ホストの切断・退出で、次の人に自動で引き継ぐ', async () => {
  const g = await party(3, { mode: 'turn', maxPlayers: 3, level: 3 });
  const R = g.room(); const [h, p1] = R.players;
  h.seen = Date.now() - 5000; S.settle(R);
  assert.equal(R.host, p1.id); // ロビーで切れた
  const [s] = await start(g, tokOf(g, p1.id));
  assert.equal(s, 200);
  await waitPlaying(g);
  await call(`/v1/r/${g.code}/leave`, { tok: tokOf(g, p1.id), body: {} }); // 試合中に抜けた
  assert.notEqual(R.host, p1.id);
  assert.ok(R.players.find((x) => x.id === R.host && !x.left));
});

test('決勝ラウンド中の切断：相手がいなくなれば残った人の優勝', async () => {
  const g = await party(3, { mode: 'speed', maxPlayers: 3, rounds: 1 });
  await start(g); await waitPlaying(g);
  const R = g.room(); R.deadline = Date.now() - 1000; R.limitMs = 1; await look(g);
  assert.equal(R.playoff, 1);
  await waitPlaying(g);
  const now = Date.now(); R.players[1].seen = now - 5000; R.players[2].seen = now - 5000;
  S.settle(R, now);
  assert.ok(R.matchOver);
  assert.deepEqual(R.winner.ids, [R.players[0].id]);
});

test('再戦では試合の情報がすべて初めに戻る', async () => {
  const g = await party(2, { mode: 'survival', maxPlayers: 2, rule: 'strict' });
  await start(g);
  const v = await playOut(g, { bad: ['P0'] });
  assert.ok(v.matchOver);
  await call(`/v1/r/${g.code}/again`, { tok: g.T[0], body: {} });
  const R = g.room();
  assert.equal(R.status, 'lobby'); assert.equal(R.matchId, null); assert.equal(R.round, 0); assert.equal(R.puzzleNo, 0);
  assert.ok(R.players.every((p) => p.lives === 3 && !p.out && !p.elim && !p.dropped && p.score === 0));
  assert.ok(!R.players[1].ready);
  const [s] = await start(g); assert.equal(s, 200);
  const v2 = await waitPlaying(g); assert.notEqual(v2.matchId, v.matchId);
});

test('サーバーを再起動しても試合が続く（止まっていた間は一時停止）', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, rounds: 5, level: 3 });
  await start(g); await waitPlaying(g);
  const R = g.room(); const left = R.deadline - Date.now(); const rev = R.rev;
  S.saveRooms();
  rooms.delete(g.code);
  const snap = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'rooms.json'), 'utf8'));
  assert.ok(snap.rooms.find((r) => r.code === g.code));
  S.loadRooms(Date.now() + 60000); // 1分止まっていた
  const R2 = rooms.get(g.code);
  assert.equal(R2.rev, rev);
  assert.ok(R2.deadline - (Date.now() + 60000) > left - 300);
  assert.ok(R2.avoid instanceof Set);
});

// ════════ 段階4：辞書・デイリー・コイン ════════
test('辞書の版が違うアプリは部屋を作れない・入れない（更新の案内）', async () => {
  const t = await guest();
  const [s, e] = await call('/v1/rooms', { tok: t, body: {}, dict: 'old' });
  assert.equal(s, 426); assert.equal(e.error, 'dictMismatch'); assert.equal(e.server, DICT_VERSION); assert.equal(e.update, true);
  const g = await party(2, {});
  assert.equal((await call(`/v1/r/${g.code}/join`, { tok: t, body: {}, dict: 'old' }))[0], 426);
  assert.equal((await call('/v1/daily/start', { tok: t, body: {}, dict: 'old' }))[0], 426);
});

test('デイリー：1回目だけランキング。罰は記録に足す。報酬は1日1回、ヒントなし最短で100枚', async () => {
  const t = await guest();
  const [, d] = await call('/v1/daily', { tok: t });
  assert.equal(d.day, S.dayOf(Date.now()));
  assert.deepEqual([d.from, d.to, d.par], Object.values(S.dailyPuzzle(d.day)));
  await call('/v1/daily/start', { tok: t, body: { name: 'Alex' } });
  const [s1, e1] = await call('/v1/daily/move', { tok: t, body: { word: fake(d.from), moveNo: 0 } });
  assert.equal(s1, 400); assert.equal(e1.pen, 2000);
  const pth = shortest(d.from, d.to);
  let r;
  for (let i = 1; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.done, true); assert.equal(r.ranked, true); assert.equal(r.pen, 2000); assert.equal(r.total, r.real + 2000);
  assert.equal(r.got, 100); assert.equal(r.coins, 400);
  await call('/v1/daily/start', { tok: t, body: {} });
  for (let i = 1; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.ranked, false); assert.equal(r.got, 0); assert.equal(r.coins, 400);
  const [, bd] = await call('/v1/daily/board', { tok: t });
  assert.equal(bd.me.pen, 2000); assert.ok(bd.count >= 1);
});

test('デイリー：ヒントを使うとランキング外・報酬は通常の50枚だけ', async () => {
  const t = await guest();
  const [, d] = await call('/v1/daily', { tok: t });
  await call('/v1/daily/start', { tok: t, body: { name: 'Hinty' } });
  const [, h] = await call('/v1/daily/hint', { tok: t, body: { pay: 'coins' } });
  assert.equal(h.coins, 200); assert.ok(changedAtJs(d.from, h.hint) >= 0);
  assert.equal((await call('/v1/daily/hint', { tok: t, body: { pay: 'ad' } }))[0], 402); // 広告で受け取った無料ヒントがないと使えない
  const pth = shortest(d.from, d.to); let r;
  for (let i = 1; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.ranked, false); assert.equal(r.got, 50);
});

test('デイリー：始め直しても同じ挑戦に戻る。再挑戦ボタンだけが新しい挑戦。途中でやめても1回目に数える', async () => {
  const t = await guest();
  const [, d] = await call('/v1/daily', { tok: t });
  assert.equal(d.current, null); assert.deepEqual(d.rewards, { clear: 50, par: 100 });
  const pth = shortest(d.from, d.to);
  await call('/v1/daily/start', { tok: t, body: { name: 'Quit' } });
  await call('/v1/daily/move', { tok: t, body: { word: pth[1], moveNo: 0 } });
  const [, again] = await call('/v1/daily/start', { tok: t, body: {} }); // アプリを開き直して「挑戦する」
  assert.equal(again.attempts, 1); assert.equal(again.current.n, 1); assert.deepEqual(again.current.chain, pth.slice(0, 2));
  const [, re] = await call('/v1/daily/start', { tok: t, body: { retry: true } }); // 1回目を途中でやめて再挑戦
  assert.equal(re.attempts, 2); assert.equal(re.current.n, 2); assert.deepEqual(re.current.chain, [d.from]);
  let r; for (let i = 1; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.ranked, false); assert.equal(r.rank, null); assert.equal(r.got, 100); // 報酬は1日の最初のクリア
  const [, bd] = await call('/v1/daily/board', { tok: t });
  assert.equal(bd.me, null);
  const [, h] = await call('/v1/daily/history', { tok: t });
  const today = h.days[0];
  assert.equal(today.day, d.day); assert.equal(today.attempts, 2); assert.equal(today.ranked, null); assert.equal(today.firstDone, false);
  assert.equal(today.reward, 100); assert.equal(today.best.moves, d.par);
});

test('デイリー：1手戻るは手数に数えない（はしごの段数で数える）。時間は止まらない。古い操作は受け付けない', async () => {
  const t = await guest();
  const [, d] = await call('/v1/daily', { tok: t });
  const pth = shortest(d.from, d.to);
  const side = S.dailyPuzzle(d.day) && (() => { for (const v of (function n(w) { const o = []; for (let i = 0; i < w.length; i++) for (const c of 'abcdefghijklmnopqrstuvwxyz') { if (c === w[i]) continue; const x = w.slice(0, i) + c + w.slice(i + 1); if (isWord(x)) o.push(x); } return o; })(d.from)) if (v !== pth[1] && v !== d.to) return v; })();
  await call('/v1/daily/start', { tok: t, body: { name: 'Undo' } });
  await call('/v1/daily/move', { tok: t, body: { word: side, moveNo: 0 } });
  assert.equal((await call('/v1/daily/undo', { tok: t, body: { moveNo: 0 } }))[0], 409); // 古い手数
  const [, u] = await call('/v1/daily/undo', { tok: t, body: { moveNo: 1 } });
  assert.deepEqual(u.chain, [d.from]); assert.equal(u.undos, 1);
  assert.equal((await call('/v1/daily/undo', { tok: t, body: { moveNo: 0 } }))[0], 400); // もう戻せない
  let r; for (let i = 1; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } }))[1];
  assert.equal(r.moves, d.par); assert.equal(r.undos, 1); assert.equal(r.ranked, true); assert.equal(r.got, 100);
});

test('デイリー：手数も記録も同じなら同じ順位。ランキングにゲストIDやトークンを出さない。自分の順位は上位に入らなくても出る', async () => {
  const [, d] = await call('/v1/daily', { tok: await guest() });
  const day = d.day; const D = S.state.daily[day];
  const before = Object.values(D.players).filter((e) => e.ranked).length;
  // 記録を直接置いて並びを試す（時間はサーバーで計るので HTTP では同じ記録を作れない）
  const put = (id, name, moves, total, at) => { D.players[id] = { name, attempts: [{ n: 1, done: true }], cur: 0, ranked: { moves, real: total, pen: 0, total, at } }; };
  put('zz-a', 'TieA', 1, 1000, 1); put('zz-b', 'TieB', 1, 1099, 2); put('zz-c', 'Next', 1, 1100, 3); // 0.1秒単位で同じなら同じ順位
  for (let i = 0; i < 55; i++) put('zz-m' + i, 'M' + i, 2, 5000 + i, 10 + i);
  const t = await guest();
  const tg = gidOf(t);
  put(tg, 'Me', 99, 9000, 99);
  const [, bd] = await call('/v1/daily/board', { tok: t });
  const ranks = Object.fromEntries(bd.top.map((e) => [e.name, e.rank]));
  assert.equal(ranks.TieA, ranks.TieB); assert.equal(ranks.Next, ranks.TieA + 2);
  assert.equal(bd.top.length, 50); assert.equal(bd.count, before + 59);
  assert.equal(bd.me.name, 'Me'); assert.equal(bd.me.rank, bd.count); assert.equal(bd.me.me, true);
  const txt = JSON.stringify(bd);
  assert.ok(!txt.includes('zz-')); assert.ok(!txt.includes(tg)); assert.ok(!/"gid"|token|chain/.test(txt));
  for (const k of Object.keys(D.players)) if (k.startsWith('zz-') || k === tg) delete D.players[k];
});

test('デイリー：0時をまたいだ挑戦は1時間まで続けられ前の日の記録になる。過ぎたら終わり、新しい日の問題になる。端末の時計は関係ない', async () => {
  const t = await guest();
  const nowReal = Date.now(); const day0 = S.dayOf(nowReal);
  S.setClockSkew((day0 + 1) * 86400000 - 60000 - nowReal); // 0時の1分前
  try {
    const [, d] = await call('/v1/daily', { tok: t });
    assert.equal(d.day, day0); assert.ok(d.resetIn <= 60000);
    const pth = shortest(d.from, d.to);
    await call('/v1/daily/start', { tok: t, body: { name: 'Night' } });
    await call('/v1/daily/move', { tok: t, body: { word: pth[1], moveNo: 0, day: day0 } });
    S.setClockSkew((day0 + 1) * 86400000 + 30 * 60000 - nowReal); // 0時30分
    const [, n] = await call('/v1/daily', { tok: t });
    assert.equal(n.day, day0 + 1); assert.equal(n.current.day, day0); assert.equal(n.current.from, d.from); assert.ok(n.current.carryLeft > 0);
    assert.ok(n.current.elapsed >= 30 * 60000); // 切れていた間も時間は進む
    const [, resumed] = await call('/v1/daily/start', { tok: t, body: { carry: true } }); // 「続きから」は前の日の挑戦のまま
    assert.equal(resumed.current.day, day0); assert.equal(resumed.current.chain.length, 2);
    let r; for (let i = 2; i < pth.length; i++) r = (await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1, day: day0 } }))[1];
    assert.equal(r.done, true); assert.equal(r.day, day0); assert.equal(r.ranked, true);
    // 0時をまたいだ挑戦の途中で今日の問題を始めると、前の日の挑戦は終わる
    const t3 = await guest();
    S.setClockSkew((day0 + 1) * 86400000 - 5000 - nowReal);
    await call('/v1/daily/start', { tok: t3, body: { name: 'Switch' } });
    S.setClockSkew((day0 + 1) * 86400000 + 10 * 60000 - nowReal);
    const [, sw] = await call('/v1/daily/start', { tok: t3, body: {} });
    assert.equal(sw.current.day, day0 + 1); assert.equal(sw.current.n, 1);
    assert.equal((await call('/v1/daily/move', { tok: t3, body: { word: pth[1], moveNo: 0, day: day0 } }))[1].error, 'dayOver');
    const [, h] = await call('/v1/daily/history', { tok: t });
    assert.equal(h.days.find((x) => x.day === day0).reward, r.got);
    // 2回目：0時をまたいで1時間を過ぎたら、その挑戦は終わり
    const t2 = await guest();
    S.setClockSkew((day0 + 1) * 86400000 - 1000 - nowReal);
    await call('/v1/daily/start', { tok: t2, body: { name: 'Late' } });
    S.setClockSkew((day0 + 1) * 86400000 + 61 * 60000 - nowReal);
    const [s2, e2] = await call('/v1/daily/move', { tok: t2, body: { word: pth[1], moveNo: 0, day: day0 } });
    assert.equal(s2, 409); assert.equal(e2.error, 'dayOver'); assert.equal(e2.status.day, day0 + 1); assert.equal(e2.status.current, null);
    // 新しい日の1回目はランキングに載る
    const [, nd] = await call('/v1/daily/start', { tok: t2, body: {} });
    assert.equal(nd.day, day0 + 1); assert.equal(nd.current.n, 1); assert.equal(nd.current.day, day0 + 1);
  } finally { S.setClockSkew(0); }
});

test('デイリー：前の日のランキングは UTC 1時に確定する（それまでは集計中）', async () => {
  const t = await guest();
  const nowReal = Date.now(); const day0 = S.dayOf(nowReal);
  try {
    S.setClockSkew((day0 + 1) * 86400000 + 30 * 60000 - nowReal); // 次の日の 0時30分
    let [, b] = await call(`/v1/daily/board?day=${day0}`, { tok: t }); assert.equal(b.final, false);
    [, b] = await call('/v1/daily/board', { tok: t }); assert.equal(b.final, false); // 今日の分は集計中
    S.setClockSkew((day0 + 1) * 86400000 + 61 * 60000 - nowReal); // 1時を過ぎた
    [, b] = await call(`/v1/daily/board?day=${day0}`, { tok: t }); assert.equal(b.final, true);
  } finally { S.setClockSkew(0); }
});

test('データの削除：ゲスト・コイン・デイリーの記録・分析の利用記録を消し、部屋から抜ける。トークンは使えなくなる', async () => {
  const t = await guest(); const t2 = await guest();
  const gid = gidOf(t);
  const [, d] = await call('/v1/daily', { tok: t });
  const pth = shortest(d.from, d.to);
  await call('/v1/daily/start', { tok: t, body: { name: 'Gone' } });
  for (let i = 1; i < pth.length; i++) await call('/v1/daily/move', { tok: t, body: { word: pth[i], moveNo: i - 1 } });
  const [, r] = await call('/v1/rooms', { tok: t2, body: { name: 'Host' } });
  await call(`/v1/r/${r.room.code}/join`, { tok: t, body: { name: 'Gone' } });
  assert.ok(S.analytics().days[S.dayOf(Date.now())].act[gid]);
  const [code, out] = await call('/v1/guest/delete', { tok: t, body: {} });
  assert.equal(code, 200); assert.equal(out.deleted, true);
  assert.equal(S.state.guests[gid], undefined);
  assert.equal(S.state.daily[d.day].players[gid], undefined);
  assert.ok(!S.analytics().days[S.dayOf(Date.now())].act[gid]);
  const room = S.rooms.get(r.room.code);
  assert.ok(room.players.every((x) => x.gid !== gid));
  assert.equal((await call('/v1/wallet', { tok: t }))[0], 401);
  const [, bd] = await call('/v1/daily/board', { tok: t2 });
  assert.ok(!bd.top.some((x) => x.name === 'Gone'));
  // バックアップから戻したつもりで消す前のデータを入れ直しても、墓標で消し直す。トークンも使えない
  S.state.guests[gid] = { created: 1, coins: 999, ledger: {}, stages: {} };
  S.state.daily[d.day].players[gid] = { name: 'Gone', best: 1 };
  S.analytics().days[S.dayOf(Date.now())].act[gid] = 1;
  assert.equal((await call('/v1/wallet', { tok: t }))[0], 401);
  assert.ok(S.purgeDeleted() >= 3);
  assert.equal(S.state.guests[gid], undefined); assert.equal(S.state.daily[d.day].players[gid], undefined);
  assert.ok(!S.analytics().days[S.dayOf(Date.now())].act[gid]);
  const fs = require('node:fs'); const raw = fs.readFileSync(require('node:path').join(process.env.DATA_DIR, 'deleted.json'), 'utf8');
  assert.ok(!raw.includes(gid)); // 墓標にゲストIDそのものは残さない
});

test('ステージの報酬：星が増えた分だけ。同じ報酬を2回もらえない。でたらめなはしごは受け付けない', async () => {
  const t = await guest();
  const st = DATA.puzzles['4'][2]; const id = '4-3';
  const best = shortest(st[0], st[1]);
  const [, b] = await call('/v1/rewards/stage', { tok: t, body: { id, path: best } });
  assert.equal(b.stars, 3); assert.equal(b.got, 30); assert.equal(b.coins, 330);
  const [, c] = await call('/v1/rewards/stage', { tok: t, body: { id, path: best } });
  assert.equal(c.got, 0); assert.equal(c.coins, 330);
  assert.equal((await call('/v1/rewards/stage', { tok: t, body: { id, path: [st[0], st[1]] } }))[0], 400);
  assert.equal((await call('/v1/rewards/stage', { tok: t, body: { id, path: [st[0], 'zzzz', st[1]] } }))[0], 400);
  // 星2 → 星3 は差の10枚
  const t2 = await guest();
  const S2 = require('./server.js'); void S2;
  const detour = (() => { for (const w of nbrs(st[0])) { if (best.includes(w)) continue; const p = shortest(w, st[1], [st[0]]); if (p && p.length - 1 >= st[2] + 1 && p.length - 1 <= st[2] + 1) return [st[0], ...p]; } return null; })();
  if (detour) {
    const [, d1] = await call('/v1/rewards/stage', { tok: t2, body: { id, path: detour } }); assert.equal(d1.stars, 2); assert.equal(d1.got, 20);
    const [, d2] = await call('/v1/rewards/stage', { tok: t2, body: { id, path: best } }); assert.equal(d2.got, 10); assert.equal(d2.coins, 330);
  }
  const [, sp] = await call('/v1/wallet/spend', { tok: t, body: { kind: 'hint' } }); assert.equal(sp.coins, 230);
  assert.equal((await call('/v1/rewards/ad', { tok: t, body: {} }))[0], 410); // 古い入口は使わない（/v1/ads/intent と SSV）
});

test('コインとデイリーはファイルに保存され、毎日の写しも残る。鍵は本人だけ読める', async () => {
  S.saveRooms();
  const st = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'state.json'), 'utf8'));
  assert.ok(Object.keys(st.guests).length > 10);
  assert.ok(Object.keys(st.daily).length >= 1);
  assert.ok(fs.readdirSync(path.join(process.env.DATA_DIR, 'backup')).some((f) => f.startsWith('state-')));
  assert.equal(fs.statSync(path.join(process.env.DATA_DIR, 'secret.key')).mode & 0o777, 0o600);
});

test('サーバーを止める直前（SIGTERM）に保存し、再起動後もデイリーの同じ挑戦を続けられる', async () => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-term-'));
  const port = 3700 + Math.floor(Math.random() * 200);
  const boot2 = () => new Promise((ok) => { const c = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, DATA_DIR: dir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (b) => { if (/ladder on/.test(String(b))) ok(c); }); });
  const H = (t) => ({ 'content-type': 'application/json', 'x-dict-version': DICT_VERSION, ...(t ? { authorization: 'Bearer ' + t } : {}) });
  const P = (u, t, b) => fetch(`http://127.0.0.1:${port}${u}`, { method: 'POST', headers: H(t), body: JSON.stringify({ rid: rid(), ...b }) }).then((r) => r.json());
  let c = await boot2();
  const g = await P('/v1/guest', null, {});
  const d = await (await fetch(`http://127.0.0.1:${port}/v1/daily`, { headers: H(g.token) })).json();
  await P('/v1/daily/start', g.token, { name: 'T' });
  const pth = shortest(d.from, d.to);
  await P('/v1/daily/move', g.token, { word: pth[1], moveNo: 0 });
  const room = await P('/v1/rooms', g.token, { name: 'H' });
  c.kill('SIGTERM'); // 1秒ごとの保存を待たずに止める
  await new Promise((r) => c.on('exit', r));
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.ok(st.guests[g.guest]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'rooms.json'), 'utf8')).rooms.some((r) => r.code === room.room.code));
  c = await boot2();
  const back = await (await fetch(`http://127.0.0.1:${port}/v1/daily`, { headers: H(g.token) })).json();
  assert.deepEqual(back.current.chain, [d.from, pth[1]]);
  const v = await (await fetch(`http://127.0.0.1:${port}/v1/r/${room.room.code}?since=0`, { headers: H(g.token) })).json();
  assert.equal(v.code, room.room.code);
  c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r));
});

// ════════ 段階4：観戦・部屋 ════════
test('観戦者は24人まで。はじかれた回答は観戦者に送らない', async () => {
  const g = await party(2, { mode: 'turn', maxPlayers: 2, level: 3 });
  await start(g); const v = await waitPlaying(g);
  const ws = [];
  for (let i = 0; i < 25; i++) { const t = await guest(); ws.push([t, await call(`/v1/r/${g.code}/join`, { tok: t, body: {} })]); }
  assert.equal(ws.slice(0, 24).filter(([, [s, b]]) => s === 200 && b.watching).length, 24);
  assert.equal(ws[24][1][0], 409); assert.equal(ws[24][1][1].error, 'full');
  await move(g, tokOf(g, v.turn), fake(v.chain.at(-1).w));
  const player = await lookT(g, tokOf(g, v.turn));
  const watcher = await lookT(g, ws[0][0]);
  assert.ok(player.badWord); assert.equal(watcher.badWord, null); assert.equal(watcher.watching, true);
});

test('招待URL：部屋があればアプリへの案内、なければ期限切れの案内', async () => {
  const g = await party(2, {});
  const r1 = await fetch(`${B}/j/${g.code}`); const h1 = await r1.text();
  assert.equal(r1.status, 200); assert.match(h1, new RegExp(`wordladder://join/${g.code}`)); assert.match(h1, /App Store/);
  const r2 = await fetch(`${B}/j/000001`); assert.equal(r2.status, 404); assert.match(await r2.text(), /expired/);
});

test('部屋コードは重ならない', async () => {
  const codes = new Set([...rooms.keys()]);
  for (let i = 0; i < 200; i++) { const t = await guest(); const [, a] = await call('/v1/rooms', { tok: t, body: {} }); assert.ok(!codes.has(a.room.code)); codes.add(a.room.code); }
});

// 最後に：時間を30分進めると、誰もいない部屋は消え、招待コードも使えなくなる
test('誰も来なくなった部屋は30分で消え、コードは期限切れになる', async () => {
  const g = await party(2, {});
  S.sweep(Date.now() + 29 * 60000);
  assert.ok(rooms.has(g.code));
  S.sweep(Date.now() + 31 * 60000);
  assert.ok(!rooms.has(g.code));
  assert.equal((await call(`/v1/r/${g.code}/join`, { tok: g.T[1], body: {} }))[0], 404);
});

// 行き止まりのはしごを作る：隣が1語しかない単語 x に、その隣 y を通って入る
function deadEndChain(from, to) {
  for (const x of ACC[from.length]) {
    if (x === to || x === from) continue;
    const nb = nbrs(x); if (nb.length !== 1) continue;
    const y = nb[0]; const p = shortest(from, y, [x, to]);
    if (p && !p.includes(x) && !p.includes(to)) return [...p, x];
  }
  return null;
}

test('ソロのヒント：サーバーで次の1手を計算してからコインを使う。行き止まりではコインを使わない。同じ要求の再送で二重に払わない', async () => {
  const t = await guest();
  const st = DATA.puzzles['4'][9]; const id = '4-10';
  const [c1, h1] = await call('/v1/solo/hint', { tok: t, body: { id, chain: [st[0]] } });
  assert.equal(c1, 200); assert.equal(h1.coins, 200); assert.equal(h1.cost, 100);
  const sp = shortest(h1.hint, st[1], [st[0]]);
  assert.ok(sp && sp.length - 1 === st[2] - 1, '次の1手は最短の道の上にある');
  // 同じリクエストIDで送り直しても、もう1回は払わない
  const body = { rid: rid(), id, chain: [st[0]] };
  const a = await call('/v1/solo/hint', { tok: t, body });
  const b = await call('/v1/solo/hint', { tok: t, body });
  assert.equal(a[1].coins, 100); assert.equal(b[1].coins, 100); assert.equal(b[1].replay, true);
  // 行き止まり：409 でコインはそのまま
  const dead = deadEndChain(st[0], st[1]);
  assert.ok(dead, '行き止まりのはしごが作れる');
  const [c3, h3] = await call('/v1/solo/hint', { tok: t, body: { id, chain: dead } });
  assert.equal(c3, 409); assert.equal(h3.error, 'noPath'); assert.equal(h3.coins, 100);
  // でたらめなはしご・ゴール済み・知らないステージ
  assert.equal((await call('/v1/solo/hint', { tok: t, body: { id, chain: [st[0], 'zzzz'] } }))[0], 400);
  assert.equal((await call('/v1/solo/hint', { tok: t, body: { id, chain: shortest(st[0], st[1]) } }))[0], 400);
  assert.equal((await call('/v1/solo/hint', { tok: t, body: { id: '9-1', chain: [st[0]] } }))[0], 400);
  // コインが足りない
  await call('/v1/solo/hint', { tok: t, body: { id, chain: [st[0]] } });
  const [c4, h4] = await call('/v1/solo/hint', { tok: t, body: { id, chain: [st[0]] } });
  assert.equal(c4, 402); assert.equal(h4.coins, 0);
});

test('オフラインでためたクリアを後から送る：同じリクエストIDは1回分だけ。星が上がったときは差額だけ', async () => {
  const t = await guest();
  const st = DATA.puzzles['3'][4]; const id = '3-5';
  const best = shortest(st[0], st[1]);
  let longer = null;
  for (const w of nbrs(st[0])) { if (best.includes(w)) continue; const p = shortest(w, st[1], [st[0]]); if (p && p.length - 1 >= st[2] + 2) { longer = [st[0], ...p]; break; } }
  if (longer && longer.length - 1 > st[2] + 2) longer = null; // 星1になってしまう道は使わない
  const claim = { rid: rid(), id, path: longer || best };
  const [, r1] = await call('/v1/rewards/stage', { tok: t, body: claim });
  const [, r2] = await call('/v1/rewards/stage', { tok: t, body: claim }); // 通信が切れて結果を受け取れず、もう一度送った
  assert.equal(r2.replay, true); assert.equal(r2.coins, r1.coins);
  const [, r3] = await call('/v1/rewards/stage', { tok: t, body: { id, path: best } });
  assert.equal(r3.stars, 3); assert.equal(r3.got, (3 - r1.stars) * 10); assert.equal(r3.coins, 300 + 30);
});

test('分析：イベントとサーバーの回数を集計できる。鍵がなければ集計は見えない。IP や名前は記録しない', async () => {
  const t = await guest();
  for (const n of ['session_start', 'tutorial_start', 'tutorial_done']) await call('/v1/events', { tok: t, body: { events: [{ n }] } });
  const [, ev] = await call('/v1/events', { tok: t, body: { events: [
    { n: 'stage_start', p: { id: '4-1' } }, { n: 'stage_clear', p: { id: '4-1', stars: 3 } },
    { n: 'stage_start', p: { id: '4-1' } }, { n: 'stage_quit', p: { id: '4-1' } },
    { n: 'ad_show', p: { type: 'interstitial' } }, { n: 'ad_left', p: { type: 'interstitial' } },
    { n: 'net_error', p: { kind: 'timeout' } }, { n: 'hack', p: {} }, { n: 'stage_start', p: { id: '<script>' } },
  ] } });
  assert.equal(ev.took, 8);
  const g = await party(3, { mode: 'speed' }); await readyAll(g);
  await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} });
  assert.equal((await call('/v1/admin/stats'))[0], 404);
  const r = await fetch(B + '/v1/admin/stats?days=7', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.equal(r.status, 200);
  const s = await r.json();
  assert.ok(s.daily.at(-1).dau >= 4); assert.ok(s.wau >= 4); assert.ok(s.mau >= 4);
  assert.ok(s.tutorialRate > 0);
  const row = s.stages.find((x) => x.id === '4-1'); assert.equal(row.start, 2); assert.equal(row.clear, 1); assert.equal(row.quit, 1);
  assert.ok(s.modes.speed.matches >= 1); assert.equal(s.modes.speed.avgPlayers >= 3, true);
  assert.ok(s.rooms.created >= 1 && s.rooms.filled >= 1);
  assert.equal(s.ads.shown.interstitial >= 1, true); assert.ok(s.ads.leftAfterAdRate > 0);
  assert.ok(s.netErrors['net_error:timeout'] >= 1);
  assert.ok(s.retention.d1 === null || typeof s.retention.d1.rate === 'number');
  await sleep(1200); // 分析は別のファイル（1秒ごとに保存）
  const raw = fs.readFileSync(path.join(process.env.DATA_DIR, 'analytics.json'), 'utf8');
  assert.ok(!/analytics/.test(fs.readFileSync(path.join(process.env.DATA_DIR, 'state.json'), 'utf8')), '運営の記録と分析は別のファイル');
  assert.ok(!/127\.0\.0\.1|Player/.test(raw), 'IP や名前は入らない');
});

test('回答の順番：Turn は席の順、Team はチームを交互に。今の手番から始まる', async () => {
  const g = await party(4, { mode: 'turn' }); await readyAll(g);
  await call(`/v1/r/${g.code}/start`, { tok: g.T[0], body: {} }); await sleep(60);
  const [, v] = await call(`/v1/r/${g.code}`, { tok: g.T[0] });
  assert.equal(v.order[0], v.turn); assert.equal(new Set(v.order).size, 4);
  const t = await party(6, { mode: 'team' }); await readyAll(t);
  await call(`/v1/r/${t.code}/start`, { tok: t.T[0], body: {} }); await sleep(60);
  const [, w] = await call(`/v1/r/${t.code}`, { tok: t.T[0] });
  const team = Object.fromEntries(w.players.map((p) => [p.id, p.team]));
  assert.equal(w.order[0], w.turn);
  for (let i = 1; i < w.order.length; i++) assert.notEqual(team[w.order[i]], team[w.order[i - 1]], 'チームが交互');
});

test('管理用の鍵：まちがえるのは1つの IP から1時間に5回まで。鍵のファイルは本人だけが読める権限', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await fetch(B + '/v1/admin/stats', { headers: { 'x-admin-key': 'nope' + i, 'x-forwarded-for': '203.0.113.9' } })).status, 404);
  const r = await fetch(B + '/v1/admin/stats', { headers: { 'x-admin-key': 'test-admin-key-0123456789', 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(r.status, 404, '5回まちがえた IP は正しい鍵でも断る');
  const ok = await fetch(B + '/v1/admin/stats', { headers: { 'x-admin-key': 'test-admin-key-0123456789', 'x-forwarded-for': '203.0.113.10' } });
  assert.equal(ok.status, 200);
  // 環境変数がないときにサーバーが作る鍵のファイル
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-key-'));
  const { spawnSync } = require('node:child_process');
  spawnSync(process.execPath, ['-e', `process.env.DATA_DIR=${JSON.stringify(dir)}; delete process.env.LADDER_ADMIN_KEY; require(${JSON.stringify(path.join(__dirname, 'server.js'))}); process.exit(0)`], { env: { ...process.env, LADDER_ADMIN_KEY: '' } });
  const st = fs.statSync(path.join(dir, 'admin.key'));
  assert.equal(st.mode & 0o777, 0o600); assert.ok(fs.readFileSync(path.join(dir, 'admin.key'), 'utf8').trim().length >= 40);
  assert.ok(!fs.readdirSync(path.join(dir, 'backup')).some((f) => /admin/.test(f)), 'サーバーの毎日の写しに鍵は入らない');
});

test('二重送信の防止の記録は10分で捨てる（メモリが増え続けない）', async () => {
  const S = require('./server.js');
  const now = Date.now();
  S.ridCache.set('g-old', new Map([['r1', { code: 200, body: {}, at: now - 700000 }]]));
  S.ridCache.set('g-mix', new Map([['r1', { code: 200, body: {}, at: now - 700000 }], ['r2', { code: 200, body: {}, at: now - 1000 }]]));
  S.ridSweep(now);
  assert.equal(S.ridCache.has('g-old'), false);
  assert.deepEqual([...S.ridCache.get('g-mix').keys()], ['r2']);
});
