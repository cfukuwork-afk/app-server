'use strict';
// 広告と購入の確認（段階9）。外部の署名をサーバーで確かめる
// - AdMob のリワード広告：サーバー側の確認（SSV）の呼び出しに付く Google の署名（ECDSA P-256 / SHA-256）
// - App Store の購入：StoreKit 2 の署名つき取引（JWS・ES256）。証明書の連鎖を Apple Root CA - G3 までたどる
const crypto = require('crypto');

// ════════ AdMob SSV ════════
// 鍵の一覧は Google が公開している。鍵は入れ替わるので、知らない key_id が来たら取り直す（1分に1回まで）
const ADMOB_KEYS_URL = 'https://www.gstatic.com/admob/reward/verifier-keys.json';
let admobKeys = new Map(); // keyId(文字列) -> KeyObject
let admobFetchedAt = 0;
let fetchKeys = async () => {
  const r = await fetch(ADMOB_KEYS_URL, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('keys ' + r.status);
  return (await r.json()).keys || [];
};
function loadAdmobKeys(list) {
  const m = new Map();
  for (const k of list) {
    try { m.set(String(k.keyId), crypto.createPublicKey(k.pem)); } catch { /* 読めない鍵は使わない */ }
  }
  admobKeys = m;
}
async function admobKey(keyId, now = Date.now()) {
  if (admobKeys.has(keyId)) return admobKeys.get(keyId);
  if (now - admobFetchedAt < 60000) return null;
  admobFetchedAt = now;
  try { loadAdmobKeys(await fetchKeys()); } catch { return null; }
  return admobKeys.get(keyId) || null;
}
/**
 * SSV の呼び出しを確かめる。rawQuery は URL の ? より後ろ（デコードしない元の文字列）
 * 署名の対象は signature= の前まで（最後の & は除く）。signature と key_id は最後の2つ
 * 返り値：{ ok:true, p } p は値（デコード済み）／{ ok:false, why }
 */
async function verifyAdmobSsv(rawQuery, now = Date.now()) {
  const i = rawQuery.indexOf('&signature=');
  if (i < 0) return { ok: false, why: 'noSignature' };
  const message = rawQuery.slice(0, i);
  const params = new URLSearchParams(rawQuery);
  const sig = params.get('signature'); const keyId = params.get('key_id');
  if (!sig || !keyId) return { ok: false, why: 'noSignature' };
  const key = await admobKey(keyId, now);
  if (!key) return { ok: false, why: 'unknownKey' };
  let good = false;
  try { good = crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'der' }, Buffer.from(sig, 'base64url')); } catch { good = false; }
  if (!good) return { ok: false, why: 'badSignature' };
  const p = Object.fromEntries(params.entries());
  return { ok: true, p };
}

// ════════ App Store（StoreKit 2 の JWS）════════
// Apple Root CA - G3 の SHA-256 指紋（Apple の公開一覧 support.apple.com/121728 と同じ値）
const APPLE_ROOT_G3_SHA256 = '63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179';
let rootFingerprints = new Set([APPLE_ROOT_G3_SHA256]);
const b64u = (s) => Buffer.from(s, 'base64url');
/**
 * 署名つき取引（JWS）を確かめて中身を返す。偽物・連鎖の切れた証明書・期限切れの証明書は断る
 * 返り値：{ ok:true, tx } ／ { ok:false, why }
 */
function verifyAppleJws(jws, now = Date.now()) {
  if (typeof jws !== 'string' || jws.length > 20000) return { ok: false, why: 'format' };
  const parts = jws.split('.');
  if (parts.length !== 3) return { ok: false, why: 'format' };
  let header, payload;
  try { header = JSON.parse(b64u(parts[0]).toString('utf8')); payload = JSON.parse(b64u(parts[1]).toString('utf8')); } catch { return { ok: false, why: 'format' }; }
  if (header.alg !== 'ES256' || !Array.isArray(header.x5c) || header.x5c.length < 2) return { ok: false, why: 'header' };
  let chain;
  try { chain = header.x5c.map((c) => new crypto.X509Certificate(Buffer.from(c, 'base64'))); } catch { return { ok: false, why: 'cert' }; }
  // 連鎖：葉 ← 中間 ← … ← ルート（ルートは指紋で固定）
  const root = chain[chain.length - 1];
  if (!rootFingerprints.has(root.fingerprint256.replace(/:/g, ''))) return { ok: false, why: 'root' };
  for (let k = 0; k < chain.length; k++) {
    const c = chain[k]; const issuer = chain[Math.min(k + 1, chain.length - 1)];
    const from = Date.parse(c.validFrom), to = Date.parse(c.validTo);
    // 証明書の期限は署名した時刻で見る（古い購入の復元でも通るように）。署名日時がなければ今
    const at = Number(payload.signedDate) || now;
    if (!(at >= from && at <= to)) return { ok: false, why: 'certTime' };
    if (k < chain.length - 1 && !c.checkIssued(issuer)) return { ok: false, why: 'chain' };
    if (!c.verify(issuer.publicKey)) return { ok: false, why: 'chain' };
  }
  // Apple の印（OID）：葉 1.2.840.113635.100.6.11.1、中間 1.2.840.113635.100.6.2.1（テストの鍵では省ける）
  if (rootFingerprints.has(APPLE_ROOT_G3_SHA256) && root.fingerprint256.replace(/:/g, '') === APPLE_ROOT_G3_SHA256) {
    if (!hasOid(chain[0], '1.2.840.113635.100.6.11.1') || !hasOid(chain[1], '1.2.840.113635.100.6.2.1')) return { ok: false, why: 'oid' };
  }
  let good = false;
  try { good = crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key: chain[0].publicKey, dsaEncoding: 'ieee-p1363' }, b64u(parts[2])); } catch { good = false; }
  if (!good) return { ok: false, why: 'signature' };
  return { ok: true, tx: payload };
}
// 拡張の OID が証明書に含まれるか（DER の中に OID の並びがあるかで見る）
function hasOid(cert, oid) {
  const n = oid.split('.').map(Number);
  const body = [40 * n[0] + n[1]];
  for (const v of n.slice(2)) {
    const st = []; let x = v; st.unshift(x & 0x7f); x >>= 7;
    while (x > 0) { st.unshift((x & 0x7f) | 0x80); x >>= 7; }
    body.push(...st);
  }
  const needle = Buffer.from([0x06, body.length, ...body]);
  return cert.raw.includes(needle);
}

module.exports = {
  verifyAdmobSsv, verifyAppleJws, ADMOB_KEYS_URL, APPLE_ROOT_G3_SHA256,
  // テストだけで使う（本物の Google・Apple の鍵の代わりに作った鍵を使う）
  _test: {
    setAdmobKeys: (list) => { loadAdmobKeys(list); admobFetchedAt = Date.now(); },
    setFetchKeys: (f) => { fetchKeys = f; admobFetchedAt = 0; },
    addRoot: (fp) => rootFingerprints.add(fp.replace(/:/g, '').toUpperCase()),
  },
};
