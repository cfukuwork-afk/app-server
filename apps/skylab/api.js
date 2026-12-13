// SkyLab アプリ用の API（外部ライブラリなし）
//  GET  /api/sky?lat=&lon=   → 地点の時間別の雲・降水（複数モデルの平均と幅）、OVATION、Kp 予報
//  POST /api/report          → 「見えた／見えなかった」報告を保存
//  POST /api/register        → オーロラ通知の登録（地点は 0.1 度に丸めて保存）
//  ※ 重み付けは検証前なので、今は単純平均と幅（モデル間の最小〜最大）を返す。検証で勝てたら差し替える
'use strict';
const fs = require('fs');
const path = require('path');

const recentReports = new Map(); // 報告の重複を防ぐ（利用者|現象 → 最後に受け取った時刻）
const RECENT = []; // 3時間以内の「見えた」報告（近くの報告の表示用。メモリだけに置く）
const S = require('./engine.js'); // tabi-shiori/skylab/src/sky.ts を esbuild でまとめたもの（アプリと同じ判定）

// オーロラ通知の文面（アプリと同じ10言語。中国語は zh＝簡体字で送る）
const DIRS = {
  ja: ['北', '北東', '東', '南東', '南', '南西', '西', '北西', '真上'],
  en: ['northern', 'north-eastern', 'eastern', 'south-eastern', 'southern', 'south-western', 'western', 'north-western', 'overhead'],
  ko: ['북쪽', '북동쪽', '동쪽', '남동쪽', '남쪽', '남서쪽', '서쪽', '북서쪽', '머리 위'],
  zh: ['北方', '东北方', '东方', '东南方', '南方', '西南方', '西方', '西北方', '头顶'],
  es: ['norte', 'noreste', 'este', 'sureste', 'sur', 'suroeste', 'oeste', 'noroeste', 'cenit'],
  fr: ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest', 'zénith'],
  de: ['Norden', 'Nordosten', 'Osten', 'Südosten', 'Süden', 'Südwesten', 'Westen', 'Nordwesten', 'Zenit'],
  it: ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ovest', 'ovest', 'nord-ovest', 'zenit'],
  pt: ['norte', 'nordeste', 'leste', 'sudeste', 'sul', 'sudoeste', 'oeste', 'noroeste', 'zênite'],
};
const AURORA_MSG = {
  ja: { title: 'オーロラのチャンス', body: (d, c) => (d === '真上' ? `いま真上の空にオーロラが出ている予報です（雲 ${c}%）` : `いま${d}の空にオーロラが出ている予報です（雲 ${c}%）`) },
  en: { title: 'Aurora chance', body: (d, c) => (d === 'overhead' ? `Aurora forecast overhead now (cloud ${c}%)` : `Aurora forecast in the ${d} sky now (cloud ${c}%)`) },
  ko: { title: '오로라 기회', body: (d, c) => `지금 ${d} 하늘에 오로라가 나타날 것으로 예보됩니다 (구름 ${c}%)` },
  zh: { title: '极光机会', body: (d, c) => `预报现在${d}的天空有极光（云量 ${c}%）` },
  es: { title: 'Oportunidad de aurora', body: (d, c) => `Se prevé aurora ahora en el cielo (${d}) (nubes ${c}%)` },
  fr: { title: 'Chance d’aurore', body: (d, c) => `Aurore prévue maintenant dans le ciel (${d}) (nuages ${c} %)` },
  de: { title: 'Polarlicht-Chance', body: (d, c) => `Jetzt Polarlicht am Himmel im ${d} vorhergesagt (Wolken ${c} %)` },
  it: { title: 'Occasione di aurora', body: (d, c) => `Aurora prevista ora nel cielo (${d}) (nubi ${c}%)` },
  pt: { title: 'Chance de aurora', body: (d, c) => `Aurora prevista agora no céu (${d}) (nuvens ${c}%)` },
};
const LANGS = Object.keys(AURORA_MSG);


module.exports = function makeApi(DATA, POINTS = []) {
  const PRED = path.join(DATA, 'predictions');
  // 晴れ間の確率の較正表（GitHub Actions の学習結果を、検証の数字を確かめてから calibration.json として置く）
  let calib = null, calibAt = 0;
  function calibration() {
    try {
      const f = path.join(__dirname, 'calibration.json');
      const st = fs.statSync(f);
      if (st.mtimeMs !== calibAt) { calib = JSON.parse(fs.readFileSync(f, 'utf8')); calibAt = st.mtimeMs; }
    } catch { calib = null; }
    return calib;
  }
  fs.mkdirSync(PRED, { recursive: true });
  const REPORTS = path.join(DATA, 'reports.jsonl');
  // 再起動しても「近くの報告」が消えないよう、ファイルの最後のほうから3時間以内の「見えた」を読み直す
  try {
    const st = fs.statSync(REPORTS), n = Math.min(st.size, 4e6), buf = Buffer.alloc(n), fd = fs.openSync(REPORTS, 'r');
    fs.readSync(fd, buf, 0, n, st.size - n); fs.closeSync(fd);
    for (const l of buf.toString('utf8').split('\n')) {
      try { const r = JSON.parse(l); const tt = Date.parse(r.received_at); if (r.outcome === 'seen' && Date.now() - tt < 3 * 3600e3) RECENT.push({ t: tt, k: r.phenomenon, kind: r.kind || null, lat: r.lat, lon: r.lon, user: r.user }); } catch {}
    }
  } catch {}
  const USERS = path.join(DATA, 'users.json');
  let users = {};
  try { users = JSON.parse(fs.readFileSync(USERS, 'utf8')); } catch {}
  const saveUsers = () => fs.writeFile(USERS, JSON.stringify(users), () => {});

  // ---- OVATION（NOAA）：1度格子の値。最新を覚えておく
  let ovation = null; // { obs, fc, grid: Map 'lat,lon' -> v }
  function setOvation(buf) {
    try {
      const j = JSON.parse(buf.toString());
      const grid = new Map();
      for (const [lo, la, v] of j.coordinates) if (v > 0) grid.set(la + ',' + lo, v);
      ovation = { obs: j['Observation Time'], fc: j['Forecast Time'], grid };
    } catch (e) { console.error('ovation parse', e.message); }
  }
  let kpf = null;
  function setKpForecast(buf) {
    try {
      const rows = JSON.parse(buf.toString());
      // 形式は2通りある（旧：先頭行が見出しの配列、新：オブジェクトの配列）
      const arr = Array.isArray(rows[0]) ? rows.slice(1).map((r) => ({ time_tag: r[0], kp: r[1], observed: r[2], noaa_scale: r[3] })) : rows;
      kpf = arr.map((r) => ({ t: String(r.time_tag).replace(' ', 'T').replace(/Z?$/, 'Z'), kp: Number(r.kp ?? r.Kp), kind: r.observed, scale: r.noaa_scale ?? null })).filter((r) => Number.isFinite(r.kp));
    } catch (e) { console.error('kp parse', e.message); }
  }
  const R = 6371;
  const rad = Math.PI / 180;
  function dist(a, b, c, d) { // 大円距離 km
    const x = Math.sin((c - a) * rad / 2) ** 2 + Math.cos(a * rad) * Math.cos(c * rad) * Math.sin((d - b) * rad / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function bearing(a, b, c, d) {
    const y = Math.sin((d - b) * rad) * Math.cos(c * rad);
    const x = Math.cos(a * rad) * Math.sin(c * rad) - Math.sin(a * rad) * Math.cos(c * rad) * Math.cos((d - b) * rad);
    return (Math.atan2(y, x) / rad + 360) % 360;
  }
  // 見える範囲：発光の高さ h（下端 100 km 程度）と、地平線からの仰角 e のとき、届く地表距離
  //  （球面の幾何：観測者・地心・発光点の三角形）。仰角 5 度以上を「見える」とする
  function reachKm(h = 100, eDeg = 5) {
    const e = eDeg * rad;
    const beta = Math.acos((R / (R + h)) * Math.cos(e)) - e; // 地心角
    return R * beta;
  }
  function auroraAt(lat, lon) {
    if (!ovation) return null;
    const reach = reachKm();
    let over = ovation.grid.get(Math.round(lat) + ',' + ((Math.round(lon) + 360) % 360)) || 0;
    let best = { v: 0, km: null, dir: null };
    for (let la = Math.floor(lat - 7); la <= Math.ceil(lat + 7); la++) {
      for (let lo = Math.floor(lon - 20); lo <= Math.ceil(lon + 20); lo++) {
        const v = ovation.grid.get(la + ',' + ((lo + 360) % 360));
        if (!v || v <= best.v) continue;
        const km = dist(lat, lon, la, lo);
        if (km <= reach) best = { v, km: Math.round(km), dir: Math.round(bearing(lat, lon, la, lo)) };
      }
    }
    return { overhead: over, visible_max: best.v, visible_km: best.km, visible_dir: best.dir, reach_km: Math.round(reach), observed: ovation.obs, valid: ovation.fc };
  }

  // ---- いまの空（実況）：世界の空港の最新の観測（METAR）。aviationweather.gov（米国政府）のまとめファイルを20分ごとに読む
  // 予報は「計算」なので、今まさに雨・霧・空一面の雲かは観測で上書きする（アプリ側で今〜3時間先に混ぜる）
  const zlib = require('node:zlib');
  let METARS = []; // { id, lat, lon, at, wx, sky: [{ c, ft }], vis_m, auto }
  let metarAt = 0;
  async function loadMetars() {
    try {
      const r = await fetch('https://aviationweather.gov/data/cache/metars.cache.csv.gz', { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('metar ' + r.status);
      const lines = zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8').split('\n');
      const hi = lines.findIndex((l) => l.startsWith('raw_text,'));
      if (hi < 0) return;
      const head = lines[hi].split(',');
      const ix = (n) => head.indexOf(n);
      const iId = ix('station_id'), iT = ix('observation_time'), iLa = ix('latitude'), iLo = ix('longitude'), iWx = ix('wx_string'), iVis = ix('visibility_statute_mi'), iRaw = ix('raw_text');
      const iTc = ix('temp_c'), iTd = ix('dewpoint_c'), iWs = ix('wind_speed_kt'), iWd = ix('wind_dir_degrees'), iWg = ix('wind_gust_kt'), iP = ix('sea_level_pressure_mb'), iAlt = ix('altim_in_hg');
      const nOrNull = (x) => (x === undefined || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);
      const iSky = head.map((h, i) => (h === 'sky_cover' ? i : -1)).filter((i) => i >= 0);
      const out = [];
      for (const l of lines.slice(hi + 1)) {
        const c = l.split(',');
        const lat = Number(c[iLa]), lon = Number(c[iLo]), at = Date.parse(c[iT]);
        if (!c[iId] || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(at)) continue;
        const sky = iSky.map((i) => ({ c: c[i], ft: Number(c[i + 1]) || null })).filter((x) => x.c);
        const vis = c[iVis] ? parseFloat(String(c[iVis]).replace('+', '')) : NaN;
        const kt = nOrNull(c[iWs]), gk = nOrNull(c[iWg]), slp = nOrNull(c[iP]), alt = nOrNull(c[iAlt]);
        // 気温・露点・風・気圧（答え合わせ用。風は m/s、気圧は hPa。海面気圧がなければ高度計の値から）
        const met = { t: nOrNull(c[iTc]), td: nOrNull(c[iTd]), ws: kt == null ? null : Math.round(kt * 0.5144 * 10) / 10, wd: nOrNull(c[iWd]), wg: gk == null ? null : Math.round(gk * 0.5144 * 10) / 10, p: slp ?? (alt == null ? null : Math.round(alt * 33.8639 * 10) / 10) };
        out.push({ id: c[iId], lat, lon, at, wx: c[iWx] || '', sky, vis_m: Number.isFinite(vis) ? Math.round(vis * 1609) : null, auto: / AUTO /.test(c[iRaw] || ''), met });
      }
      if (out.length > 500) { METARS = out; metarAt = Date.now(); }
    } catch (e) {
      console.error('metars', e.message);
    }
  }
  loadMetars();
  setInterval(loadMetars, 20 * 60e3).unref();
  const COVER = { SKC: 0, CLR: 0, NSC: 0, NCD: 0, CAVOK: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, OVX: 100 };
  /** いちばん近い空港の観測（50km以内・2時間以内）。雲の量（%）・雨・霧も読み取って返す */
  function obsNear(lat, lon) {
    let best = null, bd = 50;
    const now = Date.now();
    for (const m of METARS) {
      if (Math.abs(m.lat - lat) > 0.6 || now - m.at > 2 * 3600e3) continue;
      const km = dist(lat, lon, m.lat, m.lon);
      if (km < bd) { bd = km; best = m; }
    }
    if (!best) return null;
    const wx = best.wx.split(/\s+/).filter(Boolean);
    const precip = wx.some((w) => /(RA|DZ|SN|SG|PL|GR|GS|UP|TS)/.test(w.replace(/^(\+|-|VC)/, '')) && !/^VC/.test(w));
    const fog = wx.some((w) => /FG/.test(w) && !/^VC/.test(w)) || (best.vis_m != null && best.vis_m < 1000);
    const cloud = best.sky.length ? Math.max(...best.sky.map((x) => COVER[x.c] ?? 0)) : null;
    // 自動の観測で「低い雲なし」（CLR・NCD）は、高い雲は見ていない
    const clearLow = best.sky.some((x) => ['CLR', 'NCD'].includes(x.c));
    return { id: best.id, km: Math.round(bd), at: new Date(best.at).toISOString(), wx: best.wx, cloud, clearLow, precip, fog, vis_m: best.vis_m, sky: best.sky.slice(0, 4), met: best.met };
  }

  // ---- 予報（Open-Meteo、3モデル）：0.1度の格子で30分キャッシュ
  const cache = new Map();
  let wBlockUntil = 0;
  const MODELS = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless'];
  const VARS = ['cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'precipitation', 'showers', 'visibility', 'temperature_2m', 'dew_point_2m', 'wind_speed_10m', 'pressure_msl'];
  // モデルごとの値も残す変数（晴れ間の較正と、気温・風の混ぜ方の研究用。予報の記録に入り、後から観測と答え合わせする）
  const IFS_VARS = ['cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high'];
  const BY = new Set(['cloud_cover', 'temperature_2m', 'dew_point_2m', 'wind_speed_10m']);
  async function weather(lat, lon) {
    const k = lat.toFixed(1) + ',' + lon.toFixed(1);
    const c = cache.get(k);
    if (c && Date.now() - c.at < 60 * 60e3) return c.v;
    // 提供元に断られた直後（429 など）は 15 分取りに行かず、古いデータがあればそれを返す（アプリは端末から直接取りに行く）
    if (Date.now() < wBlockUntil) { if (c) return c.v; throw new Error('weather blocked'); }
    const url = 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({ latitude: lat.toFixed(1), longitude: lon.toFixed(1), hourly: VARS.join(','), models: MODELS.join(','), timezone: 'GMT', forecast_days: 3, past_hours: 2 });
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) {
      if (r.status === 429) wBlockUntil = Date.now() + 15 * 60e3;
      if (c) return c.v;
      throw new Error('weather ' + r.status);
    }
    const j = await r.json();
    const H = j.hourly;
    // ECMWF IFS 9km の層別の雲量（sky-1.7.0〜、1〜3日先の晴れ間の表に使う。H-C11）。別に取り、失敗しても本体は止めない（無ければ今の表に戻る）
    let IF = null;
    try {
      const ri = await fetch('https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({ latitude: lat.toFixed(1), longitude: lon.toFixed(1), hourly: IFS_VARS.join(','), models: 'ecmwf_ifs', timezone: 'GMT', forecast_days: 4, past_hours: 2 }), { signal: AbortSignal.timeout(10000) });
      if (ri.ok) { const ji = await ri.json(); if (ji?.hourly?.time) { IF = new Map(); ji.hourly.time.forEach((t, i) => IF.set(t, i)); IF.h = ji.hourly; } }
      else if (ri.status === 429) wBlockUntil = Date.now() + 15 * 60e3;
    } catch { IF = null; }
    const ifsAt = (t) => {
      const i = IF?.get(t);
      if (i == null) return null;
      const g = (v) => (IF.h[v]?.[i] ?? null);
      const z = { low: g('cloud_cover_low'), mid: g('cloud_cover_mid'), high: g('cloud_cover_high') };
      return z.low == null || z.mid == null || z.high == null ? null : z;
    };
    const lim = Date.now() + 72 * 3600e3, from = Date.now() - 3 * 3600e3;
    const hours = H.time.map((t, i) => {
      const o = { t: t + ':00Z' };
      for (const v of VARS) {
        const xs = MODELS.map((m) => H[v + '_' + m]?.[i]).filter((x) => x != null);
        o[v] = xs.length ? { mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10, min: Math.min(...xs), max: Math.max(...xs), n: xs.length } : null;
        // 雲量はモデルごとの値も持つ（晴れ間の確率をモデル別の表で較正するため。sky-1.5.0〜）
        if (BY.has(v) && o[v]) o[v].by = Object.fromEntries(MODELS.map((m) => [m, H[v + '_' + m]?.[i]]).filter((e) => e[1] != null));
      }
      o.ifs = ifsAt(t);
      return o;
    }).filter((o) => { const x = Date.parse(o.t); return x >= from && x <= lim; });
    const v = { models: MODELS, hours, retrieved_at: new Date().toISOString() };
    cache.set(k, { at: Date.now(), v });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return v;
  }

  // 太陽高度（NOAA の簡易式。通知の「暗いか」の判定用。アプリ側は精密な天文計算を使う）
  function sunAlt(lat, lon, d) {
    const jd = d / 86400000 + 2440587.5, n = jd - 2451545.0;
    const L = (280.46 + 0.9856474 * n) % 360, g = ((357.528 + 0.9856003 * n) % 360) * rad;
    const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad, eps = (23.439 - 0.0000004 * n) * rad;
    const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), dec = Math.asin(Math.sin(eps) * Math.sin(lam));
    const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
    const ha = ((gmst * 15 + lon) * rad - ra);
    return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
  }

  // ---- オーロラ通知：毎時、登録地点ごとに「暗い・オーロラが見える範囲に出ている・雲が少ない」を確かめる
  let pushFn = null;
  async function auroraAlerts() {
    if (!ovation || !pushFn) return;
    const msgs = [];
    const now = Date.now();
    for (const u of Object.values(users)) {
      if (!u.token || u.aurora === false) continue;
      if (u.lastAlert && now - u.lastAlert < 10 * 3600e3) continue;
      if (inQuiet(u, now)) continue; // 通知を止める時間帯（本人の設定）。終わったあとにまだ見えれば送る
      if (sunAlt(u.lat, u.lon, now) > -10) continue;
      const a = auroraAt(u.lat, u.lon);
      if (!a || a.visible_max < (u.threshold || 10)) continue;
      let cloud = null;
      try {
        const w = await weather(u.lat, u.lon);
        // 予報に近くの空港の観測（いまの空）を混ぜてから、雲の量を見る（雨・霧なら送らない）
        const wo = S.applyObs({ weather: w, obs: obsNear(u.lat, u.lon) }).weather;
        const h = wo.hours.find((x) => Math.abs(Date.parse(x.t) - now) < 3600e3);
        cloud = h ? Math.round(S.skyCloud(h)) : null;
      } catch {}
      if (cloud != null && cloud > 60) continue;
      u.lastAlert = now;
      const M = AURORA_MSG[u.lang] || AURORA_MSG.en;
      msgs.push({ to: u.token, sound: 'default', title: M.title, body: M.body(dirName(a.visible_dir, u.lang), cloud ?? '?'), data: { t: 'aurora', k: 'aurora' }, categoryId: 'sky' });
    }
    if (msgs.length) { saveUsers(); pushFn(msgs); }
  }
  // 本人の時間帯で、通知を止める時間（[from, to)、日をまたいでもよい）に入っているか
  function inQuiet(u, now) {
    if (!u.quiet || u.quiet[0] === u.quiet[1]) return false;
    let h;
    try { h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: u.tz || 'UTC' }).format(new Date(now))); } catch { return false; }
    const [f, t] = u.quiet;
    return f < t ? h >= f && h < t : h >= f || h < t;
  }
  function dirName(d, lang) {
    const D = DIRS[lang] || DIRS.en;
    if (d == null) return D[8];
    return D[Math.round((((d % 360) + 360) % 360) / 45) % 8];
  }
  async function push(msgs) {
    for (let i = 0; i < msgs.length; i += 90) {
      try {
        const r = await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msgs.slice(i, i + 90)), signal: AbortSignal.timeout(10000) });
        const j = await r.json();
        (j.data || []).forEach((d, k) => {
          if (d.details?.error === 'DeviceNotRegistered') for (const u of Object.values(users)) if (u.token === msgs[i + k].to) u.token = null;
        });
      } catch (e) { console.error('push', e.message); }
    }
    saveUsers();
  }
  pushFn = push;
  setInterval(() => auroraAlerts().catch((e) => console.error(e)), 20 * 60e3).unref();

  // ---- 予測の記録：毎時、決まった地点について、アプリと同じ判定の結果と入力を保存する（上書きしない）
  async function logPredictions() {
    const issued = new Date();
    const file = path.join(PRED, issued.toISOString().slice(0, 10) + '.jsonl');
    for (const pt of POINTS) {
      try {
        const w = await weather(pt.lat, pt.lon);
        const obs = obsNear(pt.lat, pt.lon);
        const d = S.applyObs({ weather: w, aurora: auroraAt(pt.lat, pt.lon), kp_forecast: kpf, calibration: calibration(), obs });
        const items = S.withProb(S.today(pt.lat, pt.lon, d, issued).concat(S.goldenBlue(pt.lat, pt.lon, d.weather, issued)), pt.lat, pt.lon, d, issued);
        const rec = { issued_at: issued.toISOString(), engine: S.ENGINE_VERSION, point: pt.id, lat: pt.lat, lon: pt.lon,
          inputs: { weather_retrieved_at: w.retrieved_at, models: w.models, hours: w.hours.filter((h) => Date.parse(h.t) <= issued.getTime() + 36 * 3600e3), aurora: d.aurora, kp: kpf, obs },
          outputs: items };
        fs.appendFileSync(file, JSON.stringify(rec) + '\n');
      } catch (e) { fs.appendFileSync(file, JSON.stringify({ issued_at: issued.toISOString(), point: pt.id, error: String(e.message || e) }) + '\n'); }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  setTimeout(() => { logPredictions(); setInterval(logPredictions, 3600e3).unref(); }, 3 * 60e3).unref();

  // ---- HTTP
  const num = (x, lo, hi) => { const v = Number(x); return Number.isFinite(v) && v >= lo && v <= hi ? v : null; };
  function body(req) {
    return new Promise((ok) => { let s = ''; req.on('data', (d) => { s += d; if (s.length > 20000) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(s)); } catch { ok(null); } }); });
  }
  const send = (res, code, o) => res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(o));
  const PHENOMENA = ['aurora', 'sunset', 'sunrise', 'rainbow', 'doublerainbow', 'stars', 'milkyway', 'meteor', 'moon', 'goldenhour', 'bluehour', 'halo', 'other'];

  async function handle(req, res, u) {
    const p = u.pathname;
    if (p === '/api/sky' && req.method === 'GET') {
      const lat = num(u.searchParams.get('lat'), -90, 90), lon = num(u.searchParams.get('lon'), -180, 180);
      if (lat == null || lon == null) return send(res, 400, { error: 'lat/lon' });
      let w = null, err = null;
      try { w = await weather(lat, lon); } catch (e) { err = String(e.message); }
      return send(res, 200, { lat, lon, issued_at: new Date().toISOString(), engine: S.ENGINE_VERSION, weather: w, weather_error: err, obs: obsNear(lat, lon), aurora: auroraAt(lat, lon), kp_forecast: kpf, calibration: calibration(), note: 'blend=simple mean (not yet validated)' });
    }
    const OTHER_KINDS = ['fog', 'cloudsea', 'doublerainbow', 'moonbow', 'fireball', 'lightning', 'noctilucent', 'satellite', 'comet', 'sunpillar', 'greenflash', 'something'];
    if (p === '/api/report' && req.method === 'POST') {
      const b = await body(req);
      const lat = num(b?.lat, -90, 90), lon = num(b?.lon, -180, 180);
      const OUT = ['seen', 'looked_not_seen', 'clouded', 'not_observed'];
      if (!b || !PHENOMENA.includes(b.phenomenon) || !OUT.includes(b.outcome) || lat == null || lon == null) return send(res, 400, { error: 'bad report' });
      // 同じ人が同じ現象・同じ答えを10分以内にもう一度報告したら（2度押し・通信のやり直し）、1件として扱う（学習のデータが重複しないように）
      const dk = String(b.user || '').slice(0, 40) + '|' + b.phenomenon + '|' + b.outcome;
      const prev = recentReports.get(dk);
      if (b.user && prev && Date.now() - prev < 10 * 60e3) return send(res, 200, { ok: true, duplicate: true });
      if (b.user) recentReports.set(dk, Date.now());
      if (recentReports.size > 20000) recentReports.clear();
      // 報告の時点でサーバーが持っている入力（その地点の予報の写し・オーロラ予報）を、上書きせずに一緒に残す
      const k = lat.toFixed(1) + ',' + lon.toFixed(1);
      const c = cache.get(k);
      const now = Date.now();
      const inputs = c ? { weather_retrieved_at: c.v.retrieved_at, models: c.v.models, hours: c.v.hours.filter((h) => Math.abs(Date.parse(h.t) - now) <= 6 * 3600e3) } : null;
      const rec = {
        received_at: new Date().toISOString(), observed_at: typeof b.at === 'string' ? b.at.slice(0, 30) : null,
        phenomenon: b.phenomenon, outcome: b.outcome,
        label: b.outcome === 'seen' ? 1 : b.outcome === 'looked_not_seen' ? 0 : null, // 学習用：観測していない・雲で遮られたは「発生しなかった」に使わない
        lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100, accuracy_m: num(b.accuracy, 0, 1e6),
        strength: num(b.strength, 1, 3), beauty: num(b.beauty, 1, 5), dir: num(b.dir, 0, 360),
        // 「その他」のときの中身（決まった種類＋ひとこと。ひとことは公開しない・学習の参考だけ）
        kind: b.phenomenon === 'other' && OTHER_KINDS.includes(b.kind) ? b.kind : null,
        // 流れ星カウンター：数えた個数と時間（分）
        count: b.phenomenon === 'meteor' ? num(b.count, 0, 5000) : null, minutes: b.phenomenon === 'meteor' ? num(b.minutes, 1, 720) : null,
        note: b.phenomenon === 'other' && typeof b.note === 'string' ? b.note.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) || null : null,
        photo_consent: b.photo_consent === true,
        user: String(b.user || '').slice(0, 40), app: String(b.app || '').slice(0, 20), engine: String(b.engine || '').slice(0, 20), server_engine: S.ENGINE_VERSION,
        shown: b.shown && typeof b.shown === 'object' ? b.shown : null, shown_issued_at: typeof b.issued_at === 'string' ? b.issued_at.slice(0, 30) : null,
        inputs, aurora_input: auroraAt(lat, lon), kp_input: kpf ? kpf.filter((x) => Math.abs(Date.parse(x.t) - now) <= 12 * 3600e3) : null,
      };
      const line = JSON.stringify(rec);
      if (line.length > 200000) return send(res, 413, { error: 'too large' });
      fs.appendFile(REPORTS, line + '\n', () => {});
      if (rec.outcome === 'seen') {
        RECENT.push({ t: Date.now(), k: rec.phenomenon, kind: rec.kind, lat, lon, user: rec.user });
        while (RECENT.length && Date.now() - RECENT[0].t > 3 * 3600e3) RECENT.shift();
        if (RECENT.length > 50000) RECENT.splice(0, RECENT.length - 50000);
      }
      return send(res, 200, { ok: true });
    }
    // 近くで「見えた」報告（2時間以内・150km以内）。細かい場所は返さず、現象ごとの人数・おおよその距離・何分前だけ
    if (p === '/api/nearby' && req.method === 'GET') {
      const lat = num(u.searchParams.get('lat'), -90, 90), lon = num(u.searchParams.get('lon'), -180, 180);
      if (lat == null || lon == null) return send(res, 400, { error: 'bad' });
      const me = String(u.searchParams.get('user') || '').slice(0, 40);
      const now = Date.now(), R0 = 6371, rad = Math.PI / 180;
      const groups = new Map();
      for (const r of RECENT) {
        if (now - r.t > 2 * 3600e3 || (me && r.user === me)) continue;
        const d = 2 * R0 * Math.asin(Math.sqrt(Math.sin(((r.lat - lat) * rad) / 2) ** 2 + Math.cos(lat * rad) * Math.cos(r.lat * rad) * Math.sin(((r.lon - lon) * rad) / 2) ** 2));
        if (d > 150) continue;
        const key = r.k + (r.kind ? ':' + r.kind : '');
        const g = groups.get(key) || { key: r.k, kind: r.kind || null, users: new Set(), km: 1e9, latest: 0 };
        g.users.add(r.user || Math.random()); g.km = Math.min(g.km, d); g.latest = Math.max(g.latest, r.t);
        groups.set(key, g);
      }
      const out = [...groups.values()].map((g) => ({ key: g.key, kind: g.kind, n: g.users.size, km: Math.max(10, Math.ceil(g.km / 10) * 10), mins: Math.round((now - g.latest) / 60e3) })).sort((a, b) => b.n - a.n || a.mins - b.mins);
      return send(res, 200, { items: out.slice(0, 6) });
    }
    if (p === '/api/geo' && req.method === 'GET') {
      const q = String(u.searchParams.get('q') || '').slice(0, 80).trim();
      if (q.length < 2) return send(res, 200, { results: [] });
      try {
        const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({ name: q, count: 8, language: LANGS.includes(u.searchParams.get('lang')) ? u.searchParams.get('lang') : 'en', format: 'json' }), { signal: AbortSignal.timeout(10000) });
        const j = await r.json();
        return send(res, 200, { results: (j.results || []).map((x) => ({ name: x.name, admin: x.admin1 || '', country: x.country || '', lat: x.latitude, lon: x.longitude, tz: x.timezone || null })) });
      } catch { return send(res, 502, { results: [] }); }
    }
    if (p === '/api/register' && req.method === 'POST') {
      const b = await body(req);
      const id = String(b?.user || '').slice(0, 40);
      const lat = num(b?.lat, -90, 90), lon = num(b?.lon, -180, 180);
      if (!id || lat == null || lon == null) return send(res, 400, { error: 'bad' });
      const prev = users[id] || {};
      users[id] = { ...prev, token: typeof b.token === 'string' ? b.token.slice(0, 200) : prev.token || null, lat: Math.round(lat * 10) / 10, lon: Math.round(lon * 10) / 10, lang: LANGS.includes(b.lang) ? b.lang : 'en', aurora: b.aurora !== false, threshold: num(b.threshold, 1, 100) || 10, quiet: Array.isArray(b.quiet) && b.quiet.length === 2 && b.quiet.every((h) => Number.isInteger(h) && h >= 0 && h < 24) ? b.quiet : null, tz: typeof b.tz === 'string' && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(b.tz) ? b.tz : null, at: new Date().toISOString() };
      saveUsers();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/delete' && req.method === 'POST') {
      const b = await body(req);
      delete users[String(b?.user || '')];
      saveUsers();
      return send(res, 200, { ok: true });
    }
    return false;
  }
  return { handle, setOvation, setKpForecast, auroraAt, reachKm };
};
