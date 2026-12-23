// Moodpeek（親しい人のロック画面に、いまの気分を顔文字で置いておく）— 外部ライブラリなし・Node.js 22
//  - 匿名アカウント（端末ごと）。名前だけ決めて使う
//  - グループ（自分を入れて10人まで）・招待コード・名前の変更・退出
//  - 投稿（顔文字・キャラの絵・落書き・画像スタンプ＋ひとこと）。ウィジェットは各人の最新だけ、履歴はカレンダーで
//  - ブロック・通報・データ削除、届いたら通知（Expo のプッシュ）
//  - 招待ページ /j/<code>、利用規約 /terms、プライバシー /privacy、管理画面 /admin（最初に開いた人がパスワードを決める）
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3103);
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const IMG = path.join(DATA, 'img');
fs.mkdirSync(IMG, { recursive: true });
const DB_FILE = path.join(DATA, 'db.json');
const SECRET_FILE = path.join(DATA, 'secret');
if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
const ADMIN_FILE = path.join(DATA, 'admin.json');
const CONF_FILE = path.join(__dirname, 'store.json'); // App Store の住所など（公開してよい値だけ）

const MAX_MEMBERS = 10; // 自分を入れて10人（クラスの仲良しグループがまるごと入れる数）
const FREE_GROUPS = 2;
const MOODS = {
  sleepy: { ja: 'ねむい', en: 'Sleepy', ko: '졸려', 'zh-Hans': '困了', 'zh-Hant': '想睡', es: 'Con sueño', fr: 'Fatigué', de: 'Müde', it: 'Ho sonno', pt: 'Com sono', kao: '(´-ω-`)zz' },
  miss: { ja: '会いたい', en: 'Miss you', ko: '보고 싶어', 'zh-Hans': '想见你', 'zh-Hant': '想見你', es: 'Te extraño', fr: 'Tu me manques', de: 'Vermisse dich', it: 'Mi manchi', pt: 'Saudade', kao: '(っ´ω`c)♡' },
  work: { ja: 'がんばり中', en: 'Busy', ko: '열일 중', 'zh-Hans': '努力中', 'zh-Hant': '努力中', es: 'Ocupado', fr: 'Occupé', de: 'Beschäftigt', it: 'Impegnato', pt: 'Ocupado', kao: '(ง`ω´)ง' },
  eat: { ja: 'ごはん中', en: 'Eating', ko: '밥 먹는 중', 'zh-Hans': '吃饭中', 'zh-Hant': '吃飯中', es: 'Comiendo', fr: 'À table', de: 'Beim Essen', it: 'A tavola', pt: 'Comendo', kao: '(*´ч`*)' },
  move: { ja: '移動中', en: 'On my way', ko: '이동 중', 'zh-Hans': '在路上', 'zh-Hant': '在路上', es: 'En camino', fr: 'En route', de: 'Unterwegs', it: 'In viaggio', pt: 'A caminho', kao: 'ε=┌(・_・)┘' },
  free: { ja: 'ひま', en: 'Bored', ko: '심심해', 'zh-Hans': '无聊', 'zh-Hant': '無聊', es: 'Aburrido', fr: 'Je m’ennuie', de: 'Langweilig', it: 'Mi annoio', pt: 'Entediado', kao: '(´ー`)' },
  down: { ja: 'しょんぼり', en: 'Down', ko: '시무룩', 'zh-Hans': '沮丧', 'zh-Hant': '沮喪', es: 'Bajón', fr: 'Pas le moral', de: 'Niedergeschlagen', it: 'Giù di morale', pt: 'Pra baixo', kao: '(´・ω・`)' },
  happy: { ja: 'うれしい', en: 'Happy', ko: '기뻐', 'zh-Hans': '开心', 'zh-Hant': '開心', es: 'Feliz', fr: 'Content', de: 'Glücklich', it: 'Felice', pt: 'Feliz', kao: '(*´▽`*)' },
};
// 言語（アプリと同じ10言語）
const LANGS = ['ja', 'en', 'ko', 'zh-Hans', 'zh-Hant', 'es', 'fr', 'de', 'it', 'pt'];
const langOf = (l) => (LANGS.includes(l) ? l : l === 'zh' ? 'zh-Hans' : 'en');
const COLORS = ['#E58B6B', '#5AA39B', '#C98BB5', '#6C9BD2', '#D9A441', '#8C9A5B', '#7C6BC4', '#D9727F', '#4FA0B8', '#B08455'];

/* ---------- 小さな道具 ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const rid = (n = 9) => crypto.randomBytes(n).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x');
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
const now = () => Date.now();
// 見た目の1文字ずつに分ける（👨‍👩‍👧‍👦 や 👍🏽、🇯🇵 を1文字として数え、途中で切らない）
const SEG = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const chars = (s) => (SEG ? [...SEG.segment(String(s ?? ''))].map((x) => x.segment) : [...String(s ?? '')]);
const clip = (s, n) => chars(s).slice(0, n).join('').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim();

const buckets = new Map();
function limited(key, max, windowMs) {
  const t = now();
  const b = buckets.get(key);
  if (!b || t - b.start > windowMs) {
    buckets.set(key, { start: t, n: 1 });
    return false;
  }
  return ++b.n > max;
}
setInterval(() => {
  const t = now();
  for (const [k, b] of buckets) if (t - b.start > 3600e3) buckets.delete(k);
}, 600e3).unref();

async function readBody(req, limit = 64 * 1024) {
  const parts = [];
  let n = 0;
  // 大きすぎるときも最後まで受け取ってから 413 を返す（途中で切ると、アプリには「通信できません」としか見えない）
  for await (const c of req) {
    n += c.length;
    if (n <= limit) parts.push(c);
    else if (n > limit * 8) {
      req.destroy();
      break;
    }
  }
  if (n > limit) throw Object.assign(new Error('too large'), { status: 413 });
  return Buffer.concat(parts).toString('utf8');
}
async function readJson(req, limit) {
  const s = await readBody(req, limit);
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    throw Object.assign(new Error('bad json'), { status: 400 });
  }
}
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
const fail = (status, code) => Object.assign(new Error(code), { status, code });
const html = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", ...headers });
  res.end(body);
};

/* ---------- 保存（1つのJSONファイル。書き込みはまとめて） ---------- */
let db = { users: {}, groups: {}, posts: [], reports: [] };
try {
  db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
} catch {}
let dirty = false;
let saving = false;
function touch() {
  dirty = true;
}
async function flush() {
  if (!dirty || saving) return;
  saving = true;
  dirty = false;
  try {
    const tmp = DB_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(db));
    await fsp.rename(tmp, DB_FILE);
  } catch (e) {
    dirty = true;
    console.error('save failed', e);
  } finally {
    saving = false;
  }
}
setInterval(flush, 1500).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await flush(); process.exit(0); });

// 投稿は新しい順に検索することが多いので、グループごとの索引を持つ
const byGroup = new Map();
function indexPost(p) {
  if (!byGroup.has(p.g)) byGroup.set(p.g, []);
  byGroup.get(p.g).push(p);
}
for (const p of db.posts) indexPost(p);

// 古い投稿（400日より前）を消す
async function prune() {
  const limit = now() - 400 * 86400e3;
  const keep = [];
  for (const p of db.posts) {
    if (p.at >= limit) keep.push(p);
    else if (p.img) await fsp.rm(path.join(IMG, p.img), { force: true });
  }
  if (keep.length !== db.posts.length) {
    db.posts = keep;
    byGroup.clear();
    for (const p of keep) indexPost(p);
    touch();
  }
}
setInterval(() => prune().catch(() => {}), 6 * 3600e3).unref();

/* ---------- アカウント ---------- */
function auth(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!m) throw fail(401, 'auth');
  const u = db.users[m[1]];
  if (!u || u.banned || u.tokenHash !== hash(m[2])) throw fail(401, 'auth');
  u.seen = now();
  return u;
}
const pub = (u) => (u ? { id: u.id, name: u.name, color: u.color } : { id: '', name: '?', color: '#999' });
const myGroups = (u) => Object.values(db.groups).filter((g) => g.members.includes(u.id));
function latestOf(g, viewer) {
  const list = byGroup.get(g.id) || [];
  const out = {};
  const blocked = new Set(viewer.blocked || []);
  for (let i = list.length - 1; i >= 0; i--) {
    const p = list[i];
    if (out[p.from] || blocked.has(p.from) || !g.members.includes(p.from)) continue;
    out[p.from] = postOut(p, viewer);
    if (Object.keys(out).length >= g.members.length) break;
  }
  return out;
}
// リアクション（顔文字8種類。番号で持つので、自由な文字は入らない）
const REACTS = ['(≧▽≦)', '(°o°)', '( ´∀`)b', '(๑´ڡ`๑)', '(´；ω；`)', '(っ˘ω˘ς)', '٩(ˊᗜˋ*)و', '(｡•́︿•̀｡)'];
const reOut = (p, viewer) => {
  const bl = new Set(viewer?.blocked || []);
  return Object.entries(p.re || {}).filter(([uid, r]) => !bl.has(uid) && db.users[uid] && REACTS[r]).map(([uid, r]) => ({ u: uid, r }));
};
// ひとこと返信：投稿した本人には全員分、返した人には自分の分だけを見せる（ほかのメンバーには見えない）
const rpOut = (p, viewer) => {
  if (!p.rp || !viewer) return [];
  const bl = new Set(viewer.blocked || []);
  return Object.entries(p.rp).filter(([uid]) => (viewer.id === p.from || uid === viewer.id) && !bl.has(uid) && db.users[uid]).map(([uid, x]) => ({ u: uid, t: x.t, at: x.at }));
};
const postOut = (p, viewer) => {
  const rp = rpOut(p, viewer);
  return { id: p.id, g: p.g, from: p.from, kind: p.kind, mood: p.mood || null, kao: p.kao || null, word: p.word || '', img: p.img ? '/img/' + p.img : null, at: p.at, ...(p.fu ? { fu: p.fu } : {}), re: reOut(p, viewer), ...(rp.length ? { rp } : {}) };
};
function groupOut(g, viewer) {
  return { id: g.id, name: g.name, code: g.code, owner: g.owner, members: g.members.map((id) => pub(db.users[id])), latest: latestOf(g, viewer), createdAt: g.createdAt, muted: (viewer?.muted || []).includes(g.id) };
}
function syncOut(u) {
  return {
    me: { id: u.id, name: u.name, color: u.color, lang: u.lang, plus: !!u.plus, quietUntil: u.quietUntil && u.quietUntil > now() ? u.quietUntil : 0 },
    groups: myGroups(u).sort((a, b) => a.createdAt - b.createdAt).map((g) => groupOut(g, u)),
    blocked: (u.blocked || []).map((id) => pub(db.users[id])).filter((x) => x.id),
    serverTime: now(),
  };
}


/* ---------- ウィジェット用の中身（ウィジェット自身が定期的に取りに来る。アプリを開いていなくても名前の変更なども反映される） ---------- */
// アプリの src/widgetSync.ts と同じ形にする。画像は "art:<気分>"（端末にある絵）か "remote:/img/..."（ウィジェットが取りに行く）
const WT = {
  ja: { reacted: (n, k) => `${n}が ${k} を送りました`, you: 'あなた', empty: 'アプリでグループを作ろう', hint: 'まだ誰も送っていません', noPost: 'まだ気分が届いていません', noPostMe: 'タップして気分を送ろう', doodle: '落書きが届きました', stamp: 'イラストが届きました', group: 'グループ' },
  en: { reacted: (n, k) => `${n} reacted ${k}`, you: 'You', empty: 'Make a group in the app', hint: 'No one has posted yet', noPost: 'No mood yet', noPostMe: 'Tap to share your mood', doodle: 'Sent a doodle', stamp: 'Sent a picture', group: 'Group' },
  ko: { reacted: (n, k) => `${n} 님이 ${k} 을(를) 보냈어요`, you: '나', empty: '앱에서 그룹을 만들어요', hint: '아직 아무도 보내지 않았어요', noPost: '아직 기분이 오지 않았어요', noPostMe: '탭해서 기분을 보내요', doodle: '낙서가 왔어요', stamp: '일러스트가 왔어요', group: '그룹' },
  'zh-Hans': { reacted: (n, k) => `${n} 回应了 ${k}`, you: '你', empty: '在应用里创建群组吧', hint: '还没有人发送', noPost: '还没有收到心情', noPostMe: '点按发送心情', doodle: '发来了涂鸦', stamp: '发来了插画', group: '群组' },
  'zh-Hant': { reacted: (n, k) => `${n} 回應了 ${k}`, you: '你', empty: '在 App 裡建立群組吧', hint: '還沒有人傳送', noPost: '還沒有收到心情', noPostMe: '點一下傳送心情', doodle: '傳來了塗鴉', stamp: '傳來了插畫', group: '群組' },
  es: { reacted: (n, k) => `${n} reaccionó ${k}`, you: 'Tú', empty: 'Crea un grupo en la app', hint: 'Nadie ha publicado aún', noPost: 'Aún sin ánimo', noPostMe: 'Toca para compartir tu ánimo', doodle: 'Envió un garabato', stamp: 'Envió una imagen', group: 'Grupo' },
  fr: { reacted: (n, k) => `${n} a réagi ${k}`, you: 'Vous', empty: 'Créez un groupe dans l’app', hint: 'Personne n’a encore publié', noPost: 'Pas encore d’humeur', noPostMe: 'Touchez pour partager votre humeur', doodle: 'A envoyé un gribouillis', stamp: 'A envoyé une image', group: 'Groupe' },
  de: { reacted: (n, k) => `${n} hat mit ${k} reagiert`, you: 'Du', empty: 'Erstelle eine Gruppe in der App', hint: 'Noch hat niemand gepostet', noPost: 'Noch keine Stimmung', noPostMe: 'Tippen, um deine Stimmung zu teilen', doodle: 'Hat eine Kritzelei geschickt', stamp: 'Hat ein Bild geschickt', group: 'Gruppe' },
  it: { reacted: (n, k) => `${n} ha reagito ${k}`, you: 'Tu', empty: 'Crea un gruppo nell’app', hint: 'Nessuno ha ancora pubblicato', noPost: 'Ancora nessun umore', noPostMe: 'Tocca per condividere il tuo umore', doodle: 'Ha inviato uno scarabocchio', stamp: 'Ha inviato un’immagine', group: 'Gruppo' },
  pt: { reacted: (n, k) => `${n} reagiu ${k}`, you: 'Você', empty: 'Crie um grupo no app', hint: 'Ninguém postou ainda', noPost: 'Nenhum humor ainda', noPostMe: 'Toque para compartilhar seu humor', doodle: 'Enviou um rabisco', stamp: 'Enviou uma imagem', group: 'Grupo' },
};
function tintHex(hex, a = 0.17) {
  const mm = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!mm) return '#F3ECE2';
  const n = parseInt(mm[1], 16);
  const mix = (c) => Math.round(c * a + 255 * (1 - a));
  return '#' + [mix(n >> 16), mix((n >> 8) & 255), mix(n & 255)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function widgetOut(u, tzMin, theme) {
  const L = WT[langOf(u.lang)];
  const local = (ms) => new Date(ms + tzMin * 60e3);
  const hhmmTz = (at) => {
    const d = local(at), n = local(now());
    const hm = `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    return d.toISOString().slice(0, 10) === n.toISOString().slice(0, 10) ? hm : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${hm}`;
  };
  const strip = (x) => String(x || '').replace(/[‎‏‪-‮⁦-⁩]/g, '');
  const person = (m, p, me) => {
    let k = '', img = '';
    if (p) {
      if (p.kind === 'kao') k = p.kao || (p.mood ? MOODS[p.mood]?.kao || '' : '');
      else if (p.kind === 'art' && p.mood) { k = MOODS[p.mood]?.kao || ''; img = 'art:' + p.mood; }
      else if (p.img) img = 'remote:' + p.img;
    }
    k = strip(k);
    const base = { id: m.id, n: me ? L.you : m.name, c: m.color, bg: tintHex(m.color), me };
    if (!k && !img) return { ...base, k: '( ˘ω˘ )', img: '', t: '', w: p ? p.word || '' : me ? L.noPostMe : L.noPost, np: !p };
    return { ...base, k, img, t: p ? hhmmTz(p.at) : '', w: p?.word || '' };
  };
  const s = syncOut(u);
  const groups = {}, people = {}, personOrder = [];
  const atOf = {};
  for (const g of s.groups) {
    const list = [];
    for (const m of g.members) {
      const p = g.latest[m.id];
      const w = person(m, p, m.id === u.id);
      list.push({ ...w, at: p?.at || 0 });
      if (m.id !== u.id) { const key = `${g.id}_${m.id}`; people[key] = { ...w, g: g.id }; personOrder.push(key); atOf[key] = p?.at || 0; }
    }
    list.sort((a, b) => b.at - a.at);
    groups[g.id] = { name: g.name, people: list.map(({ at, ...x }) => x) };
  }
  personOrder.sort((a, b) => atOf[b] - atOf[a]);
  const order = s.groups.map((g) => g.id);
  return {
    GroupMoods: { groups, order, empty: L.empty, hint: L.hint, theme },
    FriendMood: { people, order: personOrder, empty: L.empty, theme },
  };
}

/* ---------- 通知（Expo のプッシュ） ---------- */
function moodText(p, lang) {
  const l = langOf(lang);
  if (p.kind === 'kao') return p.kao || (p.mood && MOODS[p.mood]?.kao) || '';
  if (p.kind === 'art') return (MOODS[p.mood]?.kao || '') + ' ' + (MOODS[p.mood]?.[l] || MOODS[p.mood]?.en || '');
  if (p.kind === 'doodle') return WT[l].doodle;
  if (p.kind === 'stamp') return WT[l].stamp;
  return '';
}
async function notify(p, g, from) {
  bump(g.members.filter((id) => id !== from.id));
  const msgs = [];
  for (const id of g.members) {
    if (id === from.id) continue;
    const u = db.users[id];
    if (!u || !u.pushToken || (u.blocked || []).includes(from.id)) continue;
    const body = [moodText(p, u.lang), p.word].filter(Boolean).join('  ');
    // w：ウィジェット書き換え用（端末の通知拡張が、アプリを起動せずにロック画面のウィジェットを更新する）
    const w = { g: g.id, u: from.id, k: p.kind === 'kao' ? p.kao || (p.mood && MOODS[p.mood]?.kao) || '' : p.kind === 'art' ? MOODS[p.mood]?.kao || '' : '', w: p.word || '', at: p.at, m: p.kind === 'art' ? p.mood : undefined, img: (p.kind === 'doodle' || p.kind === 'stamp') && p.img ? '/img/' + p.img : undefined };
    // 通知を切ったグループも、ウィジェットは更新したいので、音も表示もない静かな通知だけ送る
    // 通知を一時オフ（1時間・3時間など）中も同じく静かな通知だけ
    if ((u.muted || []).includes(g.id) || (u.quietUntil && u.quietUntil > now())) {
      msgs.push({ to: u.pushToken, _contentAvailable: true, priority: 'normal', data: { t: 'post', g: g.id, from: from.id, w } });
      continue;
    }
    msgs.push({ to: u.pushToken, title: from.name, subtitle: g.members.length > 2 ? g.name : undefined, body, sound: 'default', mutableContent: true, _contentAvailable: true, priority: 'high', data: { t: 'post', g: g.id, from: from.id, w } });
  }
  for (let i = 0; i < msgs.length; i += 90) {
    try {
      const r = await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(msgs.slice(i, i + 90)), signal: AbortSignal.timeout(10000) });
      const j = await r.json().catch(() => ({}));
      (j.data || []).forEach((t, k) => {
        if (t?.details?.error === 'DeviceNotRegistered') {
          const u = Object.values(db.users).find((x) => x.pushToken === msgs[i + k].to);
          if (u) (u.pushToken = null), touch();
        }
      });
    } catch (e) {
      console.error('push failed', e.message);
    }
  }
}
// 名前の変更・参加など、ウィジェットの中身を書き換えたいときの静かな通知
async function silent(g, exceptId, data) {
  bump(g.members.filter((id) => id !== exceptId));
  const msgs = g.members.filter((id) => id !== exceptId).map((id) => db.users[id]).filter((u) => u?.pushToken).map((u) => ({ to: u.pushToken, _contentAvailable: true, priority: 'normal', data }));
  if (!msgs.length) return;
  try {
    await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msgs), signal: AbortSignal.timeout(10000) });
  } catch {}
}

/* ---------- 画像（PNG / JPEG だけ。中身を見て判定） ---------- */
async function saveImage(b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length < 100 || buf.length > 600 * 1024) throw fail(413, 'image_size');
  let ext = '';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ext = 'png';
  else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = 'jpg';
  else throw fail(415, 'image_type');
  const name = rid(12) + '.' + ext;
  await fsp.writeFile(path.join(IMG, name), buf);
  return name;
}


/* ---------- すぐ届く更新（ロングポーリング）：アプリを開いている間、変更があれば数秒以内に知らせる ---------- */
// 携帯回線・Wi-Fi どちらでも普通の HTTPS で動く（中継やファイアウォールに強い）。最大 25 秒待って、何もなければ空で返す
const ver = new Map(); // ユーザー → 変更の番号
const waiters = new Map(); // ユーザー → 待っている応答
function bump(ids) {
  for (const id of ids) {
    ver.set(id, (ver.get(id) || 0) + 1);
    const ws = waiters.get(id);
    if (ws) { waiters.delete(id); for (const fn of ws) fn(); }
  }
}
function waitFor(u, since, res) {
  const cur = ver.get(u.id) || 0;
  if (since !== cur) return json(res, 200, { v: cur, changed: since >= 0 && since !== cur });
  let done = false;
  const finish = () => { if (done) return; done = true; clearTimeout(tm); const set = waiters.get(u.id); if (set) set.delete(finish); json(res, 200, { v: ver.get(u.id) || 0, changed: true }); };
  const tm = setTimeout(() => { if (done) return; done = true; const set = waiters.get(u.id); if (set) set.delete(finish); json(res, 200, { v: ver.get(u.id) || 0, changed: false }); }, 25000);
  if (!waiters.has(u.id)) waiters.set(u.id, new Set());
  waiters.get(u.id).add(finish);
  res.on('close', () => { if (!done) { done = true; clearTimeout(tm); const set = waiters.get(u.id); if (set) set.delete(finish); } });
}

/* ---------- API ---------- */
async function api(req, res, p, ip) {
  const m = (re) => p.match(re);
  const method = req.method;

  if (p === '/v1/register' && method === 'POST') {
    if (limited('reg:' + ip, 20, 3600e3)) throw fail(429, 'slow_down');
    const b = await readJson(req);
    const name = clip(b.name, 12);
    if (!name) throw fail(400, 'name');
    const token = rid(24);
    const u = { id: rid(8), tokenHash: hash(token), name, color: COLORS[Math.floor(Math.random() * COLORS.length)], lang: langOf(b.lang), pushToken: null, blocked: [], muted: [], plus: false, createdAt: now(), seen: now() };
    db.users[u.id] = u;
    touch();
    return json(res, 200, { uid: u.id, token, ...syncOut(u) });
  }

  // 引き継ぎコードで、新しい端末に同じアカウントを戻す（古い端末はログアウトになる）
  if (p === '/v1/transfer/claim' && method === 'POST') {
    if (limited('xfer:' + ip, 10, 3600e3)) throw fail(429, 'slow_down');
    const b = await readJson(req);
    const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 10) throw fail(400, 'code');
    const h = hash(code);
    const t = now();
    const owner = Object.values(db.users).find((x) => x.xfer && x.xfer.h === h && x.xfer.exp > t && !x.banned);
    if (!owner) throw fail(404, 'code');
    const token = rid(24);
    owner.tokenHash = hash(token);
    owner.pushToken = null;
    delete owner.xfer;
    owner.seen = t;
    touch();
    return json(res, 200, { uid: owner.id, token, ...syncOut(owner) });
  }

  const u = auth(req);
  if (limited('u:' + u.id, 600, 3600e3)) throw fail(429, 'slow_down');

  // 引き継ぎコードを発行（24時間有効。新しく発行すると前のコードは使えなくなる）
  if (p === '/v1/transfer' && method === 'POST') {
    if (limited('xfermk:' + u.id, 20, 3600e3)) throw fail(429, 'slow_down');
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(10);
    const code = Array.from(bytes, (x) => A[x % A.length]).join('');
    u.xfer = { h: hash(code), exp: now() + 24 * 3600e3 };
    touch();
    return json(res, 200, { code, exp: u.xfer.exp });
  }

  if (p === '/v1/sync' && method === 'GET') return json(res, 200, syncOut(u));
  if (p === '/v1/widget' && method === 'GET') {
    const q = new URL(req.url, 'http://x').searchParams;
    const tz = Math.max(-840, Math.min(840, Number(q.get('tz')) || 0));
    const theme = /^#[0-9a-fA-F]{6}$/.test(q.get('theme') || '') ? q.get('theme') : '#FFFDF8';
    return json(res, 200, widgetOut(u, tz, theme));
  }
  if (p === '/v1/wait' && method === 'GET') return waitFor(u, Number(new URL(req.url, 'http://x').searchParams.get('v') ?? -1), res);

  if (p === '/v1/me' && method === 'PUT') {
    const b = await readJson(req);
    if (b.name != null) {
      const name = clip(b.name, 12);
      if (!name) throw fail(400, 'name');
      u.name = name;
      for (const g of myGroups(u)) silent(g, u.id, { t: 'sync' });
    }
    if (b.color && COLORS.includes(b.color)) u.color = b.color;
    if (b.lang) u.lang = langOf(b.lang);
    if (b.pushToken !== undefined) {
      const t = b.pushToken ? String(b.pushToken).slice(0, 200) : null;
      if (t) for (const o of Object.values(db.users)) if (o.id !== u.id && o.pushToken === t) o.pushToken = null; // 同じ端末で作り直したとき
      u.pushToken = t;
    }
    if (typeof b.plus === 'boolean') u.plus = b.plus;
    // 通知を一時オフ：quietMin 分（0で解除、最長24時間）
    if (b.quietMin !== undefined) {
      const m = Math.max(0, Math.min(1440, Math.round(Number(b.quietMin) || 0)));
      u.quietUntil = m ? now() + m * 60e3 : 0;
    }
    touch();
    return json(res, 200, syncOut(u));
  }

  if (p === '/v1/me' && method === 'DELETE') {
    for (const g of myGroups(u)) leaveGroup(g, u);
    const mine = db.posts.filter((x) => x.from === u.id);
    for (const x of mine) if (x.img) await fsp.rm(path.join(IMG, x.img), { force: true });
    db.posts = db.posts.filter((x) => x.from !== u.id);
    byGroup.clear();
    for (const x of db.posts) indexPost(x);
    for (const o of Object.values(db.users)) if (o.blocked?.includes(u.id)) o.blocked = o.blocked.filter((x) => x !== u.id);
    delete db.users[u.id];
    touch();
    return json(res, 200, { ok: true });
  }

  if (p === '/v1/groups' && method === 'POST') {
    const b = await readJson(req);
    if (myGroups(u).length >= FREE_GROUPS && !u.plus) throw fail(402, 'plus');
    if (myGroups(u).length >= 30) throw fail(400, 'too_many');
    const g = { id: rid(8), name: clip(b.name, 12) || WT[langOf(u.lang)].group, owner: u.id, members: [u.id], code: newCode(), createdAt: now() };
    db.groups[g.id] = g;
    touch();
    return json(res, 200, { group: groupOut(g, u), ...syncOut(u) });
  }

  if (p === '/v1/join' && method === 'POST') {
    if (limited('join:' + u.id, 30, 3600e3)) throw fail(429, 'slow_down');
    const b = await readJson(req);
    const code = String(b.code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const g = Object.values(db.groups).find((x) => x.code === code);
    if (!g) throw fail(404, 'code');
    if (!g.members.includes(u.id)) {
      if (g.members.length >= MAX_MEMBERS) throw fail(409, 'full');
      if (myGroups(u).length >= FREE_GROUPS && !u.plus) throw fail(402, 'plus');
      g.members.push(u.id);
      touch();
      silent(g, u.id, { t: 'sync' });
    }
    return json(res, 200, { group: groupOut(g, u), ...syncOut(u) });
  }

  let mm;
  if ((mm = m(/^\/v1\/invite\/([a-z0-9]+)$/)) && method === 'GET') {
    const g = Object.values(db.groups).find((x) => x.code === mm[1]);
    if (!g) throw fail(404, 'code');
    return json(res, 200, { name: g.name, count: g.members.length, full: g.members.length >= MAX_MEMBERS, joined: g.members.includes(u.id) });
  }

  if ((mm = m(/^\/v1\/groups\/([A-Za-z0-9_-]+)(\/[a-z]+)?$/))) {
    const g = db.groups[mm[1]];
    if (!g || !g.members.includes(u.id)) throw fail(404, 'group');
    const sub = mm[2] || '';
    if (sub === '' && method === 'PATCH') {
      const b = await readJson(req);
      const name = clip(b.name, 12);
      if (!name) throw fail(400, 'name');
      g.name = name;
      touch();
      silent(g, u.id, { t: 'sync' });
      return json(res, 200, syncOut(u));
    }
    if (sub === '/leave' && method === 'POST') {
      leaveGroup(g, u);
      touch();
      return json(res, 200, syncOut(u));
    }
    if (sub === '/mute' && method === 'POST') {
      const b = await readJson(req);
      u.muted = (u.muted || []).filter((x) => x !== g.id);
      if (b.mute) u.muted.push(g.id);
      touch();
      return json(res, 200, syncOut(u));
    }
    if (sub === '/posts' && method === 'POST') {
      if (limited('post:' + u.id, 120, 3600e3)) throw fail(429, 'slow_down');
      const b = await readJson(req, 900 * 1024);
      const kind = ['kao', 'art', 'doodle', 'stamp'].includes(b.kind) ? b.kind : null;
      if (!kind) throw fail(400, 'kind');
      const post = { id: rid(9), g: g.id, from: u.id, kind, at: now() };
      if (kind === 'kao' || kind === 'art') {
        if (b.mood && MOODS[b.mood]) post.mood = b.mood;
        if (kind === 'kao') post.kao = clip(b.kao, 14) || (post.mood ? MOODS[post.mood].kao : '');
        if (kind === 'kao' && !post.kao) throw fail(400, 'kao');
        if (kind === 'art' && !post.mood) throw fail(400, 'mood');
      } else {
        post.img = await saveImage(b.image);
      }
      const word = clip(b.word, 20);
      if (word) post.word = word;
      // 作業中：何分作業するか（5〜240分）。終わる時刻を持たせ、友だちの画面とウィジェットに残り時間を出す
      const fm = Math.round(Number(b.focus) || 0);
      if ((kind === 'kao' || kind === 'art') && fm >= 5 && fm <= 240) post.fu = post.at + fm * 60e3;
      db.posts.push(post);
      indexPost(post);
      touch();
      notify(post, g, u);
      return json(res, 200, { post: postOut(post, u), ...syncOut(u) });
    }
    // リアクション：{ post, r }（r = -1 で取り消し）。自分の投稿には付けない
    if (sub === '/react' && method === 'POST') {
      if (limited('react:' + u.id, 300, 3600e3)) throw fail(429, 'slow_down');
      const b = await readJson(req);
      const p = db.posts.find((x) => x.id === b.post && x.g === g.id);
      if (!p) throw fail(404, 'post');
      if (p.from === u.id) throw fail(400, 'own');
      const r = Number(b.r);
      const prev = p.re?.[u.id];
      if (r === -1) {
        if (p.re) delete p.re[u.id];
      } else if (Number.isInteger(r) && REACTS[r]) {
        p.re = { ...(p.re || {}), [u.id]: r };
      } else throw fail(400, 'r');
      touch();
      bump([p.from]);
      // 投稿した人に知らせる（新しく付けた・変えたときだけ。通知を切ったグループ・一時オフ・ブロック中は送らない）
      const a = db.users[p.from];
      if (r !== -1 && prev !== r && a?.pushToken && !(a.blocked || []).includes(u.id) && !(a.muted || []).includes(g.id) && !(a.quietUntil && a.quietUntil > now())) {
        const L = WT[langOf(a.lang)];
        fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify([{ to: a.pushToken, title: g.members.length > 2 ? g.name : 'Moodpeek', body: L.reacted(u.name, REACTS[r]), sound: 'default', data: { t: 'react', g: g.id } }]), signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
      return json(res, 200, syncOut(u));
    }
    // ひとこと返信：{ post, text }（20文字まで・投稿した本人にだけ届く。空文字で取り消し）。チャットにはしない
    if (sub === '/reply' && method === 'POST') {
      if (limited('reply:' + u.id, 120, 3600e3)) throw fail(429, 'slow_down');
      const b = await readJson(req);
      const p = db.posts.find((x) => x.id === b.post && x.g === g.id);
      if (!p) throw fail(404, 'post');
      if (p.from === u.id) throw fail(400, 'own');
      const text = clip(b.text, 20);
      const had = p.rp?.[u.id]?.t;
      if (!text) {
        if (p.rp) delete p.rp[u.id];
      } else {
        p.rp = { ...(p.rp || {}), [u.id]: { t: text, at: now() } };
      }
      touch();
      bump([p.from]);
      const a = db.users[p.from];
      if (text && text !== had && a?.pushToken && !(a.blocked || []).includes(u.id) && !(a.muted || []).includes(g.id) && !(a.quietUntil && a.quietUntil > now())) {
        fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify([{ to: a.pushToken, title: u.name, subtitle: g.members.length > 2 ? g.name : undefined, body: '↩︎ ' + text, sound: 'default', data: { t: 'reply', g: g.id, post: p.id } }]), signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
      return json(res, 200, { post: postOut(p, u), ...syncOut(u) });
    }
    if (sub === '/history' && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams;
      const from = Number(q.get('from')) || 0;
      const to = Number(q.get('to')) || now() + 1;
      const blocked = new Set(u.blocked || []);
      const list = (byGroup.get(g.id) || []).filter((x) => x.at >= from && x.at < to && !blocked.has(x.from)).slice(-500).map((x) => postOut(x, u));
      // カレンダーの点は、端末の時差（tz：分）での日付で打つ（日本の朝0〜9時の投稿が前の日にならないように）
      const tz = Math.max(-840, Math.min(840, Number(q.get('tz')) || 0));
      const days = {};
      for (const x of byGroup.get(g.id) || []) if (!blocked.has(x.from)) days[new Date(x.at + tz * 60e3).toISOString().slice(0, 10)] = 1;
      return json(res, 200, { posts: list, days: Object.keys(days), users: Object.fromEntries([...new Set(list.map((x) => x.from))].map((id) => [id, pub(db.users[id])])) });
    }
  }

  if (p === '/v1/block' && method === 'POST') {
    const b = await readJson(req);
    const t = db.users[b.uid];
    if (!t || t.id === u.id) throw fail(404, 'user');
    u.blocked = [...new Set([...(u.blocked || []), t.id])];
    touch();
    return json(res, 200, syncOut(u));
  }
  if ((mm = m(/^\/v1\/block\/([A-Za-z0-9_-]+)$/)) && method === 'DELETE') {
    u.blocked = (u.blocked || []).filter((x) => x !== mm[1]);
    touch();
    return json(res, 200, syncOut(u));
  }
  if (p === '/v1/report' && method === 'POST') {
    if (limited('rep:' + u.id, 30, 3600e3)) throw fail(429, 'slow_down');
    const b = await readJson(req);
    const post = b.post ? db.posts.find((x) => x.id === b.post) : null;
    const target = post ? post.from : b.uid;
    if (!db.users[target]) throw fail(404, 'user');
    db.reports.push({ id: rid(8), by: u.id, user: target, post: post ? post.id : null, reason: clip(b.reason, 200), at: now(), done: false });
    touch();
    return json(res, 200, { ok: true });
  }
  throw fail(404, 'not_found');
}
function leaveGroup(g, u) {
  g.members = g.members.filter((x) => x !== u.id);
  if (!g.members.length) {
    delete db.groups[g.id];
    return;
  }
  if (g.owner === u.id) g.owner = g.members[0];
  silent(g, u.id, { t: 'sync' });
}

/* ---------- ページ（招待・規約・プライバシー） ---------- */
function storeConf() {
  try {
    return JSON.parse(fs.readFileSync(CONF_FILE, 'utf8'));
  } catch {
    return {};
  }
}
const pageLang = (req, q) => (q.get('lang') === 'ja' || (!q.get('lang') && /^ja\b/i.test(String(req.headers['accept-language'] || ''))) ? 'ja' : 'en');
const CSS = `*{box-sizing:border-box}body{margin:0;font:16px/1.75 -apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;color:#2B2633;background:#FFF6EE}main{max-width:720px;margin:0 auto;padding:32px 20px 60px}h1{font-size:26px;line-height:1.3;margin:0 0 6px}h2{font-size:18px;margin:28px 0 6px}a{color:#E8604C}.logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:20px;margin-bottom:24px}.logo img{width:40px;height:40px;border-radius:10px}.card{background:#fff;border-radius:22px;padding:28px 22px;text-align:center;box-shadow:0 6px 24px rgba(232,96,76,.12)}.btn{display:inline-block;margin:8px 4px 0;padding:14px 22px;border-radius:999px;background:#2B2633;color:#fff;text-decoration:none;font-weight:800}.btn.sub{background:#F3ECE2;color:#2B2633}.code{font:800 22px ui-monospace,Menlo,monospace;letter-spacing:.12em;background:#FFF1E6;border-radius:12px;padding:8px 14px;display:inline-block;margin:10px 0}.small{font-size:13px;color:#8A8396}table{border-collapse:collapse;width:100%;font-size:14px}td,th{border-bottom:1px solid #eee;padding:8px;text-align:left;vertical-align:top}`;
const shell = (lang, title, body) => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><main><div class="logo"><img src="/icon.png" alt="">Moodpeek</div>${body}</main></body></html>`;

function invitePage(req, q, code) {
  const lang = pageLang(req, q);
  const g = Object.values(db.groups).find((x) => x.code === code);
  const conf = storeConf();
  const store = conf.appStoreUrl || 'https://apps.apple.com/search?term=Moodpeek';
  const ja = lang === 'ja';
  if (!g) return shell(lang, 'Moodpeek', `<div class="card"><h1>${ja ? 'この招待は使えません' : 'This invite is no longer valid'}</h1><p>${ja ? 'グループが無くなったか、招待コードが変わりました。招待した人にもう一度送ってもらってください。' : 'The group was removed or the code changed. Ask your friend to send a new invite.'}</p></div>`);
  return shell(lang, 'Moodpeek', `<div class="card"><p>${ja ? 'Moodpeek で' : 'You’re invited to'}</p><h1>「${esc(g.name)}」${ja ? 'に招待されています' : ''}</h1><p class="small">${ja ? `いま ${g.members.length}人（最大${MAX_MEMBERS}人）` : `${g.members.length} of ${MAX_MEMBERS} people`}</p>
<a class="btn" href="nowmoji://join/${esc(code)}">${ja ? 'アプリで参加する' : 'Join in the app'}</a><a class="btn sub" href="${esc(store)}">${ja ? 'アプリを入手する' : 'Get the app'}</a>
<p class="small" style="margin-top:22px">${ja ? 'アプリを入れたあと、この画面に戻って「アプリで参加する」を押すか、アプリで下のコードを入力してください。' : 'After installing, come back and tap “Join in the app”, or enter this code in the app.'}</p><div class="code">${esc(code)}</div></div>`);
}

const TERMS = {
  ja: `<h1>利用規約</h1><p class="small">最終更新：2026年11月26日</p>
<p>この利用規約は、Moodpeek 運営者（以下「運営者」）が提供するアプリ「Moodpeek」（以下「本アプリ」）の利用条件を定めるものです。本アプリを使った時点で、この規約に同意したものとします。</p>
<h2>1. 本アプリについて</h2><p>本アプリは、招待した親しい人同士で、いまの気分（顔文字・イラスト・落書き・画像・ひとこと）を共有するためのものです。投稿は同じグループのメンバーにだけ表示されます。</p>
<h2>2. 投稿の責任</h2><p>投稿した内容の責任は、投稿した人にあります。他人の権利（著作権・肖像権・プライバシーなど）を侵害するもの、法令に反するもの、暴力的・性的・差別的なもの、嫌がらせやいじめにあたるもの、なりすまし、迷惑行為となるものは投稿できません。</p>
<h2>3. 通報とブロック</h2><p>不適切な投稿や利用者は、アプリの中から通報・ブロックできます。運営者は通報を受けた内容を確認し、24時間以内を目安に、投稿の削除や利用者の利用停止など必要な対応を行います。対応の結果を個別にお知らせしないことがあります。</p>
<h2>4. 利用停止</h2><p>この規約に反する利用があった場合、運営者は予告なく投稿を削除し、利用を停止できます。</p>
<h2>5. 有料プラン（Moodpeek Plus）</h2><p>Moodpeek Plus は App Store の自動更新サブスクリプションです。料金はアプリ内に表示します。期間の終わる24時間前までに解約しない限り自動で更新されます。解約は iPhone の「設定」→ 自分の名前 →「サブスクリプション」からできます。無料体験がある場合、体験期間中に解約しなければ有料期間に移ります。返金は Apple の規定に従います。</p>
<h2>6. 免責</h2><p>運営者は、本アプリを提供し続けること、届くまでの時間、データが失われないことを保証しません。本アプリの利用によって生じた損害について、運営者に故意または重大な過失がある場合を除き、責任を負いません。</p>
<h2>7. 変更</h2><p>運営者は、必要に応じてこの規約を変更できます。変更後に本アプリを使った場合、変更に同意したものとします。</p>
<h2>8. お問い合わせ</h2><p><a href="/support?lang=ja">お問い合わせフォーム</a></p>`,
  en: `<h1>Terms of Use</h1><p class="small">Last updated: November 26, 2026</p>
<p>These terms govern your use of the Moodpeek app (the “App”) provided by the Moodpeek operator (the “Operator”). By using the App you agree to these terms.</p>
<h2>1. The App</h2><p>The App lets invited close friends share how they feel right now (kaomoji, illustrations, doodles, pictures and a short note). Posts are shown only to members of the same group.</p>
<h2>2. Your posts</h2><p>You are responsible for what you post. You may not post anything that infringes others’ rights (copyright, likeness, privacy, etc.), breaks the law, is violent, sexual or discriminatory, harasses or bullies others, impersonates someone, or is spam. There is no tolerance for objectionable content or abusive users.</p>
<h2>3. Reporting and blocking</h2><p>You can report or block any post or user from within the App. The Operator reviews reports and, typically within 24 hours, removes offending content and suspends users as needed.</p>
<h2>4. Suspension</h2><p>If you break these terms, the Operator may remove your posts and suspend your use without notice.</p>
<h2>5. Moodpeek Plus</h2><p>Moodpeek Plus is an auto-renewing App Store subscription. Prices are shown in the App. It renews automatically unless cancelled at least 24 hours before the end of the current period. Manage or cancel it in Settings → your name → Subscriptions. If a free trial is offered, it converts to a paid subscription unless cancelled during the trial. Refunds follow Apple’s policies. Apple’s standard EULA also applies: https://www.apple.com/legal/internet-services/itunes/dev/stdeula/</p>
<h2>6. Disclaimer</h2><p>The Operator does not guarantee uninterrupted service, delivery times or that data will never be lost, and is not liable for damages arising from use of the App except in cases of intent or gross negligence.</p>
<h2>7. Changes</h2><p>The Operator may update these terms. Continued use after an update means you accept it.</p>
<h2>8. Contact</h2><p><a href="/support?lang=en">Contact form</a></p>`,
};
const PRIVACY = {
  ja: `<h1>プライバシーポリシー</h1><p class="small">最終更新：2026年12月6日</p>
<p>Moodpeek（以下「本アプリ」）は、必要最小限の情報だけを扱います。</p>
<h2>扱う情報</h2><p>・あなたが決めた表示名、表示色、言語<br>・あなたが投稿した気分・ひとこと・落書き・画像と、その日時<br>・参加しているグループ、ブロックした相手、通報の内容<br>・通知を送るための端末の通知用トークン</p><p>電話番号、メールアドレス、連絡先、位置情報、広告ID は集めません。アカウントは端末ごとの匿名のものです。</p>
<h2>使い道</h2><p>グループのメンバーに投稿を届けること、通知を送ること、通報への対応と不正利用の防止のためだけに使います。投稿の内容を広告に使ったり、第三者に販売したりしません。</p>
<h2>広告と利用状況の記録</h2><p>無料版では、アプリの画面の下に Google AdMob の広告を表示します（Moodpeek Plus・ロック画面・ウィジェットには表示しません）。iPhoneの「トラッキングを許可」で許可した人には、Google が広告IDを使ってその人に合った広告を配信します。許可しない人（または尋ねられていない人）には、個人に合わせない広告を配信します。どちらの場合も、Google は広告の配信・不正防止・効果測定のために端末の情報（IPアドレス・端末の種類など）を扱います。EU・英国などでは同意の画面を表示します。許可はいつでも iPhone の「設定 → プライバシーとセキュリティ → トラッキング」で変えられます。<br>また、アプリの改善のため、1日1回、端末内で作るランダムなID・インストール日・有料プランの利用の有無・アプリのバージョン・言語だけを送ります。位置・氏名・広告IDは含まず、IPアドレスは保存しません。</p>
<h2>外部サービス</h2><p>通知の送信に Expo（Expo Push Service）と Apple（APNs）を、データの保管にお借りしているサーバー（ConoHa）を使います。購入の処理は Apple が行い、本アプリは支払い情報を受け取りません。</p>
<h2>保存期間と削除</h2><p>投稿は最長400日で自動的に消えます。アプリの「設定」→「データを削除」から、あなたのアカウントと投稿・画像をいつでもすべて削除できます。</p>
<h2>お問い合わせ</h2><p><a href="/support?lang=ja">お問い合わせフォーム</a></p>`,
  en: `<h1>Privacy Policy</h1><p class="small">Last updated: December 6, 2026</p>
<p>Moodpeek (the “App”) handles only the minimum information it needs.</p>
<h2>What we handle</h2><p>• The display name, color and language you choose<br>• The moods, notes, doodles and pictures you post, and when<br>• The groups you are in, people you block, and reports you send<br>• Your device’s push notification token</p><p>We do not collect phone numbers, email addresses, contacts, location or advertising IDs. Accounts are anonymous and tied to your device.</p>
<h2>How we use it</h2><p>Only to deliver your posts to your group, send notifications, handle reports and prevent abuse. Your posts are never used for advertising or sold to third parties.</p>
<h2>Ads and usage records</h2><p>The free version shows Google AdMob banner ads at the bottom of app screens (never with Moodpeek Plus, on the lock screen or in widgets). If you allow tracking in the iPhone prompt, Google uses the advertising identifier to show ads that fit you; if you don't allow it (or haven't been asked), ads are non-personalized. Either way, Google processes device information such as IP address to serve ads, prevent fraud and measure performance. Users in the EU/UK see a consent form. You can change this anytime in iPhone Settings → Privacy & Security → Tracking.<br>To improve the app, it sends once a day only a random in-app ID, the install date, whether you have a paid plan, the app version and language. No location, name or advertising ID is included, and IP addresses are not stored.</p>
<h2>Services we use</h2><p>Expo (Expo Push Service) and Apple (APNs) to send notifications, and a rented server (ConoHa) to store data. Purchases are processed by Apple; the App never receives payment details.</p>
<h2>Retention and deletion</h2><p>Posts are deleted automatically after at most 400 days. You can delete your account and all your posts and pictures at any time from Settings → Delete my data in the App.</p>
<h2>Contact</h2><p><a href="/support?lang=en">Contact form</a></p>`,
};

/* ---------- 管理画面（通報の確認） ---------- */
function isAdmin(req) {
  const c = (String(req.headers.cookie || '').match(/(?:^|;\s*)nm_admin=([^;]+)/) || [])[1];
  if (!c) return false;
  const [exp, sig] = c.split('.');
  return Number(exp) > now() && sig === sign('admin.' + exp);
}
function adminLogin(msg, first) {
  return shell('ja', '管理', `<h1>Moodpeek 管理</h1><p>${esc(msg)}</p><form method="post" action="/admin/login"><input type="password" name="pw" minlength="10" required autocomplete="${first ? 'new-password' : 'current-password'}" style="font-size:16px;padding:10px;border-radius:10px;border:1px solid #ddd"> <button class="btn">${first ? '決める' : 'ログイン'}</button></form>`);
}
function adminPage() {
  const rows = db.reports.slice().reverse().slice(0, 200).map((r) => {
    const post = r.post ? db.posts.find((x) => x.id === r.post) : null;
    const who = db.users[r.user];
    const body = post ? (post.img ? `<img src="/img/${esc(post.img)}" style="max-width:120px;border-radius:8px">` : esc(post.kao || MOODS[post.mood]?.ja || '')) + (post.word ? `<br>${esc(post.word)}` : '') : '（投稿の指定なし）';
    return `<tr><td>${new Date(r.at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}<br>${r.done ? '対応済み' : '<b>未対応</b>'}</td><td>${who ? esc(who.name) + (who.banned ? '（停止中）' : '') : '（削除済み）'}<br><span class="small">${esc(r.user)}</span></td><td>${body}<br><span class="small">理由：${esc(r.reason || '-')}</span></td><td><form method="post" action="/admin/act"><input type="hidden" name="id" value="${esc(r.id)}">${post ? '<button class="btn sub" name="a" value="delpost">投稿を削除</button>' : ''}${who && !who.banned ? '<button class="btn sub" name="a" value="ban">利用停止</button>' : ''}${!r.done ? '<button class="btn sub" name="a" value="done">対応済みにする</button>' : ''}</form></td></tr>`;
  });
  const users = Object.keys(db.users).length;
  const msgs = (db.messages || []).slice().reverse().slice(0, 50).map((x) => `<tr><td>${new Date(x.at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</td><td style="white-space:pre-wrap">${esc(x.msg)}</td></tr>`).join('');
  return shell('ja', '管理', `<h2>お問い合わせ</h2><table>${msgs || '<tr><td>ありません</td></tr>'}</table><h1>通報</h1><p class="small">利用者 ${users}人・グループ ${Object.keys(db.groups).length}・投稿 ${db.posts.length}件</p><table><tr><th>日時</th><th>相手</th><th>内容</th><th></th></tr>${rows.join('') || '<tr><td colspan="4">通報はありません</td></tr>'}</table>`);
}

/* ---------- サーバー ---------- */
const ICON = (() => {
  try {
    return fs.readFileSync(path.join(__dirname, 'public', 'icon.png'));
  } catch {
    return null;
  }
})();
const server = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p.startsWith('/v1/')) {
      // Web版の確認用（認証はヘッダーなので、どこからでも読めて問題ない）
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      return await api(req, res, p, ip);
    }
    if (p === '/app-ads.txt') return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('google.com, pub-7354297559288194, DIRECT, f08c47fec0942fa0\n'); // AdMob の確認用
    if (p === '/health') return json(res, 200, { ok: true });
    if (p === '/icon.png' && ICON) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(ICON);
    }
    let mm;
    if ((mm = p.match(/^\/img\/([A-Za-z0-9_-]+\.(png|jpg))$/))) {
      const f = path.join(IMG, mm[1]);
      if (!fs.existsSync(f)) return json(res, 404, { error: 'not_found' });
      res.writeHead(200, { 'Content-Type': mm[2] === 'png' ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(f).pipe(res);
    }
    if ((mm = p.match(/^\/j\/([a-z0-9]{4,16})$/))) return html(res, 200, invitePage(req, url.searchParams, mm[1]));
    if (p === '/terms' || p === '/privacy') {
      const lang = pageLang(req, url.searchParams);
      const body = (p === '/terms' ? TERMS : PRIVACY)[lang];
      return html(res, 200, shell(lang, p === '/terms' ? (lang === 'ja' ? '利用規約' : 'Terms of Use') : lang === 'ja' ? 'プライバシーポリシー' : 'Privacy Policy', body + `<p class="small" style="margin-top:30px"><a href="?lang=${lang === 'ja' ? 'en' : 'ja'}">${lang === 'ja' ? 'English' : '日本語'}</a></p>`));
    }
    if ((p === '/' || p === '/support') && req.method !== 'POST') {
      const lang = pageLang(req, url.searchParams);
      const ja = lang === 'ja';
      return html(res, 200, shell(lang, 'Moodpeek', `<h1>${ja ? '親しい人のロック画面に、いまの気分を。' : 'Your mood, on your close friends’ lock screens.'}</h1><p>${ja ? '顔文字やイラストで、いまの気分を親しい人だけに届けるアプリです。届いた気分は相手のロック画面やホーム画面のウィジェットに表示されます。' : 'Share how you feel right now with kaomoji and cute illustrations, only with the people you invite. It shows up on their lock screen and home screen widgets.'}</p><h2>${ja ? 'お問い合わせ' : 'Contact'}</h2>${url.searchParams.get('sent') ? `<p><b>${ja ? '送信しました。ありがとうございます。' : 'Sent. Thank you!'}</b></p>` : ''}<form method="post" action="/support?lang=${lang}"><p><textarea name="msg" required maxlength="2000" rows="6" style="width:100%;font:inherit;padding:10px;border-radius:12px;border:1px solid #e3d9cd" placeholder="${ja ? '内容（返信が必要な場合は連絡先も書いてください）' : 'Your message (include a way to reach you if you need a reply)'}"></textarea></p><button class="btn">${ja ? '送信する' : 'Send'}</button></form><p><a href="/terms?lang=${lang}">${ja ? '利用規約' : 'Terms of Use'}</a> ・ <a href="/privacy?lang=${lang}">${ja ? 'プライバシーポリシー' : 'Privacy Policy'}</a></p>`));
    }
    if (p === '/support' && req.method === 'POST') {
      if (limited('sup:' + ip, 10, 3600e3)) return json(res, 429, { error: 'slow_down' });
      const msg = clip(new URLSearchParams(await readBody(req, 16 * 1024)).get('msg'), 2000);
      if (msg) {
        db.messages = db.messages || [];
        db.messages.push({ at: now(), msg });
        touch();
      }
      res.writeHead(303, { Location: '/support?sent=1&lang=' + pageLang(req, url.searchParams) });
      return res.end();
    }
    if (p === '/admin') {
      if (!isAdmin(req)) return html(res, 200, adminLogin(fs.existsSync(ADMIN_FILE) ? 'パスワードを入力してください。' : '初めて開きました。管理用のパスワード（10文字以上）を決めてください。', !fs.existsSync(ADMIN_FILE)));
      return html(res, 200, adminPage());
    }
    if (p === '/admin/login' && req.method === 'POST') {
      if (limited('login:' + ip, 10, 600e3)) return html(res, 429, adminLogin('しばらく待ってからお試しください。', false));
      const pw = new URLSearchParams(await readBody(req)).get('pw') || '';
      if (!fs.existsSync(ADMIN_FILE)) {
        if (pw.length < 10) return html(res, 200, adminLogin('10文字以上で決めてください。', true));
        const salt = rid(12);
        fs.writeFileSync(ADMIN_FILE, JSON.stringify({ salt, h: crypto.scryptSync(pw, salt, 32).toString('hex') }), { mode: 0o600 });
      } else {
        const a = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
        if (!crypto.timingSafeEqual(Buffer.from(a.h, 'hex'), crypto.scryptSync(pw, a.salt, 32))) return html(res, 200, adminLogin('パスワードが違います。', false));
      }
      const exp = now() + 7 * 86400e3;
      res.writeHead(303, { Location: '/admin', 'Set-Cookie': `nm_admin=${exp}.${sign('admin.' + exp)}; Path=/; Max-Age=${7 * 86400}; HttpOnly; Secure; SameSite=Strict` });
      return res.end();
    }
    if (p === '/admin/act' && req.method === 'POST') {
      if (!isAdmin(req)) return html(res, 403, adminLogin('ログインしてください。', false));
      const f = new URLSearchParams(await readBody(req));
      const r = db.reports.find((x) => x.id === f.get('id'));
      if (r) {
        const a = f.get('a');
        if (a === 'delpost' && r.post) {
          const post = db.posts.find((x) => x.id === r.post);
          if (post?.img) await fsp.rm(path.join(IMG, post.img), { force: true });
          db.posts = db.posts.filter((x) => x.id !== r.post);
          byGroup.clear();
          for (const x of db.posts) indexPost(x);
          r.done = true;
        }
        if (a === 'ban' && db.users[r.user]) {
          const t = db.users[r.user];
          t.banned = true;
          for (const g of myGroups(t)) leaveGroup(g, t);
          r.done = true;
        }
        if (a === 'done') r.done = true;
        touch();
      }
      res.writeHead(303, { Location: '/admin' });
      return res.end();
    }
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: e.code || (status === 500 ? 'server' : e.message) });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log('nowmoji on', PORT));
