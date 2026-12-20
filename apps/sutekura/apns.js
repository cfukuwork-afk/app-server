// すてくら：APNs（Apple のプッシュ通知）を送る — 外部ライブラリなし（node:http2 と node:crypto の ES256 署名）
//  - 次の4つがそろったときだけ動く。どれかが無ければ「送らない」（enabled: false）で、ほかの機能はそのまま使える
//      APNS_KEY_PATH（.p8 の鍵ファイルの場所） APNS_KEY_ID（鍵のID） APNS_TEAM_ID（チームID） APNS_TOPIC（アプリのバンドルID）
//    環境変数になければ DATA_DIR/apns.env（KEY=VALUE の行）から読む（常駐の設定を変えずにサーバーへ置けるように）
//  - 鍵そのものはリポジトリに入れない（公開リポジトリのため）。サーバーの /srv/data/sutekura/ に置く
//  - 認証のトークン（JWT）は40分ごとに作り直す（Apple は20〜60分の間を求める）
//  - 410（もう使われていない端末）・BadDeviceToken などの端末は「消してよい」として返す
'use strict';
const http2 = require('node:http2');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
const JWT_MS = 40 * 60 * 1000;
const GONE_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic', 'ExpiredToken']);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** DATA_DIR/apns.env を読む（無ければ空） */
function readEnvFile(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(APNS_[A-Z_]+)\s*=\s*"?([^"#]*?)"?\s*$/.exec(line);
      if (m) out[m[1]] = m[2];
    }
  } catch { /* 無いときは送らない */ }
  return out;
}

/**
 * @param {{ env?: object, dataDir?: string, log?: (msg: string) => void }} o
 * @returns {{ enabled: boolean, reason: string|null, sendMany: (jobs: Array) => Promise<{ sent: number, failed: number, gone: string[] }>, jwt?: () => string, close: () => void }}
 */
module.exports = function makeApns({ env = process.env, dataDir = '', log = (m) => console.error(m) } = {}) {
  const fileEnv = dataDir ? readEnvFile(path.join(dataDir, 'apns.env')) : {};
  const get = (k) => String(env[k] || fileEnv[k] || '').trim();
  const cfg = { keyPath: get('APNS_KEY_PATH'), keyId: get('APNS_KEY_ID'), teamId: get('APNS_TEAM_ID'), topic: get('APNS_TOPIC'), host: get('APNS_HOST') };
  const off = (reason) => ({ enabled: false, reason, sendMany: async () => ({ sent: 0, failed: 0, gone: [] }), close() {} });
  if (!cfg.keyPath || !cfg.keyId || !cfg.teamId || !cfg.topic) return off('notConfigured');
  let key;
  try {
    key = crypto.createPrivateKey(fs.readFileSync(cfg.keyPath));
    if (key.asymmetricKeyType !== 'ec') return off('badKey');
  } catch {
    log('sutekura apns: 鍵を読めない');
    return off('badKey');
  }

  // ── 認証のトークン（ES256 の JWT）。40分は同じものを使う ──
  let jwtCache = null;
  function jwt(force = false) {
    const now = Date.now();
    if (!force && jwtCache && now - jwtCache.at < JWT_MS) return jwtCache.t;
    const head = b64({ alg: 'ES256', kid: cfg.keyId });
    const body = b64({ iss: cfg.teamId, iat: Math.floor(now / 1000) });
    const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    jwtCache = { t: `${head}.${body}.${sig}`, at: now };
    return jwtCache.t;
  }

  // ── つなぎっぱなしの HTTP/2（本番・開発の行き先ごとに1本） ──
  const sessions = new Map();
  function session(origin) {
    const s0 = sessions.get(origin);
    if (s0 && !s0.closed && !s0.destroyed) return s0;
    const s = http2.connect(origin);
    s.on('error', (e) => { log('sutekura apns: ' + e.message); sessions.delete(origin); });
    s.on('close', () => sessions.delete(origin));
    s.on('goaway', () => sessions.delete(origin));
    s.setTimeout(5 * 60 * 1000, () => s.close()); // 使わないまま5分たったら閉じる
    s.unref();
    sessions.set(origin, s);
    return s;
  }

  /** 1台へ送る。返り値：{ status, reason } */
  function sendOne(job, retried = false) {
    const origin = cfg.host || HOSTS[job.env === 'sandbox' ? 'sandbox' : 'production'];
    const alert = job.type === 'alert';
    const body = JSON.stringify(job.payload);
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };
      let req;
      try {
        const headers = {
          ':method': 'POST',
          ':path': '/3/device/' + job.token,
          authorization: 'bearer ' + jwt(),
          'apns-topic': cfg.topic,
          'apns-push-type': alert ? 'alert' : 'background',
          'apns-priority': alert ? '10' : '5', // サイレント通知は 5 でなければならない
          'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400),
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        };
        if (job.collapseId) headers['apns-collapse-id'] = String(job.collapseId).slice(0, 64);
        req = session(origin).request(headers);
      } catch (e) {
        return finish({ status: 0, reason: e.message });
      }
      let status = 0; let text = '';
      req.setEncoding('utf8');
      req.on('response', (h) => { status = Number(h[':status']); });
      req.on('data', (c) => { if (text.length < 2000) text += c; });
      req.on('end', () => {
        let reason = null;
        try { reason = text ? JSON.parse(text).reason || null : null; } catch { /* 理由なし */ }
        finish({ status, reason });
      });
      req.on('error', (e) => finish({ status: 0, reason: e.message }));
      req.setTimeout(10000, () => { req.close(); finish({ status: 0, reason: 'timeout' }); });
      req.end(body);
    }).then((r) => {
      // 認証のトークンが古いと言われたら、1回だけ作り直して送り直す
      if (!retried && r.status === 403 && (r.reason === 'ExpiredProviderToken' || r.reason === 'InvalidProviderToken')) { jwt(true); return sendOne(job, true); }
      return r;
    });
  }

  /** jobs: [{ token, env, type: 'alert'|'background', payload, collapseId }] */
  async function sendMany(jobs) {
    let sent = 0, failed = 0; const gone = [];
    const rs = await Promise.all(jobs.map((j) => sendOne(j)));
    rs.forEach((r, i) => {
      if (r.status === 200) sent++;
      else {
        failed++;
        if (r.status === 410 || (r.status === 400 && GONE_REASONS.has(r.reason))) gone.push(jobs[i].token);
        else log(`sutekura apns: ${r.status} ${r.reason || ''}`);
      }
    });
    return { sent, failed, gone };
  }

  function close() { for (const s of sessions.values()) s.close(); sessions.clear(); }
  return { enabled: true, reason: null, sendMany, jwt, close };
};
