// seolab — 検索上位のページの「形」を集めて、どんな形が上位に来やすいかを学習する係（外部ライブラリなし・Node.js 22）
//  - seed/ の検索語と上位ページの一覧（順位つき）をもとに、各ページを1件ずつゆっくり取りに行き、本文の形を数字にする
//  - 同じページは7日ごとに取り直す（更新日の変化も記録する）
//  - 分野ごとに「1〜3位に入るか」を予想するロジスティック回帰を学習し、効いている特徴を /report.json に出す
//  - 相手に負担をかけない：robots.txt を守る、1件ごとに数秒あける、同じサイトには30秒以上あける、本文は3MBまで
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT || 3110);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const SEED = path.join(__dirname, 'seed');
const UA = 'Mozilla/5.0 (compatible; seolab-research/1.0; page-structure-study)';
const GAP_MS = 1500;            // 1件ごとの間隔
const SAME_HOST_MS = 30000;     // 同じサイトへの間隔
const REFETCH_MS = 7 * 86400e3; // 取り直しの間隔
const MAX_BYTES = 1.5 * 1024 * 1024; // 大きすぎるページは途中まで（同時に取るので、メモリを食わないように）
fs.mkdirSync(DATA, { recursive: true });

// ---------- 保存 ----------
const PAGES_FILE = path.join(DATA, 'pages.json');
const BACKUP_KEY_SHA256 = '592971e21a901292939a6c71b1a33bc160398b7c2801ce8ffe293ad5fb42eca4';
const REPORT_FILE = path.join(DATA, 'report.json');
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); };
// メモリを食わないよう、保存する文章は短くする（見出し400字・書き出し150字・説明120字）
// 切り出した文字列は元のページ全体をメモリに残してしまうので、複製して切り離す（これが無いと1件ごとに約0.5MB増えていた）
const own = (t) => Buffer.from(t, 'utf8').toString('utf8');
const trimFeat = (f) => {
  if (!f) return f;
  if (f.heads) f.heads = f.heads.slice(0, 400); if (f.lead) f.lead = f.lead.slice(0, 150); if (f.desc) f.desc = f.desc.slice(0, 120);
  for (const k of Object.keys(f)) if (typeof f[k] === 'string') f[k] = own(f[k]);
  return f;
};
// ページの記録 { at, ok, err, feat, history:[{at, modified}] } は pages.json（{"url":記録,…}）に置いたままにして、
// メモリには「いつ取ったか・特徴があるか・ファイルのどこにあるか」だけを持つ（全部をメモリに載せると、9万ページほどで起動できなくなる）
// pages: url -> { at, has, v, o:位置, n:長さ, rec:まだ保存していない記録 }
const entry = (rec, o = 0, n = 0) => ({ at: rec.at, has: !!rec.feat, v: rec.feat ? rec.feat.v : 0, o, n, rec: null });
const fresh = (rec) => { const e = entry(rec); e.rec = rec; return e; };
let pagesFd = null, recBuf = Buffer.allocUnsafe(1 << 16);
function readRec(p) {
  if (p.rec) return p.rec;
  if (recBuf.length < p.n) recBuf = Buffer.allocUnsafe(p.n * 2);
  if (fs.readSync(pagesFd, recBuf, 0, p.n, p.o) !== p.n) throw new Error('pages.json が短い');
  return JSON.parse(recBuf.toString('utf8', 0, p.n));
}
// 起動時：ファイルを1MBずつ読み、1件ごとの位置を調べる
function loadPages() {
  const out = {};
  try { pagesFd = fs.openSync(PAGES_FILE, 'r'); } catch { return out; }
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    let buf = Buffer.alloc(0), base = 0, i = 0, depth = 0, str = false, esc = false, from = -1, key = null;
    for (;;) {
      const got = fs.readSync(pagesFd, chunk, 0, chunk.length, base + buf.length);
      if (!got) break;
      buf = Buffer.concat([buf, chunk.subarray(0, got)]);
      for (; i < buf.length; i++) {
        const c = buf[i];
        if (str) {
          if (esc) esc = false; else if (c === 92) esc = true;
          else if (c === 34) { str = false; if (depth === 1) { key = JSON.parse(buf.toString('utf8', from, i + 1)); from = -1; } }
        } else if (c === 34) { str = true; if (depth === 1) from = i; }
        else if (c === 123 || c === 91) { if (++depth === 2) from = i; }
        else if (c === 125 || c === 93) { if (--depth === 1) { out[key] = entry(JSON.parse(buf.toString('utf8', from, i + 1)), base + from, i + 1 - from); from = -1; } }
      }
      const keep = from >= 0 ? from : i; // 読み終えたところまで捨てる
      buf = Buffer.from(buf.subarray(keep)); base += keep; i -= keep; if (from >= 0) from = 0;
    }
  } catch (e) { console.error('pages.json の読み込みが途中で止まった', e.message); }
  return out;
}
let pages = loadPages();
// 保存済みの記録は古いファイルからそのまま写し、新しい記録だけ書き足す。書き終えてから入れ替える
function savePages() {
  const tmp = PAGES_FILE + '.tmp', fd = fs.openSync(tmp, 'w'), pos = [];
  const buf = Buffer.allocUnsafe(1 << 20); let len = 0, at = 0;
  const put = (b) => {
    if (len + b.length > buf.length) { fs.writeSync(fd, buf, 0, len); len = 0; }
    if (b.length > buf.length) fs.writeSync(fd, b); else { b.copy(buf, len); len += b.length; }
    at += b.length;
  };
  const win = Buffer.allocUnsafe(1 << 20); let wo = 0, wn = 0;
  const old = (p) => {
    if (p.n > win.length) return Buffer.from(JSON.stringify(readRec(p)));
    if (p.o < wo || p.o + p.n > wo + wn) { wo = p.o; wn = fs.readSync(pagesFd, win, 0, win.length, wo); if (wn < p.n) throw new Error('pages.json が短い'); }
    return win.subarray(p.o - wo, p.o - wo + p.n);
  };
  try {
    let sep = '{';
    for (const k in pages) {
      const p = pages[k];
      put(Buffer.from(sep + JSON.stringify(k) + ':')); sep = ',';
      const b = p.rec ? Buffer.from(JSON.stringify(p.rec)) : old(p);
      pos.push(at, b.length); put(b);
    }
    put(Buffer.from(sep === '{' ? '{}' : '}'));
    if (len) fs.writeSync(fd, buf, 0, len);
  } finally { fs.closeSync(fd); }
  if (pagesFd !== null) { fs.closeSync(pagesFd); pagesFd = null; }
  try { fs.renameSync(tmp, PAGES_FILE); } finally { pagesFd = fs.openSync(PAGES_FILE, 'r'); }
  let j = 0; for (const k in pages) { const p = pages[k]; p.o = pos[j++]; p.n = pos[j++]; p.rec = null; }
}
let report = readJSON(REPORT_FILE, null);

// ---------- 検索語と順位（seed/*.json.gz をすべて読む。同じ検索語は新しいファイルを優先） ----------
// 新しい検索データはリポジトリ直下の seeds/seolab/ に置く。apps/seolab の外なので、追加してもサーバーは再起動せず、5分ごとの見回りで読み込む
const SEED2 = path.join(__dirname, '..', '..', 'seeds', 'seolab');
const seedFiles = () => [SEED, SEED2].flatMap((d) => { try { return fs.readdirSync(d).filter((x) => x.endsWith('.json.gz')).map((x) => ({ n: x, p: path.join(d, x) })); } catch { return []; } }).sort((a, b) => (a.n < b.n ? -1 : a.n > b.n ? 1 : 0));
const seedSig = () => seedFiles().map((f) => { try { return f.n + ':' + fs.statSync(f.p).size; } catch { return f.n; } }).join('|');
function loadSeed() {
  const byQ = new Map();
  for (const f of seedFiles()) {
    try {
      const d = JSON.parse(zlib.gunzipSync(fs.readFileSync(f.p)).toString('utf8'));
      for (const it of d.items) byQ.set(it.f + '\t' + it.q, { ...it, collected: d.collected });
    } catch (e) { console.error('seed 読み込み失敗', f.n, e.message); }
  }
  return [...byQ.values()];
}
let seed = loadSeed(), seedMark = seedSig();
setInterval(() => {
  try {
    const m = seedSig();
    if (m === seedMark) return;
    seed = loadSeed(); seedMark = m;
    console.log('seed 再読み込み', seed.length);
  } catch { /* 次の回に */ }
}, 5 * 60e3).unref();
let urlCache = null, urlSeed = null; // 毎回作り直すと重いので、seed が変わるまで使い回す
const allUrls = () => (urlSeed === seed && urlCache) || ((urlSeed = seed), (urlCache = [...new Set(seed.flatMap((it) => it.r.map((r) => r[1])))]));

// ---------- robots.txt ----------
const robots = new Map(); // host -> { at, rules:[{allow, path}] }
async function allowed(u) {
  const { protocol, host, pathname, search } = new URL(u);
  let r = robots.get(host);
  if (!r || Date.now() - r.at > 86400e3) {
    r = { at: Date.now(), rules: [] };
    try {
      const res = await fetch(`${protocol}//${host}/robots.txt`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        let mine = false;
        for (const line of (await res.text()).split(/\r?\n/)) {
          const [k, ...v] = line.split(':'); const key = k.trim().toLowerCase(); const val = v.join(':').trim();
          if (key === 'user-agent') mine = val === '*' || /seolab/i.test(val);
          else if (mine && (key === 'disallow' || key === 'allow') && val) r.rules.push({ allow: key === 'allow', path: val });
        }
      }
    } catch { /* robots.txt が取れないときは許可とみなす */ }
    robots.set(host, r);
  }
  const p = pathname + search;
  let best = null;
  for (const x of r.rules) {
    const re = new RegExp('^' + x.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(p) && (!best || x.path.length > best.path.length)) best = x;
  }
  return !best || best.allow;
}

// ---------- ページの形を数字にする ----------
const count = (h, re) => (h.match(re) || []).length;
function features(url, html) {
  const title = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
  const ld = (html.match(/<script[^>]+application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || []).join(' ');
  const body = html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
  const mainM = body.match(/<article[\s\S]*<\/article>/i) || body.match(/<main[\s\S]*<\/main>/i);
  const main = mainM ? mainM[0] : body;
  const text = main.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, '');
  const host = new URL(url).host;
  const links = main.match(/<a\s[^>]*href=["']([^"']+)/gi) || [];
  const out = links.filter((a) => /https?:\/\//.test(a) && !a.includes(host)).length;
  const dates = [...html.matchAll(/(?:article:(?:published|modified)_time|datePublished|dateModified)["']?\s*(?:content=|:)\s*["']([0-9]{4}-[0-9]{2}-[0-9]{2})/gi)].map((m) => m[1]).sort();
  const strip = (h) => h.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  const heads = (main.match(/<h[23][^>]*>[\s\S]*?<\/h[23]>/gi) || []).map(strip).join(' / ').slice(0, 1500);
  const desc = ((html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)/i) || [])[1] || '').slice(0, 300);
  // v2：Google の公式ガイドライン由来と、読み手の心理（クリック・読みやすさ）由来の特徴
  const imgs = main.match(/<img\s[^>]*>/gi) || [];
  const outA = links.filter((a) => /https?:\/\//.test(a) && !a.includes(host));
  const outTags = main.match(/<a\s[^>]*>/gi) || [];
  const extTags = outTags.filter((a) => /href=["']https?:\/\//i.test(a) && !a.includes(host));
  const h1 = strip((main.match(/<h1[^>]*>[\s\S]*?<\/h1>/i) || body.match(/<h1[^>]*>[\s\S]*?<\/h1>/i) || [''])[0]);
  const bg = (t) => { t = (t || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ''); const b = new Set(); for (let i = 0; i < t.length - 1; i++) b.add(t.slice(i, i + 2)); return b; };
  const tb = bg(title), hb = bg(h1);
  const paras = (main.match(/<p[\s>][\s\S]*?<\/p>/gi) || []).map((x) => strip(x).replace(/\s+/g, '').length).filter((n) => n > 0);
  const g2 = {
    v: 2,
    author: /rel=["']author|class=["'][^"']*(author|byline|writer|profile)|著者|執筆者|監修|ライター|"author"\s*:/i.test(html) ? 1 : 0,
    time_tag: /<time[\s>]/i.test(main) ? 1 : 0,
    article_ld: /"@type"\s*:\s*"(Article|NewsArticle|BlogPosting)"/.test(ld) ? 1 : 0,
    review_ld: /"@type"\s*:\s*"(Review|Product|AggregateRating)"/.test(ld) ? 1 : 0,
    img_alt: imgs.length ? imgs.filter((t) => /alt=["'][^"']+["']/i.test(t)).length / imgs.length : -1,
    h1_title: tb.size && hb.size ? [...hb].filter((x) => tb.has(x)).length / hb.size : 0,
    sponsored: extTags.length ? extTags.filter((t) => /rel=["'][^"']*(nofollow|sponsored)/i.test(t)).length / extTags.length : 0,
    ads: Math.min(30, count(html, /adsbygoogle|googletag\.|amazon-adsystem|a8\.net|af\.moshimo|valuecommerce|rentracks|afi-b\.com/gi)),
    cite_official: outA.some((a) => /\.go\.jp|\.gov|\.ac\.jp|\.lg\.jp|\.or\.jp/i.test(a)) ? 1 : 0,
    title_bracket: /[【】「」『』\[\]]/.test(title) ? 1 : 0,
    title_power: /最強|最新|完全|徹底|必見|決定版|保存版|完全版|わかりやすく|初心者/.test(title) ? 1 : 0,
    title_neg: /注意|危険|失敗|後悔|ダメ|NG|やめ|損|しないで|知らないと/.test(title) ? 1 : 0,
    para_avg: paras.length ? paras.reduce((a, c) => a + c, 0) / paras.length : 0,
    lead_num: /\d/.test(text.slice(0, 150)) ? 1 : 0,
  };
  return {
    ...g2, title, title_len: title.length, heads, lead: text.slice(0, 400), desc, desc_len: desc.length,
    title_num: /\d/.test(title) ? 1 : 0, title_year: /20\d\d/.test(title) ? 1 : 0,
    title_q: /[？?]|とは|どっち|いつ|違い|何回|何分|方法|やり方/.test(title) ? 1 : 0,
    title_list: /\d+選|ランキング|おすすめ/.test(title) ? 1 : 0,
    has_main: mainM ? 1 : 0, chars: text.length,
    h2: count(main, /<h2[\s>]/gi), h3: count(main, /<h3[\s>]/gi), table: count(main, /<table[\s>]/gi),
    img: count(main, /<img[\s>]/gi), svg: count(main, /<svg[\s>]/gi), li: count(main, /<li[\s>]/gi),
    video: count(main, /<(video|iframe)[\s>]/gi), links_out: out, links_in: links.length - out,
    faq: /FAQPage/.test(ld) ? 1 : 0, howto: /HowTo/.test(ld) ? 1 : 0,
    published: dates[0] || '', modified: dates[dates.length - 1] || '',
  };
}
function decode(buf, ctype) {
  let cs = (/charset=([\w-]+)/i.exec(ctype || '') || [])[1];
  if (!cs) cs = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4000).toString('latin1')) || [])[1];
  cs = (cs || 'utf-8').toLowerCase().replace(/^(x-)?sjis$|^shift-jis$|^ms932$|^windows-31j$/, 'shift_jis');
  try { return new TextDecoder(cs).decode(buf); } catch { return buf.toString('utf8'); }
}

// サーバー全体のメモリ（MB）。上限を決めるときの目安
function hostMem() {
  try {
    const m = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').map((l) => l.split(/:\s+/)).filter((x) => x.length === 2).map(([k, v]) => [k, Math.round(parseInt(v, 10) / 1024)]));
    return { total: m.MemTotal, available: m.MemAvailable, swap_total: m.SwapTotal, swap_free: m.SwapFree };
  } catch { return null; }
}

// ---------- 取りに行く係（ずっと少しずつ動く） ----------
const lastHost = new Map();
let crawlState = { running: false, last: null, fetched: 0, skipped: 0, errors: 0 };
let dirty = 0;
function nextUrl() {
  const now = Date.now();
  let pick = null;
  for (const u of allUrls()) {
    const p = pages[u];
    if (p && now - p.at < REFETCH_MS && !(p.has && p.v !== 2)) continue; // 古い形の特徴は取り直す
    let host; try { host = new URL(u).host; } catch { continue; }
    if (now - (lastHost.get(host) || 0) < SAME_HOST_MS) continue;
    if (!p) return u;               // まだ取っていないものを先に
    if (!pick || p.at < pages[pick].at) pick = u;
  }
  return pick;
}
async function crawlOne() {
  const u = nextUrl();
  if (!u) return false;
  const host = new URL(u).host;
  lastHost.set(host, Date.now());
  const prev = pages[u] ? readRec(pages[u]) : { history: [] };
  const rec = { at: Date.now(), ok: 0, history: prev.history || [] };
  try {
    if (!(await allowed(u))) { rec.err = 'robots'; crawlState.skipped++; }
    else {
      const res = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok) rec.err = 'http' + res.status;
      else if (!/html/i.test(ct)) rec.err = 'nothtml';
      else if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) rec.err = 'big';
      else {
        const buf = Buffer.from(await res.arrayBuffer()).subarray(0, MAX_BYTES);
        rec.feat = trimFeat(features(u, decode(buf, ct)));
        rec.ok = 1;
        const h = rec.history;
        if (!h.length || h[h.length - 1].modified !== rec.feat.modified) h.push({ at: new Date().toISOString().slice(0, 10), modified: rec.feat.modified, chars: rec.feat.chars });
        if (h.length > 30) h.splice(0, h.length - 30);
        crawlState.fetched++;
      }
    }
  } catch (e) { rec.err = e.name || 'error'; crawlState.errors++; }
  if (!rec.ok && prev.feat) rec.feat = prev.feat; // 取れなかったときは前回の形を残す
  pages[u] = fresh(rec);
  crawlState.last = new Date().toISOString();
  if (rec.ok && crawlState.fetched % 3000 === 0) setTimeout(() => train().catch(() => {}), 1000); // 3000件ごとに学習し直す
  if (++dirty >= 100) { savePages(); dirty = 0; }
  return true;
}
async function crawlLoop() {
  crawlState.running = true;
  for (;;) {
    if (training) { await new Promise((r) => setTimeout(r, 1000)); continue; } // 学習中は取りに行かない（メモリを増やさない）
    let did = false;
    try { did = await crawlOne(); } catch { /* 次へ */ }
    await new Promise((r) => setTimeout(r, did ? GAP_MS : 60000));
  }
}

// ---------- 学習 ----------
// 学習の合間に、ほかの応答（/health など）を通す。長く止まると見張り（watchdog.sh）に再起動されてしまう
let training = false, lastTick = 0;
const tick = () => new Promise((r) => setImmediate(() => { lastTick = Date.now(); r(); }));
const due = () => Date.now() - lastTick > 200;
// いろいろな方式を同じ答え合わせで比べ、いちばん当たるものと、全部を合わせた多数決を出す
//  ロジスティック回帰 / 勾配ブースティング木 / LambdaMART（並び順を学ぶ） / ランダムフォレスト / k近傍法 / アンサンブル
const FEATS = ['log_chars', 'h2', 'h3', 'table', 'img', 'svg', 'li', 'video', 'links_out', 'title_len', 'title_num', 'title_year', 'title_q', 'title_list', 'desc_len', 'faq', 'howto', 'fresh_90d', 'age_days', 'site_strength', 'q_in_title', 'q_all_in_title', 'q_in_heads', 'q_in_lead', 'q_in_desc', 'author', 'time_tag', 'article_ld', 'review_ld', 'img_alt', 'h1_title', 'sponsored', 'ads', 'cite_official', 'title_bracket', 'title_power', 'title_neg', 'para_avg', 'lead_num', 'bg_title', 'bg_lead', 'bg_heads', 'bg_desc', 'jac_title'];
const V2 = ['author', 'time_tag', 'article_ld', 'review_ld', 'img_alt', 'h1_title', 'sponsored', 'ads', 'cite_official', 'title_bracket', 'title_power', 'title_neg', 'para_avg', 'lead_num'];
const JP = /[ぁ-んァ-ン]/;
const norm = (t) => (t || '').normalize('NFKC').toLowerCase();
const words = (q) => norm(q).split(/\s+/).filter(Boolean);
const share = (w, t) => (w.length ? w.filter((x) => t.includes(x)).length / w.length : 0);
// 言葉の近さ：検索語を2文字ずつに切り、そのうち何割が相手の文に出てくるか（語順違い・言いかえの一部も拾う）
const bigrams = (t) => { t = norm(t).replace(/\s+/g, ''); const b = new Set(); for (let i = 0; i < t.length - 1; i++) b.add(t.slice(i, i + 2)); return b; };
const bgShare = (qb, t) => { if (!qb.size) return 0; const tb = bigrams(t); let n = 0; for (const x of qb) if (tb.has(x)) n++; return n / qb.size; };
const jaccard = (qb, t) => { const tb = bigrams(t); let n = 0; for (const x of qb) if (tb.has(x)) n++; const u = qb.size + tb.size - n; return u ? n / u : 0; };
function vec(f, collected, strength, q) {
  const ref = Date.parse(collected || '2026-12-23');
  const mod = Date.parse(f.modified || '') || NaN;
  const age = Number.isFinite(mod) ? Math.max(0, (ref - mod) / 86400e3) : 730;
  const w = words(q), t = norm(f.title), qb = bigrams(q);
  return {
    log_chars: Math.log10(1 + f.chars), h2: Math.min(f.h2, 40), h3: Math.min(f.h3, 60), table: Math.min(f.table, 10),
    img: Math.min(f.img, 100), svg: Math.min(f.svg, 50), li: Math.min(f.li, 300), video: Math.min(f.video, 10),
    links_out: Math.min(f.links_out, 100), title_len: Math.min(f.title_len, 100), title_num: f.title_num, title_year: f.title_year,
    title_q: f.title_q, title_list: f.title_list, desc_len: Math.min(f.desc_len || 0, 300), faq: f.faq, howto: f.howto,
    fresh_90d: age <= 90 ? 1 : 0, age_days: Math.min(age, 1500) / 365, site_strength: strength,
    q_in_title: share(w, t), q_all_in_title: w.length && share(w, t) === 1 ? 1 : 0,
    q_in_heads: share(w, norm(f.heads)), q_in_lead: share(w, norm(f.lead)), q_in_desc: share(w, norm(f.desc)),
    bg_title: bgShare(qb, f.title), bg_lead: bgShare(qb, f.lead), bg_heads: bgShare(qb, f.heads), bg_desc: bgShare(qb, f.desc), jac_title: jaccard(qb, f.title),
    // v2 の特徴は、まだ取り直していないページでは -1（わからない）にする
    ...Object.fromEntries(V2.map((k) => [k, f.v === 2 ? (k === 'para_avg' ? Math.min(f[k], 600) / 100 : k === 'ads' ? f[k] : f[k]) : -1])),
  };
}
// サイトの強さの目安：そのサイトが上位10件に出た検索語の数（自分の検索語の分は引く）
function hostCounts() {
  const c = new Map();
  for (const it of seed) for (const h of new Set(it.r.map((r) => { try { return new URL(r[1]).host; } catch { return ''; } }))) c.set(h, (c.get(h) || 0) + 1);
  return c;
}
const grade = (rank) => (rank <= 3 ? 3 : rank <= 6 ? 2 : rank <= 8 ? 1 : 0);
let rowsQC = null;
async function rows(field) {
  const out = [], hc = hostCounts();
  const big = (t) => { t = norm(t).replace(/\s+/g, ''); const b = new Set(); for (let i = 0; i < t.length - 1; i++) b.add(t.slice(i, i + 2)); return b; };
  rowsQC = rowsQC || {};
  const qc = (rowsQC[field] = { queries: 0, used: 0, offtopic: 0, too_few_pages: 0 });
  for (const it of seed) {
    if (field && it.f !== field) continue;
    qc.queries++;
    // 品質チェック：日本語のページが4件未満の検索語は使わない。
    // 意味違い対策：取れた上位5件のタイトルに検索語の文字（2文字の並び）が1つも入っていなければ使わない
    if (due()) await tick();
    const got = [];
    for (const [rank, u] of it.r) { const p = pages[u], feat = p && p.has && readRec(p).feat; if (feat && JP.test(feat.title)) got.push([rank, u, feat]); }
    if (got.length < 4) { qc.too_few_pages++; continue; }
    const qb = big(it.q);
    const hit = got.slice(0, 5).filter(([, , feat]) => [...big(feat.title)].some((b) => qb.has(b))).length;
    if (hit === 0) { qc.offtopic++; continue; }
    qc.used++;
    for (const [rank, u, feat] of got) {
      const host = new URL(u).host;
      out.push({ y: rank <= 3 ? 1 : 0, rel: grade(rank), rank, g: it.g, q: it.q, host, x: vec(feat, it.collected, Math.log2(1 + Math.max(0, (hc.get(host) || 1) - 1)), it.q) });
    }
  }
  return out;
}
function standardizer(data) {
  const mu = FEATS.map((f) => data.reduce((s, r) => s + r.x[f], 0) / data.length);
  const sd = FEATS.map((f, i) => Math.sqrt(data.reduce((s, r) => s + (r.x[f] - mu[i]) ** 2, 0) / data.length) || 1);
  return (r) => FEATS.map((f, i) => (r.x[f] - mu[i]) / sd[i]);
}
let seedR = 12345;
const rnd = () => ((seedR = (seedR * 1103515245 + 12345) % 2147483648) / 2147483648);

// ロジスティック回帰（向きを読む用）
async function fitLogistic(data, iters = 600, lr = 0.1, l2 = 0.01) {
  const z = standardizer(data), X = data.map(z), k = FEATS.length, w = new Array(k).fill(0); let b = 0;
  for (let t = 0; t < iters; t++) {
    if (due()) await tick();
    const gw = new Array(k).fill(0); let gb = 0;
    for (let n = 0; n < X.length; n++) { const e = 1 / (1 + Math.exp(-(b + X[n].reduce((s, v, i) => s + v * w[i], 0)))) - data[n].y; gb += e; for (let i = 0; i < k; i++) gw[i] += e * X[n][i]; }
    b -= lr * gb / X.length; for (let i = 0; i < k; i++) w[i] -= lr * (gw[i] / X.length + l2 * w[i]);
  }
  return { w, predict: (r) => b + z(r).reduce((s, v, i) => s + v * w[i], 0) };
}

// 木の共通部品（ヒストグラム方式）
function binner(data, bins = 24) {
  const n = data.length;
  const edges = FEATS.map((f) => { const v = data.map((r) => r.x[f]).sort((a, c) => a - c); return [...new Set(Array.from({ length: bins - 1 }, (_, i) => v[Math.floor(((i + 1) * n) / bins)]))]; });
  const binOf = (fi, v) => { const e = edges[fi]; let lo = 0, hi = e.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v <= e[m]) hi = m; else lo = m + 1; } return lo; };
  return { edges, bin: (r) => FEATS.map((f, i) => binOf(i, r.x[f])) };
}
function buildTree(B, g, h, rows, edges, { depth, minLeaf, mtry = 0, gainBy }) {
  const k = FEATS.length;
  const build = (rs, d) => {
    let G = 0, H = 0; for (const i of rs) { G += g[i]; H += h[i]; }
    const leaf = { v: -G / (H + 1) };
    if (d >= depth || rs.length < 2 * minLeaf) return leaf;
    let feats = [...Array(k).keys()];
    if (mtry) { for (let i = k - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [feats[i], feats[j]] = [feats[j], feats[i]]; } feats = feats.slice(0, mtry); }
    let best = null;
    for (const fi of feats) {
      const nb = edges[fi].length + 1, hg = new Float64Array(nb), hh = new Float64Array(nb), hc = new Int32Array(nb);
      for (const i of rs) { const b = B[i][fi]; hg[b] += g[i]; hh[b] += h[i]; hc[b]++; }
      let gl = 0, hl = 0, cl = 0;
      for (let b = 0; b < nb - 1; b++) {
        gl += hg[b]; hl += hh[b]; cl += hc[b];
        if (cl < minLeaf || rs.length - cl < minLeaf) continue;
        const gain = (gl * gl) / (hl + 1) + ((G - gl) ** 2) / (H - hl + 1) - (G * G) / (H + 1);
        if (!best || gain > best.gain) best = { fi, b, gain };
      }
    }
    if (!best || best.gain <= 1e-9) return leaf;
    if (gainBy) gainBy[best.fi] += best.gain;
    const L = [], R = []; for (const i of rs) (B[i][best.fi] <= best.b ? L : R).push(i);
    return { fi: best.fi, b: best.b, l: build(L, d + 1), r: build(R, d + 1) };
  };
  return build(rows, 0);
}
const walk = (nd, bi) => { while (nd.fi !== undefined) nd = bi[nd.fi] <= nd.b ? nd.l : nd.r; return nd.v; };
const importance = (gainBy) => { const t = gainBy.reduce((s, v) => s + v, 0) || 1; return FEATS.map((f, i) => [f, Number((100 * gainBy[i] / t).toFixed(1))]).sort((a, c) => c[1] - a[1]); };

// 勾配ブースティング木（1〜3位に入るかを当てる）
async function fitGBDT(data, { trees = 250, depth = 3, lr = 0.08, minLeaf = 25, sub = 0.8 } = {}) {
  const bn = binner(data), B = data.map(bn.bin), n = data.length, gainBy = new Array(FEATS.length).fill(0);
  const p0 = Math.min(0.99, Math.max(0.01, data.reduce((s, r) => s + r.y, 0) / n)), base = Math.log(p0 / (1 - p0));
  const F = new Array(n).fill(base), forest = [];
  for (let t = 0; t < trees; t++) {
    if (due()) await tick();
    const g = new Array(n), h = new Array(n);
    for (let i = 0; i < n; i++) { const p = 1 / (1 + Math.exp(-F[i])); g[i] = p - data[i].y; h[i] = Math.max(p * (1 - p), 1e-6); }
    const idx = []; for (let i = 0; i < n; i++) if (rnd() < sub) idx.push(i);
    const tr = buildTree(B, g, h, idx, bn.edges, { depth, minLeaf, gainBy });
    for (let i = 0; i < n; i++) F[i] += lr * walk(tr, B[i]);
    forest.push(tr);
  }
  return { importance: importance(gainBy), predict: (r) => { const bi = bn.bin(r); let z = base; for (const tr of forest) z += lr * walk(tr, bi); return z; } };
}

// LambdaMART（同じ検索語の中での並び順そのものを学ぶ。NDCG を直接よくする）
async function fitLambdaMART(data, { trees = 200, depth = 3, lr = 0.08, minLeaf = 20 } = {}) {
  const bn = binner(data), B = data.map(bn.bin), n = data.length, gainBy = new Array(FEATS.length).fill(0);
  const groups = new Map(); data.forEach((r, i) => { if (!groups.has(r.q)) groups.set(r.q, []); groups.get(r.q).push(i); });
  const G = [...groups.values()].filter((ix) => ix.length >= 2);
  const F = new Array(n).fill(0), forest = [];
  const gain = (rel) => (2 ** rel - 1), disc = (pos) => 1 / Math.log2(pos + 2);
  for (let t = 0; t < trees; t++) {
    if (due()) await tick();
    const g = new Array(n).fill(0), h = new Array(n).fill(0);
    for (const ix of G) {
      const order = [...ix].sort((a, c) => F[c] - F[a]); const pos = new Map(order.map((i, p) => [i, p]));
      const ideal = [...ix].map((i) => data[i].rel).sort((a, c) => c - a).reduce((s, rel, p) => s + gain(rel) * disc(p), 0) || 1;
      for (const i of ix) for (const j of ix) {
        if (data[i].rel <= data[j].rel) continue;
        const dN = Math.abs((gain(data[i].rel) - gain(data[j].rel)) * (disc(pos.get(i)) - disc(pos.get(j)))) / ideal;
        const rho = 1 / (1 + Math.exp(F[i] - F[j]));
        g[i] -= rho * dN; g[j] += rho * dN; const hw = Math.max(rho * (1 - rho) * dN, 1e-9); h[i] += hw; h[j] += hw;
      }
    }
    const tr = buildTree(B, g, h, [...Array(n).keys()], bn.edges, { depth, minLeaf, gainBy });
    for (let i = 0; i < n; i++) F[i] += lr * walk(tr, B[i]);
    forest.push(tr);
  }
  return { importance: importance(gainBy), predict: (r) => { const bi = bn.bin(r); let z = 0; for (const tr of forest) z += lr * walk(tr, bi); return z; } };
}

// ランダムフォレスト（たくさんの深い木の多数決。特徴は毎回ランダムに一部だけ見る）
async function fitForest(data, { trees = 120, depth = 8, minLeaf = 8 } = {}) {
  const bn = binner(data), B = data.map(bn.bin), n = data.length, gainBy = new Array(FEATS.length).fill(0);
  const p0 = data.reduce((s, r) => s + r.y, 0) / n, g = data.map((r) => p0 - r.y), h = new Array(n).fill(1), forest = [];
  const mtry = Math.max(2, Math.round(Math.sqrt(FEATS.length)));
  for (let t = 0; t < trees; t++) {
    if (due()) await tick();
    const idx = Array.from({ length: n }, () => Math.floor(rnd() * n));
    forest.push(buildTree(B, g, h, idx, bn.edges, { depth, minLeaf, mtry, gainBy }));
  }
  return { importance: importance(gainBy), predict: (r) => { const bi = bn.bin(r); return p0 + forest.reduce((s, tr) => s + walk(tr, bi), 0) / forest.length; } };
}

// k近傍法（上位のページにどれだけ似ているか）
function fitKNN(all, k = 25) {
  // 重いので、学習用は最大2,500件に間引く
  const data = all.length > 2500 ? all.filter((_, i) => i % Math.ceil(all.length / 2500) === 0) : all;
  const z = standardizer(data), X = data.map(z);
  return { predict: (r) => { const v = z(r); const d = X.map((x, i) => [x.reduce((s, a, j) => s + (a - v[j]) ** 2, 0), data[i].y]).sort((a, c) => a[0] - c[0]).slice(0, k); return d.reduce((s, e) => s + e[1], 0) / k; } };
}

function auc(data, predict) {
  const s = data.map((r) => [predict(r), r.y]).sort((a, c) => a[0] - c[0]);
  let pos = 0, neg = 0, sum = 0; s.forEach(([, y], i) => { if (y) { pos++; sum += i + 1; } else neg++; });
  return pos && neg ? (sum - pos * (pos + 1) / 2) / (pos * neg) : null;
}
// 検索語ごとに並べ替えて、上位3件の並びがどれだけ正しいか（NDCG@3。1.0なら完璧）
function ndcg3(data, predict) {
  const groups = new Map(); for (const r of data) { if (!groups.has(r.q)) groups.set(r.q, []); groups.get(r.q).push(r); }
  let s = 0, c = 0;
  for (const rs of groups.values()) {
    if (rs.length < 3) continue;
    const dcg = (list) => list.slice(0, 3).reduce((a, r, p) => a + (2 ** r.rel - 1) / Math.log2(p + 2), 0);
    const ideal = dcg([...rs].sort((a, c2) => c2.rel - a.rel)); if (!ideal) continue;
    s += dcg([...rs].sort((a, c2) => predict(c2) - predict(a))) / ideal; c++;
  }
  return c ? s / c : null;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const r3 = (v) => (v == null ? null : Number(v.toFixed(3)));
function rankScaler(data, predict) { const v = data.map(predict).sort((a, c) => a - c); return (r, p = predict(r)) => { let lo = 0, hi = v.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v[m] < p) lo = m + 1; else hi = m; } return lo / v.length; }; }
const MODELS = { logistic: fitLogistic, gbdt: fitGBDT, lambdamart: fitLambdaMART, forest: fitForest, knn: fitKNN };

// 採点の前に、予測を1ページ1回だけ計算しておく（並べ替えのたびに計算し直すと、knn などで何分も応答できなくなる）
async function scored(data, predict) {
  const m = new Map();
  for (const r of data) { m.set(r, predict(r)); if (due()) await tick(); }
  return (r) => m.get(r);
}
async function train() {
  if (training) return; training = true;
  try { await trainInner(); } finally { training = false; }
}
async function trainInner() {
  const fields = [...new Set(seed.map((it) => it.f))];
  const out = { trained_at: new Date().toISOString(), pages_total: allUrls().length, pages_done: Object.values(pages).filter((p) => p.has).length, models: Object.keys(MODELS).concat('ensemble'), fields: {} };
  for (const f of fields) {
    await tick();
    const data = await rows(f);
    if (data.length < 150) { out.fields[f] = { rows: data.length, note: 'データが少ないので学習していません（150件から）' }; continue; }
    // 検索語ごとに分けて、5分の1を答え合わせ用に取っておく
    const isTest = (q) => [...q].reduce((s, c) => s + c.charCodeAt(0), 0) % 5 === 0;
    const trainSet = data.filter((r) => !isTest(r.q)), testSet = data.filter((r) => isTest(r.q));
    const scores = {}, fitted = {};
    for (const [name, fit] of Object.entries(MODELS)) {
      await tick();
      const t0 = Date.now(); const m = await fit(trainSet); fitted[name] = m;
      const pr = await scored(testSet, m.predict);
      scores[name] = { test_auc: r3(auc(testSet, pr)), test_ndcg3: r3(ndcg3(testSet, pr)), sec: (Date.now() - t0) / 1000 };
    }
    // アンサンブル：木の3つ（gbdt・lambdamart・forest）の順位を平均する
    const sc = [];
    for (const nm of ['gbdt', 'lambdamart', 'forest']) {
      const scale = rankScaler(trainSet, await scored(trainSet, fitted[nm].predict)), pr = await scored(testSet, fitted[nm].predict);
      sc.push(await scored(testSet, (r) => scale(r, pr(r))));
    }
    const ens = (r) => sc.reduce((s, fn) => s + fn(r), 0) / sc.length;
    scores.ensemble = { test_auc: r3(auc(testSet, ens)), test_ndcg3: r3(ndcg3(testSet, ens)) };
    // 比べる基準：でたらめに並べた場合（20回の平均）。これを上回らないと意味がない
    { const rs = new Map(testSet.map((r) => [r, 0])); let a = 0, nd = 0; for (let t = 0; t < 20; t++) { if (due()) await tick(); for (const r of testSet) rs.set(r, rnd()); a += auc(testSet, (r) => rs.get(r)); nd += ndcg3(testSet, (r) => rs.get(r)); } scores.random_baseline = { test_auc: r3(a / 20), test_ndcg3: r3(nd / 20) }; }
    const best = Object.entries(scores).filter(([k]) => k !== 'random_baseline').sort((a, c) => (c[1].test_ndcg3 || 0) - (a[1].test_ndcg3 || 0))[0][0];
    // 読み取り用は全データで学習し直す
    const lr = await fitLogistic(data), gb = await fitGBDT(data), lm = await fitLambdaMART(data);
    await tick();
    const top = data.filter((r) => r.y), low = data.filter((r) => r.rank >= 7);
    const groups = {};
    for (const g of [...new Set(data.map((r) => r.g))]) {
      const d = data.filter((r) => r.g === g), t = d.filter((r) => r.y), l = d.filter((r) => r.rank >= 7);
      const pct = (a, k) => (a.length ? Math.round(100 * a.filter((r) => r.x[k]).length / a.length) : null);
      groups[g || '-'] = { rows: d.length, chars: [median(t.map((r) => Math.round(10 ** r.x.log_chars))), median(l.map((r) => Math.round(10 ** r.x.log_chars)))], fresh90_pct: [pct(t, 'fresh_90d'), pct(l, 'fresh_90d')], title_q_pct: [pct(t, 'title_q'), pct(l, 'title_q')], q_all_in_title_pct: [pct(t, 'q_all_in_title'), pct(l, 'q_all_in_title')] };
    }
    const hosts = {}; for (const r of top) hosts[r.host] = (hosts[r.host] || 0) + 1;
    out.fields[f] = {
      quality: rowsQC && rowsQC[f], rows: data.length, top3: top.length, queries: new Set(data.map((r) => r.q)).size,
      // 答え合わせ：AUC（0.5=当てずっぽう、1.0=全部当たり）と NDCG@3（検索語ごとの上位3件の並びの正しさ）
      scores, best_model: best,
      importance_gbdt: gb.importance, importance_lambdamart: lm.importance,
      // 標準化した係数：正なら「多い・ある方が1〜3位に入りやすい」
      weights: FEATS.map((nm, i) => [nm, Number(lr.w[i].toFixed(3))]).sort((a, c) => Math.abs(c[1]) - Math.abs(a[1])),
      medians: Object.fromEntries(FEATS.map((nm) => [nm, [median(top.map((r) => r.x[nm])), median(low.map((r) => r.x[nm]))]])),
      groups, top_hosts: Object.entries(hosts).sort((a, c) => c[1] - a[1]).slice(0, 15),
    };
  }
  report = out;
  writeJSON(REPORT_FILE, report);
}

// ---------- 画面 ----------
function start() {

// ---------- 進み具合のページ ----------
const GOAL = 2000; // 研究として必要な検索語の数（1分野あたり）
const NAMES = { movie: '映画', game: 'ゲーム', beauty: '美容', kdrama: '韓国ドラマ', vtuber: 'VTuber', anime: 'アニメ' };
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function progressHtml() {
  const fields = [...new Set(seed.map((it) => it.f))];
  const pct = (a, b) => (b ? Math.min(100, Math.round((100 * a) / b)) : 0);
  const bar = (v, label) => `<div class="bar"><i style="width:${v}%"></i></div><small>${label}</small>`;
  let tq = 0, tu = 0;
  const rowsHtml = fields.map((f) => {
    const its = seed.filter((it) => it.f === f), urls = new Set(its.flatMap((it) => it.r.map((r) => r[1])));
    let done = 0; for (const x of urls) if (pages[x]) done++;
    const rep = (report && report.fields && report.fields[f]) || {}, q = rep.quality || {}, used = q.used || 0;
    tq += its.length; tu += used;
    const sc = rep.scores || {}, best = rep.best_model, b = best && sc[best], base = sc.random_baseline;
    const lift = b && base && b.test_ndcg3 != null ? `${best}：${b.test_ndcg3}（でたらめ ${base.test_ndcg3}）` : 'まだ学習していません';
    return `<tr><th>${esc(NAMES[f] || f)}</th>
      <td><b>${pct(used, GOAL)}%</b>${bar(pct(used, GOAL), `学習に使えた検索語 ${used} / ${GOAL}`)}</td>
      <td>${bar(pct(its.length, GOAL), `集めた検索語 ${its.length} / ${GOAL}`)}</td>
      <td>${bar(pct(done, urls.size), `取ったページ ${done} / ${urls.size}`)}</td>
      <td>${esc(lift)}<br><small>外した検索語：意味違い ${q.offtopic || 0}・ページ不足 ${q.too_few_pages || 0}</small></td></tr>`;
  }).join('');
  const all = pct(tu, GOAL * Math.max(1, fields.length));
  const doneAll = Object.values(pages).filter((p) => p.has).length, total = allUrls().length;
  const R = 70, C = 2 * Math.PI * R;
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>seolab 進み具合</title><meta name="robots" content="noindex">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Orbitron:wght@500;800&family=Noto+Sans+JP:wght@400;700&display=swap">
<style>:root{color-scheme:dark;--bg:#05070d;--ink:#dff6ff;--mute:#7f9bb0;--line:#14324a;--cy:#22e6ff;--mg:#ff3df2}
*{box-sizing:border-box}body{margin:0;min-height:100vh;color:var(--ink);font:15px/1.55 "Noto Sans JP",system-ui,sans-serif;
background:radial-gradient(1200px 600px at 80% -10%,#0f2b4a 0,transparent 60%),radial-gradient(900px 500px at -10% 110%,#2a0b3d 0,transparent 60%),
repeating-linear-gradient(0deg,transparent 0 39px,#0c1d2c 39px 40px),repeating-linear-gradient(90deg,transparent 0 39px,#0c1d2c 39px 40px),var(--bg)}
main{max-width:1240px;margin:0 auto;padding:28px 16px 48px}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:20px 36px;margin-bottom:26px}
h1{font:800 clamp(22px,3.4vw,36px)/1.1 Orbitron,"Noto Sans JP",sans-serif;margin:0 0 6px;color:var(--cy);text-shadow:0 0 14px #22e6ff88}
.sub{color:var(--mute);max-width:62ch;margin:0}
.ring{position:relative;width:180px;height:180px;flex:none}.ring svg{width:100%;height:100%;transform:rotate(-90deg)}
.ring b{position:absolute;inset:0;display:grid;place-items:center;font:800 40px Orbitron,sans-serif;color:#fff;text-shadow:0 0 18px var(--cy)}
.ring span{position:absolute;bottom:30px;width:100%;text-align:center;font-size:11px;letter-spacing:.2em;color:var(--mute)}
.wrap{overflow-x:auto;border:1px solid var(--line);background:#07101acc;box-shadow:0 0 0 1px #22e6ff22 inset,0 0 40px #22e6ff14}
table{border-collapse:collapse;width:100%;min-width:860px}th,td{text-align:left;vertical-align:top;padding:14px 12px;border-top:1px solid var(--line)}
thead th{font:500 12px Orbitron,"Noto Sans JP",sans-serif;letter-spacing:.12em;color:var(--mute);border-top:0}
tbody th{font-size:17px;white-space:nowrap;color:#fff}td b{font:800 26px Orbitron,sans-serif;display:block;color:var(--cy);text-shadow:0 0 10px #22e6ff99}
small{color:var(--mute);font-size:12.5px}
.bar{height:8px;background:#0d2233;overflow:hidden;margin:5px 0;clip-path:polygon(0 0,100% 0,calc(100% - 6px) 100%,0 100%)}
.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--cy),var(--mg));box-shadow:0 0 12px var(--cy)}
.foot{margin-top:14px;font-size:12px;color:var(--mute);font-family:Orbitron,"Noto Sans JP",sans-serif;letter-spacing:.06em}
@media (prefers-reduced-motion:no-preference){.bar i{animation:g 2.4s ease-in-out infinite alternate}@keyframes g{to{filter:brightness(1.35)}}}</style></head>
<body><main><div class="top">
<div class="ring"><svg viewBox="0 0 180 180"><circle cx="90" cy="90" r="${R}" fill="none" stroke="#0d2233" stroke-width="12"/>
<circle cx="90" cy="90" r="${R}" fill="none" stroke="url(#g)" stroke-width="12" stroke-linecap="round" stroke-dasharray="${(C * all / 100).toFixed(1)} ${C.toFixed(1)}" style="filter:drop-shadow(0 0 6px #22e6ff)"/>
<defs><linearGradient id="g"><stop offset="0" stop-color="#22e6ff"/><stop offset="1" stop-color="#ff3df2"/></linearGradient></defs></svg><b>${all}%</b><span>完成度</span></div>
<div><h1>SEOLAB 進み具合</h1><p class="sub">完成度＝学習に使えた検索語 ÷ 目標（1分野 ${GOAL}個 × ${fields.length}分野）。ページ ${doneAll.toLocaleString()} / ${total.toLocaleString()} 件の特徴を取得済み。</p></div></div>
<div class="wrap"><table><thead><tr><th>分野</th><th>完成度</th><th>検索語集め</th><th>ページ集め</th><th>いちばん当たる方式（並びの正しさ）</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
<p class="foot">最終学習 ${report && report.trained_at ? esc(new Date(report.trained_at).toISOString().slice(0, 16).replace('T', ' ')) + ' UTC（イギリス時間）' : '—'} ／ 60秒ごとに自動更新</p>
</main></body></html>`;
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  // バックアップ：合言葉（X-Key ヘッダー）が合うときだけ pages.json を gzip で渡す。リポジトリには照合用のハッシュだけ置く
  if (u.pathname === '/backup/pages.json.gz') {
    const key = String(req.headers['x-key'] || '');
    const ok = key && require('crypto').createHash('sha256').update(key).digest('hex') === BACKUP_KEY_SHA256;
    if (!ok || !fs.existsSync(PAGES_FILE)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
    return fs.createReadStream(PAGES_FILE).pipe(zlib.createGzip()).pipe(res);
  }
  if (u.pathname === '/progress' || u.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(progressHtml());
  }
  if (u.pathname === '/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  if (u.pathname === '/status') {
    const done = Object.values(pages).filter((p) => p.has).length;
    return res.writeHead(200, { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify({ queries: seed.length, urls: allUrls().length, done, crawl: crawlState, trained_at: report && report.trained_at, mem_mb: Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 1048576)])), up_min: Math.round(process.uptime() / 60), host_mb: hostMem() }));
  }
  if (u.pathname === '/sample.json') {
    const last = Object.entries(pages).filter(([, p]) => p.has).sort((a, c) => c[1].at - a[1].at).slice(0, Math.min(50, Number(u.searchParams.get('n')) || 10));
    return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify(last.map(([url, p]) => ({ url, at: new Date(p.at).toISOString(), ...readRec(p).feat }))));
  }
  if (u.pathname === '/report.json') return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify(report || { note: 'まだ学習していません' }));
  if (u.pathname === '/robots.txt') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nDisallow: /\n');
  res.writeHead(404).end();
}).listen(PORT, '127.0.0.1');

// 別々のサイトを8本同時に取る（12本ではメモリが上限300MB近くまで増え、かえって遅くなった）
for (let i = 0; i < 8; i++) setTimeout(crawlLoop, 5000 + i * 700);
setTimeout(() => train().catch(() => {}), 60000);
// 止められるとき（反映・再起動）は、まだ保存していない分を書いてから終わる
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { if (dirty) savePages(); } catch { /* そのまま終わる */ } process.exit(0); });
setInterval(() => { try { if (dirty) { savePages(); dirty = 0; } } catch { /* 次の回に */ } }, 10 * 60e3).unref(); // 10分ごとに保存
let trainedFetched = 0; // 30分ごとに、前回から新しく取れたページがあれば学習し直す
setInterval(() => { if (crawlState.fetched !== trainedFetched) { trainedFetched = crawlState.fetched; train().catch(() => {}); } }, 30 * 60e3).unref();
}
if (require.main === module) start();
module.exports = { features, train, setPages: (p) => { pages = Object.fromEntries(Object.entries(p).map(([u, rec]) => [u, fresh(rec)])); }, savePages, getReport: () => report };
