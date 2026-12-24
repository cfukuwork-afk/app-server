"""SkyLab 実験 H-T15（2026-12-24 事前登録、BENCHMARK_RESULTS.md）：空港の表は新しいデータを重く見る
（指数の重み・直近の窓）と、学習期間＋その後のデータを均等に使うより当たるか。

アプリで実際に起きる「毎日データが増えて表を作り直す」運用を再現する：
評価日 d の予測には、その空港の検証期間の行のうち日付が d − LAG 日より前のもの（観測が確定済み）と、
学習期間（SPLIT より前）の集計 acc だけを使う。評価は SPLIT + EVAL_GAP 日以後。

比べるもの（気温、リード 1〜3 日。空港の段はすべて地域の表 R5_loso へ K=200 で縮小 ＝ H-T4 の SH）：
  mean3    ：今のアプリ（3 モデルの単純平均）
  R5_loso  ：地域の表（その空港を除いた同じ地域の空港の学習期間）
  FULL     ：学習期間の空港の集計だけ（H-T4 の SH_full_200、更新しない）
  FULL_ON  ：学習期間＋d までの検証期間の行を均等に（「全部を均等に使う」＝比較の基準）
  ON       ：d までの検証期間の行だけ、均等
  EXP_h    ：学習期間＋検証期間の行を 0.5^(経過日数/h) で重み付け（h = 90・180・365、主は h = 180）。
             学習期間の集計は日付を持たないので、学習期間の中点の日付を経過日数に使う（近似）
  WIN_N    ：直近 N 日（N = 90・180）の検証期間の行だけ
信頼区間：日単位ブロックのブートストラップ 1000 回（地域ごと）。
事前に決めた条件（主は H-T15 の着想に使っていない空港の組＝MAIN_SET、リード 1・全時間の気温 RMSE）：
  (a) EXP_180 − FULL_ON の上限 < 0 の地域が半分以上
  (b) EXP_180 − FULL_ON の下限 > 0（有意に悪化）の地域がない
  (c) 全地域まとめたリード 2・3 で EXP_180 − FULL_ON の下限 ≤ 0
  すべて満たせば支持。他の h・窓・もう一方の空港の組は報告のみ。
"""
import glob, gzip, json, math, os
from collections import defaultdict
from datetime import datetime, timedelta, date
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
NBOOT = int(os.environ.get('NBOOT', '1000'))
EVAL_GAP = int(os.environ.get('EVAL_GAP', '183'))
LAG = int(os.environ.get('LAG', '4'))
K = 200.0
HS = [90, 180, 365]
WINS = [90, 180]
CCN = 'Nclrcalm'
LEVELS = ('k1', 'k2', 'k3', 'k4')
os.makedirs(OUT, exist_ok=True)

D = {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), 'stations', sorted(d['acc']), 'split', d['split'], 'start', d.get('start'), 'end', d.get('end'), flush=True)
regions = sorted(D)
MODELS = D[regions[0]]['models']
TAG = os.environ.get('TAG') or 'ht15_' + '_'.join(regions)


def parse_k1(k1):
    seas, lead, var, h6, regime = k1.split('|')
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var, int(lead), regime


def sum_acc(accs, w=1.0):
    out = defaultdict(lambda: [0.0, 0.0, 0.0])
    for a in accs:
        for k, v in a.items():
            if 'temperature_2m' not in k:
                continue
            o = out[k]; o[0] += w * v[0]; o[1] += w * v[1]; o[2] += w * v[2]
    return out


def tot_for(A):
    T = defaultdict(lambda: [0.0, 0.0, 0.0])
    for k, v in A.items():
        if k.startswith('k4:'):
            _, key, m = k.split(':')
            var = key.split('|')[1]
            t = T[(var, m)]; t[0] += v[0]; t[1] += v[1]; t[2] += v[2]
    return T


def refine(get, keys, prior, m, shrink=K):
    """prior（バイアス, 二乗平均）から、粗い段→細かい段の順に縮小推定。get(key) → [誤差和, 二乗和, 重みつき件数]"""
    if prior is None:
        return None
    b, s = prior
    for k in reversed(keys):
        x = get(f'{k}:{m}')
        if not x or x[2] <= 1e-9:
            continue
        a = x[2] / (x[2] + shrink)
        b, s = a * x[0] / x[2] + (1 - a) * b, a * x[1] / x[2] + (1 - a) * s
    return b, s


def est_region(A, T, keys, var, m):
    tb, ts, tn = T.get((var, m), (0, 0, 0))
    if tn == 0:
        return None
    return refine(A.get, keys, (tb / tn, ts / tn), m)


def combine(fs, bs):
    num = den = 0.0
    for x, e in zip(fs, bs):
        if x is None or e is None:
            continue
        b, s = e
        w = 1.0 / max(s - b * b, 1e-9)
        num += w * (x - b); den += w
    return num / den if den else None


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


VARS = ['mean3', 'R5_loso', 'FULL', 'FULL_ON', 'ON'] + [f'EXP_{h}' for h in HS] + [f'WIN_{n}' for n in WINS]
VI = {v: i for i, v in enumerate(VARS)}
rows = []  # (地域, 空港, 日, リード, ccn, y, 予測)
meta = {}
for rg in regions:
    split = date.fromisoformat(D[rg]['split'][:10])
    start = date.fromisoformat(D[rg]['start'][:10]) if D[rg].get('start') else split - timedelta(days=548)
    mid = start + (split - start) / 2
    eval_from = split + timedelta(days=EVAL_GAP)
    meta[rg] = {'split': str(split), 'start': str(start), 'train_mid': str(mid), 'eval_from': str(eval_from), 'end': D[rg].get('end')}
    sts = sorted(D[rg]['acc'])
    by_st = defaultdict(list)
    for r in D[rg]['test']:
        if '|temperature_2m|' in r[2]:
            by_st[r[0]].append(r)
    for st in sts:
        A_lo = sum_acc([D[rg]['acc'][s] for s in sts if s != st]); T_lo = tot_for(A_lo)
        A_full = sum_acc([D[rg]['acc'].get(st, {})])
        R = sorted(by_st[st], key=lambda r: r[1])
        if not R:
            continue
        # 行の誤差を前計算：(日番号, [(key, m, e)])
        prep = []
        for r in R:
            ks, var, lead, regime = parse_k1(r[2])
            t = (date.fromisoformat(r[1][:10]) - split).days
            es = [(f'{lv}:{ks[lv]}:{m}', x - r[3]) for lv in LEVELS for m, x in zip(MODELS, r[4:]) if x is not None]
            prep.append((t, es))
        # 状態：均等（ON）、指数（スケールつき：行の重み 2^(t/h)、問い合わせ時に 2^(-d/h)）、窓（足して引く）
        ON = defaultdict(lambda: [0.0, 0.0, 0.0])
        EX = {h: defaultdict(lambda: [0.0, 0.0, 0.0]) for h in HS}
        WN = {n: defaultdict(lambda: [0.0, 0.0, 0.0]) for n in WINS}
        add_i = 0
        rem_i = {n: 0 for n in WINS}
        cur_day = None
        cache = {}
        nrow_eval = 0
        for r, (t_row, _) in zip(R, prep):
            dd = date.fromisoformat(r[1][:10])
            if dd < eval_from:
                continue
            d = (dd - split).days
            if d != cur_day:
                cur_day = d; cache = {}
                lim = d - LAG  # 日番号が lim より前の行が使える
                while add_i < len(prep) and prep[add_i][0] < lim:
                    t, es = prep[add_i]
                    for h in HS:
                        w = 2.0 ** (t / h)
                        E = EX[h]
                        for k, e in es:
                            o = E[k]; o[0] += w * e; o[1] += w * e * e; o[2] += w
                    for k, e in es:
                        o = ON[k]; o[0] += e; o[1] += e * e; o[2] += 1
                        for n in WINS:
                            o = WN[n][k]; o[0] += e; o[1] += e * e; o[2] += 1
                    add_i += 1
                for n in WINS:
                    while rem_i[n] < add_i and prep[rem_i[n]][0] < lim - n:
                        for k, e in prep[rem_i[n]][1]:
                            o = WN[n][k]; o[0] -= e; o[1] -= e * e; o[2] -= 1
                        rem_i[n] += 1
                # 学習期間の集計の重み（指数）：中点からの経過日数
                age_mid = {h: (dd - mid).days for h in HS}
            k1, y, fs = r[2], r[3], r[4:]
            ks, var, lead, regime = parse_k1(k1)
            if k1 not in cache:
                keys = [f'{lv}:{ks[lv]}' for lv in LEVELS]
                prior = [est_region(A_lo, T_lo, keys, var, m) for m in MODELS]
                c = {'R5_loso': prior}
                c['FULL'] = [refine(A_full.get, keys, pr, m) for m, pr in zip(MODELS, prior)]

                def g_fullon(k):
                    a, b = A_full.get(k), ON.get(k)
                    if not a and not b:
                        return None
                    a = a or (0, 0, 0); b = b or (0, 0, 0)
                    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])
                c['FULL_ON'] = [refine(g_fullon, keys, pr, m) for m, pr in zip(MODELS, prior)]
                c['ON'] = [refine(ON.get, keys, pr, m) for m, pr in zip(MODELS, prior)]
                for h in HS:
                    sc = 2.0 ** (-d / h); wa = 0.5 ** (age_mid[h] / h); E = EX[h]

                    def g_exp(k, E=E, sc=sc, wa=wa):
                        a, b = A_full.get(k), E.get(k)
                        if not a and not b:
                            return None
                        a = a or (0, 0, 0); b = b or (0, 0, 0)
                        return (wa * a[0] + sc * b[0], wa * a[1] + sc * b[1], wa * a[2] + sc * b[2])
                    c[f'EXP_{h}'] = [refine(g_exp, keys, pr, m) for m, pr in zip(MODELS, prior)]
                for n in WINS:
                    c[f'WIN_{n}'] = [refine(WN[n].get, keys, pr, m) for m, pr in zip(MODELS, prior)]
                cache[k1] = c
            c = cache[k1]
            p = [mean(fs)] + [combine(fs, c[v]) for v in VARS[1:]]
            if any(v is None for v in p):
                continue
            rows.append((rg, st, r[1][:10], lead, regime == CCN, y, p)); nrow_eval += 1
        print('station', rg, st, 'eval rows', nrow_eval, flush=True)
print('rows', len(rows), flush=True)


def summarize(sel, pairs):
    if not sel:
        return None
    days = sorted({r[2] for r in sel}); di = {d: i for i, d in enumerate(days)}
    sse = np.zeros((len(VARS), len(days))); cnt = np.zeros(len(days))
    for r in sel:
        i = di[r[2]]; cnt[i] += 1
        sse[:, i] += (np.asarray(r[6]) - r[5]) ** 2
    out = {'n': int(cnt.sum()), 'days': len(days), 'rmse': {v: round(float(math.sqrt(sse[VI[v]].sum() / cnt.sum())), 4) for v in VARS}, 'diff': {}}
    rng = np.random.default_rng(7)
    W = rng.multinomial(len(days), [1 / len(days)] * len(days), size=NBOOT).astype(float)
    rm = np.sqrt((W @ sse.T) / (W @ cnt)[:, None])
    for a, b in pairs:
        dd = rm[:, VI[a]] - rm[:, VI[b]]
        out['diff'][f'{a}-{b}'] = [round(float(out['rmse'][a] - out['rmse'][b]), 4), round(float(np.percentile(dd, 2.5)), 4), round(float(np.percentile(dd, 97.5)), 4)]
    return out


PAIRS = [('R5_loso', 'mean3'), ('FULL', 'R5_loso'), ('FULL_ON', 'FULL'), ('FULL_ON', 'R5_loso'), ('FULL_ON', 'mean3'), ('ON', 'FULL_ON')]
PAIRS += [(f'EXP_{h}', 'FULL_ON') for h in HS] + [(f'EXP_{h}', 'mean3') for h in HS] + [(f'WIN_{n}', 'FULL_ON') for n in WINS]
res = {'tag': TAG, 'regions': regions, 'meta': meta, 'stations': {rg: sorted(D[rg]['acc']) for rg in regions}, 'vars': VARS, 'lag': LAG, 'K': K,
       'all': {}, 'ccn': {}, 'per_airport_lead1': {}}
for rg in regions + ['all']:
    for L in (1, 2, 3):
        base = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == L]
        res['all'][f'{rg}|{L}'] = summarize(base, PAIRS)
        res['ccn'][f'{rg}|{L}'] = summarize([r for r in base if r[4]], PAIRS)
        print(rg, L, json.dumps(res['all'][f'{rg}|{L}']['rmse'] if res['all'][f'{rg}|{L}'] else None), flush=True)
for st in sorted({r[1] for r in rows}):
    sel = [r for r in rows if r[1] == st and r[3] == 1]
    P = np.asarray([r[6] for r in sel]); Y = np.asarray([r[5] for r in sel])
    e = np.sqrt(((P - Y[:, None]) ** 2).mean(axis=0))
    res['per_airport_lead1'][st] = {'n': len(sel), **{v: round(float(e[VI[v]]), 3) for v in VARS}}

nreg = len(regions)
n_better = sum(1 for rg in regions if res['all'][f'{rg}|1'] and res['all'][f'{rg}|1']['diff']['EXP_180-FULL_ON'][2] < 0)
n_worse = sum(1 for rg in regions if res['all'][f'{rg}|1'] and res['all'][f'{rg}|1']['diff']['EXP_180-FULL_ON'][1] > 0)
c_ok = all(res['all'][f'all|{L}']['diff']['EXP_180-FULL_ON'][1] <= 0 for L in (2, 3) if res['all'][f'all|{L}'])
res['verdict'] = {'per_region_lead1': {rg: res['all'][f'{rg}|1']['diff']['EXP_180-FULL_ON'] for rg in regions},
                  'all_lead2': (res['all']['all|2'] or {}).get('diff', {}).get('EXP_180-FULL_ON'), 'all_lead3': (res['all']['all|3'] or {}).get('diff', {}).get('EXP_180-FULL_ON'),
                  'a': n_better * 2 >= nreg, 'b': n_worse == 0, 'c': c_ok, 'supported': bool(n_better * 2 >= nreg and n_worse == 0 and c_ok)}
print('verdict', json.dumps(res['verdict']), flush=True)
json.dump(res, open(os.path.join(OUT, f'ht10_{TAG}.json'), 'w'), indent=1)
