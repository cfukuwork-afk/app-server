// アプリの匿名の利用記録（Tripfold・SkyLabo・Moodpeek・WBB 共通）
//  - アプリは1日1回だけ { a:アプリ名, i:端末内のランダムID, f:インストール日, p:Plusか, v:バージョン, l:言語 } を送る
//  - IPアドレス・位置・広告ID・氏名は保存しない（IPは回数制限のためにメモリで数えるだけ）
//  - 「インストールから何日目に開いたか」と「有料になったか」だけを data/usage/<アプリ>.json に残す
//  - 結果は /stats（パスワード付き）に、インストール週ごとの表で出す
'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const APPS = { tripfold: 'Tripfold', skylab: 'SkyLabo', moodpeek: 'Moodpeek', wbb: 'WBB' };
const MAX_IDS = 300000; // 1アプリあたりの上限（ファイルが大きくなりすぎないように）
const DAY = 86400e3;

module.exports = function makeUsage({ DATA }) {
  const DIR = path.join(DATA, 'usage');
  fs.mkdirSync(DIR, { recursive: true });
  const db = {};
  const dirty = new Set();
  for (const a of Object.keys(APPS)) {
    try {
      db[a] = JSON.parse(fs.readFileSync(path.join(DIR, a + '.json'), 'utf8'));
    } catch {
      db[a] = {};
    }
  }
  function flush() {
    for (const a of dirty) fsp.writeFile(path.join(DIR, a + '.json'), JSON.stringify(db[a])).catch(() => {});
    dirty.clear();
  }
  setInterval(flush, 60 * 1000).unref();
  // 再起動のときに、まだ書いていない分を残す
  process.once('SIGTERM', () => {
    for (const a of dirty) {
      try {
        fs.writeFileSync(path.join(DIR, a + '.json'), JSON.stringify(db[a]));
      } catch {}
    }
    process.exit(0);
  });

  const today = () => new Date().toISOString().slice(0, 10); // 世界共通（UTC）で区切る
  const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

  async function post(req, res, ip, limited) {
    let s = '';
    for await (const c of req) {
      s += c;
      if (s.length > 400) break;
    }
    res.writeHead(204);
    res.end();
    if (limited(ip, 'usage', 600, 60 * 60 * 1000)) return;
    let b;
    try {
      b = JSON.parse(s);
    } catch {
      return;
    }
    const a = String(b?.a || '');
    const id = String(b?.i || '');
    const f = String(b?.f || '');
    if (!APPS[a] || !/^[a-z0-9]{12,32}$/.test(id) || !/^20\d\d-\d\d-\d\d$/.test(f)) return;
    const t = today();
    if (f > t || f < '2025-01-01') return;
    const rows = db[a];
    let r = rows[id];
    if (!r) {
      if (Object.keys(rows).length >= MAX_IDS) return;
      r = rows[id] = { f, d: [] };
    }
    const off = daysBetween(r.f, t);
    if (off >= 0 && off <= 400 && !r.d.includes(off)) {
      r.d.push(off);
      if (r.d.length > 120) r.d = r.d.slice(-120);
    }
    if (b.p === 1 || b.p === true) {
      if (r.pd == null) r.pd = Math.max(0, off);
      r.p = 1;
    } else r.p = 0;
    if (/^[0-9.]{1,12}$/.test(String(b.v || ''))) r.v = String(b.v);
    if (/^[a-z]{2}$/.test(String(b.l || ''))) r.l = String(b.l);
    r.s = t; // 最後に開いた日
    dirty.add(a);
  }

  // インストール週（月曜はじまり）ごとの表
  const monday = (d) => {
    const x = new Date(d + 'T00:00:00Z');
    x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
    return x.toISOString().slice(0, 10);
  };
  const pct = (n, all) => (all ? Math.round((n / all) * 100) + '%' : '—');
  function html() {
    const t = today();
    let out = '<h1>アプリの利用（匿名）</h1><p style="color:#888;font-size:12px">「◯日後も使用」＝インストールから◯日以上たってからも開いた人の割合。まだ◯日たっていない人は数えていません。有料＝一度でも Plus（WBBはプレミアム）になった人。</p>';
    for (const [a, name] of Object.entries(APPS)) {
      const rows = Object.values(db[a]);
      const act = rows.filter((r) => r.s === t).length;
      const plusNow = rows.filter((r) => r.p).length;
      const weeks = {};
      for (const r of rows) (weeks[monday(r.f)] ||= []).push(r);
      const keys = Object.keys(weeks).sort().reverse().slice(0, 10);
      const cell = (list, n) => {
        const ok = list.filter((r) => daysBetween(r.f, t) >= n);
        return pct(ok.filter((r) => r.d.some((x) => x >= n)).length, ok.length);
      };
      const trs = keys
        .map((k) => {
          const L = weeks[k];
          return `<tr><td>${k}〜</td><td class="n">${L.length}</td><td class="n">${cell(L, 1)}</td><td class="n">${cell(L, 7)}</td><td class="n">${cell(L, 30)}</td><td class="n">${pct(L.filter((r) => r.pd != null).length, L.length)}</td></tr>`;
        })
        .join('');
      out += `<h2>${name}</h2><div class="k"><div>記録のある人<b>${rows.length}</b></div><div>今日開いた人<b>${act}</b></div><div>今 Plus の人<b>${plusNow}</b></div></div>
<table><tr><th>インストール週</th><th>人数</th><th>翌日も使用</th><th>7日後も使用</th><th>30日後も使用</th><th>有料</th></tr>${trs || '<tr><td colspan="6">まだありません</td></tr>'}</table>`;
    }
    return out;
  }

  async function route(req, res, p, ip, limited) {
    if (p === '/v1/u' && req.method === 'POST') {
      await post(req, res, ip, limited);
      return true;
    }
    return false;
  }
  return { route, html, flush };
};
