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
//  - ゲスト認証（サーバーが発行する署名つきトークン）・リクエストIDで二重送信を防ぐ・古い回答ははじく
//  - デイリーとコインはサーバーで管理し、data/ に保存する。部屋も保存し、再起動しても試合を続けられる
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
const PENALTY_MS = 2000; // Normal の誤回答1回の罰
const RATE = Number(process.env.LADDER_RATE || 600); // 1分あたりの上限（1つのIPから）
const RATE_GUEST = Number(process.env.LADDER_RATE_GUEST || 300); // 1分あたりの上限（1人のゲストから）
const GUEST_NEW = Number(process.env.LADDER_GUEST_NEW || 30); // 1つの IP から1時間に作れるゲストの数
const CODE_FAILS = Number(process.env.LADDER_CODE_FAILS || 30); // 10分で存在しない部屋コードをこれ以上試したら止める
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const START_COINS = 300;
const HINT_COST = 100;
const STAR_COINS = 10; // 星1つ10枚（星1=10、星2=20、星3=30）
const MAX_PLAYOFF = 3;

// ── 辞書（アプリと同じ一覧） ──
const V = require('./verify');
const NAMES = require('./names');
// 稼働している版（デプロイした Git のコミット）。/health と /v1/version で確かめられる
const SERVER_VERSION = (() => {
  try {
    const git = path.join(__dirname, '..', '..', '.git');
    const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 12);
    const ref = head.slice(5).trim(); const f = path.join(git, ref);
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim().slice(0, 12);
    const packed = fs.readFileSync(path.join(git, 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
    return packed ? packed.slice(0, 12) : 'unknown';
  } catch { return process.env.LADDER_VERSION || 'unknown'; }
})();
const STARTED_AT = new Date().toISOString();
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
// ただし選んだ難易度の上限から1手より長くはしない。それを超える組み合わせは選べない（理由つき）
function turnRange(len, level, n) {
  const all = DATA.puzzles[len] || [];
  const [lo0, hi0] = PAR[level] || PAR[3];
  // その文字数で十分な数がある最長の手数（4文字なら7手まで）より長くは求めない
  let maxPar = 0;
  for (let k = 2; k <= 20; k++) if (all.filter((p) => p[2] === k).length >= MIN_PUZZLES) maxPar = k;
  const lo = Math.max(lo0, Math.min(n, maxPar)), hi = Math.max(hi0, lo);
  const count = all.filter((p) => inRange(p, lo, hi)).length;
  if (lo > hi0 + 1) return { lo, hi, adjusted: true, ok: false, reason: 'tooManyForLevel', count };
  if (count < MIN_PUZZLES) return { lo, hi, adjusted: lo > lo0, ok: false, reason: 'notEnoughPuzzles', count };
  return { lo, hi, adjusted: lo > lo0, ok: true, reason: null, count };
}
// ロビーで見せる：今の人数・文字数で選べる難易度と、選べない理由
function levelInfo(len, mode, n) {
  const out = {};
  for (const lv of [1, 2, 3, 4, 5]) {
    const base = (DATA.puzzles[len] || []).filter((p) => inRange(p, ...PAR[lv])).length;
    if (base < MIN_PUZZLES) { out[lv] = { ok: false, reason: 'notEnoughPuzzles', par: PAR[lv] }; continue; }
    if (mode !== 'turn') { out[lv] = { ok: true, reason: null, par: PAR[lv] }; continue; }
    const r = turnRange(len, lv, n);
    out[lv] = { ok: r.ok, reason: r.reason, par: [r.lo, r.hi === 99 ? 99 : r.hi], adjusted: r.adjusted };
  }
  return out;
}
function pick(room) {
  const { len, level, mode } = room.settings;
  const all = DATA.puzzles[len] || DATA.puzzles[4];
  let [lo, hi] = PAR[level] || PAR[3];
  if (mode === 'turn') {
    const r = turnRange(len, level, alive(room).length);
    if (r.ok) { lo = r.lo; hi = r.hi; } // 途中で人数が減ってもこの範囲で出す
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
let roomsDirty = false; // 部屋が変わったら保存する印
const newCode = () => { for (;;) { const c = String(crypto.randomInt(100000, 1000000)); if (!rooms.has(c)) return c; } };
const newId = () => 'p' + crypto.randomBytes(3).toString('hex');
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16) || 'Player';
// 人に見せる名前：管理者が非表示にしたゲスト・報告が重なったゲストの名前は「Player」にする
const shownName = (gid, name, viewer) => (state.guests[gid]?.nameHidden || blocks(viewer).has(gid) ? 'Player' : name);
// ユーザーどうしのブロック（App Store Review Guideline 1.2）：ブロックした人の名前は自分には「Player」と見え、
// デイリーのランキングでは自分の表示から外れ、自分がホストの部屋には入れなくなる。相手には知らせない
const MAX_BLOCKS = 500;
const blocks = (gid) => new Set(gid && state.guests[gid]?.blocks ? state.guests[gid].blocks.map((x) => x.t) : []);
/** 報告・ブロックの相手を探す（デイリー：その日の rep。部屋：自分も入っている部屋の参加者の id） */
function findTarget(b, gid) {
  if (b.where === 'daily' && /^\d{5}$/.test(String(b.day)) && typeof b.rep === 'string') {
    const d = state.daily[Number(b.day)];
    const t = d ? Object.keys(d.players).find((g) => repToken(Number(b.day), g) === b.rep) || null : null;
    return { target: t, where: 'daily', name: t ? d.players[t].name : '' };
  }
  if (b.where === 'room' && typeof b.code === 'string' && typeof b.player === 'string') {
    const room = rooms.get(b.code.toUpperCase());
    // 部屋の外から名前を当てて報告・ブロックすることはできない
    const inRoom = room && (room.players.some((x) => x.gid === gid) || room.watchers.some((w) => w.gid === gid));
    const p = inRoom ? room.players.find((x) => x.id === b.player) : null;
    return { target: p?.gid || null, where: 'room', name: p?.name || '', room };
  }
  return { target: null, where: '', name: '' };
}
const blockKey = (by, t) => crypto.createHmac('sha256', KEY).update('block:' + by + ':' + t).digest('base64url').slice(0, 16);
/** 表示名を確かめる（不適切な語・連絡先・宣伝）。問題があれば理由 */
const badName = (name) => (name ? NAMES.nameProblem(cleanName(name)) : null);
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
  room.rev++; room.touched = Date.now(); roomsDirty = true;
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
// これからの回答の順番（表示用。状態は変えない）
function turnOrder(room, max = 8) {
  if (room.turn == null) return [];
  const out = [room.turn];
  if (room.settings.mode === 'team') {
    const ptr = [...(room.tptr || [0, 0])];
    let t = byId(room, room.turn)?.team ?? 0;
    for (let i = 1; i < max; i++) {
      t = 1 - t;
      let mem = alive(room).filter((p) => p.team === t);
      if (!mem.length) { t = 1 - t; mem = alive(room).filter((p) => p.team === t); }
      if (!mem.length) break;
      out.push(mem[ptr[t]++ % mem.length].id);
    }
    return out;
  }
  const all = seats(room).map((p) => p.id); const live = new Set(alive(room).map((p) => p.id));
  let i = all.indexOf(room.turn);
  for (let k = 1; k < all.length && out.length < max; k++) { const id = all[(i + k) % all.length]; if (live.has(id)) out.push(id); }
  return out;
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
  if (room.matchOver) return; // 勝敗の処理は1回だけ
  room.status = 'over'; room.matchOver = true; room.nextAt = 0;
  room.winner = { id: ids && ids.length === 1 ? ids[0] : null, ids: ids || [], team: team ?? null };
}
// ラウンドの結果（winner: id / team: 0|1 / どちらも null なら勝者なし）
function endRound(room, result) {
  if (room.status !== 'playing') return; // 同じラウンドを2回終わらせない（得点の二重加算を防ぐ）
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
  if (room.status !== 'playing') return;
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
    // 実際の時間（real）・罰（pen）・記録時間（total = real + pen）を分けて返す
    const times = Object.fromEntries(fins.map(([k, v]) => [k, { real: v.t - v.pen, pen: v.pen, total: v.t, steps: v.steps }]));
    endRound(room, { winner: id, team: null, reason: 'goal', time: f.t, steps: f.steps, times });
  }
}

// 通信が DROP_MS を超えて切れた人は途中退出
function dropGone(room, now) {
  if (room.status !== 'playing' && room.status !== 'between') return false;
  const list = inMatch(room);
  const gone = list.filter((p) => now - (p.seen || 0) > DROP_MS);
  if (!gone.length) return false;
  if (gone.length === list.length) {
    // 全員が同時に切れた：勝者なしで試合を終える
    for (const p of gone) { p.elim = true; p.dropped = true; }
    endMatch(room, [], null);
    return true;
  }
  for (const p of gone) {
    removeFromMatch(room, p, 'dropped');
    if (room.status === 'over') break;
  }
  return true;
}
// ホストがいなくなった（抜けた・30秒を超えて切れた）ら、席の順で次の人に引き継ぐ
function ensureHost(room, now = Date.now()) {
  const h = byId(room, room.host);
  const gone = !h || h.left || h.dropped || now - (h.seen || 0) > DROP_MS;
  if (!gone) return false;
  const next = seats(room).find((p) => p.id !== room.host && !p.dropped && now - (p.seen || 0) <= DROP_MS);
  if (!next) return false;
  room.host = next.id; next.ready = true;
  return true;
}
function removeFromMatch(room, p, why) {
  const wasTurn = room.status === 'playing' && room.turn === p.id;
  p.elim = true; p.dropped = why === 'dropped';
  ensureHost(room);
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
  if (room.status !== 'closed' && ensureHost(room, now)) changed = true;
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
function view(room, me, viewerGid) {
  const self = me != null ? room.players.find((p) => p.id === me && !p.left) : null;
  const vg = viewerGid || self?.gid || null;
  const n = seats(room).length;
  const speed = room.settings.mode === 'speed';
  const now = Date.now();
  const playing = room.status === 'playing';
  let timeLeft = playing ? Math.max(0, room.deadline - now) : 0;
  if (speed && playing && self && room.pen) timeLeft = Math.max(0, room.deadline - now - (room.pen[self.id] || 0));
  return {
    code: room.code, rev: room.rev, status: room.status, settings: room.settings, host: room.host,
    dict: DICT_VERSION, levels: LEVELS, levelInfo: levelInfo(room.settings.len, room.settings.mode, n),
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
    elapsed: speed && playing && room.startAt ? Math.max(0, now - room.startAt) : 0, // 実際の時間（記録時間 = これ + penalty）
    badWord: self ? room.badWord || null : null, // 観戦者には確定していない（はじかれた）回答を送らない
    teamScore: room.teamScore || [0, 0],
    lastFail: room.lastFail && now - room.lastFail.at < 4000 ? room.lastFail : null,
    players: seats(room).map((p) => ({
      id: p.id, name: shownName(p.gid, p.name, vg), ready: !!p.ready && !isBusy(p), busy: isBusy(p), team: p.team ?? null, score: p.score || 0, lives: p.lives ?? LIVES,
      out: !!p.out || !!p.elim, elim: !!p.elim, dropped: !!p.dropped, here: now - (p.seen || 0) < 10000,
    })),
    watchers: room.watchers.length,
    order: playing && !speed ? turnOrder(room) : null, // これからの回答の順番（今の手番から）
    me: self ? self.id : null,
    watching: !self,
  };
}

// ════════════════════════════════════════════════════════════════
// 保存（ゲスト・デイリー・コイン・部屋）。書くときは一時ファイルに書いてから置き換える（途中で止まっても壊れない）
// 毎日1回 backup/ に写しを残す（14日分）。サーバー全体の /srv/data のバックアップにも入る
// ════════════════════════════════════════════════════════════════
fs.mkdirSync(path.join(DATA_DIR, 'backup'), { recursive: true });
function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJsonFile(file, d) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return d; } }
// トークンに署名する鍵（初回だけ作る）
const KEY_FILE = path.join(DATA_DIR, 'secret.key');
if (!fs.existsSync(KEY_FILE)) writeAtomic(KEY_FILE, crypto.randomBytes(32).toString('hex'));
const KEY = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');

const STATE_FILE = path.join(DATA_DIR, 'state.json');
const state = readJsonFile(STATE_FILE, { guests: {}, daily: {} });
let stateDirty = false;
const markState = () => { stateDirty = true; };
function saveState(force) {
  if (!stateDirty && !force) return;
  stateDirty = false;
  writeAtomic(STATE_FILE, JSON.stringify(state));
  const day = new Date().toISOString().slice(0, 10);
  const bk = path.join(DATA_DIR, 'backup', `state-${day}.json`);
  if (!fs.existsSync(bk)) {
    fs.copyFileSync(STATE_FILE, bk);
    for (const f of fs.readdirSync(path.join(DATA_DIR, 'backup')).filter((x) => x.startsWith('state-')).sort().slice(0, -14)) fs.rmSync(path.join(DATA_DIR, 'backup', f));
  }
}

// 部屋：サーバーを再起動しても試合を失わない。止まっていた間は「一時停止」として時刻をずらし、全員に30秒の戻り時間を与える
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
function saveRooms() {
  if (!roomsDirty) return;
  roomsDirty = false;
  const list = [...rooms.values()].filter((r) => r.status !== 'closed').map((r) => ({ ...r, avoid: r.avoid ? [...r.avoid] : [], rids: undefined }));
  writeAtomic(ROOMS_FILE, JSON.stringify({ savedAt: Date.now(), rooms: list }));
}
function loadRooms(now = Date.now()) {
  const snap = readJsonFile(ROOMS_FILE, null);
  if (!snap) return 0;
  const down = Math.max(0, now - snap.savedAt);
  const shift = (o, k) => { if (o && typeof o[k] === 'number' && o[k] > 0) o[k] += down; };
  for (const r of snap.rooms) {
    r.avoid = new Set(r.avoid || []);
    for (const k of ['startAt', 'deadline', 'nextAt', 'touched']) shift(r, k);
    if (r.lastFail) shift(r.lastFail, 'at');
    if (r.fin) for (const f of Object.values(r.fin)) shift(f, 'at');
    for (const p of r.players) p.seen = now; // 戻ってくる時間（30秒）を全員に与える
    rooms.set(r.code, r);
  }
  return snap.rooms.length;
}
const bumpAndMark = bump; // bump が保存の印もつける

// ════════════════════════════════════════════════════════════════
// ゲスト（アカウント登録なし）：サーバーが ID を発行し、署名つきのトークンを渡す
// アプリはトークンを端末の安全な保管場所（iOS のキーチェーン）に入れる。ほかの人の ID では署名が合わない
// ════════════════════════════════════════════════════════════════
// トークン = ゲストID.版.署名。期限は設けない（アカウントがないので、期限切れはコインや記録を失うことになるため）
// 失効：ゲストの版（tv）を上げると古いトークンは使えなくなる（不正があったときの止め方）
const sign = (s) => crypto.createHmac('sha256', KEY).update(s).digest('base64url').slice(0, 32);
// ── 認証（段階10）：ゲストID（ずっと同じ）と、期限つきのアクセストークン・更新用トークンを分ける ──
// アクセストークン = ゲストID.版.期限（秒）.署名。期限は30日。期限が切れたら更新用トークンで取り直す（ゲストID・コインは変わらない）
// 更新用トークン = r.ゲストID.乱数。サーバーにはハッシュだけを置き、使うたびに入れ替える。古いものがもう一度使われたら盗まれたとみなして全部失効
// 失効：ゲストの版（tv）を上げると、アクセストークンも更新用トークンも使えなくなる
const ACCESS_TTL_S = Number(process.env.LADDER_ACCESS_TTL_S || 30 * 86400);
const LEGACY_TOKENS = process.env.LADDER_LEGACY_TOKENS !== '0'; // 期限のない古い形（段階9まで）。/v1/guest/upgrade で新しい形に替える
const nowS = () => Math.floor(nowMs() / 1000);
const tvOf = (id) => (state.guests[id] && state.guests[id].tv) || 1;
const guestToken = (id) => { const v = tvOf(id); return `${id}.${v}.${sign(id + '.' + v)}`; }; // 古い形（テストと移行のため）
function accessToken(id, now = nowS()) { const v = tvOf(id); const exp = now + ACCESS_TTL_S; return { token: `${id}.${v}.${exp}.${sign(`${id}.${v}.${exp}`)}`, exp: exp * 1000 }; }
const rtHash = (r) => crypto.createHash('sha256').update(r).digest('base64url');
/** 新しい更新用トークンを出し、前のものを prev に残す（もう一度使われたら盗難とみなすため） */
function issueRefresh(id) {
  const G = state.guests[id];
  const r = `r.${id}.${crypto.randomBytes(32).toString('base64url')}`;
  // old：さらに前の更新用トークン（5つまで）。使われたら盗まれた可能性があるので全部失効させる
  G.rt = { h: rtHash(r), tv: tvOf(id), at: Date.now(), prev: G.rt?.h || null, old: [G.rt?.prev, ...(G.rt?.old || [])].filter(Boolean).slice(0, 5) };
  markState();
  return r;
}
// 入れ替えた直後の答えを暗号化して10分だけ残す：更新の途中で通信が切れて答えが届かなかったとき、同じ古い更新用トークンでのやり直しに同じ答えを返す（盗難とみなさない）
const RT_GRACE_MS = 10 * 60000;
const RT_REPLAYS = 3; // 猶予の間に同じ答えを返す回数の上限
const encKey = crypto.createHash('sha256').update('rt-last:').update(KEY).digest();
function seal(obj) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', encKey, iv); const d = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]); return [iv, c.getAuthTag(), d].map((x) => x.toString('base64url')).join('.'); }
function unseal(s) { try { const [iv, tag, d] = s.split('.').map((x) => Buffer.from(x, 'base64url')); const c = crypto.createDecipheriv('aes-256-gcm', encKey, iv); c.setAuthTag(tag); return JSON.parse(Buffer.concat([c.update(d), c.final()]).toString()); } catch { return null; } }
function tokenPair(id) {
  const a = accessToken(id); const pair = { guest: id, token: a.token, exp: a.exp, refresh: issueRefresh(id) };
  state.guests[id].rt.last = seal(pair); markState();
  return pair;
}
const sigOk = (got, want) => { const a = Buffer.from(got), b = Buffer.from(want); return a.length === b.length && crypto.timingSafeEqual(a, b); };
/** 返り値：{ id, g } または { err: 'auth' | 'expired' | 'revoked' } */
function checkToken(t) {
  let m = /^(g[0-9a-f]{16})\.(\d{1,6})\.(\d{9,11})\.([A-Za-z0-9_-]{32})$/.exec(t);
  let legacy = false;
  if (!m) { m = /^(g[0-9a-f]{16})\.(\d{1,6})\.([A-Za-z0-9_-]{32})$/.exec(t); legacy = true; if (!m || !LEGACY_TOKENS) return { err: 'auth' }; }
  const signed = legacy ? `${m[1]}.${m[2]}` : `${m[1]}.${m[2]}.${m[3]}`;
  if (!sigOk(legacy ? m[3] : m[4], sign(signed))) return { err: 'auth' };
  const g = state.guests[m[1]];
  if (!g || (tomb.size && tomb.has(tombOf(m[1])))) return { err: 'auth' }; // いない・削除したゲスト（バックアップから戻っても使えない）
  if (g.revoked || (g.tv || 1) !== Number(m[2])) return { err: 'revoked' }; // 失効したトークン
  if (legacy && g.upgraded) return { err: 'revoked' }; // 新しい形に替えたあとは古い形を使えない
  if (!legacy && Number(m[3]) < nowS()) return { err: 'expired' };
  return { id: m[1], g, legacy };
}
function authGuest(req) { const r = checkToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')); return r.err ? null : r; }
/** 更新用トークンでアクセストークンを取り直す。返り値：[code, body] */
function refreshGuest(r) {
  const m = /^r\.(g[0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/.exec(String(r || ''));
  if (!m) return [401, { error: 'auth' }];
  const id = m[1]; const G = state.guests[id];
  if (!G || !G.rt || (tomb.size && tomb.has(tombOf(id)))) return [401, { error: 'auth' }];
  if (G.revoked || G.rt.tv !== tvOf(id)) return [401, { error: 'revoked' }];
  const h = rtHash(r);
  // 入れ替えた直後のやり直し（答えが届かなかった・同時に期限が切れた）：新しく作らず同じ答えを返す。
  // 安全のため：10分以内・3回まで。新しい更新用トークンがもう使われていたら（相手が先に進んでいる）やり直しは認めない
  if (G.rt.prev && sigOk(h, G.rt.prev) && Date.now() - G.rt.at < RT_GRACE_MS && G.rt.last && (G.rt.replays || 0) < RT_REPLAYS) {
    const again = unseal(G.rt.last);
    if (again) { G.rt.replays = (G.rt.replays || 0) + 1; markState(); aCount('token_refresh_retry'); if (G.rt.replays > 1) audit('auto', 'token_retry', { guest: id, n: G.rt.replays }); return [200, again]; }
  }
  if ((G.rt.prev && sigOk(h, G.rt.prev)) || (G.rt.old || []).some((x) => sigOk(h, x))) { // 猶予を過ぎた・回数を超えた・さらに前の更新用トークン。入れ替えから10分を過ぎて古い更新用トークンが使われた：盗まれた可能性 → 全部失効
    G.tv = tvOf(id) + 1; delete G.rt; markState(); aCount('token_reuse'); audit('auto', 'token_reuse', { guest: id });
    return [401, { error: 'revoked' }];
  }
  if (!sigOk(h, G.rt.h)) return [401, { error: 'auth' }];
  aCount('token_refresh');
  return [200, tokenPair(id)];
}
/** トークンを失効させる（stop：このゲストを使えなくする。false なら新しい版のトークンを返す） */
function revokeGuest(id, stop = false) {
  const g = state.guests[id];
  if (!g) return null;
  g.tv = (g.tv || 1) + 1; delete g.rt;
  if (stop) g.revoked = true;
  markState();
  return stop ? null : guestToken(id);
}
// 管理者の操作と自動の安全処理の記録（日時・操作・対象。管理キーは書かない）。1行1件の JSON
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
function audit(who, action, detail = {}) {
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify({ at: new Date().toISOString(), who, action, ...detail }) + '\n', { mode: 0o600 }); } catch { /* 記録に失敗しても処理は続ける */ }
}
// 削除したゲストの「墓標」：ゲストIDそのものではなく鍵つきハッシュだけを残す（個人を表す値は残さない）
// バックアップから state.json などを戻しても、起動時と戻したあとにこの一覧で消し直すので、削除したデータは戻らない
// 戻すときは deleted.json だけは今のものを使う（restore.js がそうする）
const DELETED_FILE = path.join(DATA_DIR, 'deleted.json');
const tomb = new Set(readJsonFile(DELETED_FILE, { h: [] }).h);
const tombOf = (gid) => crypto.createHmac('sha256', KEY).update('deleted:' + gid).digest('base64url').slice(0, 22);
function bury(gid) { tomb.add(tombOf(gid)); writeAtomic(DELETED_FILE, JSON.stringify({ h: [...tomb] })); }
/** 墓標にあるゲストのデータを消す（ゲスト・デイリーの記録・分析の利用記録・部屋の名前）。消した数を返す */
function purgeDeleted() {
  let n = 0;
  const dead = (gid) => typeof gid === 'string' && gid !== 'deleted' && tomb.has(tombOf(gid));
  for (const gid of Object.keys(state.guests)) if (dead(gid)) { delete state.guests[gid]; n++; }
  for (const d of Object.values(state.daily || {})) for (const gid of Object.keys(d.players || {})) if (dead(gid)) { delete d.players[gid]; n++; }
  for (const d of Object.values(A.days || {})) for (const gid of Object.keys(d.act || {})) if (dead(gid)) { delete d.act[gid]; n++; aDirty = true; }
  for (const room of rooms.values()) for (const x of room.players) if (dead(x.gid)) { x.name = '—'; x.gid = 'deleted'; x.left = true; n++; roomsDirty = true; }
  if (n) markState();
  return n;
}
function newGuest() {
  const id = 'g' + crypto.randomBytes(8).toString('hex');
  state.guests[id] = { created: Date.now(), coins: START_COINS, ledger: {}, stages: {} };
  markState();
  return id;
}

// ── アクセスの制限（IP ごと・ゲストごと・部屋コードの総当たり） ──
const hits = new Map();
function over(key, limit, winMs = 60000) {
  const m = Math.floor(Date.now() / winMs);
  const h = hits.get(key);
  if (!h || h.m !== m) { hits.set(key, { m, n: 1 }); return false; }
  return ++h.n > limit;
}
const codeFails = new Map(); // ip -> [時刻...]（10分）
function codeBlocked(ip) {
  const now = Date.now();
  const list = (codeFails.get(ip) || []).filter((t) => now - t < 600000);
  codeFails.set(ip, list);
  return list.length >= CODE_FAILS;
}
const codeFailed = (ip) => { (codeFails.get(ip) || codeFails.set(ip, []).get(ip)).push(Date.now()); };

// ── 二重送信の防止：同じリクエストID（rid）には、前と同じ答えを返し、処理は1回だけ ──
const ridCache = new Map(); // gid -> Map(rid -> {code, body, at})
function ridGet(gid, rid) {
  const m = ridCache.get(gid);
  const hit = m && m.get(rid);
  return hit && Date.now() - hit.at < 600000 ? hit : null;
}
function ridPut(gid, rid, code, body) {
  let m = ridCache.get(gid);
  if (!m) { m = new Map(); ridCache.set(gid, m); }
  m.set(rid, { code, body, at: Date.now() });
  if (m.size > 100) m.delete(m.keys().next().value);
}
// 10分を過ぎた答えは使わないので、1分ごとに捨てる（捨てないと、来たゲストの分だけメモリが増え続ける）
function ridSweep(now = Date.now()) {
  for (const [gid, m] of ridCache) {
    for (const [rid, v] of m) if (now - v.at >= 600000) m.delete(rid);
    if (!m.size) ridCache.delete(gid);
  }
}
setInterval(ridSweep, 60000).unref();

// ════════════════════════════════════════════════════════════════
// デイリー（世界共通の1日1問）：日付はサーバーの時刻（UTC）で決める。端末の時計を動かしても変わらない
// 初回の挑戦だけランキングに載る。ヒントを使った挑戦と再挑戦は載らない。報酬は1日1回
// ════════════════════════════════════════════════════════════════
const DAILY_POOL = [...(DATA.puzzles[4] || []), ...(DATA.puzzles[5] || [])]; // アプリの dailyPuzzle と同じ並び
const dayOf = (t) => Math.floor(t / 86400000);
function dailyPuzzle(day) { const p = DAILY_POOL[(day * 7919) % DAILY_POOL.length]; return { from: p[0], to: p[1], par: p[2] }; }
function dailyOf(day) {
  const d = state.daily[day] || (state.daily[day] = { players: {} });
  return d;
}
function pruneDaily(now = Date.now()) {
  const keep = dayOf(now) - 30; // 30日分だけ残す
  for (const k of Object.keys(state.daily)) if (Number(k) < keep) { delete state.daily[k]; markState(); }
}
const COMMON = {};
for (const n of LENS) COMMON[n] = new Set((DATA.common[n] || '').split(' '));
// 次の1手（使った単語を除いて最短の道。よく使う単語の道を優先）
function nextStep(cur, to, used) {
  const bad = new Set(used);
  for (const pool of [COMMON[cur.length], ACCEPT[cur.length]]) {
    const prev = new Map([[cur, null]]); const q = [cur];
    while (q.length) {
      const u = q.shift(); if (u === to) break;
      for (let i = 0; i < u.length; i++) for (const c of ABC) {
        if (c === u[i]) continue;
        const v = u.slice(0, i) + c + u.slice(i + 1);
        if ((pool.has(v) || v === to) && isWord(v) && !prev.has(v) && (!bad.has(v) || v === to)) { prev.set(v, u); q.push(v); }
      }
    }
    if (prev.has(to)) { let x = to; while (prev.get(x) !== cur) x = prev.get(x); return x; }
  }
  return null;
}
// 順位：手数が少ない順 → 記録（実際の時間＋罰）が短い順。記録は画面と同じ0.1秒単位（切り捨て）で比べる。
// 手数も記録も同じなら同じ順位（1,1,3…）。
// 同じ順位のあいだの並びは、先にクリアした人が上
const tenth = (ms) => Math.floor(ms / 100);
// 報告に使う目印（ゲストIDを見せずに、その日のランキングの人を指す）
const repToken = (day, g) => crypto.createHmac('sha256', KEY).update(`rep:${day}:${g}`).digest('base64url').slice(0, 12);
function dailyRank(day) {
  const d = dailyOf(day);
  const list = Object.entries(d.players).filter(([g, e]) => e.ranked && !state.guests[g]?.blocked).map(([gid, e]) => ({ gid, name: shownName(gid, e.name), ...e.ranked }))
    .sort((a, b) => a.moves - b.moves || tenth(a.total) - tenth(b.total) || a.at - b.at);
  list.forEach((e, i) => { const p = list[i - 1]; e.rank = p && p.moves === e.moves && tenth(p.total) === tenth(e.total) ? p.rank : i + 1; });
  return list;
}
// テストだけで時計を進める（本番では使わない。デイリーの日付の切り替えを試すため）
let clockSkew = 0;
const nowMs = () => Date.now() + clockSkew;
// 日付をまたいだ挑戦：前の日に始めた挑戦は、UTC 0時から1時間までは続けられる（その日の記録・報酬になる）。
// それを過ぎたら未完了で終わる。時間はサーバーで進み続けるので、またいでも有利にはならない
const DAILY_CARRY_MS = Number(process.env.LADDER_DAILY_CARRY_MS || 3600000);
function dailyActive(gid, now) {
  const day = dayOf(now);
  for (const d of [day, day - 1]) {
    if (d < day && now - day * 86400000 > DAILY_CARRY_MS) break;
    const e = state.daily[d]?.players[gid];
    const cur = e && e.cur != null ? e.attempts[e.cur] : null;
    if (cur && !cur.done) return { day: d, e, cur };
  }
  return null;
}
const rec = (o) => ({ moves: o.moves, real: o.real, pen: o.pen, total: o.total });
const starsFor = (steps, par) => (steps <= par ? 3 : steps <= par + 2 ? 2 : 1);
function grant(g, key, coins) {
  if (g.ledger[key]) return 0; // 同じ報酬は2回もらえない
  g.ledger[key] = Date.now(); g.coins += coins; markState();
  return coins;
}

// ── 分析（個人を特定しない集計） ──
// 使うのはゲストID（ランダム）とサーバーの日付だけ。IP・端末情報・名前は記録しない
// 日ごとの利用者の一覧は95日、回数の集計は400日で消す（プライバシーポリシーに書く）
// 集計を見るための鍵：環境変数 LADDER_ADMIN_KEY、なければサーバーのデータ置き場に初回だけ作る admin.key（ログ・Git には出さない）
const ADMIN_FILE = path.join(DATA_DIR, 'admin.key');
if (!process.env.LADDER_ADMIN_KEY && !fs.existsSync(ADMIN_FILE)) writeAtomic(ADMIN_FILE, crypto.randomBytes(32).toString('base64url'));
const adminFails = new Map(); // 管理用の鍵をまちがえた時刻（IP ごと）
const ADMIN_KEY = process.env.LADDER_ADMIN_KEY || fs.readFileSync(ADMIN_FILE, 'utf8').trim();
const EVENTS = new Set(['session_start', 'tutorial_start', 'tutorial_done', 'tutorial_skip', 'stage_start', 'stage_clear', 'stage_quit', 'stage_dead_end',
  'ad_show', 'ad_reward_start', 'ad_reward_done', 'ad_left', 'net_error',
  // 段階9：広告の読み込み・表示・推定収益（推定は SDK の値。確定は AdMob の実績を管理者が入れる）
  'ad_load_ok', 'ad_load_fail', 'ad_impression', 'ad_paid', 'iap_buy', 'iap_fail', 'iap_cancel', 'iap_pending', 'iap_restore']);
// 分析のデータはゲームの運営に要る記録（ゲスト・コイン・部屋）とは別のファイルに置く
const ANALYTICS_FILE = path.join(DATA_DIR, 'analytics.json');
const A = readJsonFile(ANALYTICS_FILE, state.analytics || { days: {} });
if (state.analytics) { delete state.analytics; markState(); } // 前の版で state に入っていた分を移す
let aDirty = false;
function saveAnalytics(force) { if (!aDirty && !force) return; aDirty = false; writeAtomic(ANALYTICS_FILE, JSON.stringify(A)); }
function aDay(day) { return A.days[day] || (A.days[day] = { act: {}, c: {}, st: {} }); }
function aCount(key, n = 1, day = dayOf(Date.now())) { const d = aDay(day); d.c[key] = (d.c[key] || 0) + n; aDirty = true; }
function aSeen(gid, now = Date.now()) {
  const d = aDay(dayOf(now));
  if (!d.act[gid]) { d.act[gid] = 1; aDirty = true; }
}
function aStage(id, k, day = dayOf(Date.now())) {
  if (!/^[3-6]-\d{1,3}$/.test(id)) return;
  const st = aDay(day).st; const r = st[id] || (st[id] = [0, 0, 0, 0]); // 開始・クリア・やめた・行き止まり
  r[k]++; aDirty = true;
}
function pruneAnalytics(now = Date.now()) {
  const today = dayOf(now);
  for (const k of Object.keys(A.days)) {
    if (Number(k) < today - 400) { delete A.days[k]; aDirty = true; }
    else if (Number(k) < today - 95 && A.days[k].act) { A.days[k].n = Object.keys(A.days[k].act).length; delete A.days[k].act; aDirty = true; }
  }
}
const sub = (v) => (typeof v === 'string' && /^[a-z0-9_-]{1,24}$/.test(v) ? v : '');
function takeEvent(gid, e) {
  const n = String(e?.n || '');
  if (!EVENTS.has(n)) return false;
  const p = e.p && typeof e.p === 'object' ? e.p : {};
  if (n.startsWith('stage_')) aStage(String(p.id || ''), { stage_start: 0, stage_clear: 1, stage_quit: 2, stage_dead_end: 3 }[n]);
  aCount(n);
  const kind = sub(p.type) || sub(p.kind);
  if (kind) aCount(n + ':' + kind);
  // 推定収益：通貨ごとにマイクロ単位で足す（1件 1万ドル相当以上は捨てる）
  if (n === 'ad_paid') {
    const micros = Math.round(Number(p.micros)); const cur = /^[A-Z]{3}$/.test(String(p.cur)) ? p.cur : null;
    if (cur && micros > 0 && micros < 1e10) aCount(`rev_est:${cur}:${kind || 'other'}`, micros);
  }
  return true;
}
function stats(days = 30, now = Date.now()) {
  const today = dayOf(now);
  const actOf = (d) => A.days[d]?.act || null;
  const uniq = (from, to) => { const u = new Set(); for (let d = from; d <= to; d++) for (const g of Object.keys(actOf(d) || {})) u.add(g); return u.size; };
  const daily = [];
  for (let d = today - days + 1; d <= today; d++) {
    const r = A.days[d] || { c: {} }; const dau = actOf(d) ? Object.keys(actOf(d)).length : (r.n || 0);
    const dp = Object.keys(state.daily[d]?.players || {}).length;
    daily.push({ day: new Date(d * 86400000).toISOString().slice(0, 10), dau, dailyPlayers: dp, dailyRate: dau ? dp / dau : null });
  }
  // 継続率：その日に初めて来たゲストのうち、n日後にも来た割合（集計期間の全コホートの合計）
  const ret = {};
  for (const n of [1, 7, 30]) {
    let base = 0, back = 0;
    for (const [g, G] of Object.entries(state.guests)) {
      const d0 = dayOf(G.created);
      if (d0 + n > today || d0 < today - days - n) continue;
      if (!actOf(d0 + n) && !(A.days[d0 + n]?.n)) continue; // その日の一覧がもうない
      base++; if (actOf(d0 + n)?.[g]) back++;
    }
    ret['d' + n] = base ? { rate: back / base, cohort: base } : null;
  }
  const sum = (key) => { let t = 0; for (let d = today - days + 1; d <= today; d++) t += A.days[d]?.c?.[key] || 0; return t; };
  const keys = new Set(); for (let d = today - days + 1; d <= today; d++) for (const k of Object.keys(A.days[d]?.c || {})) keys.add(k);
  const counts = Object.fromEntries([...keys].sort().map((k) => [k, sum(k)]));
  const stages = {};
  for (let d = today - days + 1; d <= today; d++) for (const [id, r] of Object.entries(A.days[d]?.st || {})) {
    const s = stages[id] || (stages[id] = [0, 0, 0, 0]); r.forEach((v, i) => { s[i] += v; });
  }
  const stageRows = Object.entries(stages).map(([id, [start, clear, quit, dead]]) => ({ id, start, clear, quit, dead, clearRate: start ? clear / start : null, quitRate: start ? quit / start : null }));
  const modes = {};
  for (const m of ['turn', 'survival', 'speed', 'team']) { const c = counts['match_start:' + m] || 0; modes[m] = { matches: c, avgPlayers: c ? (counts['match_players:' + m] || 0) / c : null }; }
  const rate = (a, b) => (counts[b] ? (counts[a] || 0) / counts[b] : null);
  return {
    days, daily, wau: uniq(today - 6, today), mau: uniq(today - 29, today), retention: ret,
    tutorialRate: rate('tutorial_done', 'tutorial_start'), modes,
    rooms: { created: counts.room_create || 0, filled: counts.room_filled || 0, joinRate: rate('room_filled', 'room_create') },
    ads: adStats(counts, daily, days, today),
    netErrors: Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith('net_error')).map(([k, v]) => [k, v])),
    counts, stages: stageRows,
    note: '収益の確定値は AdMob の実績（confirmed）。estimated はアプリの SDK が知らせた推定',
  };
}


// ════════════════════════════════════════════════════════════════
// 段階9：広告と購入。コイン・お試しの期限・持ち物はサーバーが正
// ════════════════════════════════════════════════════════════════
const BUNDLE_ID = process.env.LADDER_BUNDLE_ID || 'com.fukuda.wordladder';
// 商品（すべて買い切り）。セットは中身を展開して持ち物にする
const LOOKS = { theme: ['aurora', 'dusk', 'forest'], tile: ['glass', 'round', 'gold'], effect: ['confetti', 'stars'] };
const ALL_LOOKS = [...LOOKS.theme.map((x) => 'theme:' + x), ...LOOKS.tile.map((x) => 'tile:' + x), ...LOOKS.effect.map((x) => 'effect:' + x)];
const PRODUCTS = {
  'wordladder.removeads': ['removeads'],
  ...Object.fromEntries(Object.entries(LOOKS).flatMap(([k, xs]) => xs.map((x) => [`wordladder.${k}.${x}`, [`${k}:${x}`]]))),
  'wordladder.themes.all': LOOKS.theme.map((x) => 'theme:' + x),
  'wordladder.tiles.all': LOOKS.tile.map((x) => 'tile:' + x),
  'wordladder.effects.all': LOOKS.effect.map((x) => 'effect:' + x),
  'wordladder.looks.all': ALL_LOOKS,
  'wordladder.premium': ['removeads', ...ALL_LOOKS],
};
// 同じ購入（originalTransactionId）を使えるゲスト：新しく確かめた順に5人まで。6人目が確かめると、いちばん前に確かめたゲストから外れる
// （正規の購入者は入れ直し・機種変更・データ削除のあとも「購入を復元」でいつでも戻せる。外れた側も復元すれば戻る）
// 共有を防ぐため、1つの購入に新しいゲストがつくのは24時間に10回まで
const IAP_ACTIVE_GUESTS = 5;
const IAP_NEW_PER_DAY = 10;
const SANDBOX_DAYS = 7; // Sandbox（TestFlight・審査）の購入は本番の購入として扱わない：別に数え、7日で使えなくなる
if (!state.iapTx || Object.values(state.iapTx).some((v) => typeof v[0] === 'string')) {
  // 段階9の形（ゲストIDの並び）から移す
  state.iapTx = Object.fromEntries(Object.entries(state.iapTx || {}).map(([k, v]) => [k, { users: v.map((g) => (typeof g === 'string' ? { g, at: 0 } : g)), binds: [] }]));
}
if (!state.adTx) state.adTx = {}; // AdMob の transaction_id -> 受けた時刻（7日で消す）
function entitlements(G) {
  const items = new Set(); const products = [];
  const now = nowMs();
  for (const t of Object.values(G.iap || {})) {
    if (t.revoked) continue;
    if (t.env === 'Sandbox' && now - (t.seen || t.at) > SANDBOX_DAYS * 86400000) continue;
    products.push(t.p); for (const it of PRODUCTS[t.p] || []) items.add(it);
  }
  const sandbox = Object.values(G.iap || {}).some((t) => t.env === 'Sandbox' && !t.revoked);
  return { products: [...new Set(products)].sort(), items: [...items].sort(), adsRemoved: items.has('removeads'), ...(sandbox ? { sandbox: true } : {}) };
}
function walletView(G, now = nowMs()) {
  const trials = {}; for (const [k, v] of Object.entries(G.trials || {})) if (v > now) trials[k] = v;
  return { coins: G.coins, stages: G.stages, now, trials, hints: G.hints || 0, ...entitlements(G), ...(G.displaced ? { displaced: true } : {}) };
}
/** 購入を1件受け付ける（アプリからの確認・復元、Apple からの通知の両方で使う）。Apple の署名は確かめ済みのもの */
function acceptTx(gid, G, tx, now = nowMs()) {
  if (tx.bundleId !== BUNDLE_ID) return { ok: false, why: 'bundle' };
  if (!PRODUCTS[tx.productId]) return { ok: false, why: 'product' };
  if (tx.type !== 'Non-Consumable') return { ok: false, why: 'type' };
  if (!['Production', 'Sandbox'].includes(tx.environment)) return { ok: false, why: 'environment' };
  if (tx.environment === 'Sandbox' && process.env.LADDER_IAP_SANDBOX === '0') return { ok: false, why: 'sandbox' };
  if (!/^\d{1,20}$/.test(String(tx.transactionId || '')) || !/^\d{1,20}$/.test(String(tx.originalTransactionId || ''))) return { ok: false, why: 'transactionId' };
  if (tx.inAppOwnershipType && tx.inAppOwnershipType !== 'PURCHASED') return { ok: false, why: 'ownership' }; // ファミリー共有はしない
  const pd = Number(tx.purchaseDate), sd = Number(tx.signedDate);
  if (!(pd > 0) || !(sd > 0) || pd > sd + 300000 || sd > now + 300000) return { ok: false, why: 'dates' };
  const ot = String(tx.originalTransactionId);
  const rec = state.iapTx[ot] || (state.iapTx[ot] = { users: [], binds: [] });
  rec.users = rec.users.filter((u) => state.guests[u.g]);
  const already = rec.users.some((u) => u.g === gid);
  rec.binds = rec.binds.filter((t) => now - t < 86400000);
  if (!already && rec.binds.length >= IAP_NEW_PER_DAY) { markState(); return { ok: false, why: 'tooManyDevices' }; }
  if (!already) rec.binds.push(now);
  rec.users = [...rec.users.filter((u) => u.g !== gid), { g: gid, at: now }];
  while (rec.users.length > IAP_ACTIVE_GUESTS) { // いちばん前に確かめたゲストから外す（復元すれば戻る）
    const old = rec.users.shift(); const og = state.guests[old.g];
    if (og?.iap?.[ot]) { delete og.iap[ot]; og.displaced = now; aCount('iap_displaced'); } // その端末には「ほかの端末へ移った」と知らせる
  }
  G.iap = G.iap || {}; delete G.displaced;
  const revoked = !!tx.revocationDate;
  const prev = G.iap[ot];
  G.iap[ot] = { p: tx.productId, tx: String(tx.transactionId), at: pd, seen: now, env: tx.environment, ...(revoked ? { revoked: Number(tx.revocationDate), why: tx.revocationReason ?? null } : {}) };
  markState();
  if (!prev) aCount(`iap_new:${tx.environment === 'Sandbox' ? 'sandbox' : 'production'}`);
  return { ok: true, productId: tx.productId, revoked, env: tx.environment };
}
/** 返金・取り消し：その購入を使っている全員から外す */
function revokeTx(ot, at) {
  for (const gid of (state.iapTx[String(ot)]?.users || []).map((u) => u.g)) {
    const G = state.guests[gid]; const t = G?.iap?.[String(ot)];
    if (t && !t.revoked) { t.revoked = at || Date.now(); markState(); }
  }
}

// ── 広告の設定（サーバーで変えられる。アプリは最後に受け取った設定か、安全な初期値で動く）──
const ADS_FILE = path.join(DATA_DIR, 'ads-config.json');
const AD_PLACES = ['home', 'stages', 'lobby', 'matchResult', 'localSetup', 'localResult', 'dailySelect', 'dailyResult', 'ranking', 'history', 'vocab', 'stats'];
const ADS_DEFAULT = {
  v: 1,
  banner: Object.fromEntries(AD_PLACES.map((k) => [k, true])),
  interstitial: { soloClears: 2, soloRetries: 3, afterOnline: true, afterLocal: true, afterDaily: true, dailyPerDay: 1, minIntervalSec: 90, graceStages: 3 },
  rewarded: { coins: true, daily: true, hint: true, double: true, trial: true, coinsPerDay: 10 },
  // 広告の内容の上限（Google の区分 G・PG・T・MA）。年齢区分が決まるまで、いちばん控えめな G
  maxAdRating: 'G',
  // 未成年の個人情報保護の区分（内容の上限とは別の設定）。UMP は年齢を判定しないので、公開前に本人が確かめて決める。'unset' はアプリから送らない
  minors: { childDirected: 'no', underAge: 'unset' },
};
let adsConfig = { ...ADS_DEFAULT, ...readJsonFile(ADS_FILE, {}) };
function cleanAdsConfig(b) {
  const c = JSON.parse(JSON.stringify(ADS_DEFAULT));
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : d);
  for (const k of AD_PLACES) if (typeof b?.banner?.[k] === 'boolean') c.banner[k] = b.banner[k];
  const i = b?.interstitial || {};
  c.interstitial = { soloClears: num(i.soloClears, 0, 50, 2), soloRetries: num(i.soloRetries, 0, 50, 3), afterOnline: i.afterOnline !== false, afterLocal: i.afterLocal !== false,
    afterDaily: i.afterDaily !== false, dailyPerDay: num(i.dailyPerDay, 0, 5, 1), minIntervalSec: num(i.minIntervalSec, 30, 3600, 90), graceStages: num(i.graceStages, 0, 50, 3) };
  const r = b?.rewarded || {};
  for (const k of ['coins', 'daily', 'hint', 'double', 'trial']) if (typeof r[k] === 'boolean') c.rewarded[k] = r[k];
  c.rewarded.coinsPerDay = num(r.coinsPerDay, 0, 50, 10);
  c.maxAdRating = ['G', 'PG', 'T', 'MA'].includes(b?.maxAdRating) ? b.maxAdRating : 'G';
  const tri = (x, d) => (['yes', 'no', 'unset'].includes(x) ? x : d);
  c.minors = { childDirected: tri(b?.minors?.childDirected, 'no'), underAge: tri(b?.minors?.underAge, 'unset') };
  c.v = (adsConfig.v || 1) + 1;
  return c;
}

// ── リワード広告：先に「何の報酬か」をサーバーに登録し（nonce）、AdMob の SSV が届いたら渡す ──
const AD_REWARD = { coins: 100, daily: 200 };
const AD_INTENT_MS = 3600000; // 登録から1時間を過ぎた SSV は受けない
const AD_LATE_MS = 120000; // 2分たっても届かなければ「届いていない」と知らせる（復旧の案内）
// SSV の ad_unit（リワード広告ユニットIDの / より後ろの数字）。環境変数か、管理者が入れた admob.json。
// 本番で空のときは SSV を受けない（他人の AdMob アプリから、この住所に署名つきの呼び出しを向けられるのを防ぐ）
const ADMOB_FILE = path.join(DATA_DIR, 'admob.json');
// Rungly のリワード広告ユニット（ca-app-pub-7354297559288194/2435801380）。広告ユニットの ID は秘密ではない
const ADMOB_DEFAULT_REWARDED = ['2435801380'];
const admobUnits = () => new Set([...ADMOB_DEFAULT_REWARDED, ...String(process.env.LADDER_ADMOB_REWARDED_UNITS || '').split(','), ...(readJsonFile(ADMOB_FILE, {}).rewardedUnits || [])].map((x) => String(x).trim()).filter((x) => /^\d{6,}$/.test(x)));
let ADMOB_UNITS = admobUnits();
function adEligible(G, kind, x, now) {
  const day = dayOf(now);
  if (!adsConfig.rewarded[kind]) return 'off';
  if (kind === 'coins') { if ((G.ledger['adcoins:' + day] || 0) >= adsConfig.rewarded.coinsPerDay) return 'limit'; }
  else if (kind === 'daily') { if (G.ledger['addaily:' + day]) return 'taken'; }
  else if (kind === 'double') {
    const fc = G.firstClear?.[x.stage];
    if (!fc || now - fc.at > 3600000) return 'noClear';
    if (G.ledger['double:' + x.stage]) return 'taken';
  } else if (kind === 'trial') {
    const it = String(x.item || '');
    if (!ALL_LOOKS.includes(it)) return 'badItem';
    if (entitlements(G).items.includes(it)) return 'owned';
  } else if (kind !== 'hint') return 'kind';
  return null;
}
function adGrant(G, it, now) {
  const day = dayOf(now);
  if (it.kind === 'coins') { G.coins += AD_REWARD.coins; G.ledger['adcoins:' + day] = (G.ledger['adcoins:' + day] || 0) + 1; return { coins: AD_REWARD.coins }; }
  if (it.kind === 'daily') { G.ledger['addaily:' + day] = now; G.coins += AD_REWARD.daily; return { coins: AD_REWARD.daily }; }
  if (it.kind === 'hint') { G.hints = (G.hints || 0) + 1; return { hints: 1 }; }
  if (it.kind === 'double') { const got = G.firstClear[it.stage].got; G.ledger['double:' + it.stage] = now; G.coins += got; return { coins: got }; }
  if (it.kind === 'trial') { G.trials = G.trials || {}; G.trials[it.item] = Math.max(now, G.trials[it.item] || 0) + 86400000; return { trial: it.item, until: G.trials[it.item] }; }
  return {};
}
function intentView(it, now) {
  const st = it.st === 'wait' && now - it.at > AD_LATE_MS ? 'late' : it.st;
  return { nonce: it.n, kind: it.kind, st, result: it.result || null, why: it.why || null, at: it.at };
}
function pruneAds(now = Date.now()) {
  for (const [k, t] of Object.entries(state.adTx)) if (now - t > 7 * 86400000) { delete state.adTx[k]; markState(); }
  for (const G of Object.values(state.guests)) if (G.ads) for (const [n, it] of Object.entries(G.ads)) if (now - it.at > 3 * 86400000) { delete G.ads[n]; markState(); }
}
/** AdMob の SSV を受ける。確かめられた分だけ渡す（同じ transaction_id は1回だけ） */
async function handleSsv(rawQuery, now = nowMs()) {
  const v = await V.verifyAdmobSsv(rawQuery);
  if (!v.ok) { aCount('ssv_reject:' + v.why); return [400, { error: v.why }]; }
  const q = v.p;
  const tx = String(q.transaction_id || '');
  if (!tx) return [400, { error: 'noTx' }];
  if (state.adTx[tx]) return [200, { ok: true, dup: true }]; // 二重：AdMob の再送には 200 を返す
  // AdMob の画面の「URL を確認」が送る試験の呼び出し（署名は本物・広告ユニットは 1234567890）。報酬は渡さず 200 を返す
  if (String(q.ad_unit) === '1234567890') { aCount('ssv_verify_ping'); return [200, { ok: true, test: true }]; }
  const ts = Number(q.timestamp);
  if (!(ts > now - AD_INTENT_MS && ts < now + 300000)) { aCount('ssv_reject:time'); return [400, { error: 'time' }]; }
  if (!ADMOB_UNITS.size && process.env.NODE_ENV === 'production') { aCount('ssv_reject:noUnits'); return [400, { error: 'unitNotConfigured' }]; }
  if (ADMOB_UNITS.size && !ADMOB_UNITS.has(String(q.ad_unit))) { aCount('ssv_reject:unit'); return [400, { error: 'unit' }]; }
  if (!(Number(q.reward_amount) >= 1)) return [400, { error: 'amount' }];
  const gid = String(q.user_id || '');
  const G = state.guests[gid];
  if (!G || tomb.has(tombOf(gid))) { aCount('ssv_reject:guest'); return [400, { error: 'guest' }]; } // 削除したゲストは広告で生き返らない
  const it = G.ads?.[String(q.custom_data || '')];
  if (!it || it.st !== 'wait' || now - it.at > AD_INTENT_MS) { aCount('ssv_reject:intent'); return [400, { error: 'intent' }]; }
  state.adTx[tx] = now;
  const why = adEligible(G, it.kind, it, now);
  if (why) { it.st = 'refused'; it.why = why; it.tx = tx; markState(); return [200, { ok: false, why }]; }
  it.result = adGrant(G, it, now); it.st = 'done'; it.tx = tx; it.doneAt = now; markState();
  aCount('ad_grant:' + it.kind);
  return [200, { ok: true }];
}

// 広告の集計：表示数・完了数・取得の成功率・広告のあとの離脱・推定と確定の収益・eCPM・ARPDAU
function adStats(counts, daily, days, today) {
  const pick = (pre) => Object.fromEntries(Object.entries(counts).filter(([k]) => k.startsWith(pre)).map(([k, v]) => [k.slice(pre.length), v]));
  const shown = pick('ad_show:'); const imp = pick('ad_impression:');
  const ok = counts.ad_load_ok || 0, fail = counts.ad_load_fail || 0;
  const dauSum = daily.reduce((a, d) => a + d.dau, 0);
  const est = {}; // 通貨 -> { total, byFormat }
  for (const [k, v] of Object.entries(counts)) {
    const m = /^rev_est:([A-Z]{3}):(.+)$/.exec(k); if (!m) continue;
    const e = est[m[1]] || (est[m[1]] = { micros: 0, byFormat: {} }); e.micros += v; e.byFormat[m[2]] = (e.byFormat[m[2]] || 0) + v;
  }
  const impTotal = Object.values(imp).reduce((a, b) => a + b, 0) || Object.values(shown).reduce((a, b) => a + b, 0);
  const money = (micros) => micros / 1e6;
  const estimated = Object.fromEntries(Object.entries(est).map(([c, e]) => [c, { revenue: money(e.micros), byFormat: Object.fromEntries(Object.entries(e.byFormat).map(([f, v]) => [f, money(v)])),
    ecpm: impTotal ? money(e.micros) / impTotal * 1000 : null, arpdau: dauSum ? money(e.micros) / dauSum : null }]));
  // AdMob の確定値（管理者が AdMob の実績から入れた日ごとの値）
  const conf = {}; let confImp = 0;
  for (let d = today - days + 1; d <= today; d++) {
    const r = A.admob?.[d]; if (!r) continue;
    conf[r.cur] = (conf[r.cur] || 0) + r.micros; confImp += r.impressions || 0;
  }
  const confirmed = Object.fromEntries(Object.entries(conf).map(([c, m]) => [c, { revenue: money(m), ecpm: confImp ? money(m) / confImp * 1000 : null, arpdau: dauSum ? money(m) / dauSum : null }]));
  return {
    shown, impressions: imp, rewardStarted: counts.ad_reward_start || 0, rewardCompleted: counts.ad_reward_done || 0,
    rewardCompleteRate: counts.ad_reward_start ? (counts.ad_reward_done || 0) / counts.ad_reward_start : null,
    loadOk: ok, loadFail: fail, fillRate: ok + fail ? ok / (ok + fail) : null, loadFailBy: pick('ad_load_fail:'),
    leftAfterAdRate: counts.ad_show ? (counts.ad_left || 0) / counts.ad_show : null,
    rewardsGranted: pick('ad_grant:'),
    revenue: { estimated, confirmed, confirmedDays: Object.keys(A.admob || {}).filter((d) => d > today - days).length },
    iap: { bought: pick('iap_buy:'), failed: counts.iap_fail || 0, cancelled: counts.iap_cancel || 0, pending: counts.iap_pending || 0, restored: counts.iap_restore || 0 },
  };
}

// ── 招待ページ（アプリが入っていなければ App Store へ案内） ──
const APPSTORE = process.env.LADDER_APPSTORE || '';
const INVITE = (code, known) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rungly</title>
<style>body{font-family:system-ui,sans-serif;background:#10163D;color:#F2F5FF;text-align:center;padding:40px 20px;max-width:520px;margin:auto}b{font-size:44px;letter-spacing:8px;display:block;margin:20px 0;background:#202B61;border-radius:14px;padding:14px}a.btn{display:block;margin:12px 0;padding:14px;border-radius:14px;background:#83F2D0;color:#10163D;font-weight:700;text-decoration:none}p{color:#9DAAC8}</style>
<h1>Rungly</h1>${known ? `<p>Party match / フレンド対戦</p><b>${code}</b>
<a class="btn" href="wordladder://join/${code}">Open in the app / アプリで開く</a>
${APPSTORE ? `<a class="btn" style="background:#A99AF5" href="${APPSTORE}">Get the app / アプリを入手</a>` : '<p>Not installed? Search “Rungly” on the App Store / アプリがない場合は App Store で「Rungly」を検索</p>'}
<p>Then enter this code in the app / アプリでこのコードを入力</p>
<script>setTimeout(function(){location.href="wordladder://join/${code}"},300)</script>`
    : '<p>This room has ended or the code has expired / この部屋は終了したか、コードの期限が切れています</p>'}</html>`;

// ════════════════════════════════════════════════════════════════
// HTTP
// ════════════════════════════════════════════════════════════════
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, x-dict-version, x-board-dict', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
function readJson(req, max = 4096) {
  return new Promise((ok) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > max) req.destroy(); });
    req.on('end', () => { try { const v = JSON.parse(b || '{}'); ok(v && typeof v === 'object' ? v : {}); } catch { ok({}); } });
    req.on('error', () => ok({}));
  });
}
const isBusy = (x) => !!x.busy && Date.now() - x.busy < 120000;
const unready = (room) => { for (const p of room.players) if (p.id !== room.host) p.ready = false; };
const dictOk = (req) => req.headers['x-dict-version'] === DICT_VERSION;
const DICT_ERR = { error: 'dictMismatch', server: DICT_VERSION, update: true }; // アプリを更新してもらう

async function handle(req, res, ip, url, p) {
  if (p === '/health') return send(res, 200, { ok: true, rooms: rooms.size, boards: BOARD.rooms.size, dict: DICT_VERSION, boardDict: BOARD.DICT_VERSION, version: SERVER_VERSION, started: STARTED_AT });
  // App Store に載せるページ（アプリの規約と同じ中身・5言語。rungle の tools/make_pages.mjs で作る）
  const pg = /^\/(privacy|terms|support)$/.exec(p);
  if (pg && req.method === 'GET') {
    const f = path.join(__dirname, 'pages', pg[1] + '.html');
    if (!fs.existsSync(f)) return send(res, 404, { error: 'notFound' });
    const body = fs.readFileSync(f);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600', 'content-length': body.length });
    return res.end(body);
  }
  if (p === '/v1/version') return send(res, 200, { version: SERVER_VERSION, started: STARTED_AT, dict: DICT_VERSION, api: 10 });
  const j = /^\/j\/(\d{6})$/.exec(p);
  if (j && req.method === 'GET') {
    const r = rooms.get(j[1]);
    res.writeHead(r ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(INVITE(j[1], !!r && r.status !== 'closed'));
  }
  if (over('ip:' + ip, RATE)) return send(res, 429, { error: 'busy' });
  if (p.startsWith('/v1/admin/')) {
    // 鍵をまちがえるのは1つの IP から1時間に5回まで（それを超えると鍵が合っていても断る）
    if ((adminFails.get(ip) || []).filter((t) => Date.now() - t < 3600000).length >= 5) return send(res, 404, { error: 'notFound' });
    const k = String(req.headers['x-admin-key'] || '');
    if (!ADMIN_KEY || k.length !== ADMIN_KEY.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY))) {
      adminFails.set(ip, [...(adminFails.get(ip) || []).filter((t) => Date.now() - t < 3600000), Date.now()]);
      return send(res, 404, { error: 'notFound' });
    }
    if (p === '/v1/admin/stats' && req.method === 'GET') {
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 30));
      return send(res, 200, stats(days));
    }
    const ab = req.method === 'POST' ? await readJson(req) : {};
    // 広告の頻度・掲載画面を変える（アプリは次に設定を取りに来たときに使う）
    if (p === '/v1/admin/ads/config' && req.method === 'POST') {
      adsConfig = cleanAdsConfig(ab); writeAtomic(ADS_FILE, JSON.stringify(adsConfig)); audit('admin', 'ads_config', { v: adsConfig.v, banner: adsConfig.banner, interstitial: adsConfig.interstitial, rewarded: adsConfig.rewarded });
      return send(res, 200, adsConfig);
    }
    // AdMob の確定収益を日ごとに入れる（AdMob の管理画面・レポートの値）
    if (p === '/v1/admin/admob' && req.method === 'POST') {
      const d = Date.parse(String(ab.date || '') + 'T00:00:00Z');
      const micros = Math.round(Number(ab.revenue) * 1e6); const cur = String(ab.currency || '');
      if (!Number.isFinite(d) || !(micros >= 0) || !/^[A-Z]{3}$/.test(cur)) return send(res, 400, { error: 'bad' });
      A.admob = A.admob || {}; A.admob[dayOf(d)] = { micros, cur, impressions: Math.max(0, Math.round(Number(ab.impressions) || 0)) }; aDirty = true;
      audit('admin', 'admob_revenue', { date: ab.date, micros, cur, impressions: A.admob[dayOf(d)].impressions });
      return send(res, 200, { ok: true });
    }
    // リワード広告ユニット（SSV の ad_unit）を入れる。AdMob で広告ユニットを作ったら1回だけ
    if (p === '/v1/admin/admob/units' && req.method === 'POST') {
      const list = (Array.isArray(ab.rewardedUnits) ? ab.rewardedUnits : []).map(String).filter((x) => /^\d{6,}$/.test(x));
      writeAtomic(ADMOB_FILE, JSON.stringify({ rewardedUnits: list })); ADMOB_UNITS = admobUnits(); audit('admin', 'admob_units', { rewardedUnits: list });
      return send(res, 200, { rewardedUnits: [...ADMOB_UNITS] });
    }
    // SSV が届かなかった報酬の復旧：AdMob の実績で視聴を確かめてから、登録した nonce に1回だけ渡す
    if (p === '/v1/admin/ads/recover' && req.method === 'POST') {
      // 根拠がなければ渡さない：AdMob の実績で確かめた視聴の記録（AdMob の取引番号かレポートの参照）を必ず書く
      const evidence = String(ab.evidence || '').trim().slice(0, 200);
      if (evidence.length < 6) return send(res, 400, { error: 'evidenceRequired' });
      const G = state.guests[String(ab.guest || '')]; const it = G?.ads?.[String(ab.nonce || '')];
      if (!G || !it) { audit('admin', 'ads_recover_notfound', { guest: String(ab.guest || '').slice(0, 20), nonce: String(ab.nonce || '').slice(0, 20), evidence }); return send(res, 404, { error: 'notFound' }); }
      if (it.st === 'done') return send(res, 200, { ok: true, already: true });
      if (/^tx:/.test(evidence) && state.adTx[evidence.slice(3)]) return send(res, 409, { error: 'txUsed' }); // その取引で、もう渡している
      const why = adEligible(G, it.kind, it, nowMs());
      if (why) { audit('admin', 'ads_recover_refused', { guest: ab.guest, nonce: ab.nonce, why, evidence }); return send(res, 409, { error: why }); }
      it.result = adGrant(G, it, nowMs()); it.st = 'done'; it.tx = 'manual'; it.evidence = evidence; it.doneAt = nowMs(); markState(); aCount('ad_grant_manual:' + it.kind);
      if (/^tx:/.test(evidence)) state.adTx[evidence.slice(3)] = Date.now();
      audit('admin', 'ads_recover', { guest: ab.guest, nonce: ab.nonce, kind: it.kind, result: it.result, evidence });
      return send(res, 200, { ok: true, result: it.result });
    }
    // ゲストのトークンを失効させる（盗まれたとき）。ゲストのデータは残る
    if (p === '/v1/admin/guest/revoke' && req.method === 'POST') {
      const id = String(ab.guest || '');
      if (!state.guests[id]) return send(res, 404, { error: 'notFound' });
      revokeGuest(id); audit('admin', 'guest_revoke', { guest: id, note: String(ab.note || '').slice(0, 100) });
      return send(res, 200, { ok: true });
    }
    // 辞書にない単語の報告（多い順）。報告した人の ID は返さない
    if (p === '/v1/admin/wordreports' && req.method === 'GET') {
      const list = Object.entries(state.wordReports || {}).map(([word, e]) => ({ word, n: e.n, modes: e.modes, first: e.first, last: e.last }))
        .sort((a, b2) => b2.n - a.n || b2.last - a.last).slice(0, 500);
      return send(res, 200, { list });
    }
    // 辞書に足した・足さないと決めた単語を一覧から消す
    if (p === '/v1/admin/wordreports/clear' && req.method === 'POST') {
      const ws = (Array.isArray(ab.words) ? ab.words : []).map((w) => String(w).toLowerCase());
      for (const w of ws) delete (state.wordReports || {})[w];
      markState(); audit('admin', 'wordreports_clear', { n: ws.length });
      return send(res, 200, { ok: true });
    }
    // 報告の一覧（新しい順・対象ごとの件数つき）
    if (p === '/v1/admin/reports' && req.method === 'GET') {
      const list = (state.reports || []).slice(-300).reverse();
      const count = {}; for (const r of state.reports || []) count[r.target] = (count[r.target] || 0) + 1;
      return send(res, 200, { list: list.map((r) => ({ ...r, total: count[r.target], hidden: !!state.guests[r.target]?.nameHidden, blocked: !!state.guests[r.target]?.blocked })) });
    }
    // 名前を非表示にする／戻す（ランキング・部屋で「Player」になる）
    if (p === '/v1/admin/name/hide' && req.method === 'POST') {
      const T = state.guests[String(ab.guest || '')]; if (!T) return send(res, 404, { error: 'notFound' });
      if (ab.hide === false) { delete T.nameHidden; T.nameCleared = Date.now(); } else T.nameHidden = 'admin';
      markState(); audit('admin', ab.hide === false ? 'name_shown' : 'name_hidden', { guest: ab.guest, note: String(ab.note || '').slice(0, 100) });
      return send(res, 200, { ok: true });
    }
    // 報告を悪用したゲストの報告を数えない／戻す
    if (p === '/v1/admin/reporter/ignore' && req.method === 'POST') {
      const T = state.guests[String(ab.guest || '')]; if (!T) return send(res, 404, { error: 'notFound' });
      if (ab.ignore === false) delete T.reportsIgnored; else T.reportsIgnored = Date.now();
      markState(); audit('admin', ab.ignore === false ? 'reporter_counted' : 'reporter_ignored', { guest: ab.guest, note: String(ab.note || '').slice(0, 100) });
      return send(res, 200, { ok: true });
    }
    // 迷惑なゲストを止める（部屋に入れない・デイリーのランキングに載らない）／戻す
    if (p === '/v1/admin/guest/block' && req.method === 'POST') {
      const T = state.guests[String(ab.guest || '')]; if (!T) return send(res, 404, { error: 'notFound' });
      if (ab.block === false) delete T.blocked; else { T.blocked = Date.now(); T.nameHidden = T.nameHidden || 'admin'; }
      markState(); audit('admin', ab.block === false ? 'guest_unblocked' : 'guest_blocked', { guest: ab.guest, note: String(ab.note || '').slice(0, 100) });
      return send(res, 200, { ok: true });
    }
    // 操作の記録を見る（新しい順に最大200件）
    if (p === '/v1/admin/audit' && req.method === 'GET') {
      let lines = []; try { lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').filter(Boolean); } catch { /* まだない */ }
      return send(res, 200, { list: lines.slice(-200).reverse().map((l) => { try { return JSON.parse(l); } catch { return { bad: true }; } }) });
    }
    return send(res, 404, { error: 'notFound' });
  }
  // AdMob からの SSV（Google の署名を確かめる。ゲストのトークンは付かない）
  if (p === '/v1/ads/ssv' && req.method === 'GET') {
    const raw = String(req.url || '').split('?')[1] || '';
    const [code, body] = await handleSsv(raw);
    return send(res, code, body);
  }
  // 単語の意味データ（アプリに入れたものと同じ。技術的な保護なしで誰でも取れるようにする：CC BY-SA・CC BY の条件）
  const md = /^\/v1\/data\/meaning\/?([a-z]\.json|README\.txt|[a-z]+\.txt)?$/.exec(p);
  if (md && req.method === 'GET') {
    const f = path.join(__dirname, 'meaning', md[1] || 'README.txt');
    if (!fs.existsSync(f)) return send(res, 404, { error: 'notFound' });
    const body = fs.readFileSync(f);
    res.writeHead(200, { ...CORS, 'content-type': f.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400', 'content-length': body.length });
    return res.end(body);
  }
  // 広告の設定（アプリの起動時・前面に戻ったときに取る）
  if (p === '/v1/ads/config' && req.method === 'GET') return send(res, 200, adsConfig);
  // App Store Server Notifications V2（返金・取り消し）。Apple の署名を確かめる
  if (p === '/v1/iap/notify' && req.method === 'POST') {
    const nb = await readJson(req, 65536);
    const outer = V.verifyAppleJws(String(nb.signedPayload || ''));
    if (!outer.ok) return send(res, 400, { error: outer.why });
    const n = outer.tx; const inner = n.data?.signedTransactionInfo ? V.verifyAppleJws(n.data.signedTransactionInfo) : null;
    if (inner && !inner.ok) return send(res, 400, { error: 'inner:' + inner.why });
    if (n.data?.bundleId && n.data.bundleId !== BUNDLE_ID) return send(res, 400, { error: 'bundle' });
    aCount('iap_notify:' + sub(String(n.notificationType || '').toLowerCase()));
    if (inner && ['REFUND', 'REVOKE'].includes(n.notificationType)) revokeTx(inner.tx.originalTransactionId || inner.tx.transactionId, Number(inner.tx.revocationDate) || Date.now());
    if (inner && n.notificationType === 'REFUND_REVERSED') {
      for (const gid of (state.iapTx[String(inner.tx.originalTransactionId)]?.users || []).map((u) => u.g)) { const t = state.guests[gid]?.iap?.[String(inner.tx.originalTransactionId)]; if (t) { delete t.revoked; markState(); } }
    }
    return send(res, 200, { ok: true });
  }

  // ゲストを作る（ID とトークンを渡す）。同じ IP から作れるのは1時間に30まで（同じ家・店で8人なら十分）
  if (p === '/v1/guest' && req.method === 'POST') {
    if (over('guestnew:' + ip, GUEST_NEW, 3600000)) return send(res, 429, { error: 'busy' });
    const id = newGuest();
    return send(res, 200, { ...tokenPair(id), coins: START_COINS, dict: DICT_VERSION });
  }
  // アクセストークンの取り直し（更新用トークンで。同じ送信のやり直しには同じ答えを返す）
  if (p === '/v1/guest/refresh' && req.method === 'POST') {
    if (over('refresh:' + ip, GUEST_NEW * 4, 3600000)) return send(res, 429, { error: 'busy' });
    const rb = await readJson(req);
    const key = 'refresh:' + String(rb.rid || '').slice(0, 64);
    const gidR = /^r\.(g[0-9a-f]{16})\./.exec(String(rb.refresh || ''))?.[1];
    if (gidR && rb.rid) { const hit = ridGet(gidR, key); if (hit) return send(res, hit.code, hit.body); }
    const [code, body] = refreshGuest(rb.refresh);
    if (gidR && rb.rid) ridPut(gidR, key, code, body);
    return send(res, code, body);
  }
  const chk = checkToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (chk.err) return send(res, 401, { error: chk.err });
  const who = chk;
  const gid = who.id, G = who.g;
  if (over('g:' + gid, RATE_GUEST)) return send(res, 429, { error: 'busy' });
  aSeen(gid);
  const b = req.method === 'POST' ? await readJson(req, p === '/v1/iap/verify' ? 262144 : 4096) : {};
  const rid = typeof b.rid === 'string' && b.rid.length >= 8 && b.rid.length <= 64 ? b.rid : null;
  if (req.method === 'POST' && !rid) return send(res, 400, { error: 'rid' }); // 書き込みにはリクエストIDが必要
  if (rid) { const hit = ridGet(gid, rid); if (hit) return send(res, hit.code, { ...hit.body, replay: true }); }
  const reply = (code, body) => { if (rid) ridPut(gid, rid, code, body); return send(res, code, body); };

  // 辞書にない単語の報告（本物の単語なら管理者が確かめて辞書に足す）
  // - 自由な文は受け取らない。英字2〜15文字の単語とモードだけ
  // - 同じ人が同じ単語を送れるのは1回。1人1日20件まで（超えた分は受け付けたと答えて数えない）
  // - すでに辞書にある単語は数えない（ladder は ladder の辞書、board は Rungly Board の辞書で確かめる）
  if (p === '/v1/wordreport' && req.method === 'POST') {
    const words = (Array.isArray(b.words) ? b.words : [b.word]).map((w) => String(w || '').toLowerCase()).filter((w) => /^[a-z]{2,15}$/.test(w)).slice(0, 3);
    const mode = ['solo', 'daily', 'party', 'local', 'board'].includes(b.mode) ? b.mode : 'other';
    if (!words.length) return reply(400, { error: 'badWord' });
    const now2 = Date.now();
    const W = state.wordReports || (state.wordReports = {});
    const mine = state.wordReportDay || (state.wordReportDay = {});
    const day = Math.floor(now2 / 86400000);
    const md = mine[gid] && mine[gid].day === day ? mine[gid] : (mine[gid] = { day, n: 0 });
    let counted = 0;
    for (const w of words) {
      const inDict = mode === 'board' ? BOARD.isWord(w) : isWord(w);
      if (inDict || md.n >= 20) continue;
      const e = W[w] || (W[w] = { n: 0, by: [], modes: {}, first: now2, last: now2 });
      if (e.by.includes(gid)) continue;
      e.n++; e.by.push(gid); if (e.by.length > 200) e.by = e.by.slice(-200);
      e.modes[mode] = (e.modes[mode] || 0) + 1; e.last = now2;
      md.n++; counted++;
    }
    // 1日たった数え札は消す。報告は 90 日たったら消す
    for (const k of Object.keys(mine)) if (mine[k].day !== day) delete mine[k];
    for (const k of Object.keys(W)) if (now2 - W[k].last > 90 * 86400000) delete W[k];
    if (counted) { markState(); aCount('wordreport', counted); }
    return reply(200, { ok: true });
  }

  // 表示名の報告（ランキング・部屋の参加者）。同じ人が3人以上から報告されたら、確認までその人の名前を「Player」にする
  if (p === '/v1/report' && req.method === 'POST') {
    const { target, where, name: tname } = findTarget(b, gid);
    if (!target || target === gid || !state.guests[target]) return reply(404, { error: 'notFound' });
    const reason = ['name', 'cheat', 'other'].includes(b.reason) ? b.reason : 'name';
    const now2 = Date.now();
    state.reports = (state.reports || []).filter((r) => now2 - r.at < 30 * 86400000).slice(-1999);
    // 悪意のある虚偽の報告への備え：
    // - 同じ人への報告は1人1日1回。1人が1日に送れる報告は20件まで（超えた分は受け付けたと答えて数えない）
    // - 自動で名前を隠すのは、作って24時間たったゲストの報告が3人分集まったときだけ（作りたてのゲストを大量に使えない）
    // - 自動で行うのは名前を「Player」に替えることだけ。利用停止は管理者が確かめてから
    // - 管理者が名前を戻したら、それより前の報告は数えない。報告を悪用したゲストは管理者が「報告を数えない」にできる
    const mineToday = state.reports.filter((r) => r.by === gid && now2 - r.at < 86400000);
    if (mineToday.length < 20 && !mineToday.some((r) => r.target === target)) {
      state.reports.push({ at: now2, by: gid, target, where, name: String(tname).slice(0, 16), reason });
      const T = state.guests[target];
      const trusted = (r) => { const R = state.guests[r.by]; return R && !R.reportsIgnored && now2 - (R.created || now2) >= 86400000; };
      const by = new Set(state.reports.filter((r) => r.target === target && r.reason === 'name' && now2 - r.at < 7 * 86400000 && r.at > (T.nameCleared || 0) && trusted(r)).map((r) => r.by));
      if (by.size >= 3 && !T.nameHidden && reason === 'name') { T.nameHidden = 'auto'; audit('auto', 'name_hidden', { guest: target, name: tname, reports: by.size }); }
      markState(); aCount('report:' + reason);
    }
    return reply(200, { ok: true });
  }
  // ブロック：相手は報告と同じ方法で指す（デイリーは rep、部屋は同じ部屋の参加者の id）。ホストが部屋の参加者をブロックすると、その人は部屋から外れる
  if (p === '/v1/block' && req.method === 'POST') {
    const { target, name: tname, room } = findTarget(b, gid);
    if (!target || target === gid || !state.guests[target]) return reply(404, { error: 'notFound' });
    const list = (G.blocks = G.blocks || []);
    if (!list.some((x) => x.t === target)) { list.push({ t: target, name: String(tname).slice(0, 16), at: Date.now() }); if (list.length > MAX_BLOCKS) list.splice(0, list.length - MAX_BLOCKS); }
    if (room && room.status === 'lobby') { const me2 = room.players.find((x) => x.gid === gid && !x.left); const t = room.players.find((x) => x.gid === target && !x.left);
      if (me2 && t && room.host === me2.id && t.id !== room.host) { t.left = true; bumpAndMark(room); } }
    markState(); aCount('block');
    return reply(200, { ok: true });
  }
  if (p === '/v1/blocks' && req.method === 'GET') {
    return send(res, 200, { list: (G.blocks || []).slice().reverse().map((x) => ({ key: blockKey(gid, x.t), name: shownName(x.t, x.name), at: x.at })) });
  }
  if (p === '/v1/unblock' && req.method === 'POST') {
    G.blocks = (G.blocks || []).filter((x) => blockKey(gid, x.t) !== b.key); markState();
    return reply(200, { ok: true });
  }
  // 古い形のトークン（期限なし）を新しい形（期限つき＋更新用）に替える。替えたあとは古い形を使えない
  if (p === '/v1/guest/upgrade' && req.method === 'POST') {
    if (!who.legacy) return reply(409, { error: 'notLegacy' });
    G.upgraded = true; markState();
    return reply(200, tokenPair(gid));
  }
  // ── データの削除（アプリの設定から）──
  // ゲスト・コイン・星・デイリーの記録（ランキングからも消える）・分析の利用記録を消し、参加中の部屋から抜ける。
  // このトークンはもう使えない。毎日のバックアップ（14日で消える）には、それまで残る
  if (p === '/v1/guest/delete' && req.method === 'POST') {
    for (const room of rooms.values()) {
      room.watchers = (room.watchers || []).filter((w) => w.gid !== gid);
      const me = room.players.find((x) => x.gid === gid && !x.left);
      if (me) {
        me.left = true; ensureHost(room);
        if (room.status === 'playing' || room.status === 'between') removeFromMatch(room, me, 'left');
        if (!seats(room).length) room.status = 'closed';
      }
      for (const x of room.players) if (x.gid === gid) { x.name = '—'; x.gid = 'deleted'; }
      bumpAndMark(room);
    }
    for (const d of Object.values(state.daily)) if (d.players[gid]) delete d.players[gid];
    for (const d of Object.values(A.days)) if (d.act && d.act[gid]) { delete d.act[gid]; aDirty = true; }
    delete state.guests[gid]; markState(); bury(gid);
    return send(res, 200, { deleted: true });
  }

  // ── コイン ──
  if (p === '/v1/wallet' && req.method === 'GET') return send(res, 200, walletView(G));
  if (p === '/v1/rewards/stage' && req.method === 'POST') {
    // ソロのクリア：はしご全体を送ってもらい、サーバーで確かめてから星の差の分だけ払う
    const m = /^([3-6])-(\d+)$/.exec(String(b.id || ''));
    const st = m && (DATA.puzzles[m[1]] || [])[Number(m[2]) - 1];
    if (!st) return reply(400, { error: 'badStage' });
    const path_ = Array.isArray(b.path) ? b.path.map((w) => String(w).toLowerCase()) : [];
    const valid = path_.length >= 2 && path_[0] === st[0] && path_.at(-1) === st[1] && path_.length - 1 >= st[2]
      && path_.every((w, i) => isWord(w) && (i === 0 || changedAt(path_[i - 1], w) >= 0)) && new Set(path_).size === path_.length;
    if (!valid) return reply(400, { error: 'badPath' });
    const stars = starsFor(path_.length - 1, st[2]);
    const before = G.stages[b.id] || 0;
    let got = 0;
    if (stars > before) { got = (stars - before) * STAR_COINS; G.stages[b.id] = stars; G.coins += got; if (!before) { G.firstClear = G.firstClear || {}; G.firstClear[b.id] = { got, at: nowMs() }; } markState(); }
    return reply(200, { stars, best: G.stages[b.id] || stars, coins: G.coins, got });
  }
  if (p === '/v1/wallet/spend' && req.method === 'POST') {
    if (b.kind !== 'hint') return reply(400, { error: 'kind' });
    if (b.free === true) { if (!(G.hints > 0)) return reply(402, { error: 'noFreeHint', coins: G.coins }); G.hints--; markState(); return reply(200, { coins: G.coins, hints: G.hints }); }
    if (G.coins < HINT_COST) return reply(402, { error: 'notEnough', coins: G.coins });
    G.coins -= HINT_COST; markState();
    return reply(200, { coins: G.coins, hints: G.hints || 0 });
  }
  if (p === '/v1/rewards/ad' && req.method === 'POST') return reply(410, { error: 'useIntent' }); // 広告の報酬は /v1/ads/intent と AdMob SSV で渡す
  // リワード広告：見る前に「何の報酬か」を登録して nonce を受け取る（SSV の custom_data に入れる）
  if (p === '/v1/ads/intent' && req.method === 'POST') {
    const kind = String(b.kind || ''); const now = nowMs();
    const x = { stage: /^[3-6]-\d{1,4}$/.test(String(b.stage || '')) ? String(b.stage) : null, item: String(b.item || '') };
    const why = adEligible(G, kind, x, now);
    if (why) return reply(409, { error: why });
    G.ads = G.ads || {};
    if (Object.values(G.ads).filter((it) => it.st === 'wait' && now - it.at < AD_INTENT_MS).length >= 5) return reply(429, { error: 'tooMany' });
    const n = crypto.randomBytes(12).toString('base64url');
    G.ads[n] = { n, kind, at: now, st: 'wait', ...(kind === 'double' ? { stage: x.stage } : {}), ...(kind === 'trial' ? { item: x.item } : {}) }; markState();
    return reply(200, { nonce: n, userId: gid });
  }
  // 広告の結果（確認中・済・断り・届いていない）。再起動のあとも、ここで確定した報酬を受け取れる
  const ai = /^\/v1\/ads\/intent\/([A-Za-z0-9_-]{16})$/.exec(p);
  if (ai && req.method === 'GET') {
    const it = G.ads?.[ai[1]]; if (!it) return send(res, 404, { error: 'notFound' });
    return send(res, 200, { ...intentView(it, nowMs()), wallet: walletView(G) });
  }
  if (p === '/v1/ads/intents' && req.method === 'GET') {
    const now = nowMs();
    return send(res, 200, { list: Object.values(G.ads || {}).filter((it) => now - it.at < 86400000).map((it) => intentView(it, now)), wallet: walletView(G) });
  }
  // 購入の確認・復元：StoreKit 2 の署名つき取引を送ってもらい、Apple の署名を確かめてから持ち物にする
  if (p === '/v1/iap/verify' && req.method === 'POST') {
    const list = (Array.isArray(b.jws) ? b.jws : [b.jws]).filter((x) => typeof x === 'string').slice(0, 40);
    const results = list.map((j) => { const v = V.verifyAppleJws(j); return v.ok ? acceptTx(gid, G, v.tx) : { ok: false, why: v.why }; });
    for (const r of results) aCount(r.ok ? 'iap_verified' : 'iap_reject:' + r.why);
    return reply(200, { results, ...walletView(G) });
  }
  // ソロのヒント：今のはしごを送ってもらい、サーバーで次の1手を計算してからコインを使う（道がなければ使わない）
  if (p === '/v1/solo/hint' && req.method === 'POST') {
    const m = /^([3-6])-(\d+)$/.exec(String(b.id || ''));
    const st = m && (DATA.puzzles[m[1]] || [])[Number(m[2]) - 1];
    if (!st) return reply(400, { error: 'badStage' });
    const chain = Array.isArray(b.chain) ? b.chain.map((w) => String(w).toLowerCase()).slice(0, 200) : [];
    const ok = chain.length >= 1 && chain[0] === st[0] && chain.at(-1) !== st[1]
      && chain.every((w, i) => isWord(w) && (i === 0 || changedAt(chain[i - 1], w) >= 0)) && new Set(chain).size === chain.length;
    if (!ok) return reply(400, { error: 'badChain' });
    const w = nextStep(chain.at(-1), st[1], chain);
    if (!w) return reply(409, { error: 'noPath', coins: G.coins }); // 行き止まり：コインは使わない
    if (b.free === true) { if (!(G.hints > 0)) return reply(402, { error: 'noFreeHint', coins: G.coins }); G.hints--; markState(); return reply(200, { hint: w, coins: G.coins, cost: 0, hints: G.hints }); }
    if (G.coins < HINT_COST) return reply(402, { error: 'notEnough', coins: G.coins });
    G.coins -= HINT_COST; markState();
    return reply(200, { hint: w, coins: G.coins, cost: HINT_COST, hints: G.hints || 0 });
  }
  // 分析のイベント（まとめて送る。1回50件まで）
  if (p === '/v1/events' && req.method === 'POST') {
    const list = Array.isArray(b.events) ? b.events.slice(0, 50) : [];
    let took = 0; for (const e of list) if (takeEvent(gid, e)) took++;
    return reply(200, { took });
  }

  // ── デイリー ──
  if (p.startsWith('/v1/daily')) {
    const now = nowMs(); const day = dayOf(now); const q = dailyPuzzle(day); const D = dailyOf(day);
    const me = D.players[gid];
    const act = dailyActive(gid, now); // 続きの挑戦（今日の分、または0時をまたいだ昨日の分）
    const curView = (a) => a && { day: a.day, n: a.cur.n, chain: a.cur.chain, pen: a.cur.pen, hinted: a.cur.hinted, undos: a.cur.undos || 0,
      elapsed: now - a.cur.start, ...(a.day !== day ? { from: dailyPuzzle(a.day).from, to: dailyPuzzle(a.day).to, par: dailyPuzzle(a.day).par, carryLeft: Math.max(0, DAILY_CARRY_MS - (now - day * 86400000)) } : {}) };
    const status = () => {
      const m = D.players[gid];
      return {
        day, from: q.from, to: q.to, par: q.par, len: q.from.length, resetIn: (day + 1) * 86400000 - now, dict: DICT_VERSION,
        attempts: m ? m.attempts.length : 0, cleared: !!(m && m.best), best: m?.best ? rec(m.best) : null,
        ranked: m && m.ranked ? rec(m.ranked) : null, rewarded: !!G.ledger['daily:' + day], reward: m?.reward || 0, coins: G.coins,
        current: curView(dailyActive(gid, now)), rewards: { clear: 50, par: 100 }, carryMs: DAILY_CARRY_MS,
      };
    };
    if (p === '/v1/daily' && req.method === 'GET') return send(res, 200, status());
    if (p === '/v1/daily/board' && req.method === 'GET') {
      const want = Number(url.searchParams.get('day')); const bd = Number.isInteger(want) && want <= day && want >= day - 30 ? want : day;
      const bl = blocks(gid);
      const list = dailyRank(bd);
      const mine = list.find((e) => e.gid === gid);
      const row = (e) => ({ rank: e.rank, name: e.name, moves: e.moves, real: e.real, pen: e.pen, total: e.total, me: e.gid === gid, ...(e.gid === gid ? {} : { rep: repToken(bd, e.gid) }) });
      // 確定：その日の挑戦が終わる時刻（翌日の UTC 0時 + 0時をまたいだ挑戦の猶予1時間）を過ぎたら。それまでは集計中
      return send(res, 200, { day: bd, top: list.filter((e) => !bl.has(e.gid)).slice(0, 50).map(row), me: mine ? row(mine) : null, count: list.length, final: now >= (bd + 1) * 86400000 + DAILY_CARRY_MS });
    }
    if (p === '/v1/daily/history' && req.method === 'GET') {
      const out = [];
      for (let d = day; d >= day - 30; d--) {
        const e = state.daily[d]?.players[gid]; if (!e) continue;
        const pz = dailyPuzzle(d); const list = dailyRank(d); const r = list.find((x) => x.gid === gid);
        out.push({ day: d, date: new Date(d * 86400000).toISOString().slice(0, 10), from: pz.from, to: pz.to, par: pz.par, attempts: e.attempts.length,
          best: e.best ? rec(e.best) : null, ranked: r ? { rank: r.rank, count: list.length, moves: r.moves, total: r.total, real: r.real, pen: r.pen } : null,
          firstHinted: !!e.attempts[0]?.hinted, firstDone: !!e.attempts[0]?.done && !e.attempts[0]?.abandoned, reward: e.reward || 0, final: now >= (d + 1) * 86400000 + DAILY_CARRY_MS });
      }
      return send(res, 200, { days: out });
    }
    if (p === '/v1/daily/start' && req.method === 'POST') {
      if (!dictOk(req)) return reply(426, DICT_ERR);
      // 途中の挑戦があれば、それを続ける（再挑戦ボタンのときだけ新しく始める）。
      // 0時をまたいだ前の日の挑戦は carry:true のときだけ続ける。今日の問題を始めたら、前の日の挑戦は終わり
      if (act && act.day !== day && !b.carry) { act.cur.done = true; act.cur.abandoned = true; act.cur.endAt = now; }
      else if (act && !b.retry) return reply(200, status());
      else if (act && b.retry) { act.cur.done = true; act.cur.abandoned = true; act.cur.endAt = now; }
      if (G.blocked) return reply(403, { error: 'blocked' });
      if (badName(b.name)) return reply(400, { error: 'badName', why: badName(b.name) });
      const e = D.players[gid] || (D.players[gid] = { name: cleanName(b.name), attempts: [], ranked: null, cur: null });
      e.name = cleanName(b.name || e.name);
      if (e.cur != null && !e.attempts[e.cur].done) { const c = e.attempts[e.cur]; c.done = true; c.abandoned = true; c.endAt = now; }
      e.attempts.push({ n: e.attempts.length + 1, start: now, chain: [q.from], pen: 0, hinted: false, undos: 0, done: false });
      e.cur = e.attempts.length - 1; markState();
      return reply(200, status());
    }
    // ここからは続きの挑戦への操作。送られた day と違う（日付が変わって終わった）ときは知らせる
    if (!act || (b.day != null && Number(b.day) !== act.day)) {
      const ended = b.day != null && Number(b.day) !== day;
      return reply(409, { error: ended ? 'dayOver' : 'noAttempt', status: status() });
    }
    const cur = act.cur; const tq = dailyPuzzle(act.day); const tD = dailyOf(act.day); const te = act.e;
    if (p === '/v1/daily/move' && req.method === 'POST') {
      if (Number(b.moveNo) !== cur.chain.length - 1) return reply(409, { error: 'stale', current: curView(act) });
      const word = String(b.word || '').toLowerCase().replace(/[^a-z]/g, '');
      const last = cur.chain.at(-1);
      if (changedAt(last, word) < 0) return reply(400, { error: 'oneLetter' });
      const why = cur.chain.includes(word) ? 'used' : !isWord(word) ? 'notWord' : null;
      if (why) { cur.pen += PENALTY_MS; markState(); return reply(400, { error: why, penalty: PENALTY_MS, pen: cur.pen }); }
      cur.chain.push(word); markState();
      if (word !== tq.to) return reply(200, { chain: cur.chain, pen: cur.pen });
      // ゴール：時間はサーバーで計る。記録 = 実際の時間 + 罰。手数 = ゴールまでのはしごの段数（戻した手は数えない）
      cur.done = true; cur.endAt = now; cur.real = now - cur.start; cur.total = cur.real + cur.pen; cur.moves = cur.chain.length - 1;
      const clear = { moves: cur.moves, real: cur.real, pen: cur.pen, total: cur.total, at: now, n: cur.n, hinted: cur.hinted, undos: cur.undos || 0 };
      if (!te.best || clear.moves < te.best.moves || (clear.moves === te.best.moves && clear.total < te.best.total)) te.best = clear;
      const rankedNow = cur.n === 1 && !cur.hinted && !te.ranked;
      if (rankedNow) te.ranked = { moves: cur.moves, real: cur.real, pen: cur.pen, total: cur.total, at: now };
      const got = grant(G, 'daily:' + act.day, !cur.hinted && cur.moves === tq.par ? 100 : 50);
      if (got) te.reward = got;
      const list = dailyRank(act.day); const r = list.find((x) => x.gid === gid);
      return reply(200, { done: true, day: act.day, moves: cur.moves, par: tq.par, real: cur.real, pen: cur.pen, total: cur.total, undos: cur.undos || 0, hinted: cur.hinted, n: cur.n,
        ranked: rankedNow, rank: rankedNow && r ? r.rank : null, count: list.length, got, coins: G.coins, chain: cur.chain });
    }
    if (p === '/v1/daily/undo' && req.method === 'POST') {
      // 1手戻る：手数には数えない。時間は止まらない（戻して考え直した時間は記録に入る）
      if (Number(b.moveNo) !== cur.chain.length - 1) return reply(409, { error: 'stale', current: curView(act) });
      if (cur.chain.length < 2) return reply(400, { error: 'nothingToUndo' });
      cur.chain.pop(); cur.undos = (cur.undos || 0) + 1; markState();
      return reply(200, { chain: cur.chain, pen: cur.pen, undos: cur.undos });
    }
    if (p === '/v1/daily/hint' && req.method === 'POST') {
      if (b.pay !== 'coins' && b.pay !== 'ad') return reply(400, { error: 'pay' });
      const w = nextStep(cur.chain.at(-1), tq.to, cur.chain);
      if (!w) return reply(409, { error: 'noPath' }); // 道がないときはコインも広告のヒントも使わない
      if (b.pay === 'ad') { // 広告で受け取った無料ヒント（SSV で確かめた分だけ）
        if (!(G.hints > 0)) return reply(402, { error: 'noFreeHint', coins: G.coins });
        G.hints--; cur.hinted = true; markState();
        return reply(200, { hint: w, coins: G.coins, hinted: true, hints: G.hints });
      }
      if (G.coins < HINT_COST) return reply(402, { error: 'notEnough', coins: G.coins });
      G.coins -= HINT_COST; cur.hinted = true; markState();
      return reply(200, { hint: w, coins: G.coins, hinted: true, hints: G.hints || 0 });
    }
    void tD;
    return send(res, 404, { error: 'notFound' });
  }

  // ── Rungly Board のオンライン対戦（board.js） ──
  if (p === '/v1/b' || p.startsWith('/v1/b/')) return BOARD.handle(req, res, ip, url, p, { gid, G, b, reply });

  // ── 部屋 ──
  if (p === '/v1/rooms' && req.method === 'POST') {
    if (!dictOk(req)) return reply(426, DICT_ERR);
    if (G.blocked) return reply(403, { error: 'blocked' });
    if (badName(b.name)) return reply(400, { error: 'badName', why: badName(b.name) });
    const host = { id: newId(), gid, name: cleanName(b.name), ready: true, seen: Date.now() };
    const room = { code: newCode(), host: host.id, settings: cleanSettings(b), rev: 1, status: 'lobby', players: [host], watchers: [], touched: Date.now() };
    rooms.set(room.code, room); roomsDirty = true; aCount('room_create');
    return reply(200, { room: view(room, host.id) });
  }
  const m = /^\/v1\/r\/(\d{6})(?:\/(join|ready|settings|team|start|move|again|leave|kick|busy))?$/.exec(p);
  if (!m) return send(res, 404, { error: 'notFound' });
  if (codeBlocked(ip)) return send(res, 429, { error: 'tooManyCodes' }); // 部屋コードの総当たりを止める
  const room = rooms.get(m[1]);
  if (!room || room.status === 'closed') { codeFailed(ip); return send(res, 404, { error: 'noRoom' }); }
  const mine = room.players.find((x) => x.gid === gid && !x.left) || null;
  const watcher = !mine && room.watchers.find((w) => w.gid === gid);

  // 入る（いっぱいか対戦中なら観戦）。同じゲストがもう一度入ると、同じ席に戻る（アプリを開き直したとき）
  if (m[2] === 'join' && req.method === 'POST') {
    if (!dictOk(req)) return reply(426, DICT_ERR);
    settle(room);
    if (!mine && G.blocked) return reply(403, { error: 'blocked' });
    if (!mine && badName(b.name)) return reply(400, { error: 'badName', why: badName(b.name) });
    // ホストがブロックした人は入れない（部屋がないときと同じ答えにして、ブロックされたことは知らせない）
    if (!mine) { const host = room.players.find((x) => x.id === room.host); if (host && blocks(host.gid).has(gid)) return reply(404, { error: 'noRoom' }); }
    if (mine) { mine.seen = Date.now(); return reply(200, { room: view(room, mine.id), back: true }); }
    if (room.status === 'lobby' && seats(room).length < room.settings.maxPlayers) {
      const pl = { id: newId(), gid, name: cleanName(b.name), ready: false, seen: Date.now(), team: null };
      room.players.push(pl);
      bumpAndMark(room);
      if (seats(room).length === 2) aCount('room_filled'); // 2人目が入った部屋（参加率）
      return reply(200, { room: view(room, pl.id) });
    }
    if (watcher) return reply(200, { room: view(room, null, gid), watching: true });
    if (room.watchers.length >= MAX_WATCH) return reply(409, { error: 'full' });
    room.watchers.push({ gid });
    bumpAndMark(room);
    return reply(200, { room: view(room, null, gid), watching: true });
  }
  if (!mine && !watcher) return send(res, 403, { error: 'notInRoom' });
  if (mine) mine.seen = Date.now(); // 30秒以内に戻れば同じ席で続けられる
  settle(room);
  const myId = mine ? mine.id : null;

  // 見る（変化があるまで待つ）
  if (!m[2] && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    if (room.rev > since) return send(res, 200, view(room, myId, gid));
    const set = waiters.get(room.code) || new Set();
    waiters.set(room.code, set);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true; set.delete(finish); clearTimeout(t1); clearTimeout(t2);
      if (mine) mine.seen = Date.now();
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
  // 観戦者は回答も設定もできない（抜けるのだけはできる）
  if (!mine) {
    if (m[2] === 'leave') { room.watchers = room.watchers.filter((w) => w.gid !== gid); bumpAndMark(room); return reply(200, { ok: true }); }
    return reply(403, { error: 'watching' });
  }
  const isHost = room.host === mine.id;
  const me = mine;

  // 広告を見ている間（全画面広告）：Ready にしない。ホストが見ている間は試合を始められない（2分で自動的に解ける）
  if (m[2] === 'busy') {
    me.busy = b.on === true ? Date.now() : 0;
    if (me.busy && me.id !== room.host && room.status === 'lobby') me.ready = false;
    bumpAndMark(room);
    return reply(200, view(room, myId));
  }
  if (m[2] === 'ready') {
    if (room.status !== 'lobby') return reply(409, { error: 'notLobby' });
    if (isBusy(me) && b.ready !== false) return reply(409, { error: 'busy', room: view(room, myId) });
    me.ready = b.ready !== false; bumpAndMark(room);
    return reply(200, view(room, myId));
  }
  if (m[2] === 'settings') {
    if (!isHost || room.status !== 'lobby') return reply(403, { error: 'hostOnly' });
    const before = JSON.stringify(room.settings);
    room.settings = cleanSettings(b, room.settings);
    while (seats(room).length > room.settings.maxPlayers) {
      const last = seats(room).filter((x) => x.id !== room.host).pop();
      last.left = true; room.watchers.push({ gid: last.gid });
    }
    if (JSON.stringify(room.settings) !== before) unready(room); // 設定が変わったら Ready をやり直す
    bumpAndMark(room);
    return reply(200, view(room, myId));
  }
  if (m[2] === 'team') {
    if (!isHost || room.status !== 'lobby') return reply(403, { error: 'hostOnly' });
    const t = room.players.find((x) => x.id === b.id && !x.left);
    if (!t || ![0, 1].includes(Number(b.team))) return reply(400, { error: 'badTeam' });
    if (t.team !== Number(b.team)) { t.team = Number(b.team); room.settings = { ...room.settings, teamPick: 'manual' }; unready(room); }
    bumpAndMark(room);
    return reply(200, view(room, myId));
  }
  if (m[2] === 'start') {
    if (!isHost) return reply(403, { error: 'hostOnly' });
    if (room.status !== 'lobby') return reply(409, { error: 'notLobby' });
    const s = seats(room);
    const team = room.settings.mode === 'team';
    if (s.length < (team ? 4 : 2)) return reply(409, { error: 'needPlayers', room: view(room, myId) });
    if (team && s.length % 2) return reply(409, { error: 'evenTeams', room: view(room, myId) });
    if (team && room.settings.teamPick === 'manual' && !(s.every((x) => x.team === 0 || x.team === 1) && s.filter((x) => x.team === 0).length * 2 === s.length))
      return reply(409, { error: 'unevenTeams', room: view(room, myId) });
    const li = levelInfo(room.settings.len, room.settings.mode, s.length)[room.settings.level];
    if (!li.ok) return reply(409, { error: 'levelUnavailable', reason: li.reason, room: view(room, myId) });
    if (isBusy(me)) return reply(409, { error: 'hostBusy', room: view(room, myId) });
    if (s.some((x) => (!x.ready || isBusy(x)) && x.id !== room.host)) return reply(409, { error: 'notReady', room: view(room, myId) });
    startMatch(room); bumpAndMark(room); aCount('match_start:' + room.settings.mode); aCount('match_players:' + room.settings.mode, s.length);
    return reply(200, view(room, myId));
  }
  if (m[2] === 'kick') {
    if (!isHost || room.status !== 'lobby') return reply(403, { error: 'hostOnly' }); // 試合が始まったら外せない
    const t = room.players.find((x) => x.id === b.id && x.id !== room.host && !x.left);
    if (t) { t.left = true; bumpAndMark(room); }
    return reply(200, view(room, myId));
  }

  // 1手：試合ID・ラウンド・問題番号・手の番号が今のものと合わない回答（古い回答）ははじく
  if (m[2] === 'move') {
    if (room.status !== 'playing') return reply(409, { error: 'notPlaying', room: view(room, myId) });
    if (b.matchId !== room.matchId || Number(b.round) !== room.round || Number(b.puzzleNo) !== room.puzzleNo) return reply(409, { error: 'stale', room: view(room, myId) });
    if (Date.now() < room.startAt) return reply(409, { error: 'notStarted', room: view(room, myId) });
    if (me.out || me.elim || !alive(room).includes(me)) return reply(409, { error: 'out', room: view(room, myId) });
    const word = String(b.word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (room.settings.mode === 'speed') {
      const ch = room.chains[me.id];
      if (!ch || room.fin[me.id]) return reply(409, { error: 'out', room: view(room, myId) });
      if (Number(b.moveNo) !== ch.length - 1) return reply(409, { error: 'stale', room: view(room, myId) });
      const elapsed = Date.now() - room.startAt;
      if (elapsed + room.pen[me.id] >= room.limitMs) return reply(409, { error: 'time', room: view(room, myId) });
      const cur = ch[ch.length - 1].w;
      const at = changedAt(cur, word);
      if (at < 0) return reply(400, { error: 'oneLetter' });
      const why = ch.some((c) => c.w === word) ? 'used' : !isWord(word) ? 'notWord' : null;
      if (why) { room.pen[me.id] += PENALTY_MS; bumpAndMark(room); return reply(400, { error: why, penalty: PENALTY_MS, room: view(room, myId) }); }
      ch.push({ w: word, at });
      if (word === room.to) {
        room.fin[me.id] = { t: elapsed + room.pen[me.id], pen: room.pen[me.id], steps: ch.length - 1, at: Date.now() };
        settleSpeed(room, Date.now());
      }
      bumpAndMark(room);
      return reply(200, view(room, myId));
    }
    if (room.turn !== me.id) return reply(409, { error: 'notYourTurn', room: view(room, myId) });
    if (Number(b.moveNo) !== room.chain.length - 1) return reply(409, { error: 'stale', room: view(room, myId) });
    // 時間切れと回答が重なったら、サーバーの時刻で締め切りを過ぎていれば受け付けない（通信の遅れの分だけ少し待つ）
    if (Date.now() > room.deadline + GRACE_MS) { settle(room); return reply(409, { error: 'time', room: view(room, myId) }); }
    const cur = room.chain[room.chain.length - 1].w;
    const at = changedAt(cur, word);
    if (word.length !== cur.length || at < 0) return reply(400, { error: 'oneLetter' });
    const why = room.chain.some((c) => c.w === word) ? 'used' : !isWord(word) ? 'notWord' : null;
    if (why) {
      room.badWord = { w: word, by: me.id, at, why };
      if (room.settings.rule === 'strict') { fail(room, me.id, why); bumpAndMark(room); return reply(200, view(room, myId)); }
      room.deadline -= PENALTY_MS; // Normal：入れ直し。残り時間を2秒減らす
      bumpAndMark(room);
      return reply(400, { error: why, penalty: PENALTY_MS, room: view(room, myId) });
    }
    room.badWord = null;
    room.moveNo++;
    room.chain.push({ w: word, by: me.id, at });
    if (word === room.to) {
      endRound(room, { winner: room.settings.mode === 'team' ? null : me.id, team: room.settings.mode === 'team' ? me.team : null, reason: 'goal', by: me.id });
    } else { passTurn(room, me.id); checkStuck(room); }
    bumpAndMark(room);
    return reply(200, view(room, myId));
  }

  // 同じメンバーでもう一度（対戦が終わったら、ホストがロビーに戻す）。試合の情報はすべて初めに戻す
  if (m[2] === 'again') {
    if (!room.matchOver) return reply(409, { error: 'notOver' });
    if (!isHost) { me.ready = true; bumpAndMark(room); return reply(200, view(room, myId)); }
    room.status = 'lobby'; room.matchOver = false; room.result = null; room.winner = null; room.chain = null; room.chains = null;
    room.playoff = 0; room.playoffIds = null; room.matchId = null; room.round = 0; room.puzzleNo = 0; room.moveNo = 0;
    room.teamScore = [0, 0]; room.badWord = null; room.lastFail = null; room.fin = null; room.pen = null;
    room.from = null; room.to = null; room.turn = null;
    for (const x of room.players) { x.out = false; x.elim = false; x.dropped = false; x.lives = LIVES; x.score = 0; x.ready = x.id === room.host; }
    bumpAndMark(room);
    return reply(200, view(room, myId));
  }

  if (m[2] === 'leave') {
    me.left = true;
    ensureHost(room);
    if (room.status === 'playing' || room.status === 'between') removeFromMatch(room, me, 'left');
    if (!seats(room).length) room.status = 'closed';
    bumpAndMark(room);
    return reply(200, { ok: true });
  }
  return send(res, 405, { error: 'method' });
}
const server = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    await handle(req, res, ip, url, p);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'server' });
  }
});

// 1秒ごと：時間切れの処理、誰もいない部屋の削除、保存
function sweep(now = Date.now()) {
  for (const room of rooms.values()) {
    settle(room, now);
    // 誰も来なくなった部屋（全員の最後の通信から30分）は消す。招待コードも使えなくなる
    const last = Math.max(room.touched || 0, ...room.players.filter((x) => !x.left).map((x) => x.seen || 0));
    if (room.status === 'closed' || now - last > IDLE_MS) { rooms.delete(room.code); waiters.delete(room.code); roomsDirty = true; }
  }
  if (hits.size > 20000) hits.clear();
  if (codeFails.size > 20000) codeFails.clear();
}
function persist() { try { saveState(); saveRooms(); saveAnalytics(); BOARD.save(); } catch (e) { console.error('save', e); } }
const BOARD = require('./board')({ send, DATA_DIR, writeAtomic, readJsonFile, cleanName, badName, blocks, shownName, aCount, codeBlocked, codeFailed });
const restored = loadRooms();
if (restored) console.log(`restored ${restored} rooms`);
{ const n = BOARD.load(); if (n) console.log(`restored ${n} board rooms`); }
{ const n = purgeDeleted(); if (n) console.log(`purged ${n} records of deleted guests`); }
setInterval(() => { sweep(); BOARD.sweep(); pruneDaily(); pruneAnalytics(); persist(); }, 1000).unref();
// 名前の報告は30日で消す（プライバシーポリシーに書いた保存期間）
function pruneReports(now = Date.now()) { if (state.reports?.some((r) => now - r.at >= 30 * 86400000)) { state.reports = state.reports.filter((r) => now - r.at < 30 * 86400000); markState(); } }
setInterval(() => { pruneAds(); pruneReports(); }, 3600000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { roomsDirty = true; aDirty = true; BOARD.save(true); persist(); process.exit(0); });

server.keepAliveTimeout = 65000;
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`ladder on ${PORT}`));
module.exports = { BOARD, setClockSkew: (ms) => { clockSkew = ms; }, revokeGuest, server, rooms, state, settle, sweep, LEVELS, autoSec, DICT_VERSION, saveRooms: () => { roomsDirty = true; persist(); }, loadRooms, dailyPuzzle, dayOf, guestToken, analytics: () => A, purgeDeleted, PRODUCTS, entitlements, handleSsv, V, ridCache, ridSweep };
