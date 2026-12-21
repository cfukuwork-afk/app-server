// Rungly Board のオンライン対戦（部屋コードで2〜4人）
// ・ルールは board-engine.js（アプリと同じ engine.ts から自動生成）。置けるか・点数はサーバーが決める
// ・袋と手持ちはサーバーだけが持つ。ほかの人の手持ちは、枚数だけを見せる
// ・番の持ち時間を過ぎたら自動でパス。3回続けて時間切れの人は抜けたことにする
// ・自由なチャットはない
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const E = require('./board-engine');

const DICT = JSON.parse(fs.readFileSync(path.join(__dirname, 'board-words.json'), 'utf8'));
const DICT_VERSION = DICT.version;
const SETS = {};
for (const [n, s] of Object.entries(DICT.words)) SETS[n] = new Set(s.split(' '));
const isWord = (w) => !!SETS[w.length] && SETS[w.length].has(w);

const TURN_SECS = [60, 90, 180];
const TIMEOUT_LEAVE = 3; // 続けて時間切れになったら抜けたことにする
const GRACE_MS = 800;
const LOBBY_DROP_MS = Number(process.env.BOARD_LOBBY_DROP_MS || 60000); // 待合室でこれより長く通信がない人は外す
const IDLE_MS = Number(process.env.BOARD_IDLE_MS || 60 * 60 * 1000); // 誰も来なくなった部屋は1時間で消す
const WAIT_MS = 20000;
const rand = () => crypto.randomInt(4294967296) / 4294967296;

module.exports = function makeBoard(dep) {
  const { send, DATA_DIR, writeAtomic, readJsonFile, cleanName, badName, blocks, shownName, aCount, codeBlocked, codeFailed } = dep;
  const rooms = new Map();
  const waiters = new Map();
  let dirty = false;
  const FILE = path.join(DATA_DIR, 'board-rooms.json');

  const newCode = () => { for (;;) { const c = String(crypto.randomInt(100000, 1000000)); if (!rooms.has(c)) return c; } };
  const newId = () => 'b' + crypto.randomBytes(3).toString('hex');
  const seats = (room) => room.players.filter((p) => !p.left);
  const cleanSettings = (b, prev = {}) => ({
    maxPlayers: [2, 3, 4].includes(Number(b.maxPlayers)) ? Number(b.maxPlayers) : prev.maxPlayers || 2,
    turnSec: TURN_SECS.includes(Number(b.turnSec)) ? Number(b.turnSec) : prev.turnSec || 90,
  });
  function bump(room) {
    room.rev++; room.touched = Date.now(); dirty = true;
    const set = waiters.get(room.code);
    if (set) for (const f of [...set]) f();
  }
  const seatOf = (room, id) => (room.order ? room.order.indexOf(id) : -1);

  /** 盤を文字の行にする（'.' 空き、小文字 = 普通のタイル、大文字 = 白紙タイルで置いた文字） */
  const rows = (g) => g.grid.map((r) => r.map((c) => (!c ? '.' : c.blank ? c.ch.toUpperCase() : c.ch)).join(''));

  function view(room, me, viewerGid) {
    const self = me ? room.players.find((p) => p.id === me && !p.left) : null;
    const vg = viewerGid || self?.gid || null;
    const g = room.game;
    const now = Date.now();
    const playing = room.status === 'playing';
    const pl = (p) => {
      const k = seatOf(room, p.id);
      const gp = g && k >= 0 ? g.players[k] : null;
      return { id: p.id, name: shownName(p.gid, p.name, vg), ready: !!p.ready, here: now - (p.seen || 0) < 15000, left: !!p.left || !!gp?.gone, score: gp ? gp.score : 0, tiles: gp ? gp.rack.length : 0 };
    };
    const inGame = room.order ? room.order.map((id) => room.players.find((p) => p.id === id)) : seats(room);
    const k = self ? seatOf(room, self.id) : -1;
    return {
      code: room.code, rev: room.rev, status: room.status, host: room.host, settings: room.settings, dict: DICT_VERSION,
      me: self ? self.id : null,
      players: inGame.map(pl),
      size: g ? g.size : E.sizeFor(Math.max(2, seats(room).length)),
      grid: g ? rows(g) : null,
      bag: g ? g.bag.length : 0,
      turn: g && !g.over ? room.order[g.turn] : null,
      matchId: room.matchId || null, moveNo: room.moveNo || 0,
      timeLeft: playing ? Math.max(0, room.deadline - now) : 0,
      rack: g && k >= 0 ? g.players[k].rack : null,
      canSwap: g ? E.canSwap(g) : false,
      last: room.last || [],
      log: g ? g.log.slice(-6).map((l) => ({ ...l, who: room.order[l.who] })) : [],
      timedOut: room.timedOut || null,
      over: !!g?.over,
    };
  }

  function start(room) {
    const s = seats(room);
    room.order = s.map((p) => p.id);
    room.game = E.newGame(s.map((p) => p.name), rand);
    room.status = 'playing';
    room.moveNo = 0; room.last = []; room.timeouts = {}; room.timedOut = null;
    room.deadline = Date.now() + room.settings.turnSec * 1000;
    room.matchId = crypto.randomBytes(4).toString('hex');
    for (const p of room.players) p.ready = p.id === room.host; // 再戦の「準備OK」は結果画面で押し直す
  }
  function afterMove(room) {
    room.moveNo++;
    if (room.game.over) { room.status = 'over'; room.deadline = 0; aCount('board_end'); }
    else room.deadline = Date.now() + room.settings.turnSec * 1000;
  }
  function leaveGame(room, p) {
    const k = seatOf(room, p.id);
    if (room.status !== 'playing' || k < 0) return;
    E.leave(room.game, k, rand);
    room.last = [];
    afterMove(room);
  }
  // 時間切れの番はパス。続けて3回の人は抜けたことにする
  function settle(room, now = Date.now()) {
    if (room.status === 'lobby') {
      let ch = false;
      for (const p of seats(room)) if (p.id !== room.host && now - (p.seen || 0) > LOBBY_DROP_MS) { p.left = true; ch = true; }
      if (ch) bump(room);
      return;
    }
    if (room.status !== 'playing' || now <= room.deadline + GRACE_MS) return;
    const g = room.game;
    const id = room.order[g.turn];
    const n = (room.timeouts[id] || 0) + 1;
    room.timeouts[id] = n;
    room.timedOut = { id, at: now };
    room.last = [];
    if (n >= TIMEOUT_LEAVE) E.leave(g, g.turn, rand); else E.pass(g);
    afterMove(room);
    bump(room);
  }
  function ensureHost(room) {
    if (seats(room).some((p) => p.id === room.host)) return;
    const s = seats(room);
    if (s.length) room.host = s[0].id;
  }

  function save(force) {
    if (!dirty && !force) return;
    dirty = false;
    const list = [...rooms.values()].filter((r) => r.status !== 'closed');
    writeAtomic(FILE, JSON.stringify({ savedAt: Date.now(), rooms: list }));
  }
  // 再起動しても試合を失わない。止まっていた間の分だけ締め切りをずらす
  function load(now = Date.now()) {
    const snap = readJsonFile(FILE, null);
    if (!snap) return 0;
    const down = Math.max(0, now - snap.savedAt);
    for (const r of snap.rooms) {
      if (r.deadline) r.deadline += down;
      r.touched = now;
      for (const p of r.players) p.seen = now;
      rooms.set(r.code, r);
    }
    return snap.rooms.length;
  }
  function sweep(now = Date.now()) {
    for (const room of rooms.values()) {
      settle(room, now);
      const last = Math.max(room.touched || 0, ...room.players.filter((x) => !x.left).map((x) => x.seen || 0));
      if (room.status === 'closed' || now - last > IDLE_MS) { rooms.delete(room.code); waiters.delete(room.code); dirty = true; }
    }
  }

  const DICT_ERR = { error: 'dictVersion', dict: DICT_VERSION };
  // 辞書の版：見出しか本文で受け取る（本番の手前で独自の見出しが落ちることがあるため、本文も見る）
  const dictOk = (req, b) => req.headers['x-board-dict'] === DICT_VERSION || (b && b.dict === DICT_VERSION);

  /** /v1/b と /v1/b/<code>/... を受け持つ。ゲストの確認・回数制限・リクエストIDは server.js が済ませてから呼ぶ */
  function handle(req, res, ip, url, p, ctx) {
    const { gid, G, b, reply } = ctx;
    if (p === '/v1/b' && req.method === 'POST') {
      if (!dictOk(req, b)) return reply(426, DICT_ERR);
      if (G.blocked) return reply(403, { error: 'blocked' });
      if (badName(b.name)) return reply(400, { error: 'badName', why: badName(b.name) });
      const host = { id: newId(), gid, name: cleanName(b.name), ready: true, seen: Date.now() };
      const room = { code: newCode(), host: host.id, settings: cleanSettings(b), rev: 1, status: 'lobby', players: [host], touched: Date.now() };
      rooms.set(room.code, room); dirty = true; aCount('board_create');
      return reply(200, { room: view(room, host.id) });
    }
    const m = /^\/v1\/b\/(\d{6})(?:\/(join|ready|settings|start|play|pass|swap|again|leave|kick))?$/.exec(p);
    if (!m) return send(res, 404, { error: 'notFound' });
    if (codeBlocked(ip)) return send(res, 429, { error: 'tooManyCodes' });
    const room = rooms.get(m[1]);
    if (!room || room.status === 'closed') { codeFailed(ip); return send(res, 404, { error: 'noRoom' }); }
    const mine = room.players.find((x) => x.gid === gid && !x.left) || null;
    settle(room);

    if (m[2] === 'join' && req.method === 'POST') {
      if (!dictOk(req, b)) return reply(426, DICT_ERR);
      if (mine) { mine.seen = Date.now(); return reply(200, { room: view(room, mine.id), back: true }); }
      if (G.blocked) return reply(403, { error: 'blocked' });
      if (badName(b.name)) return reply(400, { error: 'badName', why: badName(b.name) });
      const host = room.players.find((x) => x.id === room.host);
      if (host && blocks(host.gid).has(gid)) return reply(404, { error: 'noRoom' }); // ブロックされたことは知らせない
      if (room.status !== 'lobby') return reply(409, { error: 'started' });
      if (seats(room).length >= room.settings.maxPlayers) return reply(409, { error: 'full' });
      const pl = { id: newId(), gid, name: cleanName(b.name), ready: false, seen: Date.now() };
      room.players.push(pl);
      bump(room);
      return reply(200, { room: view(room, pl.id) });
    }
    if (!mine) return send(res, 403, { error: 'notInRoom' });
    mine.seen = Date.now();
    const myId = mine.id;
    const isHost = room.host === myId;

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
        mine.seen = Date.now();
        if (!res.writableEnded) send(res, 200, view(room, myId));
      };
      set.add(finish);
      const t1 = setTimeout(finish, WAIT_MS);
      const t2 = room.status === 'playing' ? setTimeout(() => { settle(room); finish(); }, Math.max(0, room.deadline + GRACE_MS + 50 - Date.now())) : null;
      req.on('close', () => { done = true; set.delete(finish); clearTimeout(t1); clearTimeout(t2); });
      return;
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });

    if (m[2] === 'ready') {
      if (room.status !== 'lobby') return reply(409, { error: 'notLobby' });
      mine.ready = b.ready !== false; bump(room);
      return reply(200, view(room, myId));
    }
    if (m[2] === 'settings') {
      if (!isHost || room.status !== 'lobby') return reply(403, { error: 'hostOnly' });
      const before = JSON.stringify(room.settings);
      room.settings = cleanSettings(b, room.settings);
      while (seats(room).length > room.settings.maxPlayers) seats(room).filter((x) => x.id !== room.host).pop().left = true;
      if (JSON.stringify(room.settings) !== before) for (const x of room.players) if (x.id !== room.host) x.ready = false;
      bump(room);
      return reply(200, view(room, myId));
    }
    if (m[2] === 'kick') {
      if (!isHost || room.status !== 'lobby') return reply(403, { error: 'hostOnly' });
      const t = room.players.find((x) => x.id === b.id && x.id !== room.host && !x.left);
      if (t) { t.left = true; bump(room); }
      return reply(200, view(room, myId));
    }
    if (m[2] === 'start') {
      if (!isHost) return reply(403, { error: 'hostOnly' });
      if (room.status !== 'lobby') return reply(409, { error: 'notLobby' });
      const s = seats(room);
      if (s.length < 2) return reply(409, { error: 'needPlayers', room: view(room, myId) });
      if (s.some((x) => !x.ready && x.id !== room.host)) return reply(409, { error: 'notReady', room: view(room, myId) });
      start(room); bump(room); aCount('board_start'); aCount('board_players', s.length);
      return reply(200, view(room, myId));
    }

    // 手：試合ID と手の番号が今のものと合わない（古い）ものははじく
    if (m[2] === 'play' || m[2] === 'pass' || m[2] === 'swap') {
      if (room.status !== 'playing') return reply(409, { error: 'notPlaying', room: view(room, myId) });
      if (b.matchId !== room.matchId || Number(b.moveNo) !== room.moveNo) return reply(409, { error: 'stale', room: view(room, myId) });
      const g = room.game;
      if (room.order[g.turn] !== myId) return reply(409, { error: 'notYourTurn', room: view(room, myId) });
      if (Date.now() > room.deadline + GRACE_MS) { settle(room); return reply(409, { error: 'time', room: view(room, myId) }); }
      if (m[2] === 'play') {
        const raw = Array.isArray(b.ps) ? b.ps.slice(0, E.RACK + 1) : [];
        const ps = raw.map((x) => ({ r: Number(x?.r), c: Number(x?.c), ch: String(x?.ch || '').toLowerCase(), blank: x?.blank === true }));
        if (!ps.length || ps.some((x) => !Number.isInteger(x.r) || !Number.isInteger(x.c) || !/^[a-z]$/.test(x.ch))) return reply(400, { error: 'badMove' });
        const s = E.play(g, ps, isWord);
        if (!s.ok) return reply(400, { error: 'invalid', why: s.why, bad: s.bad || null });
        room.last = ps.map((x) => ({ r: x.r, c: x.c }));
      } else if (m[2] === 'pass') {
        E.pass(g); room.last = [];
      } else {
        const tiles = Array.isArray(b.tiles) ? b.tiles.map((x) => String(x)).filter((x) => /^[a-z?]$/.test(x)).slice(0, E.RACK) : [];
        if (!E.swap(g, tiles, rand)) return reply(400, { error: 'badSwap' });
        room.last = [];
      }
      room.timeouts[myId] = 0; room.timedOut = null;
      afterMove(room); bump(room);
      return reply(200, view(room, myId));
    }
    // 同じメンバーでもう一度（ホストが待合室に戻す）
    if (m[2] === 'again') {
      if (room.status !== 'over') return reply(409, { error: 'notOver' });
      if (!isHost) { mine.ready = true; bump(room); return reply(200, view(room, myId)); }
      room.status = 'lobby'; room.game = null; room.order = null; room.last = []; room.moveNo = 0; room.timedOut = null; room.deadline = 0;
      for (const x of room.players) x.ready = x.id === room.host || x.ready; // 結果画面で再戦を押した人は準備OKのまま
      bump(room);
      return reply(200, view(room, myId));
    }
    if (m[2] === 'leave') {
      leaveGame(room, mine);
      mine.left = true;
      ensureHost(room);
      if (!seats(room).length) room.status = 'closed';
      bump(room);
      return reply(200, { ok: true });
    }
    return send(res, 405, { error: 'method' });
  }

  return { handle, sweep, save, load, rooms, view, DICT_VERSION, isWord, settle };
};
