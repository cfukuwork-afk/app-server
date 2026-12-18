#!/usr/bin/env node
// 復旧の練習（本番には触れない）：手元の別のサーバーで
//  1) データを作る（ゲスト3人がステージ報酬を受け取る）
//  2) backup.sh と同じ形で data フォルダを tar.gz にまとめる
//  3) その後にデータを足し、さらにフォルダごと消す（壊れた想定）
//  4) まとめから戻して起動し、バックアップの時点のコイン・星が戻ること、ゲストのトークンがそのまま使えることを確かめる
//  5) state.json だけを restore.js で戻す方法も同じように確かめる
// node apps/ladder/restore_drill.js
'use strict';
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const ACC = {}; for (const n of Object.keys(DATA.words)) ACC[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACC[w.length] && ACC[w.length].has(w);
function nbrs(w) { const o = []; for (let i = 0; i < w.length; i++) for (const c of 'abcdefghijklmnopqrstuvwxyz') { if (c === w[i]) continue; const v = w.slice(0, i) + c + w.slice(i + 1); if (isWord(v)) o.push(v); } return o; }
function shortest(a, b) { const prev = new Map([[a, null]]); const q = [a]; while (q.length) { const u = q.shift(); if (u === b) break; for (const v of nbrs(u)) if (!prev.has(v)) { prev.set(v, u); q.push(v); } } const p = []; for (let x = b; x; x = prev.get(x)) p.unshift(x); return p; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-drill-'));
const DATA_DIR = path.join(root, 'data', 'ladder'); fs.mkdirSync(DATA_DIR, { recursive: true });
const PORT = 3960;
let srv = null;
async function start() {
  srv = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR, LADDER_RATE: '1000000', LADDER_RATE_GUEST: '1000000', LADDER_GUEST_NEW: '1000000' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => srv.stdout.once('data', r));
}
async function stop() { srv.kill('SIGTERM'); await new Promise((r) => srv.once('exit', r)); }
const B = `http://127.0.0.1:${PORT}`;
const call = async (p, tok, body) => { const r = await fetch(B + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-dict-version': DATA.version, ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify({ rid: crypto.randomBytes(8).toString('hex'), ...body }) : undefined }); return [r.status, await r.json().catch(() => ({}))]; };
const guest = async () => (await call('/v1/guest', null, {}))[1].token;
const clear = async (t, i) => { const st = DATA.puzzles['4'][i]; return (await call('/v1/rewards/stage', t, { id: `4-${i + 1}`, path: shortest(st[0], st[1]) }))[1]; };
const coins = async (t) => (await call('/v1/wallet', t))[1].coins;

(async () => {
  const log = {};
  await start();
  const T = [await guest(), await guest(), await guest()];
  for (const [k, t] of T.entries()) for (let i = 0; i <= k; i++) await clear(t, i);
  const before = []; for (const t of T) before.push(await coins(t));
  log.before = before;
  await stop(); // 止めると state.json が書き出される
  // 2) backup.sh と同じまとめ方
  const tgz = path.join(root, 'backup.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', root, '--exclude=data/*/admin.key', 'data']);
  // 3) バックアップのあとに増えた分（戻すと消える）＋フォルダごと消す
  await start(); await clear(T[0], 5); const after = await coins(T[0]); await stop();
  log.afterBackupExtra = after;
  fs.rmSync(path.join(root, 'data'), { recursive: true, force: true });
  // 4) まとめから戻す
  execFileSync('tar', ['-xzf', tgz, '-C', root]);
  await start();
  const restored = []; for (const t of T) restored.push(await coins(t));
  log.restoredFromTar = restored;
  assert.deepEqual(restored, before, 'まとめから戻したコインがバックアップの時点と同じ');
  const again = await clear(T[0], 0); assert.equal(again.got, 0, '戻したあとも同じ報酬は2回もらえない');
  const [h] = await call('/health'); assert.equal(h, 200);
  await stop();
  // 5) state.json だけを restore.js で戻す
  const snap = path.join(root, 'state-snap.json'); fs.copyFileSync(path.join(DATA_DIR, 'state.json'), snap);
  await start(); await clear(T[1], 7); const changed = await coins(T[1]); await stop();
  execFileSync(process.execPath, [path.join(__dirname, 'restore.js'), snap], { env: { ...process.env, DATA_DIR }, stdio: 'inherit' });
  await start(); const back = await coins(T[1]); await stop();
  log.restoreJs = { before: before[1], changed, back };
  assert.equal(back, before[1], 'restore.js で戻したコインが戻す前の時点と同じ');
  fs.rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify({ ok: true, ...log }));
})().catch(async (e) => { console.error('失敗:', e.message); try { await stop(); } catch { /* */ } process.exit(1); });
