// Word Ladder（英単語のはしご）のフレンド対戦（パーティー） — 外部ライブラリなし・Node.js 22
//  - 2〜8人。部屋を作ると6桁のコードができる。友だちがコードか招待URLで入る
//  - ホスト以外の全員が Ready を押したら、ホストが開始する。満員や対戦中に入った人は観戦
//  - モード（仕様書「対戦モード4種」）
//    turn     ：順番に1文字ずつ。ゴールした人か、最後に残った人がラウンドの勝ち
//    survival ：順番に1文字ずつ。失敗でハートが1つ減り、0で脱落。最後の1人が優勝。ゴールしても点は入らない
//               問題が変わるたびに持ち時間が2秒ずつ短くなる（最短5秒）
//    speed    ：全員が同じ問題を同時に自分で解く。記録時間（誤回答1回につき+2秒）が最短の人がラウンドの勝ち
//    team     ：2チームが交互に（A1→B1→A2→B2…）。ゴールしたチーム、または相手が失敗したチームの勝ち
//  - turn / speed / team は設定したラウンドをすべて遊び、勝ち数が最多の人（チーム）が優勝
//    同点なら同点の人（チーム）だけで決勝。決勝は最大3回。それでも決まらなければ同率優勝
//  - ルール Normal：辞書にない・使った単語は入れ直し（残り時間 −2秒）。Strict：即失敗（speed では選べない）
//  - 時間と勝ち負けはサーバーが決める（端末の時計は使わない）
//  - 通信が30秒を超えて切れた人は途中退出（turn 脱落・survival 脱落・speed 失格・team 残りで続行）
//  - 変化は長めの待ち受け（GET /v1/r/<code>?since=<rev>）で届く。Wi-Fi でも 4G/5G でも同じ HTTPS で動く
'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3108);
const START_MS = Number(process.env.LADDER_START_MS || 3000); // 問題が出るまでのカウントダウン
const NEXT_MS = Number(process.env.LADDER_NEXT_MS || 4000); // ラウンドの間（結果を見る時間）
const DROP_MS = Number(process.env.LADDER_DROP_MS || 30000); // これより長く通信がない人は途中退出
const IDLE_MS = Number(process.env.LADDER_IDLE_MS || 30 * 60 * 1000); // 誰もいない部屋は30分で消す
const GRACE_MS = 800; // 通信の遅れの分だけ少し待つ
const WAIT_MS = 20000; // 長めの待ち受けの最長
const MAX_WATCH = 24; // 観戦の人数の上限
const LIVES = 3;
const PENALTY_MS = 2000;
const RATE = Number(process.env.LADDER_RATE || 600); // 1分あたりの上限（1つのIPから） // Normal の誤回答1回の罰
const MAX_PLAYOFF = 3;

// ── 辞書（アプリと同じ一覧） ──
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const DICT_VERSION = DATA.version || 'v1';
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
const PAR = { 1: [2, 3], 2: [3, 4], 3: [4, 5], 4: [5, 6], 5: [6, 99] };
const MIN_PUZZLES = 10; // これより問題が少ない組み合わせは選べない
const inRange = (p, lo, hi) => p[2] >= lo && p[2] <= hi;
const LEVELS = {}; // 文字数ごとに選べる難易度
for (const n of LENS) LEVELS[n] = [1, 2, 3, 4, 5].filter((lv) => (DATA.puzzles[n] || []).filter((p) => inRange(p, ...PAR[lv])).length >= MIN_PUZZLES);
const levelOk = (len, lv) => (LEVELS[len] || []).includes(lv);
const nearestLevel = (len, lv) => (LEVELS[len] || [3]).reduce((a, b) => (Math.abs(b - lv) < Math.abs(a - lv) ? b : a));

// turn では人数が多いほど最短手数を長めにして、全員に回答の番が回りやすくする
function pick(room) {
  const { len, level, mode } = room.settings;
  const all = DATA.puzzles[len] || DATA.puzzles[4];
  let [lo, hi] = PAR[level] || PAR[3];
  if (mode === 'turn') {
    const n = alive(room).length;
    const maxPar = Math.max(...all.map((p) => p[2]));
    const want = Math.min(n, maxPar);
    if (want > lo) { lo = want; hi = Math.max(hi, want); }
  }
  const avoid = room.avoid;
  let list = all.filter((p) => inRange(p, lo, hi) && !avoid.has(p[0] + p[1]));
  if (!list.length) list = all.filter((p) => inRange(p, ...PAR[level]) && !avoid.has(p[0] + p[1]));
  if (!list.length) list = all.filter((p) => !avoid.has(p[0] + p[1]));
  if (!list.length) { avoid.clear(); list = all; }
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
// 人数ごとの標準の持ち時間（turnSec が 0 = 自動）
const autoSec = (n) => (n <= 2 ? 30 : n <= 4 ? 20 : n <= 6 ? 15 : 10);
function cleanSettings(b, prev = {}) {
  const pickOf = (v, list, d) => (list.includes(Number(v)) ? Number(v) : d);
  const s = {
    mode: MODES.includes(b.mode) ? b.mode : prev.mode || 'turn',
    rule: ['normal', 'strict'].includes(b.rule) ? b.rule : prev.rule || 'normal',
    maxPlayers: pickOf(b.maxPlayers, [2, 3, 4, 5, 6, 7, 8], prev.maxPlayers || 4),
    teamPick: ['auto', 'manual'].includes(b.teamPick) ? b.teamPick : prev.teamPick || 'auto',
    len: pickOf(b.len, LENS, prev.len || 4),
    level: pickOf(b.level, [1, 2, 3, 4, 5], prev.level || 3),
    turnSec: pickOf(b.turnSec, [0, 10, 15, 20, 30, 60], prev.turnSec ?? 0),
    rounds: pickOf(b.rounds, [1, 3, 5, 10], prev.rounds || 3),
  };
  if (s.mode === 'team') { if (s.maxPlayers % 2) s.maxPlayers++; if (s.maxPlayers < 4) s.maxPlayers = 4; }
  if (s.mode === 'speed') s.rule = 'normal'; // speed では Strict を選べない
  if (!levelOk(s.len, s.level)) s.level = nearestLevel(s.len, s.level); // 問題のない組み合わせは選べない
  return s;
}

const waiters = new Map();
function bump(room) {
  room.rev++; room.touched = Date.now();
  const set = waiters.get(room.code);
  if (set) for (const fn of [...set]) fn();
}
const seats = (room) => room.players.filter((p) => !p.left);
const byId = (room, id) => room.players.find((p) => p.id === id);
// この試合（決勝なら決勝）に出ている人。脱落・途中退出の人は除く
const inMatch = (room) => seats(room).filter((p) => !p.elim && (!room.playoffIds || room.playoffIds.includes(room.settings.mode === 'team' ? 't' + p.team : p.id)));
// その中でこのラウンドをまだ続けている人（turn は失敗した人がラウンドを休む）
const alive = (room) => inMatch(room).filter((p) => !p.out);
const turnMs = (room) => room.settings.mode === 'survival'
  ? Math.max(5000, room.turnSec * 1000 - Math.max(0, room.puzzleNo - 1) * 2000)
  : room.turnSec * 1000;

// ── 手番 ──
function nextInSeat(room, fromId) {
  const all = seats(room).map((p) => p.id);
  const live = new Set(alive(room).map((p) => p.id));
  const i = all.indexOf(fromId);
  for (let k = 1; k <= all.length; k++) { const id = all[(i + k + all.length) % all.length]; if (live.has(id)) return id; }
  return alive(room)[0]?.id ?? null;
}
// team：チームを交互に。チームの中でも順番に回す（人数が違っても全員に番が来る）
function nextTeamPlayer(room, team) {
  const mem = alive(room).filter((p) => p.team === team);
  if (!mem.length) return null;
  const k = room.tptr[team]++ % mem.length;
  return mem[k].id;
}
function passTurn(room, fromId) {
  if (room.settings.mode === 'team') {
    const from = byId(room, fromId);
    const t = from ? 1 - from.team : 0;
    room.turn = nextTeamPlayer(room, t) ?? nextTeamPlayer(room, 1 - t);
  } else room.turn = nextInSeat(room, fromId);
  room.deadline = Math.max(Date.now(), room.startAt || 0) + turnMs(room);
}

// ── 試合の流れ ──
function assignTeams(room) {
  const s = seats(room);
  if (room.settings.teamPick === 'manual' && s.every((p) => p.team === 0 || p.team === 1)
    && s.filter((p) => p.team === 0).length === s.filter((p) => p.team === 1).length) return;
  // 自動：席の順をばらばらにして A,B,A,B
  const sh = [...s];
  for (let i = sh.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [sh[i], sh[j]] = [sh[j], sh[i]]; }
  sh.forEach((p, i) => { p.team = i % 2; });
}
function startMatch(room) {
  for (const p of room.players) { p.score = 0; p.lives = LIVES; p.out = false; p.elim = false; p.dropped = false; }
  if (room.settings.mode === 'team') assignTeams(room); else for (const p of room.players) p.team = null;
  room.matchId = crypto.randomBytes(4).toString('hex');
  room.turnSec = room.settings.turnSec || autoSec(seats(room).length);
  room.teamScore = [0, 0];
  room.round = 0; room.puzzleNo = 0; room.playoff = 0; room.playoffIds = null;
  room.matchOver = false; room.winner = null; room.firstIdx = 0; room.tptr = [0, 0];
  room.avoid = new Set();
  room.lastFail = null;
  newRound(room);
}
function newRound(room) {
  room.round++;
  for (const p of room.players) p.out = false; // turn：休んだ人はラウンドが変わると戻る
  newPuzzle(room, null);
}
// 新しい問題（ラウンドの最初・survival のゴール後・行き止まりのとき）
// afterId：行き止まりで切り替えたときに失敗した人（次の人から始める）
function newPuzzle(room, afterId) {
  const q = pick(room);
  room.puzzleNo++;
  room.from = q.from; room.to = q.to; room.par = q.par;
  room.status = 'playing';
  room.startAt = Date.now() + START_MS;
  room.result = null; room.nextAt = 0; room.badWord = null;
  room.moveNo = 0;
  if (room.settings.mode === 'speed') {
    room.chains = {}; room.pen = {}; room.fin = {}; room.miss = {};
    for (const p of alive(room)) { room.chains[p.id] = [{ w: q.from, at: -1 }]; room.pen[p.id] = 0; }
    room.limitMs = Math.max(60000, room.turnSec * 1000 * q.par * 3);
    room.deadline = room.startAt + room.limitMs;
    room.turn = null;
    return;
  }
  room.chain = [{ w: q.from, by: null, at: -1 }];
  if (afterId) { passTurn(room, afterId); room.deadline = room.startAt + turnMs(room); return; }
  if (room.settings.mode === 'team') {
    const t = (room.round + room.playoff) % 2; // 先攻のチームをラウンドごとに入れ替える
    room.turn = nextTeamPlayer(room, t) ?? nextTeamPlayer(room, 1 - t);
  } else {
    const ord = alive(room);
    room.turn = ord.length ? ord[(room.firstIdx++) % ord.length].id : null; // 先攻はラウンドごとに次の人へ
  }
  room.deadline = room.startAt + turnMs(room);
}

function endMatch(room, ids, team) {
  room.status = 'over'; room.matchOver = true; room.nextAt = 0;
  room.winner = { id: ids && ids.length === 1 ? ids[0] : null, ids: ids || [], team: team ?? null };
}
// ラウンドの結果（winner: id / team: 0|1 / どちらも null なら勝者なし）
function endRound(room, result) {
  const m = room.settings.mode;
  room.status = 'between';
  room.result = result;
  if (m === 'survival') { // 点はない。生き残りが1人以下なら終わり
    const left = inMatch(room);
    if (left.length <= 1) return endMatch(room, left.map((p) => p.id), null);
    room.nextAt = Date.now() + NEXT_MS; return;
  }
  if (room.playoff) {
    // 決勝：このラウンドの勝者が優勝。勝者なしなら決勝をもう一度（最大3回）
    if (m === 'team' && result.team != null) return endMatch(room, inMatch(room).filter((p) => p.team === result.team).map((p) => p.id), result.team);
    if (m !== 'team' && result.winner != null) return endMatch(room, [result.winner], null);
    if (room.playoff >= MAX_PLAYOFF) return endMatch(room, inMatch(room).map((p) => p.id), m === 'team' ? 'both' : null); // 同率優勝
    room.playoff++; room.nextAt = Date.now() + NEXT_MS; return;
  }
  if (m === 'team') { if (result.team != null) room.teamScore[result.team]++; }
  else if (result.winner != null) { const w = byId(room, result.winner); if (w) w.score++; }
  if (room.round < room.settings.rounds) { room.nextAt = Date.now() + NEXT_MS; return; }
  // 全ラウンド終了：最多勝。同点なら同点の人（チーム）だけで決勝
  if (m === 'team') {
    const [a, b] = room.teamScore;
    if (a !== b) { const t = a > b ? 0 : 1; return endMatch(room, inMatch(room).filter((p) => p.team === t).map((p) => p.id), t); }
    room.playoff = 1; room.playoffIds = ['t0', 't1'];
  } else {
    const list = inMatch(room);
    const top = Math.max(...list.map((p) => p.score));
    const tied = list.filter((p) => p.score === top);
    if (tied.length === 1) return endMatch(room, [tied[0].id], null);
    room.playoff = 1; room.playoffIds = tied.map((p) => p.id);
  }
  room.nextAt = Date.now() + NEXT_MS;
}
// 人がいなくなって続けられないとき
function checkEnough(room) {
  if (room.status !== 'playing' && room.status !== 'between') return false;
  const m = room.settings.mode;
  const list = inMatch(room);
  if (m === 'team') {
    const a = list.filter((p) => p.team === 0).length, b = list.filter((p) => p.team === 1).length;
    if (!a || !b) { const t = a ? 0 : b ? 1 : null; endMatch(room, list.map((p) => p.id), t); return true; }
    return false;
  }
  if (list.length <= 1) { endMatch(room, list.map((p) => p.id), null); return true; }
  return false;
}

// 失敗（時間切れ・Strict の誤回答・進める単語がない）
function fail(room, pid, reason) {
  const m = room.settings.mode;
  const p = byId(room, pid);
  if (!p) return;
  room.lastFail = { id: pid, reason, at: Date.now() };
  if (m === 'team') return endRound(room, { winner: null, team: 1 - p.team, reason, loser: pid });
  if (m === 'survival') {
    p.lives = Math.max(0, p.lives - 1);
    if (p.lives === 0) p.elim = true;
    if (inMatch(room).length <= 1) return endMatch(room, inMatch(room).map((x) => x.id), null);
  } else {
    p.out = true; // turn：その人はこのラウンドを休む。残りが1人なら、その人の勝ち
    if (alive(room).length === 1) return endRound(room, { winner: alive(room)[0].id, team: null, reason, loser: pid });
  }
  // 行き止まりなら、同じ盤面を次の人に回さず新しい問題にする（同じラウンドのまま）
  if (reason === 'stuck') newPuzzle(room, pid);
  else { passTurn(room, pid); checkStuck(room); }
}
// 今の単語から使える手がないなら、手番の人の失敗
function checkStuck(room) {
  if (room.status !== 'playing' || room.settings.mode === 'speed') return;
  const cur = room.chain[room.chain.length - 1].w;
  if (!hasMove(cur, new Set(room.chain.map((c) => c.w)))) fail(room, room.turn, 'stuck');
}

// speed：記録時間 = かかった時間 + 罰。まだ解いていない人が今からでも勝てないなら終わる
function settleSpeed(room, now) {
  const elapsed = now - room.startAt;
  const fins = Object.entries(room.fin);
  const players = alive(room).map((p) => p.id);
  const unfinished = players.filter((id) => !(id in room.fin) && elapsed + (room.pen[id] || 0) < room.limitMs);
  const best = fins.length ? Math.min(...fins.map(([, f]) => f.t)) : Infinity;
  if (!unfinished.length || elapsed >= best || elapsed >= room.limitMs + GRACE_MS) {
    if (!fins.length) return endRound(room, { winner: null, team: null, reason: 'time' });
    fins.sort((a, b) => a[1].t - b[1].t || a[1].steps - b[1].steps || a[1].at - b[1].at);
    const [id, f] = fins[0];
    room.result = null;
    endRound(room, { winner: id, team: null, reason: 'goal', time: f.t, steps: f.steps, times: Object.fromEntries(fins.map(([k, v]) => [k, v.t])) });
  }
}

// 通信が DROP_MS を超えて切れた人は途中退出
function dropGone(room, now) {
  if (room.status !== 'playing' && room.status !== 'between') return false;
  let changed = false;
  for (const p of inMatch(room)) {
    if (now - (p.seen || 0) <= DROP_MS) continue;
    removeFromMatch(room, p, 'dropped');
    changed = true;
    if (room.status === 'over') break;
  }
  return changed;
}
function removeFromMatch(room, p, why) {
  const wasTurn = room.status === 'playing' && room.turn === p.id;
  p.elim = true; p.dropped = why === 'dropped';
  if (room.settings.mode === 'speed' && room.chains) { delete room.chains[p.id]; delete room.fin[p.id]; }
  if (checkEnough(room)) return;
  if (room.status !== 'playing') return;
  const m = room.settings.mode;
  if (m === 'turn' && alive(room).length === 1) return endRound(room, { winner: alive(room)[0].id, team: null, reason: 'left' });
  if (m === 'survival' && inMatch(room).length <= 1) return endMatch(room, inMatch(room).map((x) => x.id), null);
  if (wasTurn) { passTurn(room, p.id); checkStuck(room); }
}

function settle(room, now = Date.now()) {
  let changed = dropGone(room, now);
  if (room.status === 'playing' && room.settings.mode === 'speed' && now >= room.startAt) {
    const before = room.status; settleSpeed(room, now); changed ||= room.status !== before;
  } else if (room.status === 'playing' && now > room.deadline + GRACE_MS) {
    fail(room, room.turn, 'time'); changed = true;
  } else if (room.status === 'between' && room.nextAt && now >= room.nextAt) {
    if (room.settings.mode === 'survival') newPuzzle(room, null);
    else newRound(room);
    changed = true;
  }
  if (changed) bump(room);
}

// 見せる形（合言葉は入れない。speed では他の人のはしごは手数だけ。全員終わるまで時間も見せない）
function view(room, me) {
  const self = me != null ? room.players.find((p) => p.id === me && !p.left) : null;
  const speed = room.settings.mode === 'speed';
  const now = Date.now();
  const playing = room.status === 'playing';
  let timeLeft = playing ? Math.max(0, room.deadline - now) : 0;
  if (speed && playing && self && room.pen) timeLeft = Math.max(0, room.deadline - now - (room.pen[self.id] || 0));
  return {
    code: room.code, rev: room.rev, status: room.status, settings: room.settings, host: room.host,
    dict: DICT_VERSION, levels: LEVELS,
    matchId: room.matchId || null, turnSec: room.turnSec || room.settings.turnSec || autoSec(seats(room).length),
    round: room.round || 0, puzzleNo: room.puzzleNo || 0, moveNo: room.moveNo || 0,
    playoff: room.playoff || 0, playoffIds: room.playoffIds || null,
    matchOver: !!room.matchOver, winner: room.winner || null, result: room.result || null,
    nextIn: room.nextAt ? Math.max(0, room.nextAt - now) : 0,
    startIn: playing && room.startAt ? Math.max(0, room.startAt - now) : 0,
    timeLeft,
    from: room.from || null, to: room.to || null, par: room.par || 0, turn: room.turn ?? null,
    chain: speed ? (self && room.chains && room.chains[self.id]) || null : room.chain || null,
    progress: speed && room.chains ? Object.fromEntries(Object.entries(room.chains).map(([id, c]) => [id, c.length - 1])) : null,
    finished: speed && room.fin ? Object.keys(room.fin) : null,
    penalty: speed && self && room.pen ? room.pen[self.id] || 0 : 0,
    badWord: room.badWord || null,
    teamScore: room.teamScore || [0, 0],
    lastFail: room.lastFail && now - room.lastFail.at < 4000 ? room.lastFail : null,
    players: seats(room).map((p) => ({
      id: p.id, name: p.name, ready: !!p.ready, team: p.team ?? null, score: p.score || 0, lives: p.lives ?? LIVES,
      out: !!p.out || !!p.elim, elim: !!p.elim, dropped: !!p.dropped, here: now - (p.seen || 0) < 10000,
    })),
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
  return ++h.n > RATE; // 8人が同じ回線（同じ家・店）から遊んでも足りるように
}

const INVITE = (code) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Word Ladder</title>
<style>body{font-family:system-ui,sans-serif;background:#10163D;color:#F2F5FF;text-align:center;padding:40px 20px}b{font-size:44px;letter-spacing:8px;display:block;margin:20px;background:#202B61;border-radius:14px;padding:14px}a{color:#83F2D0}</style>
<h1>Word Ladder</h1><p>Party match / フレンド対戦</p><b>${code}</b><p><a href="wordladder://join/${code}">Open the app / アプリで開く</a></p><p>Enter this code in the app / アプリでこのコードを入力</p>`;

const who = (room, tok) => room.players.find((p) => p.token === tok && !p.left) || null;
const unready = (room) => { for (const p of room.players) if (p.id !== room.host) p.ready = false; };

const server = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (p === '/health') return send(res, 200, { ok: true, rooms: rooms.size, dict: DICT_VERSION });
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
    const m = /^\/v1\/r\/(\d{6})(?:\/(join|ready|settings|team|start|move|again|leave|kick))?$/.exec(p);
    if (!m) return send(res, 404, { error: 'notFound' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: 'noRoom' });

    // 入る（いっぱいか対戦中なら観戦）
    if (m[2] === 'join' && req.method === 'POST') {
      settle(room);
      const b = await readJson(req);
      if (room.status === 'lobby' && seats(room).length < room.settings.maxPlayers) {
        const pl = { id: newId(), name: cleanName(b.name), token: token(), ready: false, seen: Date.now(), team: null };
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
    if (me) me.seen = Date.now(); // 30秒以内に戻れば同じ席で続けられる
    settle(room);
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
        if (me) me.seen = Date.now();
        if (!res.writableEnded) send(res, 200, view(room, myId));
      };
      set.add(finish);
      const t1 = setTimeout(finish, WAIT_MS);
      const wake = room.status === 'playing' ? (room.settings.mode === 'speed' ? Math.min(room.deadline, Date.now() + 1000) : room.deadline + GRACE_MS + 50)
        : room.status === 'between' && room.nextAt ? room.nextAt + 50 : 0;
      const t2 = wake ? setTimeout(() => { settle(room); finish(); }, Math.max(0, wake - Date.now())) : null;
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
      const before = JSON.stringify(room.settings);
      room.settings = cleanSettings(b, room.settings);
      // 人数を減らして入りきらない人は観戦に回す（後から入った人から）
      while (seats(room).length > room.settings.maxPlayers) {
        const last = seats(room).filter((x) => x.id !== room.host).pop();
        last.left = true; room.watchers.push({ token: last.token });
      }
      if (JSON.stringify(room.settings) !== before) unready(room); // 設定が変わったら Ready をやり直す
      bump(room);
      return send(res, 200, view(room, myId));
    }
    if (m[2] === 'team') {
      // 手動のチーム分け（ホストだけ、ロビーでだけ）
      if (!isHost || room.status !== 'lobby') return send(res, 403, { error: 'hostOnly' });
      const t = room.players.find((x) => x.id === b.id && !x.left);
      if (!t || ![0, 1].includes(Number(b.team))) return send(res, 400, { error: 'badTeam' });
      if (t.team !== Number(b.team)) { t.team = Number(b.team); room.settings = { ...room.settings, teamPick: 'manual' }; unready(room); }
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
      if (team && room.settings.teamPick === 'manual' && !(s.every((x) => x.team === 0 || x.team === 1) && s.filter((x) => x.team === 0).length * 2 === s.length))
        return send(res, 409, { error: 'unevenTeams', room: view(room, myId) });
      if (s.some((x) => !x.ready && x.id !== room.host)) return send(res, 409, { error: 'notReady', room: view(room, myId) });
      startMatch(room); bump(room);
      return send(res, 200, view(room, myId));
    }
    if (m[2] === 'kick') {
      // 試合が始まったら外せない
      if (!isHost || room.status !== 'lobby') return send(res, 403, { error: 'hostOnly' });
      const t = room.players.find((x) => x.id === b.id && x.id !== room.host && !x.left);
      if (t) { t.left = true; bump(room); }
      return send(res, 200, view(room, myId));
    }

    // 1手
    if (m[2] === 'move') {
      if (room.status !== 'playing') return send(res, 409, { error: 'notPlaying', room: view(room, myId) });
      if (Date.now() < room.startAt) return send(res, 409, { error: 'notStarted', room: view(room, myId) });
      if (me.out || me.elim || !alive(room).includes(me)) return send(res, 409, { error: 'out', room: view(room, myId) });
      const word = String(b.word || '').toLowerCase().replace(/[^a-z]/g, '');
      if (room.settings.mode === 'speed') {
        const ch = room.chains[me.id];
        if (!ch || room.fin[me.id]) return send(res, 409, { error: 'out', room: view(room, myId) });
        const elapsed = Date.now() - room.startAt;
        if (elapsed + room.pen[me.id] >= room.limitMs) return send(res, 409, { error: 'time', room: view(room, myId) });
        const cur = ch[ch.length - 1].w;
        const at = changedAt(cur, word);
        if (at < 0) return send(res, 400, { error: 'oneLetter' }); // アプリでは送れない形。罰なし
        const why = ch.some((c) => c.w === word) ? 'used' : !isWord(word) ? 'notWord' : null;
        if (why) { room.pen[me.id] += PENALTY_MS; bump(room); return send(res, 400, { error: why, penalty: PENALTY_MS, room: view(room, myId) }); }
        ch.push({ w: word, at });
        if (word === room.to) {
          room.fin[me.id] = { t: elapsed + room.pen[me.id], steps: ch.length - 1, at: Date.now() };
          settleSpeed(room, Date.now());
        }
        bump(room);
        return send(res, 200, view(room, myId));
      }
      if (room.turn !== me.id) return send(res, 409, { error: 'notYourTurn', room: view(room, myId) });
      const cur = room.chain[room.chain.length - 1].w;
      const at = changedAt(cur, word);
      if (word.length !== cur.length || at < 0) return send(res, 400, { error: 'oneLetter' });
      const why = room.chain.some((c) => c.w === word) ? 'used' : !isWord(word) ? 'notWord' : null;
      if (why) {
        room.badWord = { w: word, by: me.id, at, why };
        if (room.settings.rule === 'strict') { fail(room, me.id, why); bump(room); return send(res, 200, view(room, myId)); }
        // Normal：入れ直し。残り時間を2秒減らす
        room.deadline -= PENALTY_MS;
        bump(room);
        return send(res, 400, { error: why, penalty: PENALTY_MS, room: view(room, myId) });
      }
      room.badWord = null;
      room.moveNo++;
      room.chain.push({ w: word, by: me.id, at });
      if (word === room.to) {
        endRound(room, { winner: room.settings.mode === 'team' ? null : me.id, team: room.settings.mode === 'team' ? me.team : null, reason: 'goal', by: me.id });
      } else { passTurn(room, me.id); checkStuck(room); }
      bump(room);
      return send(res, 200, view(room, myId));
    }

    // 同じメンバーでもう一度（対戦が終わったら、ホストがロビーに戻す）
    if (m[2] === 'again') {
      if (!room.matchOver) return send(res, 409, { error: 'notOver' });
      if (!isHost) { me.ready = true; bump(room); return send(res, 200, view(room, myId)); }
      room.status = 'lobby'; room.matchOver = false; room.result = null; room.winner = null; room.chain = null; room.chains = null;
      room.playoff = 0; room.playoffIds = null;
      for (const x of room.players) { x.out = false; x.elim = false; x.dropped = false; x.lives = LIVES; if (x.id === room.host) x.ready = true; }
      bump(room);
      return send(res, 200, view(room, myId));
    }

    // 抜ける
    if (m[2] === 'leave') {
      me.left = true;
      if (room.host === me.id) { const next = seats(room)[0]; if (next) room.host = next.id; }
      if (room.status === 'playing' || room.status === 'between') removeFromMatch(room, me, 'left');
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
    // 誰も来なくなった部屋（全員の最後の通信から30分）は消す。招待コードも使えなくなる
    const last = Math.max(room.touched || 0, ...room.players.filter((x) => !x.left).map((x) => x.seen || 0));
    if (room.status === 'closed' || now - last > IDLE_MS) { rooms.delete(room.code); waiters.delete(room.code); }
  }
  if (hits.size > 5000) hits.clear();
}, 1000).unref();

server.keepAliveTimeout = 65000;
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`ladder on ${PORT}`));
module.exports = { server, rooms, settle, LEVELS, autoSec, DICT_VERSION };
