"""SkyLab 実験（H-C23a、2027-01-02 事前登録）：空港ごとに「表（SEL か REG）」と「空港×月の平年値」を学習期間の中だけで混ぜる割合を選ぶと、
表だけ・平年値だけのどちらより 1〜3日先の晴れ間の確率が当たるか。

背景：H-C22 で南・東南アジアは平年値（Brier 0.156）が地域の表（0.190）や今のアプリ（0.213）より良かった（タイ・マレーシア・シンガポール）。
検証期間は H-C22 で見た後なので、結果は探索的。ただし混ぜる割合は学習期間だけで決める。

選び方（結果を見る前に決めたもの）：H-C21/22 と同じく学習期間（〜2025-08-31）を偶数月・奇数月に分け、
  表の側   M：片方で表を作り（その空港を除く）、もう片方のその空港を予測。SEL の対象の空港は学習期間で選んだ方（CTY か REG）、他は REG
  平年値側 C：もう片方の月のその空港の晴れ間の率のうち、前後の月（m−1、m+1）の率（(k+1)/(n+2)）
  w を {0, 0.25, 0.5, 0.75, 1} から選ぶ（w×C＋(1−w)×M の Brier が最小、同点は 0.5 に近い方）
検証期間では M＝学習期間すべてで作った表（SEL か REG）、C＝学習期間の空港×月の平年値（H-C22 の clim と同じ）。
  BASE：M だけ（H-C22 の SEL、対象外の空港は REG）
  CLB ：w×C＋(1−w)×M
事前に決めた判定（日単位ブロックのブートストラップ1000回の95%区間）
  主：s_asia の全空港で CLB − BASE と CLB − clim の上限が 1・2・3日先すべてで 0 未満 → 支持
  副：新しい3地域まとめ・各地域で同じ比較を記録。w の選ばれ方を記録
"""
import json, os
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, 'experiment_hc22.py'), encoding='utf-8').read()
src = src[:src.index('PAIRS_SEL = ')]
H = {'__file__': os.path.join(HERE, 'experiment_hc22.py'), '__name__': 'hc23a'}
exec(compile(src, 'experiment_hc22.py', 'exec'), H)
run_region, B4M, boot_ci, corp, LEADS, D, I, cty, WS = (H[k] for k in ('run_region', 'B4M', 'boot_ci', 'corp', 'LEADS', 'D', 'I', 'cty', 'WS'))
OUT = H['OUT']
NEW = H['NEW']; SEEN = H['SEEN']


def inner_clim(A, fit, mv, s):
    """fit の行（その空港）の月ごとの率から、mv の各行の月の前後の月の率"""
    ms = A['mon'][fit & (A['st'] == s)]; ys = A['y'][fit & (A['st'] == s)]
    k = np.bincount(ms, ys, minlength=14); n = np.bincount(ms, minlength=14)
    out = []
    for m in A['mon'][mv]:
        a, b = (m - 2) % 12 + 1, m % 12 + 1
        out.append((k[a] + k[b] + 1) / (n[a] + n[b] + 2))
    return np.array(out)


def run(g, L):
    r = run_region(g, L)
    if r is None:
        return None
    A, P, choice = r['A'], r['P'], r['choice']
    tr, te = ~A['test'], A['test']
    even = A['mon'] % 2 == 0
    n = len(A['y'])
    base = np.where(np.isnan(P['SEL']), P['REG'], P['SEL'])
    clb = np.full(n, np.nan)
    ws = {}
    for s in np.unique(A['st'][te]):
        mte = te & (A['st'] == s)
        if np.isnan(base[mte]).all() or np.isnan(P['clim'][mte]).all():
            continue
        c = choice.get(s)
        pool = (r['cy'] == c['country']) if (c and c['sel'] == 'CTY') else np.ones(n, bool)
        pm, pc, yy = [], [], []
        for f in (even, ~even):
            mv = tr & ~f & (A['st'] == s)
            fit = tr & f & pool & (A['st'] != s)
            if not mv.any() or fit.sum() <= 500:
                continue
            pm.append(B4M(A, fit).predict(A, mv))
            pc.append(inner_clim(A, tr & f, mv, s))
            yy.append(A['y'][mv])
        if not yy:
            continue
        pm, pc, yy = np.concatenate(pm), np.concatenate(pc), np.concatenate(yy)
        bw = {w: float(np.mean((w * pc + (1 - w) * pm - yy) ** 2)) for w in WS}
        w = min(WS, key=lambda v: (bw[v], abs(v - 0.5)))
        clb[mte] = w * P['clim'][mte] + (1 - w) * base[mte]
        ws[s] = {'w_clim': w, 'base': (c['sel'] if c else 'REG'), 'inner_brier': {str(k): round(v, 4) for k, v in bw.items()}}
    return dict(A=A, P={'BASE': base, 'CLB': clb, 'clim': P['clim'], 'CUR': P['CUR'], 'REG': P['REG']}, ws=ws)


KEYS = ('CUR', 'REG', 'BASE', 'clim', 'CLB')
PAIRS = (('CLB', 'BASE'), ('CLB', 'clim'), ('BASE', 'clim'), ('CLB', 'CUR'))


def summ(parts):
    y = np.concatenate([p['A']['y'][p['A']['test']] for p in parts])
    day = np.concatenate([p['A']['day'][p['A']['test']] for p in parts])
    P = {k: np.concatenate([p['P'][k][p['A']['test']] for p in parts]) for k in KEYS}
    ok = np.all([~np.isnan(P[k]) for k in KEYS], axis=0)
    if ok.sum() < 300:
        return {'n': int(ok.sum())}
    se = {k: (P[k][ok] - y[ok]) ** 2 for k in KEYS}
    return {'n': int(ok.sum()), 'days': int(len(np.unique(day[ok]))), 'climatology_rate': round(float(y[ok].mean()), 4),
            'scores': {k: corp(P[k][ok], y[ok]) for k in KEYS},
            'ci': {f'{a}−{b}': boot_ci(se[a], se[b], day[ok]) for a, b in PAIRS}}


res = {'by_lead': {}, 'w': {}, 'stations': {}}
for L in LEADS:
    parts = {}
    for g in NEW + SEEN:
        if g in D and g in I:
            r = run(g, L)
            if r is not None:
                parts[g] = r
                res['w'].setdefault(g, {})[str(L)] = r['ws']
                print('L', L, g, 'w', {s: (v['base'], v['w_clim']) for s, v in r['ws'].items()}, flush=True)
    out = {}
    newp = [parts[g] for g in NEW if g in parts]
    if newp:
        out['new'] = summ(newp)
    for g, p in parts.items():
        out[g] = summ([p])
        A = p['A']
        for s in np.unique(A['st'][A['test']]):
            m = A['test'] & (A['st'] == s)
            res['stations'].setdefault(str(L), {})[s] = {k: (None if np.isnan(p['P'][k][m]).all() else round(float(np.nanmean((p['P'][k][m] - A['y'][m]) ** 2)), 4)) for k in KEYS}
    for gn, v in out.items():
        print('L', L, gn, v.get('n'), {k: x['brier'] for k, x in v.get('scores', {}).items()}, v.get('ci'), flush=True)
    res['by_lead'][str(L)] = out


def passes(g):
    try:
        return all(res['by_lead'][str(L)][g]['ci'][k][1] < 0 for L in LEADS for k in ('CLB−BASE', 'CLB−clim'))
    except KeyError:
        return None


res['decision'] = {'main_s_asia': passes('s_asia'), **{f'sub_{g}': passes(g) for g in ['new'] + NEW + SEEN}}
print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_hc23a.json'), 'w'), ensure_ascii=False, indent=1)
print('done')
