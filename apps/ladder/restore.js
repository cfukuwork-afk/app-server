#!/usr/bin/env node
// バックアップから state.json を戻す（サーバーを止めてから使う）
//   node apps/ladder/restore.js backup/state-2026-12-10.json
// deleted.json（削除したゲストの墓標）は今のものを使い、戻したデータから削除済みのゲストを消してから書く。
// 墓標はゲストIDの鍵つきハッシュなので、同じ secret.key がないと照らし合わせられない（secret.key も今のものを使う）
'use strict';
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const src = process.argv[2];
if (!src) { console.error('使い方: node restore.js <バックアップの state-YYYY-MM-DD.json>'); process.exit(2); }
const file = path.isAbsolute(src) ? src : path.join(DATA_DIR, src);
const KEY = Buffer.from(fs.readFileSync(path.join(DATA_DIR, 'secret.key'), 'utf8').trim(), 'hex');
const tomb = new Set((() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'deleted.json'), 'utf8')).h; } catch { return []; } })());
const dead = (gid) => tomb.has(crypto.createHmac('sha256', KEY).update('deleted:' + gid).digest('base64url').slice(0, 22));
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
let n = 0;
for (const gid of Object.keys(st.guests || {})) if (dead(gid)) { delete st.guests[gid]; n++; }
for (const d of Object.values(st.daily || {})) for (const gid of Object.keys(d.players || {})) if (dead(gid)) { delete d.players[gid]; n++; }
const out = path.join(DATA_DIR, 'state.json');
if (fs.existsSync(out)) fs.copyFileSync(out, out + '.before-restore');
fs.writeFileSync(out + '.tmp', JSON.stringify(st), { mode: 0o600 }); fs.renameSync(out + '.tmp', out);
console.log(`戻した: ${path.basename(file)}（削除済みゲストの記録 ${n} 件を消した）。起動時にも分析と部屋から消し直す`);
