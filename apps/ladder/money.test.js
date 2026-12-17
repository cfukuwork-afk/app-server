// 段階9：広告（AdMob SSV）と購入（StoreKit 2 の JWS）のテスト（node --test apps/ladder/money.test.js）
// 本物の Google・Apple の鍵の代わりに、テストで作った鍵と証明書を使う
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
process.env.LADDER_RATE = '1000000';
process.env.LADDER_RATE_GUEST = '1000000';
process.env.LADDER_GUEST_NEW = '1000000';
process.env.LADDER_ADMIN_KEY = 'test-admin-key-0123456789';
process.env.LADDER_ADMOB_REWARDED_UNITS = '1111111111';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ladder-money-'));
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const S = require('./server.js');
const { server, state, V } = S;

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const ACC = {}; for (const n of Object.keys(DATA.words)) ACC[n] = new Set(DATA.words[n].split(' '));
const isWord = (w) => !!ACC[w.length] && ACC[w.length].has(w);
function nbrs(w) { const o = []; for (let i = 0; i < w.length; i++) for (const c of 'abcdefghijklmnopqrstuvwxyz') { if (c === w[i]) continue; const v = w.slice(0, i) + c + w.slice(i + 1); if (isWord(v)) o.push(v); } return o; }
function shortest(a, b) { const prev = new Map([[a, null]]); const q = [a]; while (q.length) { const u = q.shift(); if (u === b) break; for (const v of nbrs(u)) if (!prev.has(v)) { prev.set(v, u); q.push(v); } } const p = []; for (let x = b; x; x = prev.get(x)) p.unshift(x); return p; }
const rid = () => crypto.randomBytes(8).toString('hex');
let B;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); B = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());
async function call(p, { tok, body, method, headers: h } = {}) {
  const headers = { 'content-type': 'application/json', ...(h || {}) };
  if (tok) headers.authorization = 'Bearer ' + tok;
  const m = method || (body ? 'POST' : 'GET');
  const r = await fetch(B + p, { method: m, headers, body: m === 'POST' ? JSON.stringify({ rid: rid(), ...(body || {}) }) : undefined });
  const t = await r.text();
  try { return [r.status, JSON.parse(t)]; } catch { return [r.status, t]; }
}
const newGuest = async () => { const [, g] = await call('/v1/guest', { body: {} }); return { tok: g.token, gid: g.guest }; };
const wallet = async (g) => (await call('/v1/wallet', { tok: g.tok }))[1];
const admin = (p, body) => call(p, { body, headers: { 'x-admin-key': 'test-admin-key-0123456789' } });

// ── AdMob の SSV をまねる（テストの鍵で署名） ──
const adKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
V._test.setAdmobKeys([{ keyId: '3335741209', pem: adKey.publicKey.export({ type: 'spki', format: 'pem' }) }]);
V._test.setFetchKeys(async () => [{ keyId: '3335741209', pem: adKey.publicKey.export({ type: 'spki', format: 'pem' }) }]);
let txn = 0;
function ssvQuery({ gid, nonce, unit = '1111111111', ts = Date.now(), tx = 'tx' + (++txn) + crypto.randomBytes(4).toString('hex'), amount = 1, key = adKey.privateKey, keyId = '3335741209' }) {
  const msg = `ad_network=5450213213286189855&ad_unit=${unit}&custom_data=${nonce}&reward_amount=${amount}&reward_item=reward&timestamp=${ts}&transaction_id=${tx}&user_id=${gid}`;
  const sig = crypto.sign('sha256', Buffer.from(msg), { key, dsaEncoding: 'der' }).toString('base64url');
  return { q: `${msg}&signature=${sig}&key_id=${keyId}`, tx };
}
const ssv = (q) => call('/v1/ads/ssv?' + q);
async function watch(g, kind, extra = {}, opt = {}) {
  const [c, it] = await call('/v1/ads/intent', { tok: g.tok, body: { kind, ...extra } });
  if (c !== 200) return { code: c, it };
  const s = ssvQuery({ gid: g.gid, nonce: it.nonce, ...opt });
  const [sc, sb] = await ssv(s.q);
  const [, st] = await call('/v1/ads/intent/' + it.nonce, { tok: g.tok });
  return { code: c, nonce: it.nonce, ssvCode: sc, ssvBody: sb, st, tx: s.tx, q: s.q };
}

test('リワード広告：SSV が届いたら100コイン。同じ transaction_id は1回だけ。結果は後から取りに来られる', async () => {
  const g = await newGuest();
  const r = await watch(g, 'coins');
  assert.equal(r.ssvCode, 200); assert.equal(r.st.st, 'done'); assert.equal(r.st.result.coins, 100);
  assert.equal((await wallet(g)).coins, 400);
  const [dc, db] = await ssv(r.q); // AdMob の再送
  assert.equal(dc, 200); assert.equal(db.dup, true); assert.equal((await wallet(g)).coins, 400);
  const [, all] = await call('/v1/ads/intents', { tok: g.tok }); // 再起動のあとの確認
  assert.ok(all.list.some((x) => x.nonce === r.nonce && x.st === 'done'));
});

test('リワード広告：偽の署名・知らない鍵・広告ユニット違い・古い時刻・他人の nonce・SSV なしでは渡さない', async () => {
  const g = await newGuest(); const h = await newGuest();
  const [, it] = await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'coins' } });
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, key: other.privateKey }).q))[0], 400);
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, keyId: '999' }).q))[0], 400);
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, unit: '2222222222' }).q))[0], 400);
  // AdMob の「URL を確認」の試験呼び出し（広告ユニット 1234567890）は 200 だが何も渡さない。偽の署名なら 400
  const ping = await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, unit: '1234567890' }).q);
  assert.equal(ping[0], 200); assert.equal(ping[1].test, true);
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, unit: '1234567890', key: other.privateKey }).q))[0], 400);
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce, ts: Date.now() - 2 * 3600000 }).q))[0], 400);
  assert.equal((await ssv(ssvQuery({ gid: h.gid, nonce: it.nonce }).q))[0], 400); // 他人のゲストIDでは使えない
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: 'AAAAAAAAAAAAAAAA' }).q))[0], 400);
  const good = ssvQuery({ gid: g.gid, nonce: it.nonce }).q;
  assert.equal((await ssv(good.replace('reward_amount=1', 'reward_amount=9')))[0], 400); // 中身を書き換えると署名が合わない
  // 途中でやめた広告（SSV が来ない）は「確認中」のまま。2分を過ぎたら「届いていない」
  const [, st] = await call('/v1/ads/intent/' + it.nonce, { tok: g.tok });
  assert.equal(st.st, 'wait'); assert.equal((await wallet(g)).coins, 300);
  S.setClockSkew(130000);
  const [, late] = await call('/v1/ads/intent/' + it.nonce, { tok: g.tok });
  S.setClockSkew(0);
  assert.equal(late.st, 'late');
  // 届かなかった分は、管理者が AdMob の実績を確かめてから1回だけ渡せる
  assert.equal((await admin('/v1/admin/ads/recover', { guest: g.gid, nonce: it.nonce }))[1].error, 'evidenceRequired'); // 根拠がなければ渡さない
  const [rc, rb] = await admin('/v1/admin/ads/recover', { guest: g.gid, nonce: it.nonce, evidence: 'tx:manual-check-12345' });
  assert.equal(rc, 200); assert.equal(rb.result.coins, 100);
  assert.equal((await admin('/v1/admin/ads/recover', { guest: g.gid, nonce: it.nonce, evidence: 'tx:manual-check-12345' }))[1].already, true);
  assert.equal((await wallet(g)).coins, 400);
  // 操作の記録が残る
  const [, log] = await call('/v1/admin/audit', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.ok(log.list.some((x) => x.action === 'ads_recover' && x.nonce === it.nonce && x.evidence === 'tx:manual-check-12345'));
});

test('リワード広告：毎日の200は1日1回・100コインは1日10回まで', async () => {
  const g = await newGuest();
  const a = await watch(g, 'daily'); assert.equal(a.st.result.coins, 200);
  assert.equal((await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'daily' } }))[0], 409);
  for (let i = 0; i < 10; i++) assert.equal((await watch(g, 'coins')).st.st, 'done');
  assert.equal((await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'coins' } }))[0], 409);
  assert.equal((await wallet(g)).coins, 300 + 200 + 1000);
});

test('リワード広告：無料ヒント（ソロ・デイリー）・新規クリア報酬2倍・着せ替え24時間お試し', async () => {
  const g = await newGuest();
  const h = await watch(g, 'hint'); assert.equal(h.st.result.hints, 1); assert.equal((await wallet(g)).hints, 1);
  const st = DATA.puzzles['4'][4];
  const [hc, hb] = await call('/v1/solo/hint', { tok: g.tok, body: { id: '4-5', chain: [st[0]], free: true } });
  assert.equal(hc, 200); assert.equal(hb.cost, 0); assert.equal(hb.coins, 300); assert.equal(hb.hints, 0);
  assert.equal((await call('/v1/solo/hint', { tok: g.tok, body: { id: '4-5', chain: [st[0]], free: true } }))[0], 402);
  // 2倍：新規クリアのあと1時間以内に1回
  assert.equal((await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'double', stage: '4-5' } }))[0], 409); // まだクリアしていない
  const [, rw] = await call('/v1/rewards/stage', { tok: g.tok, body: { id: '4-5', path: shortest(st[0], st[1]) } });
  const d = await watch(g, 'double', { stage: '4-5' }); assert.equal(d.st.result.coins, rw.got);
  assert.equal((await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'double', stage: '4-5' } }))[0], 409);
  // お試し：期限はサーバーの時刻。持っているものは試せない
  const t = await watch(g, 'trial', { item: 'theme:aurora' });
  const w = await wallet(g);
  assert.ok(w.trials['theme:aurora'] > w.now + 86400000 - 60000);
  assert.equal((await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'trial', item: 'theme:nothing' } }))[0], 409);
  void t;
});

test('リワード広告：削除したゲストは広告の報酬で生き返らない', async () => {
  const g = await newGuest();
  const [, it] = await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'coins' } });
  await call('/v1/guest/delete', { tok: g.tok, body: {} });
  assert.equal((await ssv(ssvQuery({ gid: g.gid, nonce: it.nonce }).q))[0], 400);
  assert.equal(state.guests[g.gid], undefined);
});

// ── App Store の署名つき取引をまねる（テストのルート → 中間 → 葉） ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iap-'));
const ssl = (...a) => execFileSync('openssl', a, { cwd: dir, stdio: 'pipe' });
ssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'root.key');
ssl('req', '-x509', '-new', '-key', 'root.key', '-subj', '/CN=Test Root', '-days', '3650', '-out', 'root.pem');
ssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'mid.key');
ssl('req', '-new', '-key', 'mid.key', '-subj', '/CN=Test Mid', '-out', 'mid.csr');
fs.writeFileSync(path.join(dir, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n');
ssl('x509', '-req', '-in', 'mid.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-days', '3650', '-extfile', 'ca.ext', '-out', 'mid.pem');
ssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'leaf.key');
ssl('req', '-new', '-key', 'leaf.key', '-subj', '/CN=Test Leaf', '-out', 'leaf.csr');
ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'mid.pem', '-CAkey', 'mid.key', '-CAcreateserial', '-days', '3650', '-out', 'leaf.pem');
const der = (f) => new crypto.X509Certificate(fs.readFileSync(path.join(dir, f))).raw.toString('base64');
const X5C = [der('leaf.pem'), der('mid.pem'), der('root.pem')];
V._test.addRoot(new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'root.pem'))).fingerprint256);
const leafKey = crypto.createPrivateKey(fs.readFileSync(path.join(dir, 'leaf.key')));
function jws(payload, { key = leafKey, x5c = X5C } = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', x5c })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${h}.${p}.${sig}`;
}
let otx = 1000;
const tx = (productId, extra = {}) => { const id = String(++otx); return { transactionId: id, originalTransactionId: id, bundleId: 'com.fukuda.wordladder', productId, type: 'Non-Consumable', environment: 'Sandbox', inAppOwnershipType: 'PURCHASED', purchaseDate: Date.now(), signedDate: Date.now(), ...extra }; };
const verify = async (g, list) => (await call('/v1/iap/verify', { tok: g.tok, body: { jws: list } }))[1];

test('購入：Apple の署名を確かめてから持ち物にする。セットは中身を展開する', async () => {
  const g = await newGuest();
  const r = await verify(g, [jws(tx('wordladder.theme.aurora')), jws(tx('wordladder.effects.all'))]);
  assert.ok(r.results.every((x) => x.ok));
  assert.deepEqual(r.items, ['effect:confetti', 'effect:stars', 'theme:aurora']);
  assert.equal(r.adsRemoved, false);
  const p = await verify(g, [jws(tx('wordladder.premium'))]);
  assert.equal(p.adsRemoved, true); assert.equal(p.items.length, 9);
});

test('購入：偽物は通さない（署名違い・別のアプリ・知らない商品・サブスク・知らないルート）', async () => {
  const g = await newGuest();
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const r = await verify(g, [
    jws(tx('wordladder.removeads'), { key: other }),
    jws(tx('wordladder.removeads', { bundleId: 'com.other.app' })),
    jws(tx('wordladder.free.money')),
    jws(tx('wordladder.removeads', { type: 'Auto-Renewable Subscription' })),
    jws(tx('wordladder.removeads'), { x5c: [X5C[0], X5C[1]] }), // ルートなし
    jws(tx('wordladder.removeads')).replace(/\.[^.]+\./, '.' + Buffer.from(JSON.stringify(tx('wordladder.premium'))).toString('base64url') + '.'), // 中身の書き換え
    'not-a-jws',
  ]);
  assert.deepEqual(r.results.map((x) => x.ok), [false, false, false, false, false, false, false]);
  assert.deepEqual(r.results.map((x) => x.why), ['signature', 'bundle', 'product', 'type', 'root', 'signature', 'format']);
  assert.equal(r.adsRemoved, false); assert.deepEqual(r.items, []);
});

test('購入：返金・取り消しで外れる（アプリからの取引情報・Apple の通知の両方）。返金の取り消しで戻る', async () => {
  const g = await newGuest();
  const t1 = tx('wordladder.removeads');
  assert.equal((await verify(g, [jws(t1)])).adsRemoved, true);
  const n = (type, t) => call('/v1/iap/notify', { body: { signedPayload: jws({ notificationType: type, data: { bundleId: 'com.fukuda.wordladder', signedTransactionInfo: jws(t) } }) } });
  assert.equal((await n('REFUND', { ...t1, revocationDate: Date.now() }))[0], 200);
  assert.equal((await wallet(g)).adsRemoved, false);
  await n('REFUND_REVERSED', t1);
  assert.equal((await wallet(g)).adsRemoved, true);
  const t2 = tx('wordladder.tile.gold');
  await verify(g, [jws(t2)]);
  assert.ok((await wallet(g)).items.includes('tile:gold'));
  assert.equal((await verify(g, [jws({ ...t2, revocationDate: Date.now() })])).items.includes('tile:gold'), false);
  // 偽の通知は受けない
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  assert.equal((await call('/v1/iap/notify', { body: { signedPayload: jws({ notificationType: 'REFUND', data: { signedTransactionInfo: jws(t2) } }, { key: other }) } }))[0], 400);
});

test('購入：データ削除・入れ直し・機種変更を何度くり返しても、Apple で有効な購入は復元できる（新しく確かめた5人まで）', async () => {
  const t = tx('wordladder.looks.all'); const j = jws(t);
  const first = await newGuest(); await verify(first, [j]);
  await call('/v1/guest/delete', { tok: first.tok, body: {} });
  const gs = [];
  for (let i = 0; i < 7; i++) { const g = await newGuest(); const r = await verify(g, [j]); assert.equal(r.results[0].ok, true, 'restore ' + i); assert.equal(r.items.length, 8); gs.push(g); }
  // いちばん前に確かめたゲストから外れる（もう一度復元すれば戻る）
  assert.equal((await wallet(gs[0])).items.length, 0); assert.equal((await wallet(gs[1])).items.length, 0);
  assert.equal((await wallet(gs[6])).items.length, 8);
  assert.equal((await verify(gs[0], [j])).items.length, 8);
  // 二重送信：同じ購入を何度送っても1件のまま
  await verify(gs[6], [j, j]); assert.deepEqual((await wallet(gs[6])).products, ['wordladder.looks.all']);
  // 広告削除も同じ：外れた端末は adsRemoved が false に戻り、広告の報酬なしの状態に戻る
  const ra = jws(tx('wordladder.removeads')); const hs = [];
  for (let i = 0; i < 6; i++) { const g = await newGuest(); await verify(g, [ra]); hs.push(g); }
  assert.equal((await wallet(hs[0])).adsRemoved, false); assert.equal((await wallet(hs[5])).adsRemoved, true);
  assert.equal((await wallet(hs[0])).displaced, true); assert.equal((await wallet(hs[5])).displaced, undefined);
  await verify(hs[0], [ra]); assert.equal((await wallet(hs[0])).displaced, undefined); // 復元すれば戻り、知らせも消える
});

test('購入：1つの購入に24時間で11人目の新しいゲストはつけられない（共有の防止）', async () => {
  const j = jws(tx('wordladder.removeads'));
  for (let i = 0; i < 10; i++) assert.equal((await verify(await newGuest(), [j])).results[0].ok, true);
  assert.equal((await verify(await newGuest(), [j])).results[0].why, 'tooManyDevices');
});

test('購入：取引ID・購入の状態・日付・持ち主を確かめる。Sandbox は本番と分けて数え、7日で使えなくなる', async () => {
  const g = await newGuest();
  const bad = await verify(g, [
    jws(tx('wordladder.removeads', { transactionId: '' })), jws(tx('wordladder.removeads', { inAppOwnershipType: 'FAMILY_SHARED' })),
    jws(tx('wordladder.removeads', { purchaseDate: Date.now() + 86400000 })), jws(tx('wordladder.removeads', { environment: 'Xcode' })),
  ]);
  assert.deepEqual(bad.results.map((x) => x.why), ['transactionId', 'ownership', 'dates', 'environment']);
  const ok = await verify(g, [jws(tx('wordladder.removeads', { environment: 'Production', inAppOwnershipType: 'PURCHASED' })), jws(tx('wordladder.tile.gold'))]);
  assert.equal(ok.sandbox, true); assert.ok(ok.items.includes('tile:gold'));
  S.setClockSkew(8 * 86400000);
  const later = await wallet(g); S.setClockSkew(0);
  assert.equal(later.adsRemoved, true); assert.equal(later.items.includes('tile:gold'), false); // Sandbox は7日で終わり、本番の購入は残る
  const [, st] = await call('/v1/admin/stats?days=7', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.ok(st.counts['iap_new:production'] >= 1 && st.counts['iap_new:sandbox'] >= 1);
});

test('認証：アクセストークンは30日で切れ、更新用トークンで取り直す（ゲストIDとコインは同じ）。古い更新用トークンの再使用で全部失効', async () => {
  const [, g] = await call('/v1/guest', { body: {} });
  assert.ok(g.refresh && g.exp > Date.now() + 29 * 86400000);
  assert.equal((await call('/v1/wallet', { tok: g.token }))[0], 200);
  S.setClockSkew(31 * 86400000);
  const [ec, eb] = await call('/v1/wallet', { tok: g.token }); assert.equal(ec, 401); assert.equal(eb.error, 'expired');
  const rid1 = 'refresh-rid-0001';
  const [rc, r1] = await call('/v1/guest/refresh', { body: { refresh: g.refresh, rid: rid1 } });
  assert.equal(rc, 200); assert.equal(r1.guest, g.guest);
  const [, again] = await call('/v1/guest/refresh', { body: { refresh: g.refresh, rid: rid1 } }); // 同じ送信のやり直しは同じ答え
  assert.equal(again.token, r1.token);
  assert.equal((await call('/v1/wallet', { tok: r1.token }))[0], 200);
  S.setClockSkew(0);
  // 更新の答えが届かず、同じ古い更新用トークンでやり直した（10分以内）→ 同じ答え（失効させない）
  const [lc, lost] = await call('/v1/guest/refresh', { body: { refresh: g.refresh } });
  assert.equal(lc, 200); assert.equal(lost.token, r1.token); assert.equal(lost.refresh, r1.refresh);
  assert.equal((await call('/v1/wallet', { tok: r1.token }))[0], 200);
  // 期限切れの通信が同時に何本も来ても、取り直しは1本ずつ入れ替わるだけで失効しない
  const [, r2] = await call('/v1/guest/refresh', { body: { refresh: r1.refresh } });
  const [, r3] = await call('/v1/guest/refresh', { body: { refresh: r2.refresh } });
  assert.equal((await call('/v1/wallet', { tok: r3.token }))[0], 200);
  // 入れ替えから10分を過ぎて古い更新用トークンが使われた → 盗まれたとみなし、今のトークンも失効
  state.guests[g.guest].rt.at -= 11 * 60000;
  const [xc, xb] = await call('/v1/guest/refresh', { body: { refresh: r2.refresh } });
  assert.equal(xc, 401); assert.equal(xb.error, 'revoked');
  assert.equal((await call('/v1/wallet', { tok: r3.token }))[1].error, 'revoked');
  assert.equal((await call('/v1/guest/refresh', { body: { refresh: r3.refresh } }))[0], 401);
  assert.ok(state.guests[g.guest], 'ゲストのデータは残る');
});

test('認証：古い形のトークン（期限なし）は新しい形に替えられ、替えたあとは使えない。削除したゲストは更新もできない', async () => {
  const [, g] = await call('/v1/guest', { body: {} });
  const legacy = S.guestToken(g.guest);
  const [uc, up] = await call('/v1/guest/upgrade', { tok: legacy, body: {} });
  assert.equal(uc, 200); assert.ok(up.refresh);
  assert.equal((await call('/v1/wallet', { tok: legacy }))[1].error, 'revoked');
  assert.equal((await call('/v1/wallet', { tok: up.token }))[0], 200);
  assert.equal((await call('/v1/guest/upgrade', { tok: up.token, body: {} }))[0], 409);
  await call('/v1/guest/delete', { tok: up.token, body: {} });
  assert.equal((await call('/v1/guest/refresh', { body: { refresh: up.refresh } }))[0], 401);
  // 管理者の失効（記録が残る）
  const [, h] = await call('/v1/guest', { body: {} });
  assert.equal((await admin('/v1/admin/guest/revoke', { guest: h.guest, note: 'test' }))[0], 200);
  assert.equal((await call('/v1/wallet', { tok: h.token }))[1].error, 'revoked');
  assert.equal((await call('/v1/guest/refresh', { body: { refresh: h.refresh } }))[0], 401);
});

test('稼働している版を確かめられる', async () => {
  const [c, v] = await call('/v1/version'); assert.equal(c, 200); assert.ok(v.version && v.started && v.dict);
  const [, h] = await call('/health'); assert.equal(h.version, v.version);
});

test('広告の設定：サーバーで頻度と掲載画面を変えられる。管理キーがないと変えられない', async () => {
  const [, c0] = await call('/v1/ads/config');
  assert.equal(c0.interstitial.minIntervalSec, 90); assert.equal(c0.interstitial.graceStages, 3); assert.equal(c0.banner.home, true);
  assert.equal((await call('/v1/admin/ads/config', { body: { banner: { home: false } } }))[0], 404);
  const [, c1] = await admin('/v1/admin/ads/config', { banner: { home: false }, interstitial: { soloClears: 3, minIntervalSec: 5 } });
  assert.equal(c1.banner.home, false); assert.equal(c1.interstitial.soloClears, 3); assert.equal(c1.interstitial.minIntervalSec, 30); // 下限30秒
  assert.ok(c1.v > c0.v);
  await admin('/v1/admin/ads/config', {});
});

test('対戦：広告を見ている人は Ready にならない。ホストが見ている間は始められない', async () => {
  const a = await newGuest(); const b = await newGuest();
  const [, r] = await call('/v1/rooms', { tok: a.tok, body: { name: 'Host' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  const code = r.room.code;
  await call(`/v1/r/${code}/join`, { tok: b.tok, body: { name: 'B' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  await call(`/v1/r/${code}/busy`, { tok: b.tok, body: { on: true } });
  assert.equal((await call(`/v1/r/${code}/ready`, { tok: b.tok, body: { ready: true } }))[0], 409);
  assert.equal((await call(`/v1/r/${code}/start`, { tok: a.tok, body: {} }))[1].error, 'notReady');
  await call(`/v1/r/${code}/busy`, { tok: b.tok, body: { on: false } });
  await call(`/v1/r/${code}/ready`, { tok: b.tok, body: { ready: true } });
  await call(`/v1/r/${code}/busy`, { tok: a.tok, body: { on: true } });
  assert.equal((await call(`/v1/r/${code}/start`, { tok: a.tok, body: {} }))[1].error, 'hostBusy');
  await call(`/v1/r/${code}/busy`, { tok: a.tok, body: { on: false } });
  assert.equal((await call(`/v1/r/${code}/start`, { tok: a.tok, body: {} }))[0], 200);
});

test('広告の集計：表示・取得の成功率・離脱・推定収益と AdMob の確定収益を分けて出す', async () => {
  const g = await newGuest();
  await call('/v1/events', { tok: g.tok, body: { events: [
    { n: 'ad_load_ok', p: { type: 'banner' } }, { n: 'ad_load_ok', p: { type: 'interstitial' } }, { n: 'ad_load_fail', p: { type: 'rewarded' } },
    { n: 'ad_show', p: { type: 'interstitial' } }, { n: 'ad_impression', p: { type: 'banner' } }, { n: 'ad_left', p: { type: 'interstitial' } },
    { n: 'ad_paid', p: { type: 'banner', micros: 1500, cur: 'GBP' } }, { n: 'ad_paid', p: { type: 'interstitial', micros: 8000, cur: 'GBP' } },
  ] } });
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await admin('/v1/admin/admob', { date: today, revenue: 0.25, currency: 'GBP', impressions: 40 }))[0], 200);
  const [, st] = await call('/v1/admin/stats?days=7', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  const ads = st.ads;
  assert.equal(ads.loadOk, 2); assert.equal(ads.loadFail, 1); assert.ok(Math.abs(ads.fillRate - 2 / 3) < 1e-9);
  assert.equal(ads.leftAfterAdRate, 1);
  assert.ok(Math.abs(ads.revenue.estimated.GBP.revenue - 0.0095) < 1e-9);
  assert.equal(ads.revenue.confirmed.GBP.revenue, 0.25); assert.equal(ads.revenue.confirmed.GBP.ecpm, 0.25 / 40 * 1000);
  assert.ok(ads.revenue.confirmed.GBP.arpdau > 0);
  assert.ok(st.retention && 'd1' in st.retention && 'd7' in st.retention && 'd30' in st.retention);
  assert.ok(ads.rewardsGranted.coins >= 1);
});

test('単語の意味データ：アプリに入れたものと同じデータを保護なしで配る（README と各ライセンス全文つき）', async () => {
  const [c, readme] = await call('/v1/data/meaning/');
  assert.equal(c, 200); assert.match(readme, /CC BY-SA 3\.0/); assert.match(readme, /Changes made/);
  const [c2, a] = await call('/v1/data/meaning/a.json'); assert.equal(c2, 200); assert.ok(a.and !== undefined || Object.keys(a).length > 1000);
  assert.equal((await call('/v1/data/meaning/wikt.txt'))[0], 200);
  assert.notEqual((await call('/v1/data/meaning/../server.js'))[0], 200);
});

test('バックアップからの復旧：restore.js で古い state を戻しても、削除したゲストは戻らない（墓標と鍵は今のもの）', async () => {
  const keep = await newGuest(); const gone = await newGuest();
  const snapshot = JSON.parse(JSON.stringify({ guests: state.guests, daily: state.daily })); // 削除の前のバックアップ
  await call('/v1/guest/delete', { tok: gone.tok, body: {} });
  S.saveRooms(); // 保存を走らせる
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'));
  for (const f of ['secret.key', 'deleted.json']) fs.copyFileSync(path.join(process.env.DATA_DIR, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(snapshot));
  execFileSync(process.execPath, [path.join(__dirname, 'restore.js'), 'old.json'], { env: { ...process.env, DATA_DIR: dir } });
  const restored = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.ok(restored.guests[keep.gid]); assert.equal(restored.guests[gone.gid], undefined);
  // 起動時にも消し直す（部屋・分析を含む）
  state.guests[gone.gid] = snapshot.guests[gone.gid];
  assert.ok(S.purgeDeleted() >= 1); assert.equal(state.guests[gone.gid], undefined);
});

test('App Store に載せるページ（プライバシーポリシー・利用規約・サポート）を5言語で配る', async () => {
  for (const p of ['/privacy', '/terms', '/support']) {
    const r = await fetch(B + p); const t = await r.text();
    assert.equal(r.status, 200, p); assert.match(r.headers.get('content-type'), /text\/html/);
    for (const l of ['en', 'ja', 'zh', 'ko', 'es']) assert.ok(t.includes(`id="${l}"`), p + l);
  }
  const pr = await (await fetch(B + '/privacy')).text();
  assert.match(pr, /AdMob/); assert.match(pr, /GDPR/);
});

test('表示名：不適切な語・連絡先は使えない。報告が3人から重なると名前を隠す。管理者は隠す・止められる（記録が残る）', async () => {
  const bad = await newGuest();
  const [c1, b1] = await call('/v1/rooms', { tok: bad.tok, body: { name: 'sh1t head' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  assert.equal(c1, 400); assert.equal(b1.error, 'badName');
  assert.equal((await call('/v1/rooms', { tok: bad.tok, body: { name: 'www.spam.com' }, headers: { 'x-dict-version': S.DICT_VERSION } }))[1].error, 'badName');
  assert.equal((await call('/v1/daily/start', { tok: bad.tok, body: { name: '死ね' }, headers: { 'x-dict-version': S.DICT_VERSION } }))[1].error, 'badName');
  const [ok] = await call('/v1/rooms', { tok: bad.tok, body: { name: 'Hancock' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  assert.equal(ok, 200);
  // 部屋の参加者の報告
  const host = await newGuest(); const target = await newGuest();
  const [, r] = await call('/v1/rooms', { tok: host.tok, body: { name: 'Host' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  const code = r.room.code;
  const [, j] = await call(`/v1/r/${code}/join`, { tok: target.tok, body: { name: 'Rude' }, headers: { 'x-dict-version': S.DICT_VERSION } });
  const pid = j.room.players.find((x) => x.name === 'Rude').id;
  const reporters = [host];
  const outsider = await newGuest();
  assert.equal((await call('/v1/report', { tok: outsider.tok, body: { where: 'room', code, player: pid } }))[0], 404); // 部屋の外からは報告できない
  for (let i = 0; i < 2; i++) { const w = await newGuest(); await call(`/v1/r/${code}/join`, { tok: w.tok, body: { name: 'W' + i }, headers: { 'x-dict-version': S.DICT_VERSION } }); reporters.push(w); }
  // 作りたてのゲスト（24時間たっていない）の報告は数えない：大量のゲストでの嫌がらせを防ぐ
  for (const w of reporters) assert.equal((await call('/v1/report', { tok: w.tok, body: { where: 'room', code, player: pid, reason: 'name' } }))[0], 200);
  let [, v0] = await call(`/v1/r/${code}`, { tok: host.tok });
  assert.ok((v0.room || v0).players.some((x) => x.name === 'Rude'), '新しいゲストの報告では隠さない');
  // 24時間以上たったゲストの報告が3人分そろうと隠す（同じ人への2回目の報告は数えない）
  state.reports = state.reports.filter((r) => r.target !== target.gid);
  for (const w of reporters) state.guests[w.gid].created -= 2 * 86400000;
  for (const w of reporters) assert.equal((await call('/v1/report', { tok: w.tok, body: { where: 'room', code, player: pid, reason: 'name' } }))[0], 200);
  assert.equal((await call('/v1/report', { tok: target.tok, body: { where: 'room', code, player: pid } }))[0], 404); // 自分は報告できない
  const [, v] = await call(`/v1/r/${code}`, { tok: host.tok });
  assert.ok(v.room ? v.room.players.some((x) => x.name === 'Player') : v.players.some((x) => x.name === 'Player'));
  const [, reps] = await call('/v1/admin/reports', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.ok(reps.list.some((x) => x.target === target.gid && x.hidden));
  // 管理者が止める → 部屋に入れない・記録が残る
  assert.equal((await admin('/v1/admin/guest/block', { guest: target.gid, note: 'test' }))[0], 200);
  assert.equal((await call('/v1/rooms', { tok: target.tok, body: { name: 'X' }, headers: { 'x-dict-version': S.DICT_VERSION } }))[1].error, 'blocked');
  const [, log] = await call('/v1/admin/audit', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.ok(log.list.some((x) => x.action === 'name_hidden' && x.guest === target.gid));
  assert.ok(log.list.some((x) => x.action === 'guest_blocked' && x.guest === target.gid));
  // ホストは参加者を退出させられる（前からある）
  assert.equal((await call(`/v1/r/${code}/kick`, { tok: host.tok, body: { player: pid } }))[0], 200);
});

test('虚偽の報告への備え：1人1日20件まで・報告を悪用したゲストは数えない・管理者が名前を戻すと前の報告は数えない', async () => {
  const host = await newGuest(); const target = await newGuest();
  const H = { 'x-dict-version': S.DICT_VERSION };
  const [, r] = await call('/v1/rooms', { tok: host.tok, body: { name: 'Host' }, headers: H }); const code = r.room.code;
  const [, j] = await call(`/v1/r/${code}/join`, { tok: target.tok, body: { name: 'Fine' }, headers: H });
  const pid = j.room.players.find((x) => x.name === 'Fine').id;
  const rs = [host]; for (let i = 0; i < 3; i++) { const w = await newGuest(); await call(`/v1/r/${code}/join`, { tok: w.tok, body: { name: 'R' + i }, headers: H }); rs.push(w); }
  for (const w of rs) state.guests[w.gid].created -= 2 * 86400000;
  // 1人が悪用：管理者が「報告を数えない」にする → その人を含めても2人分なので隠れない
  assert.equal((await admin('/v1/admin/reporter/ignore', { guest: rs[0].gid }))[0], 200);
  for (const w of rs.slice(0, 3)) await call('/v1/report', { tok: w.tok, body: { where: 'room', code, player: pid, reason: 'name' } });
  assert.ok(!state.guests[target.gid].nameHidden);
  await call('/v1/report', { tok: rs[3].tok, body: { where: 'room', code, player: pid, reason: 'name' } });
  assert.equal(state.guests[target.gid].nameHidden, 'auto');
  // 管理者が確かめて戻す → それより前の報告では、もう一度隠れない
  assert.equal((await admin('/v1/admin/name/hide', { guest: target.gid, hide: false }))[0], 200);
  for (const w of rs) await call('/v1/report', { tok: w.tok, body: { where: 'room', code, player: pid, reason: 'name' } });
  assert.ok(!state.guests[target.gid].nameHidden);
  // 1日20件まで（超えた分は数えない）：今日もう20件送ったゲストの報告は残らない
  const fresh = await newGuest(); state.guests[fresh.gid].created -= 2 * 86400000;
  await call(`/v1/r/${code}/join`, { tok: fresh.tok, body: { name: 'Fresh' }, headers: H });
  for (let i = 0; i < 20; i++) state.reports.push({ at: Date.now(), by: fresh.gid, target: 'g' + String(i).padStart(16, '0'), where: 'room', name: 'x', reason: 'name' });
  assert.equal((await call('/v1/report', { tok: fresh.tok, body: { where: 'room', code, player: pid, reason: 'name' } }))[0], 200);
  assert.ok(!state.reports.some((x) => x.by === fresh.gid && x.target === target.gid));
  const [, log] = await call('/v1/admin/audit', { headers: { 'x-admin-key': 'test-admin-key-0123456789' } });
  assert.ok(log.list.some((x) => x.action === 'reporter_ignored'));
});

test('ブロック（Guideline 1.2）：ブロックした人は自分には Player と見え、ランキングで見えず、自分がホストの部屋に入れない。解除できる', async () => {
  const H = { 'x-dict-version': S.DICT_VERSION };
  const a = await newGuest(); const b = await newGuest();
  const [, r] = await call('/v1/rooms', { tok: a.tok, body: { name: 'Alice' }, headers: H }); const code = r.room.code;
  const [, j] = await call(`/v1/r/${code}/join`, { tok: b.tok, body: { name: 'Bob' }, headers: H });
  const bid = j.room.players.find((x) => x.name === 'Bob').id;
  // 部屋の外からはブロックできない
  const c = await newGuest(); assert.equal((await call('/v1/block', { tok: c.tok, body: { where: 'room', code, player: bid } }))[0], 404);
  assert.equal((await call('/v1/block', { tok: a.tok, body: { where: 'room', code, player: bid } }))[0], 200);
  // ホストがブロック → 部屋から外れ、もう入れない（部屋がないときと同じ答え）
  const [, va] = await call(`/v1/r/${code}`, { tok: a.tok }); assert.ok(!(va.room || va).players.some((x) => x.id === bid));
  const [jc, jb] = await call(`/v1/r/${code}/join`, { tok: b.tok, body: { name: 'Bob' }, headers: H }); assert.equal(jc, 404); assert.equal(jb.error, 'noRoom');
  // 一覧と解除（相手のゲストIDは見せない）
  const [, list] = await call('/v1/blocks', { tok: a.tok });
  assert.equal(list.list.length, 1); assert.equal(list.list[0].name, 'Bob'); assert.ok(!JSON.stringify(list).includes(b.gid));
  assert.equal((await call('/v1/unblock', { tok: a.tok, body: { key: list.list[0].key } }))[0], 200);
  assert.equal((await call('/v1/blocks', { tok: a.tok }))[1].list.length, 0);
  assert.equal((await call(`/v1/r/${code}/join`, { tok: b.tok, body: { name: 'Bob' }, headers: H }))[0], 200);
  // ほかの参加者がブロック → その人には Player と見える（ほかの人には Bob のまま）
  const d = await newGuest(); await call(`/v1/r/${code}/join`, { tok: d.tok, body: { name: 'Dan' }, headers: H });
  const bid2 = (await call(`/v1/r/${code}`, { tok: d.tok }))[1]; const bp = ((bid2.room || bid2).players.find((x) => x.name === 'Bob')).id;
  await call('/v1/block', { tok: d.tok, body: { where: 'room', code, player: bp } });
  const [, vd] = await call(`/v1/r/${code}`, { tok: d.tok }); assert.ok((vd.room || vd).players.some((x) => x.id === bp && x.name === 'Player'));
  const [, va2] = await call(`/v1/r/${code}`, { tok: a.tok }); assert.ok((va2.room || va2).players.some((x) => x.id === bp && x.name === 'Bob'));
});

test('更新用トークンの猶予の安全性：やり直しは3回まで。さらに前の更新用トークンが使われたら全部失効', async () => {
  const [, g] = await call('/v1/guest', { body: {} });
  const [, r1] = await call('/v1/guest/refresh', { body: { refresh: g.refresh } });
  for (let i = 0; i < 3; i++) assert.equal((await call('/v1/guest/refresh', { body: { refresh: g.refresh } }))[1].token, r1.token);
  const [xc, xb] = await call('/v1/guest/refresh', { body: { refresh: g.refresh } }); // 4回目：盗まれた可能性
  assert.equal(xc, 401); assert.equal(xb.error, 'revoked');
  assert.equal((await call('/v1/wallet', { tok: r1.token }))[1].error, 'revoked');
  // 2つ前の更新用トークン（猶予の外）
  const [, h] = await call('/v1/guest', { body: {} });
  const [, s1] = await call('/v1/guest/refresh', { body: { refresh: h.refresh } });
  const [, s2] = await call('/v1/guest/refresh', { body: { refresh: s1.refresh } });
  assert.equal((await call('/v1/guest/refresh', { body: { refresh: h.refresh } }))[1].error, 'revoked');
  assert.equal((await call('/v1/wallet', { tok: s2.token }))[1].error, 'revoked');
});

test('広告の内容の上限は G（年齢区分が決まるまで）。サーバーで変えられる', async () => {
  const [, c] = await call('/v1/ads/config'); assert.equal(c.maxAdRating, 'G');
  const [, c2] = await admin('/v1/admin/ads/config', { maxAdRating: 'PG' }); assert.equal(c2.maxAdRating, 'PG');
  const [, c3] = await admin('/v1/admin/ads/config', { maxAdRating: 'XXX' }); assert.equal(c3.maxAdRating, 'G');
  // 未成年の個人情報保護の区分は内容の上限とは別。初期値は「子ども向けではない」「同意年齢未満は未決定（送らない）」
  assert.deepEqual(c.minors, { childDirected: 'no', underAge: 'unset' });
  const [, c4] = await admin('/v1/admin/ads/config', { minors: { childDirected: 'no', underAge: 'yes' } }); assert.equal(c4.minors.underAge, 'yes'); assert.equal(c4.maxAdRating, 'G');
  const [, c5] = await admin('/v1/admin/ads/config', { minors: { childDirected: 'maybe' } }); assert.deepEqual(c5.minors, { childDirected: 'no', underAge: 'unset' });
});

test('復旧後の整合性：バックアップのあとに確定した広告報酬と購入', async () => {
  const g = await newGuest();
  const [, before] = await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'coins' } }); // バックアップの前に登録した広告
  const backup = JSON.parse(JSON.stringify({ guests: state.guests, adTx: state.adTx, iapTx: state.iapTx }));
  const s1 = ssvQuery({ gid: g.gid, nonce: before.nonce });
  assert.equal((await ssv(s1.q))[0], 200);
  const [, after] = await call('/v1/ads/intent', { tok: g.tok, body: { kind: 'coins' } }); // バックアップのあとに登録した広告
  const s2 = ssvQuery({ gid: g.gid, nonce: after.nonce }); await ssv(s2.q);
  const j = jws(tx('wordladder.tile.round')); await verify(g, [j]);
  // バックアップの時点に戻す
  state.guests[g.gid] = backup.guests[g.gid]; state.adTx = backup.adTx; state.iapTx = backup.iapTx;
  assert.equal((await wallet(g)).coins, 300); assert.equal((await wallet(g)).items.includes('tile:round'), false);
  // 購入は Apple の記録から復元できる
  assert.ok((await verify(g, [j])).items.includes('tile:round'));
  // バックアップの前に登録した広告は、AdMob の再送で1回だけ戻る。あとに登録した広告は登録が消えているので渡さない（根拠のない付与をしない）
  assert.equal((await ssv(s1.q))[0], 200); assert.equal((await ssv(s1.q))[1].dup, true);
  assert.equal((await ssv(s2.q))[0], 400);
  assert.equal((await wallet(g)).coins, 400);
});
