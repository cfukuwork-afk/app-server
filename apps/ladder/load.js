// 負荷テスト（本番ではなく、手元で別のサーバーを起動して測る）
// node load.js 10 50 100 500   → 部屋の数ごとに 4人 × 部屋数 が同時に遊ぶ
//  - 全員がアプリと同じく長めの待ち受け（GET ?since=）を1本ずつ開いたままにする
//  - 手番の人は約1秒ごとに1手打つ（実際より速い）
//  - 測るもの：1手の応答時間（p50 / p95 / p99）、失敗の数、サーバーの CPU とメモリ
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const ACC = {}; for (const n of Object.keys(DATA.words)) ACC[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACC[w.length] && ACC[w.length].has(w);
function nbrs(w) { const o = []; for (let i = 0; i < w.length; i++) for (const c of 'abcdefghijklmnopqrstuvwxyz') { if (c === w[i]) continue; const v = w.slice(0, i) + c + w.slice(i + 1); if (isWord(v)) o.push(v); } return o; }
function shortest(a, b, avoid) { const bad = new Set(avoid); const prev = new Map([[a, null]]); const q = [a]; while (q.length) { const u = q.shift(); if (u === b) break; for (const v of nbrs(u)) if (!prev.has(v) && (!bad.has(v) || v === b)) { prev.set(v, u); q.push(v); } } if (!prev.has(b)) return null; const p = []; for (let x = b; x; x = prev.get(x)) p.unshift(x); return p; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => crypto.randomBytes(8).toString('hex');
const pct = (a, q) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))] : 0);

async function runLevel(roomsN, secs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-load-'));
  const port = 3900 + Math.floor(Math.random() * 90);
  const srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, LADDER_RATE: '100000000', LADDER_RATE_GUEST: '100000000', LADDER_GUEST_NEW: '100000000', LADDER_START_MS: '500', LADDER_NEXT_MS: '1000' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const B = `http://127.0.0.1:${port}`;
  const H = (t) => ({ 'content-type': 'application/json', authorization: 'Bearer ' + t, 'x-dict-version': DATA.version });
  const post = async (p, t, body) => { const s = Date.now(); const r = await fetch(B + p, { method: 'POST', headers: H(t), body: JSON.stringify({ rid: rid(), ...body }) }); const j = await r.json(); return [r.status, j, Date.now() - s]; };
  const guest = async () => (await (await fetch(B + '/v1/guest', { method: 'POST' })).json()).token;

  // 部屋を作って PLAYERS 人入れ（最大8）、始める。WATCHERS 人（最大24）が観戦で待ち受ける
  const NP = Math.min(8, Number(process.env.PLAYERS || 4)); const NW = Math.min(24, Number(process.env.WATCHERS || 0));
  const games = [];
  for (let i = 0; i < roomsN; i++) {
    const T = []; for (let k = 0; k < NP; k++) T.push(await guest());
    const [, a] = await post('/v1/rooms', T[0], { mode: 'turn', maxPlayers: NP, len: 4, level: Number(process.env.LEVEL || (NP > 4 ? 5 : 3)), rounds: 10, turnSec: 60 });
    const code = a.room.code;
    for (let k = 1; k < NP; k++) { await post(`/v1/r/${code}/join`, T[k], {}); await post(`/v1/r/${code}/ready`, T[k], {}); }
    const [ss] = await post(`/v1/r/${code}/start`, T[0], {});
    const W = []; for (let k = 0; k < NW; k++) { const t = await guest(); const [ws, wb] = await post(`/v1/r/${code}/join`, t, {}); if (ws === 200 && wb.watching) W.push(t); }
    games.push({ code, T, W, view: null, startStatus: ss });
  }
  const lat = [], polls = []; let errors = 0, moves = 0, stop = false; const codes = {};
  // 全員が待ち受けを開いたままにする
  const poller = async (g, t, idx) => {
    let since = 0;
    while (!stop) {
      try {
        const s = Date.now();
        const r = await fetch(`${B}/v1/r/${g.code}?since=${since}`, { headers: H(t) });
        const v = await r.json(); polls.push(Date.now() - s);
        if (r.status !== 200) { errors++; await sleep(500); continue; }
        since = v.rev; if (idx === 0) { g.view = v; g.viewAt = Date.now(); }
      } catch { errors++; await sleep(500); }
    }
  };
  // 手番の人が約1秒ごとに打つ
  const player = async (g) => {
    while (!stop) {
      await sleep(800 + Math.random() * 400);
      const v = g.view;
      // 試合が終わったら再戦して続ける（1時間の連続負荷のため）
      if (v && (v.status === 'over' || v.matchOver) && !g.restarting) {
        g.restarting = true;
        for (const x of g.T) await post(`/v1/r/${g.code}/again`, x, {});
        for (const x of g.T.slice(1)) await post(`/v1/r/${g.code}/ready`, x, {});
        const [st] = await post(`/v1/r/${g.code}/start`, g.T[0], {}); g.restarts = (g.restarts || 0) + (st === 200 ? 1 : 0);
        g.restarting = false; continue;
      }
      if (!v || v.status !== 'playing' || Date.now() < g.viewAt + v.startIn || !v.turn) continue;
      const t = g.T.find((x) => v.players.find((p) => p.id === v.turn) && true);
      // 手番の人のトークンを探す（名前ではなく、それぞれの見え方の me で判断する）
      const me = g.me || (g.me = {});
      let tok = me[v.turn];
      if (!tok) { for (const x of g.T) { const r = await fetch(`${B}/v1/r/${g.code}?since=0`, { headers: H(x) }); const w = await r.json(); me[w.me] = x; } tok = me[v.turn]; }
      void t;
      const pth = shortest(v.chain.at(-1).w, v.to, v.chain.map((c) => c.w));
      if (!pth) continue;
      const [s, , ms] = await post(`/v1/r/${g.code}/move`, tok, { word: pth[1], matchId: v.matchId, round: v.round, puzzleNo: v.puzzleNo, moveNo: v.chain.length - 1 });
      lat.push(ms); moves++; codes[s] = (codes[s] || 0) + 1;
      if (s >= 500) errors++;
    }
  };
  const cpu0 = process.cpuUsage(); void cpu0;
  const tasks = [];
  for (const g of games) { g.T.forEach((t, i) => tasks.push(poller(g, t, i))); g.W.forEach((t) => tasks.push(poller(g, t, -1))); tasks.push(player(g)); }
  // サーバーの CPU を /proc から測る
  const ticks = () => { const f = fs.readFileSync(`/proc/${srv.pid}/stat`, 'utf8').split(') ')[1].split(' '); return Number(f[11]) + Number(f[12]); };
  const rss = () => Number(fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024;
  await sleep(3000);
  const t0 = ticks(), w0 = Date.now(); lat.length = 0; polls.length = 0; moves = 0; errors = 0; for (const k in codes) delete codes[k];
  await sleep(secs * 1000);
  const cpu = ((ticks() - t0) / 100) / ((Date.now() - w0) / 1000) * 100;
  const mem = rss();
  const res = { rooms: roomsN, players: roomsN * NP, watchers: games.reduce((a, g) => a + g.W.length, 0), secs, movesPerSec: +(moves / secs).toFixed(1), p50: pct(lat, 0.5), p95: pct(lat, 0.95), p99: pct(lat, 0.99), pollP50: pct(polls, 0.5), errors, codes: { ...codes }, cpuPct: +cpu.toFixed(1), rssMB: +mem.toFixed(1), restarts: games.reduce((a, g) => a + (g.restarts || 0), 0), status: games.reduce((a, g) => { const k = g.view ? g.view.status : 'none'; a[k] = (a[k] || 0) + 1; return a; }, {}) };
  stop = true;
  srv.kill('SIGKILL');
  await Promise.race([Promise.allSettled(tasks), sleep(3000)]);
  return res;
}

(async () => {
  const levels = process.argv.slice(2).map(Number).filter(Boolean);
  const out = [];
  for (const n of levels.length ? levels : [10, 50, 100]) {
    const r = await runLevel(n, Number(process.env.SECS || 20));
    console.log(JSON.stringify(r));
    out.push(r);
    if (r.p95 > 1000 || r.errors > 0) { console.log('stop: 応答が遅い、または失敗が出たので、これ以上は増やさない'); break; }
  }
  process.exit(0);
})();
