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
const GAP_MS = 4000;            // 1件ごとの間隔
const SAME_HOST_MS = 30000;     // 同じサイトへの間隔
const REFETCH_MS = 7 * 86400e3; // 取り直しの間隔
const MAX_BYTES = 3_000_000;
fs.mkdirSync(DATA, { recursive: true });

// ---------- 保存 ----------
const PAGES_FILE = path.join(DATA, 'pages.json');
const REPORT_FILE = path.join(DATA, 'report.json');
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); };
let pages = readJSON(PAGES_FILE, {}); // url -> { at, ok, err, feat, history:[{at, modified}] }
let report = readJSON(REPORT_FILE, null);

// ---------- 検索語と順位（seed/*.json.gz をすべて読む。同じ検索語は新しいファイルを優先） ----------
function loadSeed() {
  const byQ = new Map();
  for (const f of fs.readdirSync(SEED).filter((x) => x.endsWith('.json.gz')).sort()) {
    const d = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(SEED, f))).toString('utf8'));
    for (const it of d.items) byQ.set(it.f + '\t' + it.q, { ...it, collected: d.collected });
  }
  return [...byQ.values()];
}
let seed = loadSeed();
const allUrls = () => [...new Set(seed.flatMap((it) => it.r.map((r) => r[1])))];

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
  return {
    title, title_len: title.length,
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

// ---------- 取りに行く係（ずっと少しずつ動く） ----------
const lastHost = new Map();
let crawlState = { running: false, last: null, fetched: 0, skipped: 0, errors: 0 };
let dirty = 0;
function nextUrl() {
  const now = Date.now();
  let pick = null;
  for (const u of allUrls()) {
    const p = pages[u];
    if (p && now - p.at < REFETCH_MS) continue;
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
  const prev = pages[u] || { history: [] };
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
        rec.feat = features(u, decode(buf, ct));
        rec.ok = 1;
        const h = rec.history;
        if (!h.length || h[h.length - 1].modified !== rec.feat.modified) h.push({ at: new Date().toISOString().slice(0, 10), modified: rec.feat.modified, chars: rec.feat.chars });
        if (h.length > 30) h.splice(0, h.length - 30);
        crawlState.fetched++;
      }
    }
  } catch (e) { rec.err = e.name || 'error'; crawlState.errors++; }
  if (!rec.ok && prev.feat) rec.feat = prev.feat; // 取れなかったときは前回の形を残す
  pages[u] = rec;
  crawlState.last = new Date().toISOString();
  if (rec.ok && crawlState.fetched % 500 === 0) setTimeout(() => { try { train(); } catch { /* 次の回に */ } }, 1000); // 500件ごとに学習し直す
  if (++dirty >= 25) { writeJSON(PAGES_FILE, pages); dirty = 0; }
  return true;
}
async function crawlLoop() {
  crawlState.running = true;
  for (;;) {
    let did = false;
    try { did = await crawlOne(); } catch { /* 次へ */ }
    await new Promise((r) => setTimeout(r, did ? GAP_MS : 60000));
  }
}

// ---------- 学習（分野ごとのロジスティック回帰） ----------
const FEATS = ['log_chars', 'h2', 'h3', 'table', 'img', 'svg', 'li', 'video', 'links_out', 'title_len', 'title_num', 'title_year', 'title_q', 'title_list', 'faq', 'howto', 'fresh_90d', 'age_days', 'site_strength', 'q_in_title', 'q_all_in_title'];
const JP = /[ぁ-んァ-ン]/;
function vec(f, collected, strength = 0, q = '') {
  const ref = Date.parse(collected || '2026-12-23');
  const mod = Date.parse(f.modified || '') || NaN;
  const age = Number.isFinite(mod) ? Math.max(0, (ref - mod) / 86400e3) : 730;
  return {
    log_chars: Math.log10(1 + f.chars), h2: Math.min(f.h2, 40), h3: Math.min(f.h3, 60), table: Math.min(f.table, 10),
    img: Math.min(f.img, 100), svg: Math.min(f.svg, 50), li: Math.min(f.li, 300), video: Math.min(f.video, 10),
    links_out: Math.min(f.links_out, 100), title_len: Math.min(f.title_len, 100), title_num: f.title_num, title_year: f.title_year,
    title_q: f.title_q, title_list: f.title_list, faq: f.faq, howto: f.howto,
    fresh_90d: age <= 90 ? 1 : 0, age_days: Math.min(age, 1500) / 365,
    site_strength: strength,
    ...qmatch(q, f.title),
  };
}
// 検索語の言葉がタイトルに入っているか（全角半角・大小文字をそろえて比べる）
const norm = (t) => (t || '').normalize('NFKC').toLowerCase();
function qmatch(q, title) {
  const w = norm(q).split(/\s+/).filter(Boolean), t = norm(title);
  const hit = w.filter((x) => t.includes(x)).length;
  return { q_in_title: w.length ? hit / w.length : 0, q_all_in_title: w.length && hit === w.length ? 1 : 0 };
}
// サイトの強さの目安：そのサイトが「ほかの検索語」で上位10件に出た回数（自分の検索語は数えない）
function hostCounts() {
  const c = new Map();
  for (const it of seed) for (const h of new Set(it.r.map((r) => { try { return new URL(r[1]).host; } catch { return ''; } }))) c.set(h, (c.get(h) || 0) + 1);
  return c;
}
function rows(field) {
  const out = [];
  const hc = hostCounts();
  for (const it of seed) {
    if (field && it.f !== field) continue;
    for (const [rank, u] of it.r) {
      const p = pages[u];
      if (!p || !p.feat || !JP.test(p.feat.title)) continue;
      const host = new URL(u).host;
      out.push({ y: rank <= 3 ? 1 : 0, rank, g: it.g, q: it.q, x: vec(p.feat, it.collected, Math.log2(1 + Math.max(0, (hc.get(host) || 1) - 1)), it.q), host });
    }
  }
  return out;
}
function fitLogistic(data, iters = 800, lr = 0.1, l2 = 0.01) {
  const k = FEATS.length;
  const mu = FEATS.map((f) => data.reduce((s, r) => s + r.x[f], 0) / data.length);
  const sd = FEATS.map((f, i) => Math.sqrt(data.reduce((s, r) => s + (r.x[f] - mu[i]) ** 2, 0) / data.length) || 1);
  const X = data.map((r) => FEATS.map((f, i) => (r.x[f] - mu[i]) / sd[i]));
  const y = data.map((r) => r.y);
  const w = new Array(k).fill(0); let b = 0;
  for (let t = 0; t < iters; t++) {
    const gw = new Array(k).fill(0); let gb = 0;
    for (let n = 0; n < X.length; n++) {
      const z = b + X[n].reduce((s, v, i) => s + v * w[i], 0);
      const e = 1 / (1 + Math.exp(-z)) - y[n];
      gb += e; for (let i = 0; i < k; i++) gw[i] += e * X[n][i];
    }
    b -= lr * gb / X.length;
    for (let i = 0; i < k; i++) w[i] -= lr * (gw[i] / X.length + l2 * w[i]);
  }
  const predict = (r) => 1 / (1 + Math.exp(-(b + FEATS.reduce((s, f, i) => s + ((r.x[f] - mu[i]) / sd[i]) * w[i], 0))));
  return { w, b, predict };
}
// 勾配ブースティング木（ヒストグラム方式・深さ3・ログ損失）。特徴どうしの組み合わせや「ほどほどが良い」形も拾える
function fitGBDT(data, { trees = 250, depth = 3, lr = 0.08, minLeaf = 25, bins = 24, sub = 0.8 } = {}) {
  const k = FEATS.length, n = data.length;
  const edges = FEATS.map((f) => {
    const v = data.map((r) => r.x[f]).sort((a, c) => a - c);
    return [...new Set(Array.from({ length: bins - 1 }, (_, i) => v[Math.floor(((i + 1) * n) / bins)]))];
  });
  const binOf = (fi, v) => { const e = edges[fi]; let lo = 0, hi = e.length; while (lo < hi) { const m = (lo + hi) >> 1; if (v <= e[m]) hi = m; else lo = m + 1; } return lo; };
  const B = data.map((r) => FEATS.map((f, i) => binOf(i, r.x[f])));
  const y = data.map((r) => r.y);
  const p0 = Math.min(0.99, Math.max(0.01, y.reduce((s, v) => s + v, 0) / n));
  const base = Math.log(p0 / (1 - p0));
  const F = new Array(n).fill(base);
  const gainBy = new Array(k).fill(0);
  const forest = [];
  let seedR = 12345; const rnd = () => ((seedR = (seedR * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let t = 0; t < trees; t++) {
    const g = new Array(n), h = new Array(n);
    for (let i = 0; i < n; i++) { const p = 1 / (1 + Math.exp(-F[i])); g[i] = p - y[i]; h[i] = Math.max(p * (1 - p), 1e-6); }
    const idx = []; for (let i = 0; i < n; i++) if (rnd() < sub) idx.push(i);
    const build = (rows, d) => {
      let G = 0, H = 0; for (const i of rows) { G += g[i]; H += h[i]; }
      const leaf = { v: -G / (H + 1) };
      if (d >= depth || rows.length < 2 * minLeaf) return leaf;
      let best = null;
      for (let fi = 0; fi < k; fi++) {
        const nb = edges[fi].length + 1, hg = new Float64Array(nb), hh = new Float64Array(nb), hc = new Int32Array(nb);
        for (const i of rows) { const b = B[i][fi]; hg[b] += g[i]; hh[b] += h[i]; hc[b]++; }
        let gl = 0, hl = 0, cl = 0;
        for (let b = 0; b < nb - 1; b++) {
          gl += hg[b]; hl += hh[b]; cl += hc[b];
          const cr = rows.length - cl; if (cl < minLeaf || cr < minLeaf) continue;
          const gain = (gl * gl) / (hl + 1) + ((G - gl) ** 2) / (H - hl + 1) - (G * G) / (H + 1);
          if (!best || gain > best.gain) best = { fi, b, gain };
        }
      }
      if (!best || best.gain <= 1e-6) return leaf;
      gainBy[best.fi] += best.gain;
      const L = [], R = []; for (const i of rows) (B[i][best.fi] <= best.b ? L : R).push(i);
      return { fi: best.fi, b: best.b, l: build(L, d + 1), r: build(R, d + 1) };
    };
    const tree = build(idx, 0);
    const walk = (node, bi) => (node.fi === undefined ? node.v : walk(bi[node.fi] <= node.b ? node.l : node.r, bi));
    for (let i = 0; i < n; i++) F[i] += lr * walk(tree, B[i]);
    forest.push(tree);
  }
  const predict = (r) => {
    const bi = FEATS.map((f, i) => binOf(i, r.x[f]));
    let z = base; for (const tr of forest) { let nd = tr; while (nd.fi !== undefined) nd = bi[nd.fi] <= nd.b ? nd.l : nd.r; z += lr * nd.v; }
    return 1 / (1 + Math.exp(-z));
  };
  const tot = gainBy.reduce((s, v) => s + v, 0) || 1;
  return { predict, importance: FEATS.map((f, i) => [f, Number((100 * gainBy[i] / tot).toFixed(1))]).sort((a, c) => c[1] - a[1]) };
}
function auc(data, predict) {
  const s = data.map((r) => [predict(r), r.y]).sort((a, c) => a[0] - c[0]);
  let pos = 0, neg = 0, sum = 0;
  s.forEach(([, y], i) => { if (y) { pos++; sum += i + 1; } else neg++; });
  return pos && neg ? (sum - pos * (pos + 1) / 2) / (pos * neg) : null;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
function train() {
  const fields = [...new Set(seed.map((it) => it.f))];
  const out = { trained_at: new Date().toISOString(), pages_total: allUrls().length, pages_done: Object.values(pages).filter((p) => p.feat).length, fields: {} };
  for (const f of fields) {
    const data = rows(f);
    if (data.length < 60) { out.fields[f] = { rows: data.length, note: 'データが少ないので学習していません' }; continue; }
    // 検索語ごとに分けて、5分の1を答え合わせ用に取っておく
    const isTest = (q) => [...q].reduce((s, c) => s + c.charCodeAt(0), 0) % 5 === 0;
    const trainSet = data.filter((r) => !isTest(r.q)), testSet = data.filter((r) => isTest(r.q));
    const m = fitLogistic(trainSet);
    const full = fitLogistic(data);
    const gb = fitGBDT(trainSet);
    const gbFull = fitGBDT(data);
    const top = data.filter((r) => r.y), low = data.filter((r) => r.rank >= 7);
    const groups = {};
    for (const g of [...new Set(data.map((r) => r.g))]) {
      const d = data.filter((r) => r.g === g); const t = d.filter((r) => r.y), l = d.filter((r) => r.rank >= 7);
      groups[g || '-'] = { rows: d.length, top3_median_chars: median(t.map((r) => Math.round(10 ** r.x.log_chars))), low_median_chars: median(l.map((r) => Math.round(10 ** r.x.log_chars))), top3_fresh90: t.length ? Math.round(100 * t.filter((r) => r.x.fresh_90d).length / t.length) : null, low_fresh90: l.length ? Math.round(100 * l.filter((r) => r.x.fresh_90d).length / l.length) : null };
    }
    const hosts = {}; for (const r of top) hosts[r.host] = (hosts[r.host] || 0) + 1;
    out.fields[f] = {
      rows: data.length, top3: top.length,
      // 答え合わせ（学習に使っていない検索語で、1〜3位をどれだけ当てられたか。0.5=当てずっぽう、1.0=全部当たり）
      test_auc_logistic: testSet.length ? Number((auc(testSet, m.predict) || 0).toFixed(3)) : null,
      test_auc_gbdt: testSet.length ? Number((auc(testSet, gb.predict) || 0).toFixed(3)) : null,
      // 勾配ブースティング木が「どの特徴で分けたか」の割合（%）
      importance_gbdt: gbFull.importance,
      // 標準化した係数：正なら「多い・ある方が1〜3位に入りやすい」
      weights: FEATS.map((n, i) => [n, Number(full.w[i].toFixed(3))]).sort((a, c) => Math.abs(c[1]) - Math.abs(a[1])),
      medians: Object.fromEntries(FEATS.map((n) => [n, [median(top.map((r) => r.x[n])), median(low.map((r) => r.x[n]))]])),
      groups,
      top_hosts: Object.entries(hosts).sort((a, c) => c[1] - a[1]).slice(0, 15),
    };
  }
  report = out;
  writeJSON(REPORT_FILE, report);
}

// ---------- 画面 ----------
function start() {
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  if (u.pathname === '/status') {
    const done = Object.values(pages).filter((p) => p.feat).length;
    return res.writeHead(200, { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify({ queries: seed.length, urls: allUrls().length, done, crawl: crawlState, trained_at: report && report.trained_at }));
  }
  if (u.pathname === '/sample.json') {
    const last = Object.entries(pages).filter(([, p]) => p.feat).sort((a, c) => c[1].at - a[1].at).slice(0, Math.min(50, Number(u.searchParams.get('n')) || 10));
    return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify(last.map(([url, p]) => ({ url, at: new Date(p.at).toISOString(), ...p.feat }))));
  }
  if (u.pathname === '/report.json') return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Robots-Tag': 'noindex' }).end(JSON.stringify(report || { note: 'まだ学習していません' }));
  if (u.pathname === '/robots.txt') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nDisallow: /\n');
  res.writeHead(404).end();
}).listen(PORT, '127.0.0.1');

setTimeout(crawlLoop, 5000);
setTimeout(() => { try { train(); } catch { /* 次の回に */ } }, 60000);
setInterval(() => { try { if (dirty) { writeJSON(PAGES_FILE, pages); dirty = 0; } train(); } catch { /* 次の回に */ } }, 6 * 3600e3).unref();
}
if (require.main === module) start();
module.exports = { features, train, setPages: (p) => { pages = p; }, getReport: () => report };
