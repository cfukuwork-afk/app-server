// 共有した旅行の通知（アプリを開いていなくても、ほかのメンバーの変更や精算のことが届くように）
// ・だれかが支出を追加した
// ・だれかが「自分の分は入力し終わった」を押した／全員がそろった
// ・旅行が終わって1日後と7日後に、まだ払っていない人へ精算のお知らせ（「精算が終わった」を押したら止まる）
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MSG = {
  ja: { added: (w, x, a) => `${w}が「${x}」${a}を追加しました`, one: (w, n, m) => `${w}が入力を終えました（${n}/${m}人）`, all: () => '全員が入力しました。精算しましょう', remind: (to, a) => `${to}さんへの精算 ${a} がまだです` },
  en: { added: (w, x, a) => `${w} added “${x}” ${a}`, one: (w, n, m) => `${w} has finished adding expenses (${n}/${m})`, all: () => 'Everyone has added their expenses. Time to settle up', remind: (to, a) => `You still owe ${to} ${a}` },
  ko: { added: (w, x, a) => `${w} 님이 「${x}」 ${a}을(를) 추가했어요`, one: (w, n, m) => `${w} 님이 입력을 마쳤어요 (${n}/${m})`, all: () => '모두 입력했어요. 정산해요', remind: (to, a) => `${to} 님에게 ${a} 정산이 아직이에요` },
  'zh-Hans': { added: (w, x, a) => `${w} 添加了「${x}」${a}`, one: (w, n, m) => `${w} 已完成录入（${n}/${m}）`, all: () => '大家都录入完了，来结算吧', remind: (to, a) => `你还需向 ${to} 结算 ${a}` },
  'zh-Hant': { added: (w, x, a) => `${w} 新增了「${x}」${a}`, one: (w, n, m) => `${w} 已完成輸入（${n}/${m}）`, all: () => '大家都輸入完了，來結算吧', remind: (to, a) => `你還需向 ${to} 結算 ${a}` },
  es: { added: (w, x, a) => `${w} añadió «${x}» ${a}`, one: (w, n, m) => `${w} terminó de añadir gastos (${n}/${m})`, all: () => 'Todos han añadido sus gastos. Hora de saldar cuentas', remind: (to, a) => `Aún debes ${a} a ${to}` },
  fr: { added: (w, x, a) => `${w} a ajouté « ${x} » ${a}`, one: (w, n, m) => `${w} a fini d’ajouter ses dépenses (${n}/${m})`, all: () => 'Tout le monde a ajouté ses dépenses. Place aux comptes', remind: (to, a) => `Vous devez encore ${a} à ${to}` },
  de: { added: (w, x, a) => `${w} hat „${x}“ ${a} hinzugefügt`, one: (w, n, m) => `${w} hat alle Ausgaben eingetragen (${n}/${m})`, all: () => 'Alle haben ihre Ausgaben eingetragen. Zeit abzurechnen', remind: (to, a) => `Du schuldest ${to} noch ${a}` },
  it: { added: (w, x, a) => `${w} ha aggiunto «${x}» ${a}`, one: (w, n, m) => `${w} ha finito di inserire le spese (${n}/${m})`, all: () => 'Tutti hanno inserito le spese. È ora di saldare', remind: (to, a) => `Devi ancora ${a} a ${to}` },
  pt: { added: (w, x, a) => `${w} adicionou “${x}” ${a}`, one: (w, n, m) => `${w} terminou de adicionar os gastos (${n}/${m})`, all: () => 'Todos adicionaram os gastos. Hora de acertar as contas', remind: (to, a) => `Você ainda deve ${a} a ${to}` },
};
const msgOf = (l) => MSG[l] || MSG.en;
const TOKEN_RE = /^ExponentPushToken\[[A-Za-z0-9_-]{10,80}\]$/;

module.exports = ({ DATA, tripFile, loadDoc, withLock, writeAtomic, settleTrip, ratesFor, fmt }) => {
  // 通知を受け取る旅行の一覧（毎時の精算チェックで全部の旅行を読まないように）
  const INDEX = path.join(DATA, 'push-trips.json');
  let index = new Set();
  try {
    index = new Set(JSON.parse(fs.readFileSync(INDEX, 'utf8')));
  } catch {}
  const saveIndex = () => writeAtomic(INDEX, JSON.stringify([...index])).catch(() => {});

  async function send(msgs) {
    const gone = [];
    for (let i = 0; i < msgs.length; i += 90) {
      try {
        const r = await fetch('https://exp.host/--/api/v2/push/send', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(msgs.slice(i, i + 90)), signal: AbortSignal.timeout(10000) });
        const j = await r.json().catch(() => ({}));
        (j.data || []).forEach((d, k) => d?.details?.error === 'DeviceNotRegistered' && gone.push(msgs[i + k].to));
      } catch (e) {
        console.error('tf push', e.message);
      }
    }
    return gone;
  }
  const nameOf = (t, id) => (t.members || []).find((m) => m.id === id)?.name || '?';

  /** 端末の通知先を登録する（メンバーのidと言語・通貨） */
  async function register(code, b) {
    const token = String(b.token || '');
    if (!TOKEN_RE.test(token)) return { error: 'bad token' };
    return withLock(code, async () => {
      const doc = await loadDoc(code);
      if (!doc) return { error: 'not found' };
      doc.push = doc.push || {};
      for (const k of Object.keys(doc.push)) if (doc.push[k].m === String(b.member || '') && k !== token && b.replace) delete doc.push[k];
      doc.push[token] = { m: String(b.member || '').slice(0, 40), lang: MSG[b.lang] ? b.lang : 'en', home: /^[A-Z]{3}$/.test(b.home || '') ? b.home : 'USD', at: Date.now() };
      // 古い端末は消す（60日使っていない・30台まで）
      const ks = Object.keys(doc.push).sort((x, y) => doc.push[y].at - doc.push[x].at);
      ks.forEach((k, i) => (i >= 30 || Date.now() - doc.push[k].at > 60 * 86400e3) && delete doc.push[k]);
      await writeAtomic(tripFile(code), JSON.stringify(doc));
      index.add(code);
      saveIndex();
      return { ok: true };
    });
  }

  /** 旅行が書き換わったあとに呼ぶ。before＝前の版、after＝新しい版、from＝送ってきた人 */
  async function changed(code, doc, before, after, from) {
    const subs = Object.entries(doc.push || {});
    if (!subs.length) return;
    const msgs = [];
    const to = (fn, data) => subs.forEach(([token, s]) => s.m !== from && fn(s) && msgs.push({ to: token, title: after.name || 'Tripfold', body: fn(s), sound: 'default', data: { t: 'trip', code, ...data } }));
    // 追加された支出（まとめて1通。5件より多ければ件数だけ）
    const had = new Set((before.expenses || []).map((e) => e.id));
    const added = (after.expenses || []).filter((e) => !had.has(e.id) && (!before.tomb || !before.tomb[e.id]));
    if (added.length && added.length <= 5) {
      for (const e of added) to((s) => msgOf(s.lang).added(nameOf(after, e.addBy || e.paidBy || from), String(e.title || '').slice(0, 40), fmt(e.amount, e.currency)), {});
    }
    // 入力し終わった
    const doneB = (before.members || []).filter((m) => m.done).map((m) => m.id);
    const doneA = (after.members || []).filter((m) => m.done).map((m) => m.id);
    const fresh = doneA.filter((id) => !doneB.includes(id));
    const total = (after.members || []).length;
    if (fresh.length) {
      if (doneA.length === total && total > 1) {
        subs.forEach(([token, s]) => msgs.push({ to: token, title: after.name || 'Tripfold', body: msgOf(s.lang).all(), sound: 'default', data: { t: 'trip', code, settle: 1 } }));
      } else {
        for (const id of fresh) to((s) => msgOf(s.lang).one(nameOf(after, id), doneA.length, total), {});
      }
    }
    if (msgs.length) cleanup(code, await send(msgs));
  }
  async function cleanup(code, gone) {
    if (!gone.length) return;
    await withLock(code, async () => {
      const doc = await loadDoc(code);
      if (!doc?.push) return;
      gone.forEach((g) => delete doc.push[g]);
      await writeAtomic(tripFile(code), JSON.stringify(doc));
    });
  }

  // 旅行の最後の日（旅行の終わり、なければ予定のいちばん遅い日）
  const lastDay = (t) => {
    const ds = [t.end, ...(t.bookings || []).flatMap((b) => [b.start, b.end]), ...(t.expenses || []).map((e) => e.date)].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ''));
    return ds.sort().pop();
  };
  // 毎時：旅行が終わって1日・7日たっても精算が終わっていなければ、払う人に知らせる
  async function remindAll() {
    for (const code of [...index]) {
      try {
        const doc = await loadDoc(code);
        if (!doc || !doc.push || !Object.keys(doc.push).length) {
          index.delete(code);
          continue;
        }
        const t = doc.trip;
        if (t.settledAt || (t.members || []).length < 2) continue;
        const end = lastDay(t);
        if (!end) continue;
        const days = (Date.now() - Date.parse(end + 'T23:59:59Z')) / 86400e3;
        const step = days >= 7 ? 2 : days >= 1 ? 1 : 0;
        if (!step || (doc.reminded || 0) >= step || days > 30) continue;
        const msgs = [];
        for (const [token, s] of Object.entries(doc.push)) {
          const st = settleTrip(t, s.home, await ratesFor(s.home));
          for (const p of st.pay.filter((p) => p.from === s.m)) msgs.push({ to: token, title: t.name || 'Tripfold', body: msgOf(s.lang).remind(nameOf(t, p.to), fmt(Math.round(p.amount * 100) / 100, s.home)), sound: 'default', data: { t: 'trip', code, settle: 1 } });
        }
        await withLock(code, async () => {
          const d = await loadDoc(code);
          if (!d) return;
          d.reminded = step;
          await writeAtomic(tripFile(code), JSON.stringify(d));
        });
        if (msgs.length) cleanup(code, await send(msgs));
      } catch (e) {
        console.error('tf remind', code, e.message);
      }
    }
    saveIndex();
  }
  setInterval(() => remindAll().catch(() => {}), 60 * 60e3).unref();
  setTimeout(() => remindAll().catch(() => {}), 60e3).unref();

  return { register, changed, remindAll };
};
