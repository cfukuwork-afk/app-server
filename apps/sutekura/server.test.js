// すてくら 共有サーバーの自動テスト（node --test apps/sutekura/server.test.js）
// 認証・作る/入る/抜ける・二重送信・版の競合・SSE・長めの待ち受け・制限・保存と復元・180日の片付け・APNs（無効のとき・有効のとき）
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const http2 = require('node:http2');
const crypto = require('node:crypto');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sutekura-'));
process.env.SUTEKURA_RATE = '1000000';
process.env.SUTEKURA_RATE_GUEST = '1000000';
process.env.SUTEKURA_GUEST_NEW = '1000000';
process.env.SUTEKURA_CODE_FAILS = '1000000';
process.env.SUTEKURA_NEW_LISTS_DAY = '1000000';
process.env.SUTEKURA_NEW_LISTS_IP = '1000000';
process.env.SUTEKURA_NEW_LISTS_HOUR = '1000000';
process.env.SUTEKURA_WAIT_MS = '400'; // 本番は25秒
process.env.SUTEKURA_PING_MS = '150'; // 本番は20秒
process.env.SUTEKURA_PUSH_DELAY_MS = '250'; // 本番は3秒
for (const k of ['APNS_KEY_PATH', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC']) delete process.env[k];
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const S = require('./server.js');
const makeApns = require('./apns.js');
const { server, lists } = S;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => crypto.randomBytes(8).toString('hex');
let B;
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); B = `http://127.0.0.1:${server.address().port}`; });
after(() => { server.closeAllConnections(); server.close(); });

async function call(p, { tok, body, method, ip, raw } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (tok) headers.authorization = 'Bearer ' + tok;
  if (ip) headers['x-forwarded-for'] = ip;
  const m = method || (body ? 'POST' : 'GET');
  const bb = m === 'POST' ? (raw ? body : { rid: rid(), ...(body || {}) }) : undefined;
  const r = await fetch(B + p, { method: m, headers, body: bb ? JSON.stringify(bb) : undefined });
  const t = await r.text();
  try { return [r.status, JSON.parse(t)]; } catch { return [r.status, t]; }
}
const newGuest = async () => (await call('/v1/guest', { body: {} }))[1];
const guest = async () => (await newGuest()).token;
/** 共有リストを作り、n-1 人を招待コードで入れる */
async function family(n, extra = {}) {
  const T = [];
  for (let i = 0; i < n; i++) T.push(await guest());
  const [s, a] = await call('/v1/lists', { tok: T[0], body: { label: '母', ...extra } });
  assert.equal(s, 200, JSON.stringify(a));
  for (let i = 1; i < n; i++) { const [sj] = await call('/v1/join', { tok: T[i], body: { code: a.list.code } }); assert.equal(sj, 200); }
  return { id: a.list.id, code: a.list.code, T, L: () => lists.get(a.list.id) };
}
const get = async (f, i = 0) => (await call(`/v1/lists/${f.id}`, { tok: f.T[i] }))[1].list;
const ops = (f, i, base, list, extra = {}) => call(`/v1/lists/${f.id}/ops`, { tok: f.T[i], body: { base, ops: list, ...extra } });

/** SSE を開いて、届いたイベントをためる */
function sse(f, i, { lastId, since } = {}) {
  const ev = []; const waiters = [];
  const headers = { authorization: 'Bearer ' + f.T[i], accept: 'text/event-stream' };
  if (lastId != null) headers['last-event-id'] = String(lastId);
  const q = since != null ? `?since=${since}` : '';
  let buf = '';
  const o = { ev, status: 0, headers: null, ended: false, pings: 0 };
  const opened = new Promise((resolve) => {
    o.req = http.get(B + `/v1/lists/${f.id}/events${q}`, { headers }, (res) => {
      o.status = res.statusCode; o.headers = res.headers; res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let k;
        while ((k = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, k); buf = buf.slice(k + 2);
          if (block.startsWith(':')) { o.pings++; continue; }
          const e = {};
          for (const line of block.split('\n')) { const j = line.indexOf(':'); const key = line.slice(0, j); const val = line.slice(j + 1).trimStart(); if (key === 'data') e.data = JSON.parse(val); else e[key] = val; }
          if (e.event) { ev.push(e); for (const w of [...waiters]) w(); }
        }
      });
      res.on('end', () => { o.ended = true; for (const w of [...waiters]) w(); });
      resolve();
    });
    o.req.on('error', () => { o.ended = true; resolve(); });
  });
  o.opened = opened;
  o.until = (pred, ms = 2000) => new Promise((resolve, reject) => {
    const check = () => { const hit = ev.find(pred); if (hit) { waiters.splice(waiters.indexOf(check), 1); clearTimeout(t); resolve(hit); } };
    const t = setTimeout(() => { waiters.splice(waiters.indexOf(check), 1); reject(new Error('timeout: ' + JSON.stringify(ev.map((x) => x.event + ':' + x.id)))); }, ms);
    waiters.push(check); check();
  });
  o.close = () => o.req.destroy();
  return o;
}

// ════════ ページ・健康確認 ════════
test('/health と公開ページ（プライバシー・サポート・招待）', async () => {
  const [s, h] = await call('/health');
  assert.equal(s, 200); assert.equal(h.ok, true); assert.equal(h.app, 'sutekura'); assert.equal(h.apns, false);
  for (const p of ['/privacy', '/support', '/']) {
    const r = await fetch(B + p); const t = await r.text();
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(t, /<html lang="ja">/); assert.match(t, /<meta name="viewport"/);
    assert.doesNotMatch(t, /<script|<link|src=|https?:\/\/(?!tripfold)/); // 外部の読み込みなし
  }
  const pv = await (await fetch(B + '/privacy')).text();
  for (const w of ['HALFSTEP', 'info@anzenshorui.com', 'lang="en"', '180日', '180 days', '端末', 'APNs', '広告', 'Google AdMob', 'App Tracking Transparency', 'UMP', 'policies.google.com/privacy']) assert.ok(pv.includes(w), w);
  assert.ok(!pv.includes('広告・行動の追跡（トラッキング）・利用状況の分析ツールを使っていません'), 'old no-ads text');
  const sp = await (await fetch(B + '/support')).text();
  assert.ok(sp.includes('info@anzenshorui.com') && sp.includes('lang="en"') && sp.includes('招待コード'));
  const f = await family(1);
  const inv = await fetch(B + `/j/${f.code}`); const it = await inv.text();
  assert.equal(inv.status, 200); assert.ok(it.includes(`sutekura://join/${f.code}`));
  assert.ok(!it.includes(f.id)); // リストの中身・ID は見せない
  assert.equal((await fetch(B + '/j/ZZZZZZ')).status, 404);
});

// ════════ 認証 ════════
test('トークンがない・署名が違う・他人の ID は 401', async () => {
  const g = await newGuest();
  assert.match(g.token, /^g[0-9a-f]{16}\.1\.\d+\.[A-Za-z0-9_-]{32}$/); assert.match(g.refresh, /^r\.g[0-9a-f]{16}\./);
  assert.equal((await call('/v1/lists'))[0], 401);
  assert.equal((await call('/v1/lists', { tok: g.token.slice(0, -2) + 'xx' }))[0], 401);
  const other = await newGuest();
  const forged = other.guest + g.token.slice(g.guest.length); // 他人の ID に自分の署名
  assert.equal((await call('/v1/lists', { tok: forged }))[0], 401);
  assert.equal((await call('/v1/lists', { tok: g.token }))[0], 200);
});

test('更新用トークン：入れ替え・同じ送信のやり直し・盗まれたトークンの再利用で全部失効', async () => {
  const g = await newGuest();
  const r1 = rid();
  const [s1, p1] = await call('/v1/guest/refresh', { raw: true, body: { refresh: g.refresh, rid: r1 } });
  assert.equal(s1, 200); assert.notEqual(p1.refresh, g.refresh);
  const [s2, p2] = await call('/v1/guest/refresh', { raw: true, body: { refresh: g.refresh, rid: r1 } }); // 同じ rid
  assert.equal(s2, 200); assert.equal(p2.refresh, p1.refresh);
  const [s3, p3] = await call('/v1/guest/refresh', { raw: true, body: { refresh: g.refresh, rid: rid() } }); // 答えが届かなかったやり直し（10分以内）
  assert.equal(s3, 200); assert.equal(p3.refresh, p1.refresh);
  const [s4, p4] = await call('/v1/guest/refresh', { raw: true, body: { refresh: p1.refresh, rid: rid() } });
  assert.equal(s4, 200);
  // 2つ前の更新用トークンが使われた → 盗まれた可能性。すべて失効
  const [s5, e5] = await call('/v1/guest/refresh', { raw: true, body: { refresh: g.refresh, rid: rid() } });
  assert.equal(s5, 401); assert.equal(e5.error, 'revoked');
  const [s6, e6] = await call('/v1/lists', { tok: p4.token });
  assert.equal(s6, 401); assert.equal(e6.error, 'revoked');
});

test('期限が切れたアクセストークンは expired', async () => {
  const g = await newGuest();
  const [id, v] = g.token.split('.');
  const exp = Math.floor(Date.now() / 1000) - 10;
  const key = Buffer.from(fs.readFileSync(path.join(process.env.DATA_DIR, 'secret.key'), 'utf8').trim(), 'hex');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${v}.${exp}`).digest('base64url').slice(0, 32);
  const [s, e] = await call('/v1/lists', { tok: `${id}.${v}.${exp}.${sig}` });
  assert.equal(s, 401); assert.equal(e.error, 'expired');
});

// ════════ 作る・入る・抜ける ════════
test('共有リストを作る：6文字の招待コードと招待URL、端末のリストをそのまま送れる', async () => {
  const t = await guest();
  const [s, a] = await call('/v1/lists', { tok: t, body: { muni: '131016', pickup: { date: '2027-01-15', receipt: 'A-123' }, label: '父', items: [{ id: 'local-1', name: 'ソファ', fee: 1200, qty: 1, note: '3人がけ' }, { name: '扇風機', fee: null }] } });
  assert.equal(s, 200);
  const L = a.list;
  assert.match(L.code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(L.inviteUrl, `https://tripfold.net/sutekura/j/${L.code}`);
  assert.equal(L.version, 1); assert.equal(L.muni, '131016'); assert.deepEqual(L.pickup, { date: '2027-01-15', receipt: 'A-123' });
  assert.equal(L.items.length, 2); assert.equal(L.items[0].id, 'local-1'); assert.equal(L.items[0].addedBy, L.me);
  assert.equal(L.items[1].qty, 1); assert.equal(L.items[1].note, '');
  assert.deepEqual(L.members.map((m) => m.label), ['父']);
  assert.ok(!JSON.stringify(a).includes(t.split('.')[0])); // ゲストIDは見せない
  // おかしな中身は作れない
  assert.equal((await call('/v1/lists', { tok: t, body: { muni: '13101' } }))[0], 400);
  assert.equal((await call('/v1/lists', { tok: t, body: { items: [{ name: '' }] } }))[0], 400);
  assert.equal((await call('/v1/lists', { tok: t, body: { items: [{ name: 'x', fee: -1 }] } }))[0], 400);
  const [sl, my] = await call('/v1/lists', { tok: t });
  assert.equal(sl, 200); assert.equal(my.lists.length, 1); assert.equal(my.lists[0].items, 2);
});

test('招待コードで入る（小文字・ハイフンも可、2回送っても1人分）、入っていない人には見えない、最大8人', async () => {
  const f = await family(1);
  const t = await guest();
  const loose = f.code.toLowerCase().slice(0, 3) + '-' + f.code.toLowerCase().slice(3);
  const [s1, a1] = await call('/v1/join', { tok: t, body: { code: loose, label: '子' } });
  assert.equal(s1, 200); assert.equal(a1.list.members.length, 2); assert.equal(a1.list.version, 2);
  const [s2, a2] = await call('/v1/join', { tok: t, body: { code: f.code } });
  assert.equal(s2, 200); assert.equal(a2.list.members.length, 2); assert.equal(a2.list.me, a1.list.me);
  const stranger = await guest();
  assert.equal((await call(`/v1/lists/${f.id}`, { tok: stranger }))[0], 404);
  assert.equal((await call(`/v1/lists/${f.id}/ops`, { tok: stranger, body: { base: 0, ops: [{ op: 'del', id: 'xxxx' }] } }))[0], 404);
  assert.equal((await call('/v1/join', { tok: stranger, body: { code: 'ZZZZZZ' } }))[0], 404);
  const big = await family(8);
  assert.equal(big.L().members.length, 8);
  const [s9, e9] = await call('/v1/join', { tok: await guest(), body: { code: big.code } });
  assert.equal(s9, 409); assert.equal(e9.error, 'full');
});

test('抜ける：メンバーと通知先が消え、最後の1人が抜けるとリストもコードも消える', async () => {
  const f = await family(2);
  await call(`/v1/lists/${f.id}/device`, { tok: f.T[1], body: { token: 'ab'.repeat(32) } });
  const before = f.L().version;
  const [s] = await call(`/v1/lists/${f.id}/leave`, { tok: f.T[1], body: {} });
  assert.equal(s, 200);
  assert.equal(f.L().members.length, 1); assert.equal(f.L().version, before + 1);
  assert.ok(!JSON.stringify(f.L()).includes('ab'.repeat(32)));
  assert.equal((await call(`/v1/lists/${f.id}`, { tok: f.T[1] }))[0], 404);
  await call(`/v1/lists/${f.id}/leave`, { tok: f.T[0], body: {} });
  assert.equal(lists.has(f.id), false);
  assert.equal(S.byCode.has(f.code), false);
  assert.equal((await call('/v1/join', { tok: f.T[1], body: { code: f.code } }))[0], 404);
});

test('招待コードを作り直すと前のコードは使えない', async () => {
  const f = await family(1);
  const [s, a] = await call(`/v1/lists/${f.id}/code`, { tok: f.T[0], body: {} });
  assert.equal(s, 200); assert.notEqual(a.list.code, f.code);
  assert.equal((await call('/v1/join', { tok: await guest(), body: { code: f.code } }))[0], 404);
  assert.equal((await call('/v1/join', { tok: await guest(), body: { code: a.list.code } }))[0], 200);
});

test('ほかのメンバーを外せる。外された人はリストを読めず、招待コードを作り直せば入り直せない', async () => {
  const f = await family(3);
  const L = f.L();
  const target = L.members[2].id;
  const [s, a] = await call(`/v1/lists/${f.id}/remove`, { tok: f.T[0], body: { member: target } });
  assert.equal(s, 200); assert.equal(a.list.members.length, 2);
  assert.equal((await call(`/v1/lists/${f.id}`, { tok: f.T[2] }))[0], 404);
  assert.equal((await call(`/v1/lists/${f.id}/remove`, { tok: f.T[0], body: { member: 'mzzzzzz' } }))[0], 404);
  const [, c] = await call(`/v1/lists/${f.id}/code`, { tok: f.T[0], body: {} });
  assert.equal((await call('/v1/join', { tok: f.T[2], body: { code: f.code } }))[0], 404);
  assert.notEqual(c.list.code, f.code);
});

test('品目の note（JSON）は、変わった項目だけを当てはめる（同じ品目の別の項目を同時に変えても消えない）', async () => {
  const f = await family(2);
  const v1 = f.L().version;
  await ops(f, 0, v1, [{ op: 'add', item: { id: 'note-1', name: 'たんす', note: '' } }]);
  const base = f.L().version;
  assert.equal((await ops(f, 1, base, [{ op: 'set', id: 'note-1', fields: { note: '{"way":"sell","done":1}', noteBase: '' } }]))[0], 200);
  assert.equal((await ops(f, 0, base, [{ op: 'set', id: 'note-1', fields: { note: '{"way":"give"}', noteBase: '' } }]))[0], 200);
  assert.deepEqual(JSON.parse(f.L().items['note-1'].note), { way: 'give', done: 1 });
  // 項目を外す変更も当てはまる
  assert.equal((await ops(f, 1, f.L().version, [{ op: 'set', id: 'note-1', fields: { note: '{"way":"give"}', noteBase: '{"way":"give","done":1}' } }]))[0], 200);
  assert.deepEqual(JSON.parse(f.L().items['note-1'].note), { way: 'give' });
  // JSON でない note は後勝ち
  assert.equal(S.mergeNote('abc', '', '{"a":1}'), '{"a":1}');
});

test('ゲストのデータを消すと、入っているリストから抜けてトークンも使えなくなる', async () => {
  const f = await family(2);
  const [s] = await call('/v1/guest/delete', { tok: f.T[1], body: {} });
  assert.equal(s, 200);
  assert.equal(f.L().members.length, 1);
  assert.equal((await call('/v1/lists', { tok: f.T[1] }))[0], 401);
});

// ════════ 二重送信・版 ════════
test('同じリクエストIDの連続送信は1回だけ処理し、同じ答えを返す。リクエストIDのない書き込みは受け付けない', async () => {
  const f = await family(1);
  const body = { rid: rid(), base: 1, ops: [{ op: 'add', item: { name: 'テレビ台' } }] };
  const [s1, a1] = await call(`/v1/lists/${f.id}/ops`, { tok: f.T[0], body, raw: true });
  const [s2, a2] = await call(`/v1/lists/${f.id}/ops`, { tok: f.T[0], body, raw: true });
  assert.equal(s1, 200); assert.equal(s2, 200); assert.equal(a2.replay, true);
  assert.equal(a2.list.version, a1.list.version);
  assert.equal(f.L().version, 2); assert.equal((await get(f)).items.length, 1);
  // 同時に送っても1回
  const body2 = { rid: rid(), base: 2, ops: [{ op: 'add', item: { name: '本棚' } }] };
  await Promise.all([1, 2, 3].map(() => call(`/v1/lists/${f.id}/ops`, { tok: f.T[0], body: body2, raw: true })));
  assert.equal((await get(f)).items.length, 2);
  const [s3, e3] = await call(`/v1/lists/${f.id}/ops`, { tok: f.T[0], body: { base: 2, ops: [{ op: 'del', id: 'abcd' }] }, raw: true });
  assert.equal(s3, 400); assert.equal(e3.error, 'rid');
  // 同じ品目IDでの追加の再送（サーバーが再起動して rid を忘れても）は1つのまま
  await ops(f, 0, 3, [{ op: 'add', item: { id: 'dup-1', name: 'いす' } }]);
  await ops(f, 0, 4, [{ op: 'add', item: { id: 'dup-1', name: 'いす' } }]);
  assert.equal((await get(f)).items.filter((x) => x.id === 'dup-1').length, 1);
});

test('市区町村・収集日：見ていた版より後にほかの人が変えていたら競合（force で上書き）。自分の変更の続きは通る', async () => {
  const f = await family(2);
  const v0 = (await get(f)).version;
  const [s1, a1] = await ops(f, 0, v0, [{ op: 'muni', value: '271004' }]);
  assert.equal(s1, 200); assert.equal(a1.list.muni, '271004');
  const [s2, e2] = await ops(f, 1, v0, [{ op: 'muni', value: '011002' }]); // 古い版を見ていた
  assert.equal(s2, 409); assert.equal(e2.error, 'conflict'); assert.equal(e2.field, 'muni'); assert.equal(e2.list.muni, '271004');
  assert.equal(f.L().muni, '271004'); // 何も変わらない
  const [s3] = await ops(f, 0, v0, [{ op: 'muni', value: '271005' }]); // 自分の変更の続き
  assert.equal(s3, 200);
  const [s4, a4] = await ops(f, 1, v0, [{ op: 'muni', value: '011002' }], { force: true });
  assert.equal(s4, 200); assert.equal(a4.list.muni, '011002');
  const v1 = a4.list.version;
  const [s5] = await ops(f, 0, v1, [{ op: 'pickup', value: { date: '2027-02-01' } }]);
  assert.equal(s5, 200);
  // 1つでも競合があれば、同じ送信の品目も入らない
  const [s6] = await ops(f, 1, v1, [{ op: 'add', item: { name: '机' } }, { op: 'pickup', value: { receipt: 'Z-9' } }]);
  assert.equal(s6, 409);
  assert.equal((await get(f)).items.length, 0);
  const [s7, a7] = await ops(f, 1, f.L().version, [{ op: 'pickup', value: { receipt: 'Z-9' } }]);
  assert.equal(s7, 200); assert.deepEqual(a7.list.pickup, { date: '2027-02-01', receipt: 'Z-9' });
  // 版の値がおかしい
  assert.equal((await ops(f, 0, f.L().version + 1, [{ op: 'muni', value: '' }]))[0], 400);
  assert.equal((await ops(f, 0, undefined, [{ op: 'muni', value: '' }]))[0], 400);
});

test('品目は後から届いた方が勝つ（サーバーの時刻）。上書きしたことを知らせる。消した品目は戻らない', async () => {
  const f = await family(2);
  const [, a] = await ops(f, 0, 2, [{ op: 'add', item: { id: 'sofa-1', name: 'ソファ', fee: 1000 } }]);
  const base = a.list.version;
  const t0 = a.list.items[0].updatedAt;
  const [s1, a1] = await ops(f, 0, base, [{ op: 'set', id: 'sofa-1', fields: { fee: 1200 } }]);
  const [s2, a2] = await ops(f, 1, base, [{ op: 'set', id: 'sofa-1', fields: { fee: 1500, qty: 2 } }]);
  assert.equal(s1, 200); assert.equal(s2, 200);
  assert.deepEqual(a1.overwrote, []); assert.deepEqual(a2.overwrote, ['sofa-1']);
  const it = (await get(f)).items[0];
  assert.equal(it.fee, 1500); assert.equal(it.qty, 2); assert.equal(it.updatedBy, a2.list.me); assert.equal(it.addedBy, a.list.me);
  assert.ok(it.updatedAt > a1.list.items[0].updatedAt && a1.list.items[0].updatedAt > t0); // 時刻は必ず進む
  const [, a3] = await ops(f, 0, f.L().version, [{ op: 'del', id: 'sofa-1' }]);
  assert.equal(a3.list.items.length, 0);
  const [s4, a4] = await ops(f, 1, base, [{ op: 'set', id: 'sofa-1', fields: { note: '古い画面から' } }, { op: 'add', item: { id: 'sofa-1', name: 'ソファ' } }]);
  assert.equal(s4, 200); assert.deepEqual(a4.skipped, [{ id: 'sofa-1', why: 'gone' }, { id: 'sofa-1', why: 'gone' }]);
  assert.equal(a4.list.version, a3.list.version); // 何も変わらなければ版も同じ
  assert.equal((await ops(f, 0, 1, [{ op: 'set', id: 'nope-1', fields: { qty: 2 } }]))[1].skipped[0].why, 'notFound');
  assert.equal((await ops(f, 0, 1, [{ op: 'set', id: 'nope-1', fields: { qty: 100 } }]))[0], 400);
  assert.equal((await ops(f, 0, 1, [{ op: 'nope' }]))[0], 400);
});

// ════════ リアルタイム ════════
test('SSE：ほかの人の変更がすぐ届く。Last-Event-ID で続きから、古すぎれば全体、抜けたら gone', async () => {
  const f = await family(2);
  const b = sse(f, 1); await b.opened;
  assert.equal(b.status, 200); assert.match(b.headers['content-type'], /text\/event-stream/); assert.match(b.headers['cache-control'], /no-transform/);
  const snap = await b.until((e) => e.event === 'snapshot');
  assert.equal(Number(snap.id), f.L().version); assert.equal(snap.data.me, f.L().members[1].id);
  const [, a] = await ops(f, 0, snap.data.version, [{ op: 'add', item: { id: 'tv-01', name: 'テレビ', fee: 2400 } }]);
  const ch = await b.until((e) => e.event === 'change');
  assert.equal(Number(ch.id), a.list.version); assert.equal(ch.data.items[0].name, 'テレビ'); assert.equal(ch.data.by, a.list.me);
  b.close();
  // 切れている間の変更を、つなぎ直したときに続きから受け取る
  const lastSeen = a.list.version;
  await ops(f, 0, lastSeen, [{ op: 'set', id: 'tv-01', fields: { qty: 2 } }]);
  await ops(f, 0, lastSeen + 1, [{ op: 'muni', value: '141003' }]);
  const c = sse(f, 1, { lastId: lastSeen }); await c.opened;
  const got = await c.until((e) => Number(e.id) === lastSeen + 2);
  assert.equal(got.data.muni, '141003');
  assert.deepEqual(c.ev.map((e) => e.event), ['change', 'change']); // 全体は送らない
  c.close();
  // ?since= でも同じ。今の版なら ready だけ
  const d = sse(f, 1, { since: f.L().version }); await d.opened;
  await d.until((e) => e.event === 'ready'); d.close();
  // 記録より古い版 → 全体
  for (let i = 0; i < 105; i++) await ops(f, 0, f.L().version, [{ op: 'set', id: 'tv-01', fields: { qty: (i % 9) + 1 } }]);
  const e2 = sse(f, 1, { lastId: lastSeen }); await e2.opened;
  const s2 = await e2.until((e) => e.event === 'snapshot');
  assert.equal(s2.data.version, f.L().version);
  // 生存確認のコメント行が届く
  await sleep(400); assert.ok(e2.pings >= 1);
  // 抜けたら gone で閉じる
  await call(`/v1/lists/${f.id}/leave`, { tok: f.T[1], body: {} });
  const g = await e2.until((e) => e.event === 'gone');
  assert.equal(g.data.reason, 'left');
  await sleep(50); assert.equal(e2.ended, true);
});

test('SSE：1人が開きすぎたら古いものを閉じる。入っていないリストは開けない', async () => {
  const f = await family(1);
  const cs = [];
  for (let i = 0; i < 5; i++) { const c = sse(f, 0); await c.opened; await c.until((e) => e.event === 'snapshot'); cs.push(c); }
  await sleep(50);
  assert.equal(cs[0].ended, true); assert.equal(cs[4].ended, false);
  for (const c of cs) c.close();
  const other = { id: f.id, T: [await guest()] };
  const x = sse(other, 0); await x.opened;
  assert.equal(x.status, 404); x.close();
});

test('長めの待ち受け：変化があればすぐ返し、なければ時間切れで今の形を返す', async () => {
  const f = await family(2);
  const v = f.L().version;
  const [s0, a0] = await call(`/v1/lists/${f.id}/poll?since=${v - 1}`, { tok: f.T[1] });
  assert.equal(s0, 200); assert.equal(a0.changed, true);
  const t0 = Date.now();
  const waiting = call(`/v1/lists/${f.id}/poll?since=${v}`, { tok: f.T[1] });
  await sleep(80);
  await ops(f, 0, v, [{ op: 'add', item: { name: 'レンジ台' } }]);
  const [s1, a1] = await waiting;
  assert.equal(s1, 200); assert.equal(a1.changed, true); assert.equal(a1.list.items[0].name, 'レンジ台');
  assert.ok(Date.now() - t0 < 380);
  const [s2, a2] = await call(`/v1/lists/${f.id}/poll?since=${f.L().version}`, { tok: f.T[1] });
  assert.equal(s2, 200); assert.equal(a2.changed, false);
});

// ════════ 制限 ════════
test('品目は200まで、1回の操作は50まで、中身が大きすぎる送信は断る', async () => {
  const f = await family(1);
  const many = (n, from) => Array.from({ length: n }, (_, i) => ({ op: 'add', item: { name: '品目' + (from + i) } }));
  for (let k = 0; k < 4; k++) assert.equal((await ops(f, 0, f.L().version, many(50, k * 50)))[0], 200);
  const [s, e] = await ops(f, 0, f.L().version, many(1, 999));
  assert.equal(s, 409); assert.equal(e.error, 'tooManyItems');
  assert.equal((await ops(f, 0, f.L().version, many(51, 0)))[0], 400);
  const [sb] = await call(`/v1/lists/${f.id}/ops`, { tok: f.T[0], body: { base: 1, ops: [], pad: 'x'.repeat(70000) } });
  assert.equal(sb, 413);
});

test('変化の記録は大きさでも切る（大きな変更を続けてもメモリが増え続けない）。古すぎる端末には全体を送る', async () => {
  const f = await family(1);
  const big = (k) => Array.from({ length: 50 }, (_, i) => ({ op: 'add', item: { id: `big-${i}`, name: 'あ'.repeat(60), note: `${k}`.padEnd(200, 'x') } }));
  for (let k = 0; k < 30; k++) assert.equal((await ops(f, 0, f.L().version, big(k)))[0], 200);
  const L = f.L();
  const bytes = L.log.reduce((n, ev) => n + JSON.stringify(ev).length, 0);
  assert.ok(bytes <= 64000 + 1000, `log ${bytes} bytes`);
  assert.ok(L.log.length >= 1 && L.log.length < 30);
});

test('IP ごと・ゲストごとの制限、コードの総当たり（本番に近い値で別のサーバーを起動して確かめる）', async () => {
  const { spawnSync } = require('node:child_process');
  const code = `
    process.env.DATA_DIR=require('fs').mkdtempSync(require('os').tmpdir()+'/sk-');
    process.env.SUTEKURA_RATE='20'; process.env.SUTEKURA_RATE_GUEST='10'; process.env.SUTEKURA_CODE_FAILS='3'; process.env.SUTEKURA_GUEST_NEW='3';
    const S=require(${JSON.stringify(path.join(__dirname, 'server.js'))});
    S.server.listen(0,'127.0.0.1',async()=>{
      const B='http://127.0.0.1:'+S.server.address().port; const out={};
      const mk=(ip)=>fetch(B+'/v1/guest',{method:'POST',headers:{'x-forwarded-for':ip}});
      let s=[]; for(let i=0;i<4;i++) s.push((await mk('9.9.9.9')).status); out.guestNew=s;
      const g=await (await mk('1.1.1.1')).json();
      s=[]; for(let i=0;i<12;i++) s.push(await fetch(B+'/v1/lists',{headers:{authorization:'Bearer '+g.token,'x-forwarded-for':'2.2.2.'+i}}).then(r=>r.status)); out.guest=s;
      const g2=await (await mk('1.1.1.2')).json();
      s=[]; for(let i=0;i<5;i++) s.push(await fetch(B+'/v1/join',{method:'POST',headers:{authorization:'Bearer '+g2.token,'x-forwarded-for':'3.3.3.3','content-type':'application/json'},body:JSON.stringify({rid:'r0000000'+i,code:'ZZZZZ'+(i+2)})}).then(r=>r.status)); out.codes=s;
      out.page=await fetch(B+'/j/ABCDEF',{headers:{'x-forwarded-for':'3.3.3.3'}}).then(r=>r.status);
      const g3=await (await mk('1.1.1.3')).json();
      const mine=await fetch(B+'/v1/lists',{method:'POST',headers:{authorization:'Bearer '+g3.token,'x-forwarded-for':'3.3.3.3','content-type':'application/json'},body:JSON.stringify({rid:'r1111111'})}).then(r=>r.json());
      out.member=await fetch(B+'/v1/lists/'+mine.list.id,{headers:{authorization:'Bearer '+g3.token,'x-forwarded-for':'3.3.3.3'}}).then(r=>r.status);
      s=[]; for(let i=0;i<4;i++) s.push(await fetch(B+'/v1/join',{method:'POST',headers:{authorization:'Bearer '+g2.token,'x-forwarded-for':'5.5.5.'+i,'content-type':'application/json'},body:JSON.stringify({rid:'r2000000'+i,code:'YYYYY'+(i+2)})}).then(r=>r.status)); out.guestCodes=s;
      s=[]; for(let i=0;i<22;i++) s.push(await fetch(B+'/v1/nothing',{headers:{'x-forwarded-for':'4.4.4.4'}}).then(r=>r.status)); out.ip=s;
      console.log(JSON.stringify(out)); process.exit(0);
    });`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual(out.guestNew, [200, 200, 200, 429]);
  assert.deepEqual(out.guest.slice(0, 10), Array(10).fill(200)); assert.ok(out.guest.slice(10).every((x) => x === 429), JSON.stringify(out.guest));
  assert.deepEqual(out.codes, [404, 404, 404, 429, 429]);
  assert.equal(out.page, 429);
  assert.equal(out.member, 200); // 同じ IP でも、入っているリストは読める
  assert.deepEqual(out.guestCodes, [429, 429, 429, 429]); // IP を変えても、同じゲストは止まる
  assert.ok(out.ip.slice(0, 20).every((x) => x !== 429) && out.ip.slice(20).every((x) => x === 429), JSON.stringify(out.ip));
});

// ════════ 保存と復元 ════════
test('止めるとき（SIGTERM）に保存し、次の起動で戻る。トークンもそのまま使える。毎日の写しも残る', async () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restore-'));
  const srv = JSON.stringify(path.join(__dirname, 'server.js'));
  const first = `
    process.env.DATA_DIR=${JSON.stringify(dir)};
    const S=require(${srv});
    S.server.listen(0,'127.0.0.1',async()=>{
      const B='http://127.0.0.1:'+S.server.address().port;
      const post=(p,tok,b)=>fetch(B+p,{method:'POST',headers:{authorization:'Bearer '+tok,'content-type':'application/json'},body:JSON.stringify({rid:require('crypto').randomUUID(),...b})}).then(r=>r.json());
      const g=await (await fetch(B+'/v1/guest',{method:'POST'})).json();
      const a=await post('/v1/lists',g.token,{muni:'131016'});
      const b=await post('/v1/lists/'+a.list.id+'/ops',g.token,{base:1,ops:[{op:'add',item:{id:'keep-1',name:'冷蔵庫',fee:null,qty:1}}]});
      console.log(JSON.stringify({tok:g.token,id:a.list.id,code:a.list.code,v:b.list.version}));
      process.emit('SIGTERM'); // 1秒ごとの保存を待たずに止める
    });`;
  const r1 = spawnSync(process.execPath, ['-e', first], { encoding: 'utf8', timeout: 30000 });
  const a = JSON.parse(r1.stdout.trim().split('\n').at(-1));
  assert.ok(fs.existsSync(path.join(dir, 'state.json')));
  assert.ok(fs.readdirSync(path.join(dir, 'backup')).some((x) => /^state-\d{4}-\d{2}-\d{2}\.json$/.test(x)));
  const second = `
    process.env.DATA_DIR=${JSON.stringify(dir)};
    const S=require(${srv});
    S.server.listen(0,'127.0.0.1',async()=>{
      const B='http://127.0.0.1:'+S.server.address().port;
      const r=await fetch(B+'/v1/lists/${a.id}',{headers:{authorization:'Bearer ${a.tok}'}});
      const j=await r.json();
      const join=await fetch(B+'/v1/join',{method:'POST',headers:{authorization:'Bearer '+(await (await fetch(B+'/v1/guest',{method:'POST'})).json()).token,'content-type':'application/json'},body:JSON.stringify({rid:'rid-0001',code:'${a.code}'})}).then(r=>r.status);
      console.log(JSON.stringify({status:r.status,list:j.list,join})); process.exit(0);
    });`;
  const r2 = spawnSync(process.execPath, ['-e', second], { encoding: 'utf8', timeout: 30000 });
  const b = JSON.parse(r2.stdout.trim().split('\n').at(-1));
  assert.equal(b.status, 200);
  assert.equal(b.list.version, a.v); assert.equal(b.list.muni, '131016'); assert.equal(b.list.items[0].name, '冷蔵庫');
  assert.equal(b.join, 200); // 招待コードも戻る
  const st = fs.statSync(path.join(dir, 'state.json'));
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600); // ほかの利用者には読めない
});

// ════════ APNs ════════
test('APNs：鍵の設定がなければ送らない（端末の登録はできる・通知の予定も作らない）', async () => {
  const off = makeApns({ env: {} });
  assert.equal(off.enabled, false); assert.equal(off.reason, 'notConfigured');
  assert.deepEqual(await off.sendMany([{ token: 'x' }]), { sent: 0, failed: 0, gone: [] });
  const bad = makeApns({ env: { APNS_KEY_PATH: path.join(os.tmpdir(), 'no-such-key.p8'), APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', APNS_TOPIC: 'x' }, log: () => {} });
  assert.equal(bad.enabled, false); assert.equal(bad.reason, 'badKey');
  const f = await family(2);
  const [s, a] = await call(`/v1/lists/${f.id}/device`, { tok: f.T[1], body: { token: 'cd'.repeat(32), env: 'sandbox', alert: true } });
  assert.equal(s, 200); assert.equal(a.push, false); assert.equal(a.devices, 1);
  assert.equal((await call(`/v1/lists/${f.id}/device`, { tok: f.T[1], body: { token: 'not-hex' } }))[0], 400);
  await ops(f, 0, f.L().version, [{ op: 'add', item: { name: '自転車' } }]);
  assert.equal(S.pushQ.size, 0);
  const [, h] = await call('/health'); assert.equal(h.apns, false);
});

test('APNs：DATA_DIR/apns.env からも読める', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-env-'));
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  fs.writeFileSync(path.join(dir, 'k.p8'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  fs.writeFileSync(path.join(dir, 'apns.env'), `APNS_KEY_PATH=${path.join(dir, 'k.p8')}\nAPNS_KEY_ID="ABC123DEFG"\n# コメント\nAPNS_TEAM_ID=TEAM123456\nAPNS_TOPIC=dev.halfstep.sutekura\n`);
  const a = makeApns({ env: {}, dataDir: dir });
  assert.equal(a.enabled, true); a.close();
});

/** Apple の代わりの HTTP/2 サーバー（暗号化なし）。届いたものを記録し、トークンごとに答えを変える */
async function fakeApple(answer) {
  const got = [];
  const h2 = http2.createServer();
  h2.on('stream', (st, headers) => {
    let body = '';
    st.setEncoding('utf8');
    st.on('data', (c) => { body += c; });
    st.on('end', () => {
      const token = headers[':path'].split('/').pop();
      got.push({ headers, token, body: JSON.parse(body) });
      const [code, reason] = answer(token, headers);
      st.respond({ ':status': code, 'content-type': 'application/json' });
      st.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  await new Promise((r) => h2.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${h2.address().port}`, close: () => new Promise((r) => h2.close(r)) };
}

test('APNs：ES256 の署名・ヘッダー・410 の端末は「消してよい」', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-apns-'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  fs.writeFileSync(path.join(dir, 'AuthKey_TEST.p8'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const apple = await fakeApple((t) => (t === 'dead' ? [410, 'Unregistered'] : t === 'bad' ? [400, 'BadDeviceToken'] : t === 'busy' ? [429, 'TooManyRequests'] : [200]));
  const a = makeApns({ env: { APNS_KEY_PATH: path.join(dir, 'AuthKey_TEST.p8'), APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAMID1234', APNS_TOPIC: 'dev.halfstep.sutekura', APNS_HOST: apple.url }, log: () => {} });
  assert.equal(a.enabled, true);
  const r = await a.sendMany([
    { token: 'good', type: 'background', payload: { aps: { 'content-available': 1 } }, collapseId: 'L1' },
    { token: 'dead', type: 'alert', payload: { aps: { alert: { body: 'x' } } } },
    { token: 'bad', type: 'background', payload: {} },
    { token: 'busy', type: 'background', payload: {} },
  ]);
  assert.deepEqual(r, { sent: 1, failed: 3, gone: ['dead', 'bad'] });
  const bg = apple.got.find((x) => x.token === 'good');
  assert.equal(bg.headers['apns-push-type'], 'background'); assert.equal(bg.headers['apns-priority'], '5');
  assert.equal(bg.headers['apns-topic'], 'dev.halfstep.sutekura'); assert.equal(bg.headers['apns-collapse-id'], 'L1');
  assert.equal(apple.got.find((x) => x.token === 'dead').headers['apns-priority'], '10');
  // JWT：ES256・kid・iss、公開鍵で署名が確かめられる
  const jwt = bg.headers.authorization.replace(/^bearer /, '');
  const [h, p, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEYID12345' });
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.iss, 'TEAMID1234'); assert.ok(Math.abs(claims.iat - Date.now() / 1000) < 5);
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.equal(a.jwt(), jwt); // 40分は同じものを使う
  a.close(); await apple.close();
});

test('リストが変わると、変えた人以外の端末へまとめて1回だけ通知（画面を開いている人・自分には送らない）', async () => {
  const sent = [];
  S.setApns({ enabled: true, sendMany: async (jobs) => { sent.push(...jobs); return { sent: jobs.length, failed: 0, gone: jobs.filter((j) => j.token === 'ee'.repeat(32)).map((j) => j.token) }; } });
  try {
    const f = await family(3);
    const ms = f.L().members;
    await call(`/v1/lists/${f.id}/device`, { tok: f.T[0], body: { token: 'aa'.repeat(32) } });
    await call(`/v1/lists/${f.id}/device`, { tok: f.T[1], body: { token: 'bb'.repeat(32), alert: true, lang: 'en' } });
    await call(`/v1/lists/${f.id}/device`, { tok: f.T[1], body: { token: 'ee'.repeat(32) } }); // もう使われていない端末
    await call(`/v1/lists/${f.id}/device`, { tok: f.T[2], body: { token: 'cc'.repeat(32), env: 'sandbox' } });
    const open = sse(f, 2); await open.opened; await open.until((e) => e.event === 'snapshot'); // 3人目は画面を開いている
    for (let i = 0; i < 3; i++) await ops(f, 0, f.L().version, [{ op: 'add', item: { name: 'たんす' + i } }]);
    await sleep(500);
    assert.deepEqual(sent.map((j) => j.token).sort(), ['bb'.repeat(32), 'ee'.repeat(32)]); // 3回の変更で1回だけ
    const alert = sent.find((j) => j.token === 'bb'.repeat(32));
    assert.equal(alert.type, 'alert'); assert.equal(alert.payload.aps.alert.body, 'Your family updated the disposal list');
    assert.equal(alert.payload.aps['content-available'], 1); assert.equal(alert.payload.sutekura.list, f.id); assert.equal(alert.collapseId, f.id);
    assert.ok(!JSON.stringify(alert.payload).includes('たんす')); // 通知に中身は入れない
    assert.equal(f.L().members[1].devices.length, 1); // 使われていない端末は消えた
    // 1人目には、ほかの人の変更だけ届く（サイレント通知）
    sent.length = 0; open.close(); await sleep(30);
    await ops(f, 1, f.L().version, [{ op: 'muni', value: '262013' }]);
    await sleep(500);
    assert.deepEqual(sent.map((j) => [j.token, j.type, j.env]).sort(), [['aa'.repeat(32), 'background', 'production'], ['cc'.repeat(32), 'background', 'sandbox']]);
    assert.deepEqual(sent[0].payload.aps, { 'content-available': 1 });
    // 入る・抜けるだけでは通知しない
    sent.length = 0;
    await call('/v1/join', { tok: await guest(), body: { code: f.code } });
    await sleep(400);
    assert.equal(sent.length, 0);
    void ms;
  } finally {
    S.setApns(makeApns({ env: {} }));
  }
});

// ════════ メンバーを外せるのは持ち主だけ（監査 V-S5） ════════
test('ほかのメンバーを外せるのは作った人（持ち主）だけ。自分を外す（抜ける）のはだれでもできる', async () => {
  const f = await family(4);
  const [, v0] = await call(`/v1/lists/${f.id}`, { tok: f.T[0] });
  const ids = v0.list.members.map((m) => m.id);
  assert.equal(v0.list.owner, ids[0]); // 持ち主は作った人
  assert.equal((await call(`/v1/lists/${f.id}`, { tok: f.T[2] }))[1].list.owner, ids[0]); // ほかの人にも同じ持ち主が見える
  // 招待コードで入った人は、ほかの人（作った人も、ほかの家族も）を外せない
  const [s1, e1] = await call(`/v1/lists/${f.id}/remove`, { tok: f.T[1], body: { member: ids[0] } });
  assert.equal(s1, 403); assert.equal(e1.error, 'notOwner');
  assert.equal((await call(`/v1/lists/${f.id}/remove`, { tok: f.T[1], body: { member: ids[2] } }))[0], 403);
  assert.equal(f.L().members.length, 4);
  // 自分を外すのは持ち主でなくてもできる
  const [s2] = await call(`/v1/lists/${f.id}/remove`, { tok: f.T[3], body: { member: ids[3] } });
  assert.equal(s2, 200); assert.equal(f.L().members.length, 3);
  // 持ち主はほかの人を外せる
  const [s3, a3] = await call(`/v1/lists/${f.id}/remove`, { tok: f.T[0], body: { member: ids[2] } });
  assert.equal(s3, 200); assert.equal(a3.list.members.length, 2);
  // 持ち主が抜けたら、次に早く入った人が持ち主になり、外せるようになる
  await call(`/v1/lists/${f.id}/leave`, { tok: f.T[0], body: {} });
  const [, v1] = await call(`/v1/lists/${f.id}`, { tok: f.T[1] });
  assert.equal(v1.list.owner, ids[1]);
  const g = await guest();
  await call('/v1/join', { tok: g, body: { code: f.code } });
  const newcomer = f.L().members.find((m) => m.id !== ids[1]).id;
  assert.equal((await call(`/v1/lists/${f.id}/remove`, { tok: g, body: { member: ids[1] } }))[0], 403); // あとから入った人は外せない
  assert.equal((await call(`/v1/lists/${f.id}/remove`, { tok: f.T[1], body: { member: newcomer } }))[0], 200);
});

// ════════ 大きさの取り分は作り手ごと（監査 V-S2） ════════
test('大きさの取り分は作った人（ゲスト・IP）ごと。たくさん作った人だけ断り、ほかの家族の小さいリストはそのまま使える', async () => {
  const keep = { ...S.BUDGET };
  const warns = [];
  const warn0 = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const big = (n, tag) => Array.from({ length: n }, (_, k) => ({ id: `${tag}-${k}`, name: 'あ'.repeat(60), fee: 400 }));
    // 前からある小さい家族のリスト（別の IP）
    const fam = await guest();
    const [sf, af] = await call('/v1/lists', { tok: fam, ip: '198.51.100.7', body: { items: big(2, 'fam') } });
    assert.equal(sf, 200);
    // 1人のゲストの取り分を 120 KB にする（品目200・名前60字のリストは約 50 KB）
    S.BUDGET.creator = 120e3; S.BUDGET.creatorIp = 1e9; S.BUDGET.small = 30e3;
    const heavy = await guest();
    const made = [];
    for (let k = 0; k < 5; k++) {
      const [st, a] = await call('/v1/lists', { tok: heavy, ip: '203.0.113.9', body: { items: big(200, `h${k}`) } });
      if (st !== 200) { assert.equal(st, 503); assert.equal(a.error, 'full'); break; }
      made.push(a.list);
    }
    assert.ok(made.length >= 2 && made.length < 5, `作れたリスト ${made.length}`);
    // 取り分を超えた人は、自分のリストに品目を足せない（消す・直すはできる）
    const hl = made[0];
    const [sa, ea] = await call(`/v1/lists/${hl.id}/ops`, { tok: heavy, body: { base: hl.version, ops: [{ op: 'del', id: 'h0-0' }] } });
    assert.equal(sa, 200, JSON.stringify(ea));
    const L0 = lists.get(hl.id);
    const [sb, eb] = await call(`/v1/lists/${hl.id}/ops`, { tok: heavy, body: { base: L0.version, ops: [{ op: 'add', item: { id: 'h0-new', name: 'x' } }] } });
    assert.equal(sb, 503); assert.equal(eb.error, 'full');
    // ほかの人（ほかの IP）は作れて、前からある小さいリストにも足せる
    const other = await guest();
    assert.equal((await call('/v1/lists', { tok: other, ip: '192.0.2.44', body: { items: big(3, 'oth') } }))[0], 200);
    const fv = lists.get(af.list.id).version;
    assert.equal((await call(`/v1/lists/${af.list.id}/ops`, { tok: fam, body: { base: fv, ops: [{ op: 'add', item: { id: 'fam-new', name: 'たんす' } }] } }))[0], 200);

    // 1つの IP の取り分: ゲストを作り直しても、同じ IP から作った合計で断る
    S.BUDGET.creator = 1e9; S.BUDGET.creatorIp = 120e3;
    let ipRefused = false;
    for (let k = 0; k < 5; k++) {
      const [st] = await call('/v1/lists', { tok: await guest(), ip: '203.0.113.50', body: { items: big(200, `ip${k}`) } });
      if (st === 503) { ipRefused = true; break; }
    }
    assert.ok(ipRefused, '同じ IP からゲストを作り直すと断られない');
    assert.equal((await call('/v1/lists', { tok: await guest(), ip: '203.0.113.51', body: { items: big(2, 'nnn') } }))[0], 200);

    // 全体が max を超えたら: たくさん使っている作り手だけ断り、小さい作り手は足せる。ログに出す
    S.BUDGET.creator = 1e9; S.BUDGET.creatorIp = 1e9;
    S.recount();
    const total = S.budgetUse().total;
    S.BUDGET.max = total - 1; S.BUDGET.hard = total * 10; S.BUDGET.small = 30e3;
    S.recount();
    assert.ok(warns.some((w) => /stored lists .*MB/.test(w)), `大きさのログがない: ${warns.join(' / ')}`);
    assert.ok(!warns.some((w) => /203\.0\.113|198\.51\.100/.test(w)), 'ログに IP を出している');
    const [sh, eh] = await call('/v1/lists', { tok: heavy, ip: '203.0.113.9', body: {} });
    assert.equal(sh, 503); assert.equal(eh.error, 'full');
    const fv2 = lists.get(af.list.id).version;
    assert.equal((await call(`/v1/lists/${af.list.id}/ops`, { tok: fam, body: { base: fv2, ops: [{ op: 'add', item: { id: 'fam-new2', name: 'いす' } }] } }))[0], 200);
    assert.equal((await call('/v1/lists', { tok: await guest(), ip: '192.0.2.99', body: { items: big(1, 'sml') } }))[0], 200);
    // hard を超えたら全員の追加を断る（メモリと保存を守る）
    S.recount();
    S.BUDGET.hard = S.budgetUse().total - 1;
    const fv3 = lists.get(af.list.id).version;
    assert.equal((await call(`/v1/lists/${af.list.id}/ops`, { tok: fam, body: { base: fv3, ops: [{ op: 'add', item: { id: 'fam-new3', name: '机' } }] } }))[0], 503);
  } finally {
    Object.assign(S.BUDGET, keep);
    console.warn = warn0;
    S.recount();
  }
});

// ════════ 180日の片付け（最後に：ほかのテストのリストも消える） ════════
test('最後の利用から180日たったリストと、リストのない使われていないゲストを消す', async () => {
  const f = await family(2);
  const keepGuest = await newGuest(); // リストに入っていない
  const watch = sse(f, 1); await watch.opened; await watch.until((e) => e.event === 'snapshot');
  const t0 = Date.now();
  assert.equal(S.cleanup(t0 + S.KEEP_MS - 86400000), 0); // 179日：まだ消さない
  assert.ok(lists.has(f.id));
  const n = S.cleanup(t0 + S.KEEP_MS + 86400000); // 181日
  assert.ok(n >= 1);
  assert.equal(lists.has(f.id), false); assert.equal(S.byCode.has(f.code), false);
  const g = await watch.until((e) => e.event === 'gone');
  assert.equal(g.data.reason, 'expired');
  assert.equal(S.state.guests[keepGuest.guest], undefined);
  assert.equal((await call(`/v1/lists/${f.id}`, { tok: f.T[0] }))[0], 401); // ゲストも消えた
  // 消した品目の印は30日で捨てる
  const f2 = await family(1);
  await ops(f2, 0, 1, [{ op: 'add', item: { id: 'gone-1', name: 'x' } }]);
  await ops(f2, 0, 2, [{ op: 'del', id: 'gone-1' }]);
  assert.ok(f2.L().items['gone-1'].deleted);
  S.cleanup(Date.now() + 31 * 86400000);
  assert.equal(f2.L().items['gone-1'], undefined);
});
