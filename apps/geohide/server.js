// Geohide（地図かくれんぼ）のオンライン対戦 — 外部ライブラリなし・Node.js 22
//  - ランダム対戦：コンピューターが隠れた1つの場所を2人で同時に探す。先に見つけた人の勝ち
//  - 友達と対戦：6桁のコードで部屋を作る。遊び方は2つ
//      race：コンピューターが隠れた場所を2人で探す（ランダム対戦と同じ）
//      duel：2人がそれぞれ隠れて、相手の場所を同時に探す
//  - ヒント：最初から200kmの航空写真。ほかは3回まで好きなものを選ぶ（20km・2km・500mの写真、国の形、10km・3kmの景色）
//    同じ場所を探す対戦では、ヒントは試合ごとに1回だけ作って2人に同じものを渡す
//  - 勝ち負け：先に見つけた（ピンが50m以内）人の勝ち。どちらも見つけられなければ、ピンが近い人の勝ち
//    ピンは1人1回。時間切れでピンがない人は負け。どちらもピンがなければ引き分け
//  - 隠れ場所はサーバーだけが知っている。質問の答え・ヒント・ピンの距離はサーバーが計算して返す（端末から覗けない）
//  - 時間と勝ち負けはサーバーが決める（端末の時計は使わない）
//  - 変化は長めの待ち受け（GET ...?since=<rev>）で届く。Wi-Fi でも 4G/5G でも同じ HTTPS で動く
//  - 自由なチャットはない。相手について見えるのは、質問・ヒントの数とピンを刺したかどうかだけ
'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const G = require('./geo.js');

const PORT = Number(process.env.PORT || 3111);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CHECKS = 15, HINTS = 3, LIMIT_MS = Number(process.env.GEOHIDE_LIMIT_MS || 12 * 60 * 1000);
const HIDE_MS = Number(process.env.GEOHIDE_HIDE_MS || 90 * 1000); // duel で隠れる時間
const COUNT_MS = Number(process.env.GEOHIDE_COUNT_MS || 3000); // 始まるまでのカウントダウン
const WAIT_MS = 20000; // 長めの待ち受けの最長
const QUEUE_MS = 45000; // ランダム対戦の待ち行列：これより長く問い合わせがない人は外す
const ROOM_MS = 30 * 60 * 1000; // 部屋は30分で消す
const GAME_KEEP_MS = 60 * 60 * 1000; // 終わった試合は1時間で消す
const RATE = Number(process.env.GEOHIDE_RATE || 300); // 1分あたりの上限（1つのIPから）
const PIN_GRACE_MS = 2500; // 時間切れの直前に置いたピンが届くまで待つ

// 地図のデータ（アプリと同じもの）
const rd = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'static', f), 'utf8'));
G.init(rd('countries.json'), rd('gamedata.json'), rd('land-10m.json'), rd('facts.json'));
G.initWater(rd('lakes-50m.json')); // 大きな湖（隠れ場所にできない）

// ── 保存（再起動しても試合を続けられる） ──
fs.mkdirSync(DATA_DIR, { recursive: true });
const FILE = path.join(DATA_DIR, 'state.json');
let state = { games: {}, rooms: {}, stats: {} };
try { state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch {}
let dirty = false;
const save = () => { if (!dirty) return; dirty = false; const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, FILE); };
setInterval(save, 5000).unref();
const count = (k) => { const d = new Date().toISOString().slice(0, 10); const day = (state.stats[d] = state.stats[d] || {}); day[k] = (day[k] || 0) + 1; dirty = true; };

// ── 待ち受け（長めのGET） ──
const waiters = new Map(); // key → Set<fn>
function wake(key) { const set = waiters.get(key); if (!set) return; waiters.delete(key); for (const f of set) f(); }
function waitFor(key, res, ms, done) {
  const set = waiters.get(key) || new Set(); waiters.set(key, set);
  let fin = false;
  const f = () => { if (fin) return; fin = true; set.delete(f); clearTimeout(t); done(); };
  set.add(f);
  const t = setTimeout(f, ms);
  res.on('close', () => { fin = true; set.delete(f); clearTimeout(t); });
}

// ── 便利なもの ──
const newId = () => crypto.randomBytes(12).toString('base64url');
const newCode = () => { for (;;) { const c = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); if (!state.rooms[c]) return c; } };
const okPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v)) && Math.abs(p[1]) <= 85 && Math.abs(p[0]) <= 180;
const send = (res, code, body) => { const s = JSON.stringify(body); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s) }); res.end(s); };
const readJson = (req, max = 8192) => new Promise((ok) => {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > max) { req.destroy(); ok(null); } else chunks.push(c); });
  req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { ok(null); } });
  req.on('error', () => ok(null));
});
const ipHits = new Map();
setInterval(() => ipHits.clear(), 60000).unref();
const tooMany = (ip) => { const n = (ipHits.get(ip) || 0) + 1; ipHits.set(ip, n); return n > RATE; };
// ゲストID：端末が作って保存しておく長いランダムな文字列（Authorization: Bearer <id>）。これを知らないと他人になれない
const guestOf = (req) => { const m = /^Bearer ([A-Za-z0-9_-]{20,64})$/.exec(String(req.headers.authorization || '')); return m ? m[1] : null; };

// ── 試合 ──
function seatOf(g, gid) { return g.players.findIndex((p) => p.gid === gid); }
function newGame(mode, gids) {
  const id = newId(), now = Date.now();
  const players = gids.map((gid) => ({ gid, checks: 0, used: [], pin: null, pinM: null, found: false, foundAt: 0, hidden: null, left: false, hints: {} }));
  const g = { id, mode, players, rev: 1, created: now, phase: mode === 'duel' ? 'hide' : 'count', hideUntil: mode === 'duel' ? now + HIDE_MS : 0, startAt: 0, endAt: 0, target: null, result: null, shared: {} };
  if (mode !== 'duel') { g.target = G.aiHide(); g.startAt = now + COUNT_MS; g.endAt = g.startAt + LIMIT_MS; }
  state.games[id] = g; dirty = true; count('game_' + mode);
  return g;
}
const bump = (g) => { g.rev++; dirty = true; wake('g:' + g.id); };
/** その人が探す場所（race は共通、duel は相手が隠れた場所） */
const targetFor = (g, i) => (g.mode === 'duel' ? g.players[1 - i].hidden : g.target);
/** ヒントは1回だけ作って取っておく（race は2人で同じもの。duel は探す場所ごと） */
function hintFor(g, i, key) {
  const store = g.mode === 'duel' ? g.players[i].hints : g.shared;
  if (!store[key]) { store[key] = G.makeHint(targetFor(g, i), key); dirty = true; }
  return store[key];
}

/** 時間で進むこと（カウントダウン明け・隠れる時間切れ・制限時間切れ）を今の時刻で片付ける */
function settle(g) {
  const now = Date.now();
  if (g.phase === 'hide' && now >= g.hideUntil) { for (const p of g.players) if (!p.hidden) p.hidden = G.aiHide(); startPlay(g); }
  if (g.phase === 'count' && now >= g.startAt) { g.phase = 'play'; bump(g); }
  if (g.phase === 'play' && now >= g.endAt + PIN_GRACE_MS) finish(g, 'time');
}
function startPlay(g) { g.phase = 'count'; g.startAt = Date.now() + COUNT_MS; g.endAt = g.startAt + LIMIT_MS; bump(g); }

function finish(g, why) {
  if (g.phase === 'done') return;
  const [a, b] = g.players;
  let winner = null;
  const found = g.players.map((p, i) => (p.found ? i : -1)).filter((i) => i >= 0);
  if (found.length) winner = found.sort((x, y) => g.players[x].foundAt - g.players[y].foundAt)[0];
  else if (a.left !== b.left) winner = a.left ? 1 : 0;
  else if (a.pinM != null || b.pinM != null) {
    if (a.pinM == null) winner = 1; else if (b.pinM == null) winner = 0;
    else if (Math.abs(a.pinM - b.pinM) < 1) winner = null; else winner = a.pinM < b.pinM ? 0 : 1;
  }
  g.phase = 'done'; g.result = { winner, why, at: Date.now() };
  count('game_done'); bump(g);
}

/** その人から見た試合の様子（相手については数とピンの有無だけ） */
function view(g, i) {
  settle(g);
  const me = g.players[i], op = g.players[1 - i];
  const t = targetFor(g, i);
  const v = {
    id: g.id, mode: g.mode, rev: g.rev, phase: g.phase, now: Date.now(), hideUntil: g.hideUntil, startAt: g.startAt, endAt: g.endAt,
    limits: { checks: CHECKS, hints: HINTS },
    me: { checks: me.checks, hints: me.used.length, used: me.used, pinned: !!me.pin, pinM: me.pinM, found: me.found, hidden: me.hidden },
    opp: { checks: op.checks, hints: op.used.length, pinned: !!op.pin, found: op.found, left: op.left, hidden: !!op.hidden },
  };
  // 最初から見える航空写真（隠れ場所からずらした中心の200km）
  if (t && g.phase !== 'hide') v.photo0 = hintFor(g, i, 'start').photo;
  if (g.phase === 'done') {
    v.result = { ...g.result, youWin: g.result.winner === i, draw: g.result.winner == null, oppPinM: op.pinM, oppFound: op.found, target: t, oppPin: op.pin, oppTarget: targetFor(g, 1 - i) };
  }
  return v;
}

function cleanup() {
  const now = Date.now();
  for (const [id, g] of Object.entries(state.games)) {
    settle(g);
    if ((g.phase === 'done' && now - g.result.at > GAME_KEEP_MS) || now - g.created > 3 * 60 * 60 * 1000) { delete state.games[id]; dirty = true; }
  }
  for (const [c, r] of Object.entries(state.rooms)) if (now - r.created > ROOM_MS) { delete state.rooms[c]; dirty = true; }
  for (const [gid, q] of queue) if (now - q.seen > QUEUE_MS) queue.delete(gid);
}
setInterval(cleanup, 10000).unref();
// 時間で進むことを待っている人に知らせる
setInterval(() => {
  const now = Date.now();
  for (const g of Object.values(state.games)) {
    const before = g.phase; settle(g);
    if (before !== g.phase) wake('g:' + g.id);
    else if (g.phase === 'play' && now >= g.endAt + PIN_GRACE_MS) wake('g:' + g.id);
  }
}, 500).unref();

// ── ランダム対戦の待ち行列 ──
const queue = new Map(); // gid → { seen, game }

// ── 受け付け ──
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/health') return send(res, 200, { ok: true, games: Object.keys(state.games).length, queue: queue.size });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (tooMany(ip)) return send(res, 429, { error: 'tooMany' });
  const gid = guestOf(req);
  if (!gid) return send(res, 401, { error: 'noGuest' });
  const b = req.method === 'POST' ? await readJson(req) : {};
  if (b === null) return send(res, 400, { error: 'badJson' });

  // ランダム対戦：入る・様子を見る・やめる
  if (p === '/v1/quick' && req.method === 'POST') {
    const mine = queue.get(gid);
    if (mine && mine.game) { // 前の試合がまだ続いていればそこへ戻る。終わっていれば並び直す
      const old = state.games[mine.game];
      if (old && old.phase !== 'done') return send(res, 200, { game: mine.game });
      queue.delete(gid);
    }
    const other = [...queue.entries()].find(([o, q]) => o !== gid && !q.game && Date.now() - q.seen < QUEUE_MS);
    if (other) {
      const g = newGame('race', [other[0], gid]);
      other[1].game = g.id; queue.set(gid, { seen: Date.now(), game: g.id }); wake('q:' + other[0]);
      count('quick_match');
      return send(res, 200, { game: g.id });
    }
    queue.set(gid, { seen: Date.now(), game: null });
    return send(res, 200, { waiting: true });
  }
  if (p === '/v1/quick' && req.method === 'GET') {
    const q = queue.get(gid);
    if (!q) return send(res, 404, { error: 'notWaiting' });
    q.seen = Date.now();
    if (q.game) return send(res, 200, { game: q.game });
    return waitFor('q:' + gid, res, WAIT_MS, () => { const x = queue.get(gid); if (x) x.seen = Date.now(); send(res, 200, x && x.game ? { game: x.game } : { waiting: true }); });
  }
  if (p === '/v1/quick/cancel' && req.method === 'POST') { const q = queue.get(gid); if (q && !q.game) queue.delete(gid); return send(res, 200, { ok: true }); }

  // 友達と対戦：部屋
  if (p === '/v1/rooms' && req.method === 'POST') {
    const mode = b.mode === 'duel' ? 'duel' : 'race';
    const code = newCode();
    state.rooms[code] = { code, mode, host: gid, created: Date.now(), game: null }; dirty = true; count('room_create');
    return send(res, 200, { code, mode });
  }
  const rm = /^\/v1\/rooms\/(\d{6})(?:\/(join|cancel))?$/.exec(p);
  if (rm) {
    const room = state.rooms[rm[1]];
    if (!room) return send(res, 404, { error: 'noRoom' });
    if (rm[2] === 'join' && req.method === 'POST') {
      if (room.game) { const g = state.games[room.game]; return g && seatOf(g, gid) >= 0 ? send(res, 200, { game: room.game }) : send(res, 409, { error: 'full' }); }
      if (room.host === gid) return send(res, 200, { code: room.code, mode: room.mode, waiting: true });
      const g = newGame(room.mode, [room.host, gid]);
      room.game = g.id; dirty = true; wake('r:' + room.code); count('room_join');
      return send(res, 200, { game: g.id });
    }
    if (rm[2] === 'cancel' && req.method === 'POST') { if (room.host === gid && !room.game) { delete state.rooms[room.code]; dirty = true; } return send(res, 200, { ok: true }); }
    if (!rm[2] && req.method === 'GET') {
      if (room.host !== gid) return send(res, 200, { code: room.code, mode: room.mode, game: room.game || null });
      if (room.game) return send(res, 200, { code: room.code, mode: room.mode, game: room.game });
      return waitFor('r:' + room.code, res, WAIT_MS, () => send(res, 200, { code: room.code, mode: room.mode, game: room.game || null }));
    }
    return send(res, 405, { error: 'method' });
  }

  // 試合
  const gm = /^\/v1\/g\/([A-Za-z0-9_-]{8,32})(?:\/(hide|ask|hint|pin|leave))?$/.exec(p);
  if (!gm) return send(res, 404, { error: 'notFound' });
  const g = state.games[gm[1]];
  if (!g) return send(res, 404, { error: 'noGame' });
  const i = seatOf(g, gid);
  if (i < 0) return send(res, 403, { error: 'notInGame' });
  settle(g);
  const me = g.players[i];

  if (!gm[2] && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    if (g.rev > since) return send(res, 200, view(g, i));
    return waitFor('g:' + g.id, res, WAIT_MS, () => send(res, 200, view(g, i)));
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });

  if (gm[2] === 'leave') { if (g.phase !== 'done') { me.left = true; finish(g, 'left'); } return send(res, 200, view(g, i)); }
  if (gm[2] === 'hide') {
    if (g.mode !== 'duel' || g.phase !== 'hide') return send(res, 409, { error: 'notHiding' });
    if (!okPoint(b.p)) return send(res, 400, { error: 'badPoint' });
    const w = G.hideCheck(b.p); // 海・湖の上には隠れられない
    if (w !== 'ok') return send(res, 400, { error: w === 'lake' ? 'onLake' : 'onSea' });
    me.hidden = [b.p[0], b.p[1]];
    if (g.players.every((x) => x.hidden)) startPlay(g); else bump(g);
    return send(res, 200, view(g, i));
  }
  if (g.phase !== 'play') return send(res, 409, { error: g.phase === 'done' ? 'over' : 'notStarted', game: view(g, i) });
  const t = targetFor(g, i);
  const late = Date.now() >= g.endAt; // 時間切れのあとはピンだけ少し受け付ける

  if (gm[2] === 'ask') {
    if (late) return send(res, 409, { error: 'over' });
    if (me.checks >= CHECKS) return send(res, 409, { error: 'noChecks' });
    const q = b.q && typeof b.q === 'object' ? b.q : null;
    if (!q || typeof q.kind !== 'string') return send(res, 400, { error: 'badQuestion' });
    const r = G.askParsed(t, q, g.startAt); // 昼か夜かは試合が始まった時刻で決める（2人とも同じ答え）
    if (r === null) return send(res, 200, { status: 'cantAnswer' });
    if (r === 'unsure') return send(res, 200, { status: 'unsure' });
    me.checks++; bump(g);
    return send(res, 200, { status: 'ok', answer: r.answer, shown: r.shown, checks: me.checks });
  }
  if (gm[2] === 'hint') {
    const key = String(b.key || '');
    if (late) return send(res, 409, { error: 'over' });
    if (!G.HINT_KEYS.includes(key) || me.used.includes(key) || me.used.length >= HINTS) return send(res, 409, { error: 'badHint' });
    me.used.push(key); bump(g);
    return send(res, 200, hintFor(g, i, key));
  }
  if (gm[2] === 'pin') {
    if (me.pin) return send(res, 409, { error: 'pinned' });
    if (!okPoint(b.p)) return send(res, 400, { error: 'badPoint' });
    me.pin = [b.p[0], b.p[1]];
    me.pinM = G.dist(me.pin, t) * 1000;
    if (me.pinM <= G.FOUND_M) { me.found = true; me.foundAt = Date.now(); finish(g, 'found'); }
    else if (g.players.every((x) => x.pin || x.left)) finish(g, 'pins');
    else bump(g);
    return send(res, 200, view(g, i));
  }
  return send(res, 404, { error: 'notFound' });
}

const server = http.createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) send(res, 500, { error: 'server' }); }); });
server.requestTimeout = 60000;
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log('geohide listening', PORT));
process.on('SIGTERM', () => { dirty = true; save(); process.exit(0); });
module.exports = { server, state };
