// Word Ladder（英単語のはしご）のフレンド対戦（パーティー） — 外部ライブラリなし・Node.js 22
//  - 2〜8人。部屋を作ると6桁のコードができる。友だちがコードか招待URLで入る
//  - 全員が「準備OK」を押したら、ホストが開始する。満員や対戦中に入った人は観戦
//  - モード
//    turn     ：順番に1文字ずつ。ゴールの単語を作った人がラウンドの勝ち
//               失敗（時間切れ・ない単語・進める単語がない）した人はそのラウンドを休み、残りで続ける
//    survival ：順番に1文字ずつ。失敗するとハートが1つ減り、0で脱落。最後の1人が優勝（生き残りだけで決める）
//               ラウンド数の設定は使わない。ラウンドごとに持ち時間が2秒ずつ短くなる（最短5秒）
//               誰かがゴールしたら、残った人で次の問題へ
//    speed    ：全員が同じ問題を同時に自分で解く。最初にゴールした人がラウンドの勝ち
//    team     ：2チームが交互に1文字ずつ（A→B→A→B、チームの中でも順番に）。ゴールしたチームの勝ち
//  - 時間と勝ち負けはサーバーが決める（端末の時計は使わない）
//  - 変化は長めの待ち受け（GET /v1/r/<code>?since=<rev>）で届く。Wi-Fi でも 4G/5G でも同じ HTTP で動く
'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3108);
const START_MS = Number(process.env.LADDER_START_MS || 3000); // 始まるまでのカウントダウン
const NEXT_MS = Number(process.env.LADDER_NEXT_MS || 4000); // ラウンドの間（結果を見る時間）
const GRACE_MS = 800; // 通信の遅れの分だけ少し待つ
const WAIT_MS = 20000; // 長めの待ち受けの最長
const ROOM_TTL = 60 * 60 * 1000; // 1時間動きがない部屋は消す
const MAX_WATCH = 24; // 観戦の人数の上限
const LIVES = 3;

// ── 辞書（アプリと同じ一覧） ──
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const LENS = Object.keys(DATA.words).map(Number).sort();
const ACCEPT = {};
for (const n of LENS) ACCEPT[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACCEPT[w.length] && ACCEPT[w.length].has(w);
const ABC = 'abcdefghijklmnopqrstuvwxyz';
function changedAt(a, b) {
  if (a.length !== b.length) return -1;
  let at = -1;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { if (at >= 0) return -1; at = i; }
  return at;
}
function hasMove(cur, used) {
  for (let i = 0; i < cur.length; i++) for (const c of ABC) {
    if (c === cur[i]) continue;
    const v = cur.slice(0, i) + c + cur.slice(i + 1);
    if (isWord(v) && !used.has(v)) return true;
  }
  return false;
}
// 難易度（1〜5）→ 最短手数の範囲
const PAR = { 1: [2, 3], 2: [3, 4], 3: [4, 5], 4: [5, 6], 5: [6, 12] };
function pick(len, level, avoid) {
  const all = DATA.puzzles[len] || DATA.puzzles[4];
  const [lo, hi] = PAR[level] || PAR[3];
  let list = all.filter((p) => p[2] >= lo && p[2] <= hi && !avoid.has(p[0] + p[1]));
  if (!list.length) list = all.filter((p) => !avoid.has(p[0] + p[1]));
  if (!list.length) list = all;
  const p = list[crypto.randomInt(list.length)];
  avoid.add(p[0] + p[1]);
  return { from: p[0], to: p[1], par: p[2] };
}

// ── 部屋 ──
const rooms = new Map();
const newCode = () => { for (;;) { const c = String(crypto.randomInt(100000, 1000000)); if (!rooms.has(c)) return c; } };
const token = () => crypto.randomBytes(16).toString('hex');
const newId = () => 'p' + crypto.randomBytes(3).toString('hex');
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Player';
const MODES = ['turn', 'survival', 'speed', 'team'];
function cleanSettings(b, prev = {}) {
  const pickOf = (v, list, d) => (list.includes(Number(v)) ? Number(v) : d);
  const s = {
    mode: MODES.includes(b.mode) ? b.mode : prev.mode || 'turn',
    maxPlayers: pickOf(b.maxPlayers, [2, 3, 4, 5, 6, 7, 8], prev.maxPlayers || 4),
    len: pickOf(b.len, LENS, prev.len || 4),
    level: pickOf(b.level, [1, 2, 3, 4, 5], prev.level || 3),
    turnSec: pickOf(b.turnSec, [10, 15, 20, 30, 60], prev.turnSec || 20),
    rounds: pickOf(b.rounds, [1, 3, 5, 10], prev.rounds || 3),
  };
  if (s.mode === 'team') { if (s.maxPlayers % 2) s.maxPlayers++; if (s.maxPlayers < 4) s.maxPlayers = 4; }
  return s;
}

const waiters = new Map();
function bump(room) {
  room.rev++; room.touched = Date.now();
  const set = waiters.get(room.code);
  if (set) for (const fn of [...set]) fn();
}
const seats = (room) => room.players.filter((p) => !p.left);
const alive = (room) => room.players.filter((p) => !p.left && !p.out);
const winsNeeded = (room) => Math.floor(room.settings.rounds / 2) + 1; // 5ラウンドなら3勝
const byId = (room, id) => room.players.find((p) => p.id === id);
// survival はラウンドごとに持ち時間が2秒ずつ短くなる（最短5秒）。最後の1人になるまで続ける
const turnMs = (room) => room.settings.mode === 'survival'
  ? Math.max(5000, room.settings.turnSec * 1000 - Math.max(0, (room.round || 1) - 1) * 2000)
  : room.settings.turnSec * 1000;

// 順番（脱落・休みの人は除く。team は A,B,A,B と交互）
function order(room) {
  const list = alive(room);
  if (room.settings.mode !== 'team') return list.map((p) => p.id);
  const a = list.filter((p) => p.team === 0), b = list.filter((p) => p.team === 1);
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if (a[i]) out.push(a[i].id); if (b[i]) out.push(b[i].id); }
  return out;
}

function startMatch(room) {
  for (const p of room.players) { p.score = 0; p.lives = LIVES; p.out = false; }
  seats(room).forEach((p, i) => { p.team = i % 2; }); // 入った順に A,B,A,B
  room.teamScore = [0, 0];
  room.round = 0; room.matchOver = false; room.winner = null; room.firstIdx = 0;
  room.avoid = new Set();
  room.lastFail = null;
  newRound(room);
}
function newRound(room) {
  const q = pick(room.settings.len, room.settings.level, room.avoid);
  room.round++;
  room.from = q.from; room.to = q.to; room.par = q.par;
  room.status = 'playing';
  room.startAt = Date.now() + START_MS;
  room.result = null;
  room.nextAt = 0;
  room.badWord = null;
  if (room.settings.mode === 'speed') {
    // 全員が自分のはしごを解く。ラウンドの持ち時間は 1手の時間 × 最短手数 × 3（少なくとも60秒）
    room.chains = {};
    for (const p of alive(room)) room.chains[p.id] = [{ w: q.from, at: -1 }];
    room.deadline = room.startAt + Math.max(60000, turnMs(room) * q.par * 3);
    room.turn = null;
  } else {
    room.chain = [{ w: q.from, by: null, at: -1 }];
    const ord = order(room);
    room.turn = ord[(room.firstIdx++) % ord.length]; // 先攻はラウンドごとに次の人へ
    room.deadline = room.startAt + turnMs(room);
  }
}
// 次の人へ（今の人の次。脱落・休みの人はとばす）
function passTurn(room, fromId) {
  const all = room.settings.mode === 'team' ? null : seats(room).map((p) => p.id);
  const ord = order(room);
  if (!ord.length) return;
  let next;
  if (all) {
    // 席の順で、今の人より後ろの生きている人
    const i = all.indexOf(fromId);
    for (let k = 1; k <= all.length; k++) { const id = all[(i + k) % all.length]; if (ord.includes(id)) { next = id; break; } }
  } else {
    const i = ord.indexOf(fromId);
    next = i >= 0 ? ord[(i + 1) % ord.length] : ord[0];
  }
  room.turn = next ?? ord[0];
  room.deadline = Date.now() + turnMs(room);
}
// turn モードでラウンドを休んだ人を戻す（ラウンドが終わったら全員復帰）
function restoreOut(room) { if (room.settings.mode === 'turn') for (const p of room.players) if (!p.left) p.out = false; }

function endRound(room, result) {
  room.status = 'between';
  room.result = result; // { winner: id|null, team: 0|1|null, reason }
  const m = room.settings.mode;
  if (m === 'team') { if (result.team != null) room.teamScore[result.team]++; }
  else if (m !== 'survival' && result.winner != null) { const w = byId(room, result.winner); if (w) w.score++; }
  restoreOut(room);
  let done = false, winner = null, team = null;
  if (m === 'survival') {
    const left = alive(room);
    if (left.length <= 1) { done = true; winner = left[0] ? left[0].id : null; }
  } else if (m === 'team') {
    const need = winsNeeded(room);
    const t = room.teamScore[0] >= need ? 0 : room.teamScore[1] >= need ? 1 : null;
    if (t != null || room.round >= room.settings.rounds) {
      done = true; team = t != null ? t : room.teamScore[0] === room.teamScore[1] ? null : room.teamScore[0] > room.teamScore[1] ? 0 : 1;
    }
  } else {
    const need = winsNeeded(room);
    const list = [...seats(room)].sort((a, b) => b.score - a.score);
    if ((list[0] && list[0].score >= need) || room.round >= room.settings.rounds) {
      done = true; winner = list[0] && (!list[1] || list[0].score > list[1].score) ? list[0].id : null;
    }
  }
  if (!done && seats(room).length < 2) { done = true; winner = seats(room)[0]?.id ?? null; }
  if (done) { room.status = 'over'; room.matchOver = true; room.winner = { id: winner, team }; room.nextAt = 0; }
  else room.nextAt = Date.now() + NEXT_MS;
}

// 失敗（時間切れ・ない単語・進める単語がない）
function fail(room, pid, reason) {
  const m = room.settings.mode;
  const p = byId(room, pid);
  room.lastFail = { id: pid, reason, at: Date.now() };
  if (m === 'team') return endRound(room, { winner: null, team: 1 - p.team, reason, loser: pid });
  if (m === 'survival') {
    p.lives = Math.max(0, p.lives - 1);
    if (p.lives === 0) p.out = true;
    if (alive(room).length <= 1) return endRound(room, { winner: alive(room)[0]?.id ?? null, team: null, reason: 'lastOne' });
  } else {
    // turn：その人はこのラウンドを休む。残りが1人なら、その人の勝ち
    p.out = true;
    if (alive(room).length === 1) return endRound(room, { winner: alive(room)[0].id, team: null, reason, loser: pid });
  }
  passTurn(room, pid);
  checkStuck(room);
}
// 今の単語から誰も進めないなら、手番の人の失敗
function checkStuck(room) {
  if (room.status !== 'playing' || room.settings.mode === 'speed') return;
  const cur = room.chain[room.chain.length - 1].w;
  if (!hasMove(cur, new Set(room.chain.map((c) => c.w)))) fail(room, room.turn, 'stuck');
}

function settle(room, now = Date.now()) {
  if (room.status === 'playing' && now > room.deadline + GRACE_MS) {
    if (room.settings.mode === 'speed') endRound(room, { winner: null, team: null, reason: 'time' });
    else fail(room, room.turn, 'time');
    bump(room);
  } else if (room.status === 'between' && room.nextAt && now >= room.nextAt) {
    newRound(room);
    bump(room);
  }
}

// 見せる形（合言葉は入れない。speed では他の人のはしごは手数だけ）
function view(room, me) {
  const self = me != null ? room.players.find((p) => p.id === me && !p.left) : null;
  const speed = room.settings.mode === 'speed';
  return {
    code: room.code, rev: room.rev, status: room.status, settings: room.settings, host: room.host,
    round: room.round || 0, matchOver: !!room.matchOver, winner: room.winner || null, result: room.result || null,
    nextIn: room.nextAt ? Math.max(0, room.nextAt - Date.now()) : 0,
    startIn: room.status === 'playing' && room.startAt ? Math.max(0, room.startAt - Date.now()) : 0,
    timeLeft: room.status === 'playing' ? Math.max(0, room.deadline - Date.now()) : 0,
    from: room.from || null, to: room.to || null, par: room.par || 0, turn: room.turn ?? null,
    chain: speed ? (self && room.chains && room.chains[self.id]) || null : room.chain || null,
    progress: speed && room.chains ? Object.fromEntries(Object.entries(room.chains).map(([id, c]) => [id, c.length - 1])) : null,
    badWord: room.badWord || null,
    teamScore: room.teamScore || [0, 0],
    lastFail: room.lastFail && Date.now() - room.lastFail.at < 4000 ? room.lastFail : null,
    players: seats(room).map((p) => ({ id: p.id, name: p.name, ready: !!p.ready, team: p.team ?? null, score: p.score || 0, lives: p.lives ?? LIVES, out: !!p.out, here: Date.now() - (p.seen || 0) < 30000 })),
    watchers: room.watchers.length,
    me: self ? self.id : null,
    watching: !self,
  };
}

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
const hits = new Map();
function limited(ip) {
  const m = Math.floor(Date.now() / 60000);
  const h = hits.get(ip);
  if (!h || h.m !== m) { hits.set(ip, { m, n: 1 }); return false; }
  return ++h.n > 600; // 8人が同じ回線（同じ家・店）から遊んでも足りるように
}

const INVITE = (code) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Word Ladder</title>
<style>body{font-family:system-ui,sans-serif;background:#141a4a;color:#eef3ff;text-align:center;padding:40px 20px}b{font-size:44px;letter-spacing:8px;display:block;margin:20px;background:#232b6b;border-radius:14px;padding:14px}a{color:#7ff0c4}</style>
<h1>Word Ladder</h1><p>Party match / フレンド対戦</p><b>${code}</b><p><a href="wordladder://join/${code}">Open the app / アプリで開く</a></p><p>Enter this code in the app / アプリでこのコードを入力</p>`;

const who = (room, tok) => room.players.find((p) => p.token === tok && !p.left) || null;

const server = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (p === '/health') return send(res, 200, { ok: true, rooms: rooms.size });
    const j = /^\/j\/(\d{6})$/.exec(p);
    if (j && req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(INVITE(j[1])); }
    if (limited(ip)) return send(res, 429, { error: 'busy' });

    // 部屋を作る（作った人がホスト）
    if (p === '/v1/rooms' && req.method === 'POST') {
      const b = await readJson(req);
      const host = { id: newId(), name: cleanName(b.name), token: token(), ready: true, seen: Date.now() };
      const room = { code: newCode(), host: host.id, settings: cleanSettings(b), rev: 1, status: 'lobby', players: [host], watchers: [], touched: Date.now() };
      rooms.set(room.code, room);
      return send(res, 200, { token: host.token, room: view(room, host.id) });
    }
    const m = /^\/v1\/r\/(\d{6})(?:\/(join|ready|settings|start|move|again|leave|kick))?$/.exec(p);
    if (!m) return send(res, 404, { error: 'notFound' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: 'noRoom' });
    settle(room);

    // 入る（いっぱいか対戦中なら観戦）
    if (m[2] === 'join' && req.method === 'POST') {
      const b = await readJson(req);
      if (room.status === 'lobby' && seats(room).length < room.settings.maxPlayers) {
        const pl = { id: newId(), name: cleanName(b.name), token: token(), ready: false, seen: Date.now() };
        room.players.push(pl);
        bump(room);
        return send(res, 200, { token: pl.token, room: view(room, pl.id) });
      }
      if (room.status === 'closed') return send(res, 404, { error: 'noRoom' });
      if (room.watchers.length >= MAX_WATCH) return send(res, 409, { error: 'full' });
      const w = { token: token() };
      room.watchers.push(w);
      bump(room);
      return send(res, 200, { token: w.token, room: view(room, null), watching: true });
    }

    const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const me = who(room, tok);
    const watcher = !me && room.watchers.some((w) => w.token === tok);
    if (!me && !watcher) return send(res, 403, { error: 'notInRoom' });
    if (me) me.seen = Date.now();
    const myId = me ? me.id : null;

    // 見る（変化があるまで待つ）
    if (!m[2] && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      if (room.rev > since) return send(res, 200, view(room, myId));
      const set = waiters.get(room.code) || new Set();
      waiters.set(room.code, set);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true; set.delete(finish); clearTimeout(t1); clearTimeout(t2);
        if (!res.writableEnded) send(res, 200, view(room, myId));
      };
      set.add(finish);
      const t1 = setTimeout(finish, WAIT_MS);
      const t2 = room.status === 'playing' ? setTimeout(() => { settle(room); finish(); }, Math.max(0, room.deadline + GRACE_MS + 50 - Date.now()))
        : room.status === 'between' && room.nextAt ? setTimeout(() => { settle(room); finish(); }, Math.max(0, room.nextAt + 50 - Date.now())) : null;
      req.on('close', () => { done = true; set.delete(finish); clearTimeout(t1); clearTimeout(t2); });
      return;
    }
    if (!me) return send(res, 403, { error: 'watching' });
    const b = req.method === 'POST' ? await readJson(req) : {};
    const isHost = room.host === me.id;

    if (m[2] === 'ready') {
      if (room.status !== 'lobby') return send(res, 409, { error: 'notLobby' });
      me.ready = b.ready !== false; bump(room);
      return send(res, 200, view(room, myId));
    }
    if (m[2] === 'settings') {
      if (!isHost || room.status !== 'lobby') return send(res, 403, { error: 'hostOnly' });
      room.settings = cleanSettings(b, room.settings);
      // 人数を減らして入りきらない人は観戦に回す（後から入った人から）
      while (seats(room).length > room.settings.maxPlayers) {
        const last = seats(room).filter((x) => x.id !== room.host).pop();
        last.left = true; room.watchers.push({ token: last.token });
      }
      bump(room);
      return send(res, 200, view(room, myId));
    }
    if (m[2] === 'start') {
      if (!isHost) return send(res, 403, { error: 'hostOnly' });
      if (room.status !== 'lobby') return send(res, 409, { error: 'notLobby' });
      const s = seats(room);
      const team = room.settings.mode === 'team';
      if (s.length < (team ? 4 : 2)) return send(res, 409, { error: 'needPlayers', room: view(room, myId) });
      if (team && s.length % 2) return send(res, 409, { error: 'evenTeams', room: view(room, myId) });
      if (s.some((x) => !x.ready && x.id !== room.host)) return send(res, 409, { error: 'notReady', room: view(room, myId) });
      startMatch(room); bump(room);
      return send(res, 200, view(room, myId));
    }
    if (m[2] === 'kick') {
      if (!isHost || room.status !== 'lobby') return send(res, 403, { error: 'hostOnly' });
      const t = room.players.find((x) => x.id === b.id && x.id !== room.host && !x.left);
      if (t) { t.left = true; bump(room); }
      return send(res, 200, view(room, myId));
    }

    // 1手
    if (m[2] === 'move') {
      if (room.status !== 'playing') return send(res, 409, { error: 'notPlaying', room: view(room, myId) });
      if (Date.now() < room.startAt) return send(res, 409, { error: 'notStarted', room: view(room, myId) });
      if (me.out) return send(res, 409, { error: 'out', room: view(room, myId) });
      const word = String(b.word || '').toLowerCase().replace(/[^a-z]/g, '');
      if (room.settings.mode === 'speed') {
        // 自分のはしごだけ。ない単語は受け付けない（負けにはしない）
        const ch = room.chains[me.id];
        if (!ch) return send(res, 409, { error: 'out', room: view(room, myId) });
        const cur = ch[ch.length - 1].w;
        const at = changedAt(cur, word);
        if (at < 0) return send(res, 400, { error: 'oneLetter' });
        if (ch.some((c) => c.w === word)) return send(res, 400, { error: 'used' });
        if (!isWord(word)) return send(res, 400, { error: 'notWord' });
        ch.push({ w: word, at });
        if (word === room.to) endRound(room, { winner: me.id, team: null, reason: 'goal', steps: ch.length - 1 });
        bump(room);
        return send(res, 200, view(room, myId));
      }
      if (room.turn !== me.id) return send(res, 409, { error: 'notYourTurn', room: view(room, myId) });
      const cur = room.chain[room.chain.length - 1].w;
      const at = changedAt(cur, word);
      if (word.length !== cur.length || at < 0) return send(res, 400, { error: 'oneLetter' });
      if (room.chain.some((c) => c.w === word)) return send(res, 400, { error: 'used' });
      if (!isWord(word)) {
        // 存在しない単語：はしごには載せず、失敗として扱う
        room.badWord = { w: word, by: me.id, at };
        fail(room, me.id, 'notWord');
        bump(room);
        return send(res, 200, view(room, myId));
      }
      room.badWord = null;
      room.chain.push({ w: word, by: me.id, at });
      if (word === room.to) endRound(room, { winner: me.id, team: room.settings.mode === 'team' ? me.team : null, reason: 'goal' });
      else { passTurn(room, me.id); checkStuck(room); }
      bump(room);
      return send(res, 200, view(room, myId));
    }

    // 同じメンバーでもう一度（対戦が終わったら、ホストがロビーに戻す。ほかの人は準備OKになる）
    if (m[2] === 'again') {
      if (!room.matchOver) return send(res, 409, { error: 'notOver' });
      if (!isHost) { me.ready = true; bump(room); return send(res, 200, view(room, myId)); }
      room.status = 'lobby'; room.matchOver = false; room.result = null; room.winner = null; room.chain = null; room.chains = null;
      for (const x of room.players) { x.out = false; x.lives = LIVES; if (x.id === room.host) x.ready = true; }
      bump(room);
      return send(res, 200, view(room, myId));
    }

    // 抜ける
    if (m[2] === 'leave') {
      const wasTurn = room.status === 'playing' && room.turn === me.id;
      me.left = true;
      if (room.host === me.id) { const next = seats(room)[0]; if (next) room.host = next.id; }
      if (room.status === 'playing') {
        if (room.settings.mode === 'speed' && room.chains) delete room.chains[me.id];
        const left = alive(room);
        if (room.settings.mode === 'team' && left.filter((x) => x.team === me.team).length === 0) endRound(room, { winner: null, team: 1 - me.team, reason: 'left' });
        else if (left.length < 2) endRound(room, { winner: left[0]?.id ?? null, team: null, reason: 'left' });
        else if (wasTurn) passTurn(room, me.id);
      }
      if (!seats(room).length) room.status = 'closed';
      bump(room);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'method' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'server' });
  }
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    settle(room, now);
    if (now - room.touched > ROOM_TTL) { rooms.delete(room.code); waiters.delete(room.code); }
  }
  if (hits.size > 5000) hits.clear();
}, 1000).unref();

server.keepAliveTimeout = 65000;
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`ladder on ${PORT}`));
module.exports = { server, rooms };
