// すてくら（粗大ごみの処分リスト）の家族共有サーバー — 外部ライブラリなし・Node.js 22
//  - リストはふだん端末の中だけにある。共有を始めた（作った・招待コードで入った）リストだけをここに置く
//  - 共有リストを作ると6文字の招待コードと招待URL（https://tripfold.net/sutekura/j/<コード>）ができる。最大8人
//  - 中身：市区町村コード（6桁）・品目（名前・手数料・個数・メモ）・収集日と受付番号（短い文字列）・版（version）
//  - 書き込みはリクエストID（rid）で二重送信を防ぐ。市区町村と収集日は版（base）で競合を確かめ、
//    品目は「後から届いた方」を採る（時刻はサーバーが決める。端末の時計は使わない）
//  - 変化は SSE（GET /v1/lists/<id>/events。Last-Event-ID で続きから）で届く。Wi-Fi でも 4G/5G でも同じ HTTPS
//    SSE が使えないときは長めの待ち受け（GET /v1/lists/<id>/poll?since=<版>）
//  - アプリを閉じていても反映されるように APNs のサイレント通知（＋任意で表示する通知）を送る。鍵が無ければ送らない（apns.js）
//  - ゲスト認証（ladder と同じ形：期限つきのアクセストークンと、使うたびに入れ替える更新用トークン）
//  - 氏名・メール・電話番号・位置情報は受け取らない。呼び名（任意・12文字まで）だけ
//  - 最後の利用から180日たったリストは消す。全員が抜けたリストはすぐ消す
//  - data/state.json に保存（1秒ごとに変わっていれば・止めるときも）。毎日1回 backup/ に写し（14日分）
'use strict';
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const PORT = Number(process.env.PORT || 3109);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const BASE = (process.env.SUTEKURA_BASE || 'https://tripfold.net/sutekura').replace(/\/+$/, ''); // 招待URLの前半
const APPSTORE = process.env.SUTEKURA_APPSTORE || ''; // App Store のURL（決まったら入れる）
const RATE = Number(process.env.SUTEKURA_RATE || 600); // 1分あたりの上限（1つのIPから）
const RATE_GUEST = Number(process.env.SUTEKURA_RATE_GUEST || 300); // 1分あたりの上限（1人のゲストから）
const GUEST_NEW = Number(process.env.SUTEKURA_GUEST_NEW || 10); // 1つの IP から1時間に作れるゲストの数
const CODE_FAILS = Number(process.env.SUTEKURA_CODE_FAILS || 30); // 10分で存在しないコード・リストをこれ以上試したら止める
const NEW_LISTS_DAY = Number(process.env.SUTEKURA_NEW_LISTS_DAY || 20); // 1人が1日に作れる共有リストの数
const NEW_LISTS_IP = Number(process.env.SUTEKURA_NEW_LISTS_IP || 30); // 1つの IP から1日に作れる共有リストの数（ゲストを作り直しても）
const NEW_LISTS_HOUR = Number(process.env.SUTEKURA_NEW_LISTS_HOUR || 600); // サーバー全体で1時間に作れる共有リストの数
const MAX_BYTES = Number(process.env.SUTEKURA_MAX_BYTES || 120e6); // リストの中身（品目・変化の記録）の合計の目安。超えたら、たくさん使っている作り手だけ断る（BUDGET）
const STATE_MAX_BYTES = Number(process.env.SUTEKURA_STATE_MAX_BYTES || 150e6); // 起動のときに読む state.json の上限（超えたら写しから戻す）
const JOIN_FAILS_ALARM = Number(process.env.SUTEKURA_JOIN_FAILS_ALARM || 500); // 10分でこれだけコードが外れたらログに出す（全体の総当たり）
const MAX_MEMBERS = 8;
const MAX_ITEMS = 200; // 1つのリストの品目の上限
const MAX_OPS = 50; // 1回の書き込みで送れる操作の数
const MAX_MY_LISTS = 20; // 1人が入れる共有リストの数
const MAX_LISTS = Number(process.env.SUTEKURA_MAX_LISTS || 50000); // サーバー全体（メモリを守る）
const MAX_DEVICES = 4; // 1人（1つのリストの中）の通知先の数
const KEEP_MS = 180 * 86400000; // 最後の利用から180日で消す（プライバシーポリシーに書いた期間）
const TOMB_MS = 30 * 86400000; // 消した品目の印（後から届く古い変更をはじくため）は30日で捨てる
const LOG_MAX = 100; // 続きから送るために残す変化の数
const LOG_MAX_BYTES = Number(process.env.SUTEKURA_LOG_MAX_BYTES || 64000); // 変化の記録の大きさの上限（1つのリスト。超えたら古いものから捨て、続きが分からない端末には全体を送る）
const WAIT_MS = Number(process.env.SUTEKURA_WAIT_MS || 25000); // 長めの待ち受けの最長
const PING_MS = Number(process.env.SUTEKURA_PING_MS || 20000); // SSE の生存確認（途中の機器に切られないように）
const SSE_MAX_MS = Number(process.env.SUTEKURA_SSE_MAX_MS || 30 * 60000); // 1本の SSE の最長（つなぎ直してもらう）
const SSE_PER_GUEST = 4; // 1人が同時に開ける SSE（超えたら古いものを閉じる）
const SSE_PER_LIST = 40;
const PUSH_DELAY_MS = Number(process.env.SUTEKURA_PUSH_DELAY_MS || 3000); // 続けての変更はまとめて1回だけ通知する
const ACCESS_TTL_S = Number(process.env.SUTEKURA_ACCESS_TTL_S || 30 * 86400);
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 見まちがえやすい 0/O・1/I は使わない
const STARTED_AT = new Date().toISOString();
// 稼働している版（デプロイした Git のコミット）。/health で確かめられる
const SERVER_VERSION = (() => {
  try {
    const git = path.join(__dirname, '..', '..', '.git');
    const head = fs.readFileSync(path.join(git, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 12);
    const ref = head.slice(5).trim(); const f = path.join(git, ref);
    if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim().slice(0, 12);
    const packed = fs.readFileSync(path.join(git, 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
    return packed ? packed.slice(0, 12) : 'unknown';
  } catch { return 'unknown'; }
})();

// ════════════════════════════════════════════════════════════════
// 保存。書くときは一時ファイルに書いてから置き換える（途中で止まっても壊れない）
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
const state = { guests: {} };
const lists = new Map(); // id -> リスト
const byCode = new Map(); // 招待コード -> id
const mine = new Map(); // ゲストID -> Set(リストid)
let dirty = false;
const mark = () => { dirty = true; };
let lastSaveAt = 0;
let lastSaveSize = 0;
/** 保存の間隔。大きくなったら間を空ける（JSON にする間は ほかの処理が止まるため） */
const saveEvery = () => (lastSaveSize > 20e6 ? 30000 : lastSaveSize > 5e6 ? 10000 : 1000);
function save(force) {
  if (!dirty && !force) return;
  if (!force && Date.now() - lastSaveAt < saveEvery()) return;
  dirty = false;
  lastSaveAt = Date.now();
  const text = JSON.stringify({ savedAt: Date.now(), guests: state.guests, lists: [...lists.values()] });
  lastSaveSize = text.length;
  writeAtomic(STATE_FILE, text);
  const day = new Date().toISOString().slice(0, 10);
  const bk = path.join(DATA_DIR, 'backup', `state-${day}.json`);
  if (!fs.existsSync(bk)) {
    fs.copyFileSync(STATE_FILE, bk);
    for (const f of fs.readdirSync(path.join(DATA_DIR, 'backup')).filter((x) => x.startsWith('state-')).sort().slice(0, -14)) fs.rmSync(path.join(DATA_DIR, 'backup', f));
  }
}
/** 読める大きさの保存ファイル。state.json が大きすぎる（壊れた・あふれた）ときは脇へ移し、上限に収まるいちばん新しい写しを使う */
function stateFileToLoad() {
  const size = (f) => { try { return fs.statSync(f).size; } catch { return -1; } };
  const s = size(STATE_FILE);
  if (s <= STATE_MAX_BYTES) return STATE_FILE;
  const aside = `${STATE_FILE}.toolarge-${Date.now()}`;
  try { fs.renameSync(STATE_FILE, aside); } catch { /* 移せなくても読まない */ }
  console.error(`state.json is too large (${s} bytes); moved to ${path.basename(aside)}`);
  const dir = path.join(DATA_DIR, 'backup');
  const bk = fs.readdirSync(dir).filter((x) => x.startsWith('state-')).sort().reverse().map((x) => path.join(dir, x)).find((f) => { const n = size(f); return n > 0 && n <= STATE_MAX_BYTES; });
  if (bk) console.error(`restoring from ${path.basename(bk)}`);
  return bk || null;
}
/** 変化の記録を上限（数と大きさ）に収める */
function trimLog(L) {
  if (L.log.length > LOG_MAX) L.log.splice(0, L.log.length - LOG_MAX);
  let bytes = 0;
  for (let i = L.log.length - 1; i >= 0; i--) {
    bytes += L.log[i].sz || (L.log[i].sz = JSON.stringify(L.log[i]).length);
    if (bytes > LOG_MAX_BYTES) { L.log.splice(0, i + 1); break; }
  }
}
/** state.json から戻す。戻したリストの数を返す */
function load() {
  const file = stateFileToLoad();
  const snap = file ? readJsonFile(file, null) : null;
  state.guests = (snap && snap.guests) || {};
  lists.clear(); byCode.clear(); mine.clear();
  for (const L of (snap && snap.lists) || []) {
    if (!Array.isArray(L.log)) L.log = [];
    trimLog(L);
    lists.set(L.id, L);
    byCode.set(L.code, L.id);
    for (const m of L.members) addMine(m.gid, L.id);
  }
  return lists.size;
}
function addMine(gid, id) { (mine.get(gid) || mine.set(gid, new Set()).get(gid)).add(id); }
function dropMine(gid, id) { const s = mine.get(gid); if (s) { s.delete(id); if (!s.size) mine.delete(gid); } }

// ════════════════════════════════════════════════════════════════
// ゲスト（アカウント登録なし）：サーバーが ID を発行し、署名つきのトークンを渡す（ladder と同じ形）
// アクセストークン = ゲストID.版.期限（秒）.署名（30日）。期限が切れたら更新用トークンで取り直す
// 更新用トークン = r.ゲストID.乱数。サーバーにはハッシュだけを置き、使うたびに入れ替える。古いものがもう一度使われたら全部失効
// アプリはトークンを端末の安全な保管場所（iOS のキーチェーン）に入れる
// ════════════════════════════════════════════════════════════════
const sign = (s) => crypto.createHmac('sha256', KEY).update(s).digest('base64url').slice(0, 32);
const nowS = () => Math.floor(Date.now() / 1000);
const tvOf = (id) => (state.guests[id] && state.guests[id].tv) || 1;
function accessToken(id, now = nowS()) { const v = tvOf(id); const exp = now + ACCESS_TTL_S; return { token: `${id}.${v}.${exp}.${sign(`${id}.${v}.${exp}`)}`, exp: exp * 1000 }; }
const rtHash = (r) => crypto.createHash('sha256').update(r).digest('base64url');
function issueRefresh(id) {
  const G = state.guests[id];
  const r = `r.${id}.${crypto.randomBytes(32).toString('base64url')}`;
  G.rt = { h: rtHash(r), tv: tvOf(id), at: Date.now(), prev: G.rt?.h || null, old: [G.rt?.prev, ...(G.rt?.old || [])].filter(Boolean).slice(0, 5) };
  mark();
  return r;
}
// 入れ替えた直後の答えを暗号化して7日だけ残す：答えが届かずに同じ古い更新用トークンでやり直したとき、同じ答えを返す（盗難とみなさない）
// 端末が答えを受け取ったあと、保存する前にアプリが終わることがある。アクセストークンの期限（30日）より短い7日のあいだは、同じ答えを返す
const RT_GRACE_MS = Number(process.env.SUTEKURA_RT_GRACE_MS || 7 * 86400000);
const RT_REPLAYS = 5;
const encKey = crypto.createHash('sha256').update('rt-last:').update(KEY).digest();
function seal(obj) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', encKey, iv); const d = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]); return [iv, c.getAuthTag(), d].map((x) => x.toString('base64url')).join('.'); }
function unseal(s) { try { const [iv, tag, d] = s.split('.').map((x) => Buffer.from(x, 'base64url')); const c = crypto.createDecipheriv('aes-256-gcm', encKey, iv); c.setAuthTag(tag); return JSON.parse(Buffer.concat([c.update(d), c.final()]).toString()); } catch { return null; } }
function tokenPair(id) {
  const a = accessToken(id); const pair = { guest: id, token: a.token, exp: a.exp, refresh: issueRefresh(id) };
  state.guests[id].rt.last = seal(pair); mark();
  return pair;
}
const sigOk = (got, want) => { const a = Buffer.from(got), b = Buffer.from(want); return a.length === b.length && crypto.timingSafeEqual(a, b); };
/** 返り値：{ id, g } または { err: 'auth' | 'expired' | 'revoked' } */
function checkToken(t) {
  const m = /^(g[0-9a-f]{16})\.(\d{1,6})\.(\d{9,11})\.([A-Za-z0-9_-]{32})$/.exec(t);
  if (!m) return { err: 'auth' };
  if (!sigOk(m[4], sign(`${m[1]}.${m[2]}.${m[3]}`))) return { err: 'auth' };
  const g = state.guests[m[1]];
  if (!g) return { err: 'auth' };
  if ((g.tv || 1) !== Number(m[2])) return { err: 'revoked' };
  if (Number(m[3]) < nowS()) return { err: 'expired' };
  return { id: m[1], g };
}
/** 更新用トークンでアクセストークンを取り直す。返り値：[code, body] */
function refreshGuest(r) {
  const m = /^r\.(g[0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/.exec(String(r || ''));
  if (!m) return [401, { error: 'auth' }];
  const id = m[1]; const G = state.guests[id];
  if (!G || !G.rt) return [401, { error: 'auth' }];
  if (G.rt.tv !== tvOf(id)) return [401, { error: 'revoked' }];
  const h = rtHash(r);
  if (G.rt.prev && sigOk(h, G.rt.prev) && Date.now() - G.rt.at < RT_GRACE_MS && G.rt.last && (G.rt.replays || 0) < RT_REPLAYS) {
    const again = unseal(G.rt.last);
    if (again) { G.rt.replays = (G.rt.replays || 0) + 1; mark(); return [200, again]; }
  }
  if ((G.rt.prev && sigOk(h, G.rt.prev)) || (G.rt.old || []).some((x) => sigOk(h, x))) { // 盗まれた可能性 → 全部失効
    G.tv = tvOf(id) + 1; delete G.rt; mark();
    return [401, { error: 'revoked' }];
  }
  if (!sigOk(h, G.rt.h)) return [401, { error: 'auth' }];
  return [200, tokenPair(id)];
}
function newGuest() {
  const id = 'g' + crypto.randomBytes(8).toString('hex');
  state.guests[id] = { created: Date.now(), seen: Date.now() };
  mark();
  return id;
}

// ── アクセスの制限（IP ごと・ゲストごと・コードの総当たり） ──
const hits = new Map();
function over(key, limit, winMs = 60000) {
  const m = Math.floor(Date.now() / winMs);
  const h = hits.get(key);
  if (!h || h.m !== m) { hits.set(key, { m, n: 1 }); return false; }
  return ++h.n > limit;
}
// 招待コードの総当たり：IP ごと（携帯の回線は多くの人が同じ IP のことがある）とゲストごとに数える。
// 止めるのは招待コードを使う所（/v1/join・/j/<コード>）だけ。入っているリストの読み書きは止めない
const codeFails = new Map(); // 'ip:…' / 'g:…' -> [時刻...]（10分）
function failsOf(key) {
  const now = Date.now();
  const list = (codeFails.get(key) || []).filter((t) => now - t < 600000);
  if (list.length) codeFails.set(key, list); else codeFails.delete(key);
  return list.length;
}
function codeBlocked(ip, gid) {
  return failsOf('ip:' + ip) >= CODE_FAILS || (gid ? failsOf('g:' + gid) >= CODE_FAILS : false);
}
let joinFails = { m: 0, n: 0, warned: false };
function codeFailed(ip, gid) {
  for (const k of ['ip:' + ip, gid ? 'g:' + gid : null]) if (k) (codeFails.get(k) || codeFails.set(k, []).get(k)).push(Date.now());
  const m = Math.floor(Date.now() / 600000);
  if (joinFails.m !== m) joinFails = { m, n: 0, warned: false };
  if (++joinFails.n >= JOIN_FAILS_ALARM && !joinFails.warned) { joinFails.warned = true; console.warn(`many failed invite codes: ${joinFails.n} in 10 minutes`); }
}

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
function ridSweep(now = Date.now()) {
  for (const [gid, m] of ridCache) {
    for (const [rid, v] of m) if (now - v.at >= 600000) m.delete(rid);
    if (!m.size) ridCache.delete(gid);
  }
}
setInterval(ridSweep, 60000).unref();

// ════════════════════════════════════════════════════════════════
// リスト
// ════════════════════════════════════════════════════════════════
// 中身の大きさの合計（目安）。1分ごとに数え直し、間は増えた分を足す
// 1か所で全体を止めると、だれか1人（1つの IP）がためこむだけで全員が増やせなくなる。そこで、リストを作った人（ゲスト）と
// 作ったときの IP ごとに分けて数え、それぞれの取り分を超えた作り手のリストだけを断る（監査 V-S2）
//  - creator：1人のゲストが作ったリストの合計（ふつうの家族は数十 KB。品目200の満杯のリストは約240 KB）
//  - creatorIp：1つの IP から作ったリストの合計（携帯の回線は多くの人が同じ IP なので、ゲストより大きくする）。IP は保存せず、メモリの中だけ（再起動で消える）
//  - max を超えたら：small を超えて使っている作り手だけ断る（小さいリストの家族はそのまま足せる）
//  - hard を超えたら：メモリと保存を守るため、全員の追加を断る（state.json を読み込む上限 150 MB より下）
//  - warn：合計がこの割合を超えたらログに出す（1時間に1回まで）
const BUDGET = {
  max: MAX_BYTES,
  hard: Number(process.env.SUTEKURA_HARD_BYTES || MAX_BYTES * 1.15),
  creator: Number(process.env.SUTEKURA_CREATOR_BYTES || 4e6),
  creatorIp: Number(process.env.SUTEKURA_CREATOR_IP_BYTES || 12e6),
  small: Number(process.env.SUTEKURA_SMALL_BYTES || 1e6),
  warn: 0.7,
};
let approxBytes = 0;
const usedBy = new Map(); // 'g:ゲストID' / 'ip:IP' -> そこが作ったリストの大きさの合計
const listIp = new Map(); // リストID -> 作ったときの IP（保存しない）
const listBytes = (L) => { let n = 200; for (const it of Object.values(L.items)) n += 80 + (it.name ? it.name.length * 3 : 0) + (it.note ? it.note.length * 3 : 0); for (const ev of L.log) n += ev.sz || 0; return n; };
/** リストを作った人のかぎ（前の版で作ったリストは cg がないので、先頭のメンバー） */
const creatorKeys = (L) => { const g = L.cg || L.members[0]?.gid; const ip = listIp.get(L.id); return [g ? 'g:' + g : null, ip ? 'ip:' + ip : null].filter(Boolean); };
function addUse(L, n) {
  approxBytes += n;
  for (const k of creatorKeys(L)) usedBy.set(k, (usedBy.get(k) || 0) + n);
  warnIfNear();
}
function recount() {
  usedBy.clear();
  let n = 0;
  for (const L of lists.values()) { const b = listBytes(L); n += b; for (const k of creatorKeys(L)) usedBy.set(k, (usedBy.get(k) || 0) + b); }
  approxBytes = n;
  warnIfNear();
}
setInterval(recount, 60000).unref();
let warnedAt = 0;
function warnIfNear(now = Date.now()) {
  if (approxBytes < BUDGET.max * BUDGET.warn || now - warnedAt < 3600000) return;
  warnedAt = now;
  const top = [...usedBy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k.startsWith('ip:') ? 'ip' : k.slice(0, 8)}=${Math.round(v / 1e3)}KB`).join(' ');
  console.warn(`sutekura: stored lists ${Math.round(approxBytes / 1e6)}MB of ${Math.round(BUDGET.max / 1e6)}MB (${Math.round((100 * approxBytes) / BUDGET.max)}%). largest creators: ${top}`);
}
/** その作り手（ゲスト・IP）が、もう作る・増やすことができないか。できないときは true */
function overBudgetFor(gid, ip) {
  if (approxBytes > BUDGET.hard) return true;
  const g = gid ? usedBy.get('g:' + gid) || 0 : 0;
  const i = ip ? usedBy.get('ip:' + ip) || 0 : 0;
  if (g > BUDGET.creator || i > BUDGET.creatorIp) return true;
  return approxBytes > BUDGET.max && (g > BUDGET.small || i > BUDGET.creatorIp / 2);
}
/** リストに品目を足せないか（そのリストを作った人の取り分で見る。足した人ではない） */
const overBudgetList = (L) => overBudgetFor(L.cg || L.members[0]?.gid, listIp.get(L.id));
const newCode = () => { for (;;) { let c = ''; for (let i = 0; i < 6; i++) c += CODE_ABC[crypto.randomInt(CODE_ABC.length)]; if (!byCode.has(c)) return c; } };
const normCode = (s) => String(s || '').toUpperCase().replace(/[\s-]/g, '');
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
const LIST_RE = /^L[0-9a-f]{16}$/;
const ITEM_RE = /^[A-Za-z0-9_-]{4,40}$/; // アプリが作る品目ID（UUID も入る）
const inviteUrl = (code) => `${BASE}/j/${code}`;
const oneLine = (s, max) => String(s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const multiLine = (s, max) => String(s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
const cleanLabel = (s) => (typeof s === 'string' ? oneLine(s, 12) : '');
// 同じ品目の時刻は必ず前より後にする（同じミリ秒に2回変わっても順番が分かるように）
const stamp = (prev) => Math.max(Date.now(), (prev || 0) + 1);

/** 品目の中身を確かめる。partial：変更（送られた項目だけ）。おかしければ null */
function itemFields(src, partial) {
  if (!src || typeof src !== 'object') return null;
  const f = {};
  if (src.name !== undefined || !partial) { if (typeof src.name !== 'string') return null; const n = oneLine(src.name, 60); if (!n) return null; f.name = n; }
  if (src.fee !== undefined) { if (src.fee === null) f.fee = null; else if (Number.isInteger(src.fee) && src.fee >= 0 && src.fee <= 1000000) f.fee = src.fee; else return null; } else if (!partial) f.fee = null;
  if (src.qty !== undefined) { if (Number.isInteger(src.qty) && src.qty >= 1 && src.qty <= 99) f.qty = src.qty; else return null; } else if (!partial) f.qty = 1;
  if (src.note !== undefined) { if (typeof src.note !== 'string') return null; f.note = multiLine(src.note, 200); } else if (!partial) f.note = '';
  // noteBase：端末がその変更を作ったときに見ていた note（変更だけのとき）。note が JSON のときは、変わった項目だけを当てはめる
  if (partial && src.noteBase !== undefined && f.note !== undefined) { if (typeof src.noteBase !== 'string') return null; f.noteBase = multiLine(src.noteBase, 200); }
  return f;
}
const asObj = (s) => { if (typeof s !== 'string' || s.charCodeAt(0) !== 123) return s === '' ? {} : null; try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
/**
 * note の3方向のまとめ：cur（いまのサーバー）に、base（端末が見ていた形）から next（端末の新しい形）へ変わった項目だけを当てる。
 * 同じ品目の別の項目（手放し方と「済み」など）を、ほかの人が同時に変えても消さない。JSON でなければ next（後勝ち）
 */
function mergeNote(cur, base, next) {
  const c = asObj(cur), b = asObj(base), n = asObj(next);
  if (!c || !b || !n) return next;
  const out = { ...c };
  for (const k of new Set([...Object.keys(b), ...Object.keys(n)])) {
    if (JSON.stringify(b[k]) === JSON.stringify(n[k])) continue;
    if (n[k] === undefined) delete out[k]; else out[k] = n[k];
  }
  const s = Object.keys(out).length ? JSON.stringify(out) : '';
  return s.length <= 200 ? s : next;
}
/** 収集日・受付番号（アプリが決めた形の短い文字列。中身はサーバーでは解釈しない） */
function pickupFields(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const [k, max] of [['date', 32], ['receipt', 64]]) {
    if (v[k] === undefined) continue;
    if (typeof v[k] !== 'string') return null;
    out[k] = oneLine(v[k], max);
  }
  return out;
}
const itemOut = (it) => (it.deleted
  ? { id: it.id, deleted: true, updatedAt: it.updatedAt, updatedBy: it.updatedBy }
  : { id: it.id, name: it.name, fee: it.fee, qty: it.qty, note: it.note, addedBy: it.addedBy, createdAt: it.createdAt, updatedAt: it.updatedAt, updatedBy: it.updatedBy });
const liveItems = (L) => Object.values(L.items).filter((x) => !x.deleted).sort((a, b) => a.o - b.o); // 入れた順（o：リストの中の通し番号）
const memberOut = (m) => ({ id: m.id, label: m.label, joinedAt: m.joinedAt });
const memberOf = (L, gid) => L.members.find((m) => m.gid === gid) || null;
// リストの持ち主：作った人（members の先頭）。作った人が抜けたら、次に早く入った人が持ち主になる
// ほかのメンバーを外せるのは持ち主だけ（招待コードが知らない人に知られても、家族を外してリストを乗っ取れないように）
const ownerOf = (L) => L.members[0] || null;

/** そのメンバーに見せる形（ゲストIDと通知先は見せない） */
function view(L, gid) {
  const me = memberOf(L, gid);
  return {
    id: L.id, code: L.code, inviteUrl: inviteUrl(L.code), version: L.version,
    muni: L.muni, pickup: { ...L.pickup }, items: liveItems(L).map(itemOut),
    members: L.members.map(memberOut), me: me ? me.id : null, owner: ownerOf(L)?.id || null, maxMembers: MAX_MEMBERS,
    createdAt: L.created, updatedAt: L.updatedAt,
  };
}
function newMember(L, gid, label) {
  let id; do id = 'm' + crypto.randomBytes(3).toString('hex'); while (L.members.some((m) => m.id === id));
  return { id, gid, label: cleanLabel(label), joinedAt: Date.now(), devices: [] };
}

// ── 変化を記録して、全員に届ける（SSE・長めの待ち受け・通知） ──
/** change：{ items?, muni?, pickup?, members?, code? }。by：変えたメンバー。content：中身の変化なら通知も送る */
function commit(L, by, change, content = true) {
  const now = Date.now();
  L.version++;
  L.updatedAt = now; L.touched = now;
  const ev = { v: L.version, at: now, by, ...change };
  ev.sz = JSON.stringify(ev).length;
  addUse(L, ev.sz);
  L.log.push(ev);
  trimLog(L);
  mark();
  for (const c of streams.get(L.id) || []) sseSend(c, 'change', ev.v, ev);
  wake(L.id);
  if (content) schedulePush(L, by);
  return ev;
}
/** リストを消す（全員が抜けた・180日使われていない） */
function deleteList(L, reason) {
  lists.delete(L.id);
  listIp.delete(L.id);
  if (byCode.get(L.code) === L.id) byCode.delete(L.code);
  for (const m of L.members) dropMine(m.gid, L.id);
  for (const c of [...(streams.get(L.id) || [])]) closeStream(c, reason);
  streams.delete(L.id);
  wake(L.id);
  const q = pushQ.get(L.id); if (q) { clearTimeout(q.timer); pushQ.delete(L.id); }
  mark();
}
/** メンバーが抜ける・外される（通知先も一緒に消す）。by：外したメンバー（自分で抜けたときは本人） */
function removeMember(L, m, by = m, reason = 'left') {
  L.members = L.members.filter((x) => x !== m);
  dropMine(m.gid, L.id);
  for (const c of [...(streams.get(L.id) || [])]) if (c.member === m.id) closeStream(c, reason);
  if (!L.members.length) { deleteList(L, 'deleted'); return; }
  commit(L, by.id, { members: L.members.map(memberOut) }, false);
}

/**
 * 書き込み（まとめて送れる）。1つでもおかしければ何も変えない
 *   { op: 'add', item: { id?, name, fee?, qty?, note? } }   id はアプリが作ってよい（同じ id の再送は上書き）
 *   { op: 'set', id, fields: { name?, fee?, qty?, note? } }
 *   { op: 'del', id }
 *   { op: 'muni', value: '131016' | '' }
 *   { op: 'pickup', value: { date?, receipt? } }
 * 返り値：[code, body]
 */
function applyOps(L, me, base, ops, force) {
  if (!Number.isInteger(base) || base < 0 || base > L.version) return [400, { error: 'base' }];
  if (!Array.isArray(ops) || !ops.length || ops.length > MAX_OPS) return [400, { error: 'ops' }];
  const plan = [];
  let adds = 0;
  const live = new Set(liveItems(L).map((x) => x.id));
  for (const o of ops) {
    if (!o || typeof o !== 'object') return [400, { error: 'op' }];
    if (o.op === 'add') {
      const f = itemFields(o.item, false);
      if (!f) return [400, { error: 'item' }];
      const id = o.item.id === undefined ? 'i' + crypto.randomBytes(6).toString('hex') : o.item.id;
      if (typeof id !== 'string' || !ITEM_RE.test(id)) return [400, { error: 'itemId' }];
      if (!L.items[id] && !live.has(id)) { adds++; live.add(id); }
      plan.push({ op: 'add', id, f });
    } else if (o.op === 'set') {
      if (typeof o.id !== 'string' || !ITEM_RE.test(o.id)) return [400, { error: 'itemId' }];
      const f = itemFields(o.fields, true);
      if (!f || !Object.keys(f).length) return [400, { error: 'item' }];
      plan.push({ op: 'set', id: o.id, f });
    } else if (o.op === 'del') {
      if (typeof o.id !== 'string' || !ITEM_RE.test(o.id)) return [400, { error: 'itemId' }];
      plan.push({ op: 'del', id: o.id });
    } else if (o.op === 'muni') {
      if (typeof o.value !== 'string' || !/^(\d{6})?$/.test(o.value)) return [400, { error: 'muni' }];
      plan.push({ op: 'muni', value: o.value });
    } else if (o.op === 'pickup') {
      const v = pickupFields(o.value);
      if (!v) return [400, { error: 'pickup' }];
      plan.push({ op: 'pickup', value: v });
    } else return [400, { error: 'op' }];
  }
  if (liveItems(L).length + adds > MAX_ITEMS) return [409, { error: 'tooManyItems', max: MAX_ITEMS }];
  if (adds && overBudgetList(L)) return [503, { error: 'full' }];
  // 市区町村・収集日：見ていた版（base）より後に、ほかの人が変えていたら競合（force で上書きできる）
  if (!force) {
    for (const o of plan) {
      if (o.op !== 'muni' && o.op !== 'pickup') continue;
      const fv = L.fv[o.op];
      if (fv && fv.v > base && fv.by !== me.id) return [409, { error: 'conflict', field: o.op, list: view(L, me.gid) }];
    }
  }
  // 当てはめる
  const changed = new Map(); const skipped = []; const overwrote = [];
  const change = {};
  const now = Date.now();
  const touchItem = (it) => {
    if (it.v > base && it.updatedBy !== me.id && !overwrote.includes(it.id)) overwrote.push(it.id); // ほかの人の新しい変更を上書きした（後勝ち）
    it.updatedAt = stamp(it.updatedAt); it.updatedBy = me.id;
    changed.set(it.id, it);
  };
  for (const o of plan) {
    const it = L.items[o.id];
    if (o.op === 'add') {
      if (it && it.deleted) { skipped.push({ id: o.id, why: 'gone' }); continue; } // 消された品目は戻さない
      if (it) { touchItem(it); Object.assign(it, o.f); continue; }
      const n = { id: o.id, ...o.f, addedBy: me.id, createdAt: now, updatedAt: 0, updatedBy: me.id, v: 0, o: L.seq++ };
      L.items[o.id] = n; touchItem(n);
    } else if (o.op === 'set') {
      if (!it) { skipped.push({ id: o.id, why: 'notFound' }); continue; }
      if (it.deleted) { skipped.push({ id: o.id, why: 'gone' }); continue; }
      const f = { ...o.f };
      if (f.noteBase !== undefined) { f.note = mergeNote(it.note, f.noteBase, f.note); delete f.noteBase; }
      touchItem(it); Object.assign(it, f);
    } else if (o.op === 'del') {
      if (!it || it.deleted) continue;
      touchItem(it);
      for (const k of ['name', 'fee', 'qty', 'note', 'addedBy', 'createdAt', 'o']) delete it[k];
      it.deleted = true;
    } else if (o.op === 'muni') {
      L.muni = o.value; change.muni = o.value;
    } else if (o.op === 'pickup') {
      Object.assign(L.pickup, o.value); change.pickup = { ...L.pickup };
    }
  }
  if (!changed.size && change.muni === undefined && !change.pickup) return [200, { list: view(L, me.gid), skipped, overwrote }];
  if (changed.size) change.items = [...changed.values()].map(itemOut);
  const ev = commit(L, me.id, change);
  for (const it of changed.values()) it.v = ev.v;
  if (change.muni !== undefined) L.fv.muni = { v: ev.v, by: me.id };
  if (change.pickup) L.fv.pickup = { v: ev.v, by: me.id };
  return [200, { list: view(L, me.gid), skipped, overwrote }];
}

// ════════════════════════════════════════════════════════════════
// 届け方1：SSE（Server-Sent Events）。1本のつなぎっぱなしの HTTPS で、変化があるたびに送る
//   event: snapshot（全体。初めて・続きが分からないとき） / change（変化だけ） / gone（リストが消えた・抜けた）
//   id は版。つなぎ直すときに Last-Event-ID（または ?since=）で続きから送る
// ════════════════════════════════════════════════════════════════
const streams = new Map(); // リストid -> Set(つなぎ先)
const guestStreams = new Map(); // gid -> Set(つなぎ先)
let sseOpened = 0;
function sseSend(c, event, id, data) {
  if (c.res.writableEnded || c.res.destroyed) return;
  const out = data && data.sz !== undefined ? { ...data, sz: undefined } : data;
  c.res.write(`${id != null ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(out)}\n\n`);
}
function closeStream(c, reason) {
  if (reason) sseSend(c, 'gone', null, { reason });
  if (!c.res.writableEnded) c.res.end();
  forgetStream(c);
}
function forgetStream(c) {
  const s = streams.get(c.list); if (s) { s.delete(c); if (!s.size) streams.delete(c.list); }
  const g = guestStreams.get(c.gid); if (g) { g.delete(c); if (!g.size) guestStreams.delete(c.gid); }
}
/** 続きを送る。since が分からない・古すぎるときは全体を送る */
function catchUp(c, L, since) {
  if (since === L.version) return sseSend(c, 'ready', null, { v: L.version });
  if (since != null && since < L.version && L.log.length && L.log[0].v <= since + 1) {
    for (const ev of L.log) if (ev.v > since) sseSend(c, 'change', ev.v, ev);
    return;
  }
  sseSend(c, 'snapshot', L.version, view(L, c.gid));
}
function openStream(req, res, L, me, since) {
  const set = streams.get(L.id) || new Set();
  if (set.size >= SSE_PER_LIST) return send(res, 429, { error: 'busy' });
  const g = guestStreams.get(me.gid) || new Set();
  // 同じ人が開けすぎたら、いちばん古いものを閉じる（アプリを開き直したとき、古い接続が残っていることがある）
  while (g.size >= SSE_PER_GUEST) closeStream([...g].sort((a, b) => a.opened - b.opened)[0], null);
  res.writeHead(200, {
    ...CORS,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform', // 途中で圧縮・ためこみをさせない
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  });
  res.write('retry: 3000\n\n');
  const c = { res, gid: me.gid, member: me.id, list: L.id, opened: Date.now() };
  set.add(c); streams.set(L.id, set);
  g.add(c); guestStreams.set(me.gid, g);
  sseOpened++;
  req.socket.setKeepAlive(true, 30000);
  catchUp(c, L, since);
  res.on('close', () => forgetStream(c));
}
// 生存確認（コメント行）と、長くつながったままの接続の入れ替え
setInterval(() => {
  const now = Date.now();
  for (const set of streams.values()) for (const c of [...set]) {
    if (now - c.opened > SSE_MAX_MS) closeStream(c, null);
    else if (!c.res.writableEnded) c.res.write(': ping\n\n');
  }
}, PING_MS).unref();

// ── 届け方2：長めの待ち受け（SSE が使えないとき）。変化があればすぐ、なければ最長25秒で今の形を返す ──
const waiters = new Map(); // リストid -> Set(fn)
function wake(id) { const set = waiters.get(id); if (set) for (const fn of [...set]) fn(); }

// ── 届け方3：APNs（アプリを閉じていても反映されるように）。続けての変更は3秒まとめて1回だけ ──
let apns = require('./apns')({ dataDir: DATA_DIR });
const pushStats = { scheduled: 0, sent: 0, failed: 0, gone: 0 };
const pushQ = new Map(); // リストid -> { by: Set(メンバー), timer }
const PUSH_TEXT = { ja: '家族が処分リストを更新しました', en: 'Your family updated the disposal list' };
function schedulePush(L, by) {
  if (!apns.enabled) return;
  if (!L.members.some((m) => m.id !== by && m.devices && m.devices.length)) return;
  let q = pushQ.get(L.id);
  if (!q) {
    q = { by: new Set(), timer: setTimeout(() => { flushPush(L.id).catch((e) => console.error('push', e)); }, PUSH_DELAY_MS) };
    q.timer.unref();
    pushQ.set(L.id, q);
  }
  q.by.add(by);
}
async function flushPush(id) {
  const q = pushQ.get(id); pushQ.delete(id);
  const L = lists.get(id);
  if (!q || !L) return;
  const open = new Set([...(streams.get(id) || [])].map((c) => c.member)); // 画面を開いている人には SSE で届いている
  const jobs = [];
  for (const m of L.members) {
    if (open.has(m.id)) continue;
    if (![...q.by].some((b) => b !== m.id)) continue; // 自分だけの変更は知らせない
    for (const d of m.devices || []) {
      const data = { list: L.id, v: L.version };
      const payload = d.alert
        ? { aps: { alert: { title: 'すてくら', body: PUSH_TEXT[d.lang] || PUSH_TEXT.ja }, 'content-available': 1, 'thread-id': L.id }, sutekura: data }
        : { aps: { 'content-available': 1 }, sutekura: data };
      jobs.push({ token: d.t, env: d.env, type: d.alert ? 'alert' : 'background', payload, collapseId: L.id });
    }
  }
  if (!jobs.length) return;
  pushStats.scheduled += jobs.length;
  const r = await apns.sendMany(jobs);
  pushStats.sent += r.sent; pushStats.failed += r.failed; pushStats.gone += r.gone.length;
  if (r.gone.length) { // もう使われていない端末は消す
    const gone = new Set(r.gone);
    for (const m of L.members) { const n = (m.devices || []).length; m.devices = (m.devices || []).filter((d) => !gone.has(d.t)); if (m.devices.length !== n) mark(); }
  }
}

// ════════════════════════════════════════════════════════════════
// 公開ページ（プライバシーポリシー・サポート・招待）。外部の読み込みなし
// ════════════════════════════════════════════════════════════════
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, body) => `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:680px;margin:0 auto;padding:24px 20px 48px;line-height:1.75;color:#1d232b;background:#fafbfc}h1{font-size:22px;line-height:1.4}h2{font-size:17px;margin-top:28px}h3{font-size:15px;margin-top:20px}a{color:#0a6b78}a:focus-visible{outline:3px solid #0a6b78;outline-offset:2px}nav a{margin-right:14px}section{border-top:1px solid #d5dbe1;margin-top:28px}.code{font-size:36px;letter-spacing:6px;font-weight:700;background:#eef2f5;border-radius:12px;padding:12px;text-align:center}.btn{display:block;margin:12px 0;padding:14px;border-radius:12px;background:#0a6b78;color:#fff;text-align:center;font-weight:700;text-decoration:none}.m{color:#4a5560;font-size:14px}@media (prefers-color-scheme:dark){body{background:#14181c;color:#e8ecef}a{color:#7fd3de}.code{background:#232a30}.btn{background:#7fd3de;color:#0d1215}section{border-color:#333b42}.m{color:#aab4bd}}</style></head>
<body><main>${body}</main></body></html>`;
const CONTACT = '<a href="mailto:info@anzenshorui.com">info@anzenshorui.com</a>';
const PAGES = {
  '/': page('すてくら', `<h1>すてくら</h1><p>粗大ごみの「出すもの・手数料・収集日」をまとめておく処分リストのアプリです。家族とリストを共有できます。</p>
<p lang="en">Sutekura keeps a list of the bulky items you plan to throw out, with fees and pickup dates, and lets your family share it.</p>
<nav aria-label="ページ"><a href="/privacy">プライバシーポリシー / Privacy</a><a href="/support">サポート / Support</a></nav>`),
  '/privacy': page('すてくら プライバシーポリシー / Privacy Policy', `<h1>すてくら プライバシーポリシー</h1>
<nav aria-label="言語"><a href="#ja">日本語</a><a href="#en">English</a></nav>
<section id="ja" lang="ja">
<p class="m">最終更新：2026年12月21日　運営者：HALFSTEP</p>
<h2>基本の考え方</h2><p>すてくら（以下「本アプリ」）は、アカウントの登録なしで使えます。氏名・メールアドレス・電話番号・住所・位置情報・連絡先は集めません。</p>
<h2>端末に保存する情報</h2><p>処分リスト（品目・手数料・個数・メモ・市区町村・収集日・受付番号）は、お使いの端末の中に保存します。家族共有を使わない限り、これらを運営者のサーバーへ送ることはありません。</p>
<h2>家族共有を使うときにサーバーへ保存する情報</h2><p>リストの共有を始めたとき（共有を作る・招待コードで参加する）に限り、そのリストについて次の情報をサーバーに保存し、同じリストのメンバーの端末へ届けます。</p>
<ul><li>リストの内容（品目・手数料・個数・メモ・市区町村コード・収集日・受付番号）と、だれがいつ変えたかの記録</li>
<li>アプリが自動で作るランダムな識別子と、任意で入れる呼び名（例：「母」）。識別子は氏名やアカウントとは結びつきませんが、リストの内容と下の端末トークンはこの識別子と結びつけて保存します（App Store では「ユーザーに関連付けられたデータ」として申告しています）</li>
<li>共有しているあいだ：変更を端末に知らせるためのプッシュ通知用の端末トークンと表示する言語（共有を始めると自動で送ります。画面に出る通知を許可しなくても送ります）</li></ul>
<p>メモ欄や呼び名には、氏名・住所・電話番号などの個人情報を書かないでください。受付番号は同じリストのメンバー全員に見えます。</p>
<h2>通知</h2><p>ほかのメンバーがリストを変えたとき、Apple Push Notification service（APNs）を通じて画面に出ない通知を送ります。アプリが裏にあるときは iPhone が許す範囲で最新の内容を取り、そうでないときはアプリを開いたときに反映されます。通知の中身には品目の名前などリストの内容を入れません。通知は iPhone の設定からいつでも止められます。</p>
<h2>通信の記録</h2><p>不正な利用を防ぐため、IP アドレスを回数制限の判定に一時的に使います。アクセスの記録として保存することはありません。通信は HTTPS で暗号化します。</p>
<h2>広告（Google AdMob）</h2><p>本アプリは、Google LLC の広告サービス「Google AdMob」のバナー広告を、検索結果の下と品目の画面のいちばん下だけに出します（広告の上に「広告」と書きます）。料金の表示・おすすめの順番・通知・申し込みメモ・送る文・家族共有の画面には広告を入れません。運営者は、利用状況の分析ツールを使っていません。</p>
<p>広告を出すため、Google が端末の情報（広告識別子・IP アドレスから分かるおおよその地域・端末の種類や OS の版・広告の表示やタップ・不具合や動作の情報など）を集めることがあります。これらは広告の配信・効果の測定・不正の防止に使われ、Google のプライバシーポリシー（policies.google.com/privacy）と、提携先のサイトやアプリのデータの使い方（policies.google.com/technologies/partner-sites）にしたがって扱われます。運営者はこれらの情報を受け取りません。</p>
<ul><li>iPhone では、App Tracking Transparency（ATT）で、ほかの会社のアプリやサイトをまたいだ追跡（トラッキング）を許可するかを一度だけおたずねします。許可しない場合、広告識別子は使われず、すべての機能をそのまま使えます。許可は「設定」→「プライバシーとセキュリティ」→「トラッキング」でいつでも変えられます</li>
<li>同意が必要な地域では、Google の同意管理（UMP）で先に同意をおたずねします。同意が確かめられるまで広告を取りに行きません。同意しなくても使え、その場合は個人に合わせない広告になります</li>
<li>広告の内容は全年齢向け（G）に限っています</li></ul>
<h2>第三者への提供</h2><p>法令にもとづく場合を除き、保存した情報を第三者に提供・販売しません。</p>
<h2>保存期間と削除</h2><ul><li>共有から抜けると、そのリストにあるあなたのメンバー情報と通知用の端末トークンをすぐに消します</li>
<li>メンバー全員が抜けたリストは、すぐにサーバーから消します</li>
<li>最後に使われてから180日たったリストは、自動でサーバーから消します</li>
<li>障害に備えたサーバーのバックアップ（最大14日分）からも、期間がすぎると順に消えます</li></ul>
<p>端末の中のリストは、アプリを削除すると消えます。</p>
<h2>お子さま</h2><p>13歳未満のお子さまの個人情報を意図して集めることはありません。</p>
<h2>このポリシーの変更</h2><p>内容を変えるときは、このページでお知らせします。</p>
<h2>お問い合わせ</h2><p>HALFSTEP　${CONTACT}</p>
</section>
<section id="en" lang="en">
<h1>Sutekura Privacy Policy</h1>
<p class="m">Last updated: December 21, 2026. Operator: HALFSTEP</p>
<h2>Overview</h2><p>Sutekura (“the app”) works without an account. We do not collect names, email addresses, phone numbers, postal addresses, location or contacts.</p>
<h2>Data stored on your device</h2><p>Your disposal list (items, fees, quantities, notes, municipality, pickup date and receipt number) is stored on your device. Unless you use family sharing, it is never sent to our server.</p>
<h2>Data stored on our server when you use family sharing</h2><p>Only when you start sharing a list (create a shared list or join one with an invite code) do we store the following for that list and deliver it to the other members’ devices:</p>
<ul><li>The list contents (items, fees, quantities, notes, municipality code, pickup date, receipt number) and a record of who changed what and when</li>
<li>A random identifier created by the app and an optional nickname (for example “Mom”). The identifier is not tied to your name or any account, but the list contents and the device token below are stored together with it (on the App Store this is declared as “Data Linked to You”)</li>
<li>While you share a list: your device’s push token and display language, used to tell the app about changes (sent automatically when you start sharing, even if you do not allow visible notifications)</li></ul>
<p>Please do not put personal information such as names, addresses or phone numbers in notes or nicknames. The receipt number is visible to every member of the list.</p>
<h2>Notifications</h2><p>When another member changes the list, we send a silent notification through Apple Push Notification service (APNs). If the app is in the background, it fetches the latest list when iOS allows it; otherwise the change appears when you open the app. Notifications do not include the list contents. You can turn them off anytime in iPhone Settings.</p>
<h2>Connection data</h2><p>To prevent abuse, your IP address is used briefly for rate limiting. It is not stored as an access log. All communication is encrypted with HTTPS.</p>
<h2>Ads (Google AdMob)</h2><p>The app shows banner ads from Google AdMob (Google LLC) only below search results and at the very bottom of item screens, labeled “Ad”. Ads are never placed in fee information, the suggested order, notifications, application memos, messages you send, or the family sharing screens. We do not use analytics tools.</p>
<p>To show ads, Google may collect device information such as the advertising identifier, approximate location derived from the IP address, device type and OS version, ad views and taps, and crash and performance data. Google uses it to serve and measure ads and to prevent fraud, as described in the Google Privacy Policy (policies.google.com/privacy) and “How Google uses information from sites or apps that use its services” (policies.google.com/technologies/partner-sites). We do not receive this information.</p>
<ul><li>On iPhone, the app asks once through App Tracking Transparency (ATT) whether you allow tracking across other companies’ apps and websites. If you do not allow it, the advertising identifier is not used and every feature still works. You can change this anytime in Settings → Privacy &amp; Security → Tracking</li>
<li>Where consent is required, we first ask for it through Google’s User Messaging Platform (UMP). No ads are requested until consent has been checked. You can use the app without consenting; ads are then not personalised</li>
<li>Ad content is limited to the general audience rating (G)</li></ul>
<h2>Sharing with third parties</h2><p>We do not share or sell stored data to third parties, except where required by law.</p>
<h2>Retention and deletion</h2><ul><li>When you leave a shared list, your member record and push token for that list are deleted immediately</li>
<li>A list is deleted from the server as soon as all members have left</li>
<li>A list that has not been used for 180 days is deleted automatically</li>
<li>Server backups (kept for up to 14 days) expire on the same schedule</li></ul>
<p>The list on your device is removed when you delete the app.</p>
<h2>Children</h2><p>We do not knowingly collect personal information from children under 13.</p>
<h2>Changes</h2><p>We will post any changes to this policy on this page.</p>
<h2>Contact</h2><p>HALFSTEP — ${CONTACT}</p>
</section>`),
  '/support': page('すてくら サポート / Support', `<h1>すてくら サポート</h1>
<nav aria-label="言語"><a href="#ja">日本語</a><a href="#en">English</a></nav>
<section id="ja" lang="ja">
<h2>使い方</h2><ol><li>出したい粗大ごみを品目としてリストに入れます。手数料・個数・メモも書けます</li>
<li>お住まいの市区町村を選び、申し込んだら収集日と受付番号を書いておきます</li>
<li>家族と使うときは「共有」から共有リストを作り、表示される招待コードか招待リンクを家族に送ります</li>
<li>家族はアプリで招待コードを入力するか、招待リンクを開くと参加できます（最大8人）</li>
<li>だれかが変えると、アプリを開いているほかのメンバーの画面にすぐ反映されます。アプリを開いていないときは、次に開いたとき（裏にあるときは iPhone が許す範囲で先に）反映されます</li></ol>
<h2>よくある質問</h2>
<h3>共有をやめたい</h3><p>処分リストの「家族と共有」から「共有をやめる」を選んでください。サーバーにあるあなたのメンバー情報はすぐに消えます。全員が抜けるとリストもサーバーから消えます。</p>
<h3>変更が反映されない</h3><p>通信状態を確かめて、アプリを開き直してください。Wi-Fi でもモバイル通信（4G/5G）でも使えます。</p>
<h3>招待コードを知らない人に知られた</h3><p>「家族と共有」から「コードを作り直す」を選ぶと、前のコードは使えなくなります。もう入ってしまった知らない人は、メンバーの一覧の「外す」で外してください。</p>
<h3>手数料は正確ですか</h3><p>手数料や出し方は自治体によって変わることがあります。申し込みの前に、必ずお住まいの自治体の案内で確かめてください。</p>
<h3>使っていない共有リストはどうなりますか</h3><p>最後に使われてから180日たつと、サーバーから自動で消えます（端末の中のリストは残ります）。</p>
<h2>お問い合わせ</h2><p>不具合・ご意見・データの削除のご依頼は ${CONTACT} へお送りください。</p>
<p><a href="/privacy">プライバシーポリシー</a></p>
</section>
<section id="en" lang="en">
<h1>Sutekura Support</h1>
<h2>How to use</h2><ol><li>Add the bulky items you want to throw out. You can add a fee, quantity and note for each</li>
<li>Choose your municipality, and after you apply for pickup, write down the pickup date and receipt number</li>
<li>To use the list with your family, create a shared list from “Share” and send them the invite code or invite link</li>
<li>Family members join by entering the code in the app or opening the invite link (up to 8 members)</li>
<li>Changes appear right away for members who have the app open. Otherwise they appear the next time the app is opened (or earlier in the background, when iOS allows it)</li></ol>
<h2>FAQ</h2>
<h3>How do I stop sharing?</h3><p>Choose “Stop sharing” under “Share with family” on the disposal list. Your member record on the server is deleted immediately, and the list is deleted once everyone has left.</p>
<h3>Changes do not show up</h3><p>Check your connection and reopen the app. Both Wi-Fi and mobile data (4G/5G) work.</p>
<h3>Someone I do not know got the invite code</h3><p>Choose “Make a new code” under “Share with family”. The old code stops working. If someone you do not know has already joined, remove them with “Remove” in the member list.</p>
<h3>Are the fees accurate?</h3><p>Fees and rules can change. Always check your municipality’s official information before applying.</p>
<h3>What happens to shared lists I no longer use?</h3><p>They are deleted from the server 180 days after last use (the list on your device stays).</p>
<h2>Contact</h2><p>Bug reports, feedback and data deletion requests: ${CONTACT}</p>
<p><a href="/privacy">Privacy Policy</a></p>
</section>`),
};
// 招待ページ：アプリがあれば開き、なければ入手の案内。リストの中身は見せない
const INVITE = (code, known) => page('すてくら 招待 / Invite', known ? `<h1>すてくら</h1>
<p>処分リストの共有に招待されています。<br><span lang="en">You are invited to a shared disposal list.</span></p>
<p class="code" aria-label="招待コード ${code.split('').join(' ')}">${code}</p>
<a class="btn" href="sutekura://join/${code}">アプリで開く / Open in the app</a>
${APPSTORE ? `<a class="btn" href="${esc(APPSTORE)}">アプリを入手 / Get the app</a>` : '<p>アプリがない場合は App Store で「すてくら」を検索してください。<br><span lang="en">Not installed? Search “Sutekura” on the App Store.</span></p>'}
<p class="m">開かないときは、アプリの「共有」でこのコードを入力してください。<br><span lang="en">If the app does not open, enter this code under “Share” in the app.</span></p>`
  : `<h1>すてくら</h1><p>この招待コードは使えません。共有が終わったか、コードが作り直されました。<br><span lang="en">This invite code is no longer valid.</span></p>`);

// ════════════════════════════════════════════════════════════════
// HTTP
// ════════════════════════════════════════════════════════════════
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization, last-event-id', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
function send(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
function sendHtml(req, res, code, html, cache) {
  const body = Buffer.from(html);
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': cache, 'content-length': body.length, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(req.method === 'HEAD' ? undefined : body);
}
function readJson(req, max = 4096) {
  return new Promise((ok) => {
    let b = '';
    let big = false; // 大きすぎる送信は読み捨てて、最後に 413 を返す（途中で切ると答えが届かない）
    req.on('data', (c) => { if (big) return; b += c; if (b.length > max) { big = true; b = ''; } });
    req.on('end', () => { if (big) return ok(null); try { const v = JSON.parse(b || '{}'); ok(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); } catch { ok({}); } });
    req.on('error', () => ok({}));
  });
}

async function handle(req, res, ip, url, p) {
  if (p === '/health') return send(res, 200, { ok: true, app: 'sutekura', lists: lists.size, streams: [...streams.values()].reduce((n, s) => n + s.size, 0), apns: apns.enabled, version: SERVER_VERSION, started: STARTED_AT });
  if ((req.method === 'GET' || req.method === 'HEAD') && PAGES[p]) return sendHtml(req, res, 200, PAGES[p], 'public, max-age=3600');
  const j = /^\/j\/([A-Za-z0-9-]{1,12})$/.exec(p);
  if (j && (req.method === 'GET' || req.method === 'HEAD')) {
    if (codeBlocked(ip)) return sendHtml(req, res, 429, INVITE('', false), 'no-store');
    const code = normCode(j[1]);
    const ok = CODE_RE.test(code) && byCode.has(code);
    if (!ok) codeFailed(ip);
    return sendHtml(req, res, ok ? 200 : 404, INVITE(code, ok), 'no-store');
  }
  if (over('ip:' + ip, RATE)) return send(res, 429, { error: 'busy' });

  // ゲストを作る（ID とトークンを渡す）。同じ IP から作れるのは1時間に30まで
  if (p === '/v1/guest' && req.method === 'POST') {
    if (over('guestnew:' + ip, GUEST_NEW, 3600000)) return send(res, 429, { error: 'busy' });
    return send(res, 200, tokenPair(newGuest()));
  }
  // アクセストークンの取り直し（同じ送信のやり直しには同じ答えを返す）
  if (p === '/v1/guest/refresh' && req.method === 'POST') {
    if (over('refresh:' + ip, GUEST_NEW * 4, 3600000)) return send(res, 429, { error: 'busy' });
    const rb = (await readJson(req)) || {};
    const key = 'refresh:' + String(rb.rid || '').slice(0, 64);
    const gidR = /^r\.(g[0-9a-f]{16})\./.exec(String(rb.refresh || ''))?.[1];
    if (gidR && rb.rid) { const hit = ridGet(gidR, key); if (hit) return send(res, hit.code, hit.body); }
    const [code, body] = refreshGuest(rb.refresh);
    if (gidR && rb.rid) ridPut(gidR, key, code, body);
    return send(res, code, body);
  }
  if (!p.startsWith('/v1/')) return send(res, 404, { error: 'notFound' });

  const chk = checkToken(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (chk.err) return send(res, 401, { error: chk.err });
  const gid = chk.id, G = chk.g;
  if (over('g:' + gid, RATE_GUEST)) return send(res, 429, { error: 'busy' });
  const now = Date.now();
  if (now - (G.seen || 0) > 86400000) { G.seen = now; mark(); } // 使っていないゲストを消すための目安（1日単位）
  const b = req.method === 'POST' ? await readJson(req, 65536) : {};
  if (b === null) return send(res, 413, { error: 'tooLarge' });
  const rid = typeof b.rid === 'string' && b.rid.length >= 8 && b.rid.length <= 64 ? b.rid : null;
  if (req.method === 'POST' && !rid) return send(res, 400, { error: 'rid' }); // 書き込みにはリクエストIDが必要
  if (rid) { const hit = ridGet(gid, rid); if (hit) return send(res, hit.code, { ...hit.body, replay: true }); }
  const reply = (code, body) => { if (rid) ridPut(gid, rid, code, body); return send(res, code, body); };

  // 自分が入っている共有リストの一覧
  if (p === '/v1/lists' && req.method === 'GET') {
    const out = [...(mine.get(gid) || [])].map((id) => lists.get(id)).filter(Boolean)
      .map((L) => ({ id: L.id, code: L.code, version: L.version, muni: L.muni, items: liveItems(L).length, members: L.members.length, me: memberOf(L, gid)?.id || null, updatedAt: L.updatedAt }));
    return send(res, 200, { lists: out });
  }
  // 共有リストを作る（端末にあるリストをそのまま送ってよい）
  if (p === '/v1/lists' && req.method === 'POST') {
    if ((mine.get(gid)?.size || 0) >= MAX_MY_LISTS) return reply(409, { error: 'tooManyLists', max: MAX_MY_LISTS });
    if (lists.size >= MAX_LISTS) return reply(503, { error: 'full' });
    // 答えが届かずにやり直した作成（サーバーが再起動して rid の控えが消えていても）は、前に作ったリストを返す
    for (const id of mine.get(gid) || []) { const L0 = lists.get(id); if (L0 && L0.crid && L0.crid === rid && L0.members[0]?.gid === gid) return reply(200, { list: view(L0, gid) }); }
    if (overBudgetFor(gid, ip)) return reply(503, { error: 'full' });
    if (over('newlist:' + gid, NEW_LISTS_DAY, 86400000)) return reply(429, { error: 'busy' });
    if (over('newlistip:' + ip, NEW_LISTS_IP, 86400000)) return reply(429, { error: 'busy' });
    if (over('newlist:all', NEW_LISTS_HOUR, 3600000)) return reply(503, { error: 'full' });
    if (b.muni !== undefined && (typeof b.muni !== 'string' || !/^(\d{6})?$/.test(b.muni))) return reply(400, { error: 'muni' });
    const pickup = b.pickup === undefined ? {} : pickupFields(b.pickup);
    if (!pickup) return reply(400, { error: 'pickup' });
    const items = b.items === undefined ? [] : b.items;
    if (!Array.isArray(items) || items.length > MAX_ITEMS) return reply(400, { error: 'items' });
    const L = { id: 'L' + crypto.randomBytes(8).toString('hex'), crid: rid, cg: gid, code: newCode(), version: 1, created: now, updatedAt: now, touched: now, muni: b.muni || '', pickup: { date: '', receipt: '', ...pickup }, items: {}, seq: 0, members: [], log: [], fv: {} };
    const me = newMember(L, gid, b.label);
    L.members.push(me);
    for (const src of items) {
      const f = itemFields(src, false);
      const id = src && src.id !== undefined ? src.id : 'i' + crypto.randomBytes(6).toString('hex');
      if (!f || typeof id !== 'string' || !ITEM_RE.test(id) || L.items[id]) return reply(400, { error: 'item' });
      L.items[id] = { id, ...f, addedBy: me.id, createdAt: now, updatedAt: now, updatedBy: me.id, v: 1, o: L.seq++ };
    }
    lists.set(L.id, L); byCode.set(L.code, L.id); addMine(gid, L.id); mark();
    if (ip) listIp.set(L.id, ip);
    addUse(L, listBytes(L));
    return reply(200, { list: view(L, gid) });
  }
  // 招待コードで入る（同じ人がもう一度送っても1人分）
  if (p === '/v1/join' && req.method === 'POST') {
    if (codeBlocked(ip, gid)) return send(res, 429, { error: 'tooManyCodes' }); // コードの総当たりを止める
    const code = normCode(b.code);
    const L = CODE_RE.test(code) ? lists.get(byCode.get(code)) : null;
    if (!L) { codeFailed(ip, gid); return reply(404, { error: 'noList' }); }
    const already = memberOf(L, gid);
    if (already) return reply(200, { list: view(L, gid) });
    if (L.members.length >= MAX_MEMBERS) return reply(409, { error: 'full', max: MAX_MEMBERS });
    if ((mine.get(gid)?.size || 0) >= MAX_MY_LISTS) return reply(409, { error: 'tooManyLists', max: MAX_MY_LISTS });
    const me = newMember(L, gid, b.label);
    L.members.push(me); addMine(gid, L.id);
    commit(L, me.id, { members: L.members.map(memberOut) }, false);
    return reply(200, { list: view(L, gid) });
  }
  // このゲストのデータを消す（入っているリストからすべて抜ける）
  if (p === '/v1/guest/delete' && req.method === 'POST') {
    for (const id of [...(mine.get(gid) || [])]) { const L = lists.get(id); const m = L && memberOf(L, gid); if (m) removeMember(L, m); }
    for (const c of [...(guestStreams.get(gid) || [])]) closeStream(c, 'deleted');
    delete state.guests[gid]; ridCache.delete(gid); mark();
    return send(res, 200, { ok: true });
  }

  const m = /^\/v1\/lists\/([^/]+)(?:\/(events|poll|ops|leave|code|device|remove))?$/.exec(p);
  if (!m) return send(res, 404, { error: 'notFound' });
  const L = LIST_RE.test(m[1]) ? lists.get(m[1]) : null;
  const me = L && memberOf(L, gid);
  // 入っていないリストは、あるかどうかも教えない。リストID は推測できない長さなので、ここでは総当たりとして数えない
  // （抜けた・外されたあとの端末が何度も来ても、同じ回線の家族の招待コードを止めないため）
  if (!L || !me) return send(res, 404, { error: 'noList' });
  if (now - L.touched > 3600000) { L.touched = now; mark(); } // 開いただけでも「使っている」（1時間単位）

  // 今の形
  if (!m[2] && req.method === 'GET') return send(res, 200, { list: view(L, gid) });
  // SSE（Last-Event-ID か ?since= で続きから）
  if (m[2] === 'events' && req.method === 'GET') {
    const raw = req.headers['last-event-id'] ?? url.searchParams.get('since');
    const since = raw != null && /^\d{1,10}$/.test(String(raw).trim()) ? Number(raw) : null;
    return openStream(req, res, L, me, since);
  }
  // 長めの待ち受け：版が since より新しくなったら返す
  if (m[2] === 'poll' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    if (L.version > since) return send(res, 200, { list: view(L, gid), changed: true });
    const set = waiters.get(L.id) || new Set();
    waiters.set(L.id, set);
    let done = false;
    const stop = () => { done = true; set.delete(finish); if (!set.size && waiters.get(L.id) === set) waiters.delete(L.id); clearTimeout(t); };
    function finish() {
      if (done) return;
      stop();
      if (res.writableEnded) return;
      const L2 = lists.get(L.id); const me2 = L2 && memberOf(L2, gid);
      if (!me2) return send(res, 410, { error: 'gone' });
      send(res, 200, { list: view(L2, gid), changed: L2.version > since });
    }
    set.add(finish);
    const t = setTimeout(finish, WAIT_MS);
    res.on('close', stop);
    return;
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });

  // 書き込み（品目・市区町村・収集日）
  if (m[2] === 'ops') {
    const [code, body] = applyOps(L, me, b.base, b.ops, b.force === true);
    return reply(code, body);
  }
  // 抜ける（最後の1人が抜けたらリストを消す）
  if (m[2] === 'leave') {
    removeMember(L, me);
    return reply(200, { ok: true });
  }
  // ほかのメンバーを外す（招待コードが知らない人に知られたとき・使わなくなった端末）。外された人の端末には gone を送る
  // 外せるのは持ち主（作った人）だけ。自分を外す（抜ける）のはだれでもできる
  if (m[2] === 'remove') {
    const who = L.members.find((x) => x.id === b.member);
    if (!who) return reply(404, { error: 'noMember' });
    if (who === me) { removeMember(L, me); return reply(200, { ok: true }); }
    if (ownerOf(L) !== me) return reply(403, { error: 'notOwner' });
    removeMember(L, who, me, 'removed');
    return reply(200, { list: view(L, gid) });
  }
  // 招待コードを作り直す（前のコードは使えなくなる）
  if (m[2] === 'code') {
    byCode.delete(L.code);
    L.code = newCode(); byCode.set(L.code, L.id);
    commit(L, me.id, { code: L.code, inviteUrl: inviteUrl(L.code) }, false);
    return reply(200, { list: view(L, gid) });
  }
  // 通知先（APNs の端末トークン）の登録・解除。env：開発版のアプリは sandbox
  if (m[2] === 'device') {
    const token = String(b.token || '').toLowerCase();
    if (!/^[0-9a-f]{64,200}$/.test(token)) return reply(400, { error: 'token' });
    for (const x of L.members) x.devices = (x.devices || []).filter((d) => d.t !== token); // 同じ端末は1人分だけ
    if (b.remove !== true) {
      me.devices.push({ t: token, env: b.env === 'sandbox' ? 'sandbox' : 'production', lang: b.lang === 'en' ? 'en' : 'ja', alert: b.alert === true, at: now });
      if (me.devices.length > MAX_DEVICES) me.devices.splice(0, me.devices.length - MAX_DEVICES);
    }
    mark();
    return reply(200, { ok: true, push: apns.enabled, devices: me.devices.length });
  }
  return send(res, 404, { error: 'notFound' });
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

// 1時間ごと：180日使われていないリスト・30日たった消した品目の印・使われていないゲストを消す
function cleanup(now = Date.now()) {
  let n = 0;
  for (const L of [...lists.values()]) {
    if (now - L.touched > KEEP_MS) { deleteList(L, 'expired'); n++; continue; }
    for (const [id, it] of Object.entries(L.items)) if (it.deleted && now - it.updatedAt > TOMB_MS) { delete L.items[id]; mark(); }
  }
  for (const [gid, g] of Object.entries(state.guests)) {
    if (!mine.has(gid) && now - (g.seen || g.created || 0) > KEEP_MS) { delete state.guests[gid]; mark(); }
  }
  if (hits.size > 20000) hits.clear();
  if (codeFails.size > 20000) codeFails.clear();
  return n;
}
function persist() { try { save(); } catch (e) { console.error('save', e); } }
function persistNow() { try { save(true); } catch (e) { console.error('save', e); } }
const restored = load();
if (restored) console.log(`restored ${restored} lists`);
cleanup();
recount();
setInterval(persist, 1000).unref();
setInterval(() => cleanup(), 3600000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { persistNow(); process.exit(0); });

server.keepAliveTimeout = 65000;
if (require.main === module) server.listen(PORT, '127.0.0.1', () => console.log(`sutekura on ${PORT}${apns.enabled ? ' (APNs on)' : ' (APNs off: ' + apns.reason + ')'}`));
module.exports = {
  server, lists, byCode, state, cleanup, persist: persistNow, load, pushStats, KEEP_MS, mergeNote,
  setApns: (a) => { apns = a; }, flushPush, pushQ, streams,
  BUDGET, recount, budgetUse: () => ({ total: approxBytes, by: new Map(usedBy) }),
};
