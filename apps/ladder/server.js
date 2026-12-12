// Word Ladder（英単語のはしご）のフレンド通信対戦 — 外部ライブラリなし・Node.js 22
//  - 部屋を作ると招待コード（6桁の数字）ができる。友だちがコードで入ると対戦が始まる
//  - 交互に1文字ずつ変える。1手の持ち時間は 10/20/30 秒。一度使った単語は使えない。存在しない単語を出したら負け
//  - ゴールの単語を作った人の勝ち。時間切れ・進める単語がない・退出は相手の勝ち
//  - 1/3/5 勝先取。ラウンドごとに先攻と後攻を入れ替える
//  - 時間と勝ち負けはサーバーが決める（端末の時計は使わない）
//  - 変化は長めの待ち受け（GET /v1/r/<code>?since=<rev>）で届く。Wi-Fi でも 4G/5G でも同じ HTTP で動く
'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3108);
const NEXT_MS = 4000; // ラウンドの間（結果を見る時間）
const START_MS = 3000; // 2人そろってから始まるまで（カウントダウン）
const GRACE_MS = 800; // 通信の遅れの分だけ少し待つ
const WAIT_MS = 20000; // 長めの待ち受けの最長
const ROOM_TTL = 60 * 60 * 1000; // 1時間動きがない部屋は消す

// 辞書（アプリと同じ一覧）
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const ACCEPT = {};
for (const n of [3, 4, 5, 6]) ACCEPT[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACCEPT[w.length] && ACCEPT[w.length].has(w);
const ABC = 'abcdefghijklmnopqrstuvwxyz';
// まだ進める単語があるか
function hasMove(cur, used) {
  for (let i = 0; i < cur.length; i++) for (const c of ABC) {
    if (c === cur[i]) continue;
    const v = cur.slice(0, i) + c + cur.slice(i + 1);
    if (isWord(v) && !used.has(v)) return true;
  }
  return false;
}
function changedAt(a, b) {
  if (a.length !== b.length) return -1;
  let at = -1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { if (at >= 0) return -1; at = i; }
  return at;
}
// 対戦の問題：最短3〜5手のもの
const POOL = {};
for (const n of [3, 4, 5, 6]) POOL[n] = DATA.puzzles[n].filter((p) => p[2] >= 3 && p[2] <= 5);
const pick = (n) => {
  const list = POOL[n] && POOL[n].length ? POOL[n] : DATA.puzzles[n];
  const p = list[crypto.randomInt(list.length)];
  return { from: p[0], to: p[1], par: p[2] };
};

const rooms = new Map(); // code -> room
const newCode = () => {
  for (;;) {
    const c = String(crypto.randomInt(100000, 1000000));
    if (!rooms.has(c)) return c;
  }
};
const token = () => crypto.randomBytes(16).toString('hex');
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Player';

const turnMs = (room) => room.rules.turnSec * 1000;
function newRound(room, first) {
  const q = pick(room.len);
  room.from = q.from; room.to = q.to; room.par = q.par;
  room.chain = [{ w: q.from, by: -1, at: -1 }];
  room.turn = first;
  room.status = 'playing';
  room.startAt = Date.now() + START_MS;
  room.deadline = room.startAt + turnMs(room);
  room.winner = -1; room.reason = '';
  room.rematch = [false, false];
  room.first = first;
  room.nextAt = 0;
  room.round = (room.round || 0) + 1;
}
// ラウンドの終わり：勝った人に1点。勝ち数に届いたら対戦の終わり、まだなら少し後に次のラウンド
function finishRound(room, winner, reason) {
  room.status = 'over'; room.winner = winner; room.reason = reason;
  room.score[winner]++;
  room.matchOver = room.score[winner] >= room.rules.firstTo || reason === 'left';
  room.nextAt = room.matchOver ? 0 : Date.now() + NEXT_MS;
}
// 時間切れを確かめる（見に来たときと、定期的に）
function settle(room, now = Date.now()) {
  if (room.status === 'playing' && now > room.deadline + GRACE_MS) {
    finishRound(room, 1 - room.turn, 'time');
    bump(room);
  } else if (room.status === 'over' && room.nextAt && now >= room.nextAt) {
    newRound(room, 1 - room.first);
    bump(room);
  }
}
const waiters = new Map(); // code -> Set<fn>
function bump(room) {
  room.rev++; room.touched = Date.now();
  const set = waiters.get(room.code);
  if (set) for (const fn of [...set]) fn();
}
// 相手に見せる形（合言葉は入れない）
const view = (room, me) => ({
  code: room.code, len: room.len, rules: room.rules, rev: room.rev, status: room.status, round: room.round || 0,
  matchOver: !!room.matchOver, nextIn: room.nextAt ? Math.max(0, room.nextAt - Date.now()) : 0,
  from: room.from, to: room.to, par: room.par, chain: room.chain, turn: room.turn,
  startIn: room.startAt ? Math.max(0, room.startAt - Date.now()) : 0,
  timeLeft: room.status === 'playing' ? Math.max(0, room.deadline - Date.now()) : 0,
  winner: room.winner, reason: room.reason, score: room.score, rematch: room.rematch,
  players: room.players.map((p) => ({ name: p.name, here: !p.left })), me,
});
const seat = (room, tok) => room.players.findIndex((p) => p.token === tok);

// ブラウザ版（試遊ページ）からも呼べるようにする。合言葉はヘッダーで送るのでクッキーは使わない
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
function readJson(req) {
  return new Promise((ok) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } });
    req.on('error', () => ok({}));
  });
}
// 回数の制限（1つの住所から1分に120回まで）
const hits = new Map();
function limited(ip) {
  const now = Date.now(), m = Math.floor(now / 60000);
  const h = hits.get(ip);
  if (!h || h.m !== m) { hits.set(ip, { m, n: 1 }); return false; }
  return ++h.n > 120;
}

const INVITE = (code) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Word Ladder</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1424;color:#eef3ff;text-align:center;padding:40px 20px}b{font-size:44px;letter-spacing:8px;display:block;margin:20px;background:#1c2640;border-radius:14px;padding:14px}a{color:#7fd3ff}</style>
<h1>Word Ladder</h1><p>Friend battle / フレンド対戦</p><b>${code}</b><p><a href="wordladder://join/${code}">Open the app / アプリで開く</a></p><p>Enter this code in the app / アプリでこのコードを入力</p>`;

const server = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (p === '/health') return send(res, 200, { ok: true, rooms: rooms.size });
    const j = /^\/j\/(\d{6})$/.exec(p);
    if (j && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(INVITE(j[1]));
    }
    if (limited(ip)) return send(res, 429, { error: 'busy' });

    // 部屋を作る
    if (p === '/v1/rooms' && req.method === 'POST') {
      const b = await readJson(req);
      const len = [3, 4, 5, 6].includes(Number(b.len)) ? Number(b.len) : 4;
      const turnSec = [10, 20, 30].includes(Number(b.turnSec)) ? Number(b.turnSec) : 20;
      const firstTo = [1, 3, 5].includes(Number(b.firstTo)) ? Number(b.firstTo) : 3;
      const room = { code: newCode(), len, rules: { len, turnSec, firstTo }, rev: 1, status: 'waiting', players: [{ name: cleanName(b.name), token: token() }], score: [0, 0], chain: [], turn: 0, touched: Date.now() };
      rooms.set(room.code, room);
      return send(res, 200, { token: room.players[0].token, room: view(room, 0) });
    }
    const m = /^\/v1\/r\/(\d{6})(?:\/(join|move|rematch|leave))?$/.exec(p);
    if (!m) return send(res, 404, { error: 'notFound' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: 'noRoom' });
    settle(room);

    // 入る
    if (m[2] === 'join' && req.method === 'POST') {
      const b = await readJson(req);
      if (room.players.length >= 2) return send(res, 409, { error: 'full' });
      room.players.push({ name: cleanName(b.name), token: token() });
      newRound(room, crypto.randomInt(2));
      bump(room);
      return send(res, 200, { token: room.players[1].token, room: view(room, 1) });
    }

    const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const me = seat(room, tok);
    if (me < 0) return send(res, 403, { error: 'notInRoom' });

    // 見る（変化があるまで待つ）
    if (!m[2] && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      if (room.rev > since) return send(res, 200, view(room, me));
      const set = waiters.get(room.code) || new Set();
      waiters.set(room.code, set);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        set.delete(finish);
        clearTimeout(t1); clearTimeout(t2);
        if (!res.writableEnded) send(res, 200, view(room, me));
      };
      set.add(finish);
      const t1 = setTimeout(finish, WAIT_MS);
      // 持ち時間が切れたら、待たずに知らせる
      const t2 = room.status === 'playing' ? setTimeout(() => { settle(room); finish(); }, Math.max(0, room.deadline + GRACE_MS + 50 - Date.now())) : null;
      req.on('close', () => { done = true; set.delete(finish); clearTimeout(t1); clearTimeout(t2); });
      return;
    }

    // 1手
    if (m[2] === 'move' && req.method === 'POST') {
      const b = await readJson(req);
      if (room.status !== 'playing') return send(res, 409, { error: 'notPlaying', room: view(room, me) });
      if (Date.now() < room.startAt) return send(res, 409, { error: 'notStarted', room: view(room, me) });
      if (room.turn !== me) return send(res, 409, { error: 'notYourTurn', room: view(room, me) });
      const word = String(b.word || '').toLowerCase();
      const cur = room.chain[room.chain.length - 1].w;
      const at = changedAt(cur, word);
      if (word.length !== cur.length || at < 0) return send(res, 400, { error: 'oneLetter', room: view(room, me) });
      if (room.chain.some((c) => c.w === word)) return send(res, 400, { error: 'used', room: view(room, me) });
      if (!isWord(word)) {
        // 存在しない単語を出したら負け
        room.chain.push({ w: word, by: me, at, bad: true });
        finishRound(room, 1 - me, 'notWord');
        bump(room);
        return send(res, 200, view(room, me));
      }
      room.chain.push({ w: word, by: me, at });
      if (word === room.to) {
        finishRound(room, me, 'goal');
      } else if (!hasMove(word, new Set(room.chain.map((c) => c.w)))) {
        // 相手に進める単語が残っていなければ、この手で勝ち
        finishRound(room, me, 'stuck');
      } else {
        room.turn = 1 - me;
        room.deadline = Date.now() + turnMs(room);
      }
      bump(room);
      return send(res, 200, view(room, me));
    }

    // もう1回（2人とも押したら次の対戦。先手は前の後手）
    if (m[2] === 'rematch' && req.method === 'POST') {
      if (room.status !== 'over' || !room.matchOver || room.players.length < 2) return send(res, 409, { error: 'notOver', room: view(room, me) });
      if (room.players.some((x) => x.left)) return send(res, 409, { error: 'left', room: view(room, me) });
      room.rematch[me] = true;
      if (room.rematch[0] && room.rematch[1]) {
        // 新しい対戦：スコアを戻し、前の対戦の最後と逆の人から
        room.score = [0, 0]; room.round = 0; room.matchOver = false;
        newRound(room, 1 - room.first);
      }
      bump(room);
      return send(res, 200, view(room, me));
    }

    // 抜ける（対戦中なら相手の勝ち）
    if (m[2] === 'leave' && req.method === 'POST') {
      room.players[me].left = true;
      if (room.players.length === 2 && !room.matchOver && (room.status === 'playing' || room.status === 'over')) {
        // 対戦の途中で抜けたら、点数はそのままで相手の勝ち
        room.status = 'over'; room.winner = 1 - me; room.reason = 'left';
        room.matchOver = true; room.nextAt = 0;
      }
      if (room.status === 'waiting') room.status = 'closed';
      bump(room);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'method' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'server' });
  }
});

// 時間切れの確定と、古い部屋の片付け
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    settle(room, now);
    if (now - room.touched > ROOM_TTL) { rooms.delete(room.code); waiters.delete(room.code); }
  }
  if (hits.size > 5000) hits.clear();
}, 1000).unref();

server.keepAliveTimeout = 65000;
server.listen(PORT, '127.0.0.1', () => console.log(`ladder on ${PORT}`));
module.exports = { server, rooms };
