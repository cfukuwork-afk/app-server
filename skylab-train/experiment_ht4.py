"""SkyLab 実験 H-T4（2026-12-23 事前登録、BENCHMARK_RESULTS.md）：データの少ない空港は、空港ごとの表を
地域の表（その空港を除いて作る R5_loso）へ縮小すると、空港の表だけ・地域の表だけ・単純平均より当たるか。

データ：H-T10 と同じ新しい 26 空港（欧州大陸 14・米国本土 12、実行 50574189602 の trow-*）。
「新しく増えた空港」を再現するため、検証期間（SPLIT 以後）の最初の N 日（N = 30・90・180）だけを
その空港の手元のデータとして空港の表を作り、評価は全 N で共通の後半（SPLIT + EVAL_GAP 日以後）だけで行う（重なりなし）。
N = full は学習期間（SPLIT より前、約 1.5 年）の空港の集計を使う（データの多い空港の場合）。

比べるもの（気温、リード 1〜3 日）：
  mean3       ：今のアプリ（3 モデルの単純平均）
  R5_loso     ：地域の表（天気の型つき、その空港を除いた同じ地域の空港の学習期間で作る）
  OWN_N       ：空港の表だけ（空港の k1→k2→k3→k4、粗い段は空港全体の平均、縮小の強さ 200）
  SH_N_K      ：空港の段を、地域の表の値（R5_loso の推定）へ縮小（a = n/(n+K)、K = 50・200・800。主は K = 200）
信頼区間：日単位ブロックのブートストラップ 1000 回（地域ごと）。
事前に決めた条件（主はリード 1・全時間の気温 RMSE、2 地域とも）：
  (a) N = 30 と 90 で SH_N_200 − OWN_N の上限 < 0（少ないデータで空港の表だけにすると悪い）
  (b) N = 30・90・180 で SH_N_200 − R5_loso の下限 ≤ 0（縮小は地域の表より有意に悪くならない）
  (c) N = full で SH_full_200 − R5_loso の上限 < 0（データが多ければ空港の段が効く）
  (a)(b)(c) すべてで H-T4 支持。K = 50・800、リード 2・3、晴れて風の弱い夜は報告のみ。
"""
import glob, gzip, json, math, os
from collections import defaultdict
from datetime import datetime, timedelta
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
NBOOT = int(os.environ.get('NBOOT', '1000'))
EVAL_GAP = int(os.environ.get('EVAL_GAP', '183'))
NS = [30, 90, 180]
KS = [50, 200, 800]
SHRINK = 200.0
CCN = 'Nclrcalm'
LEVELS = ('k1', 'k2', 'k3', 'k4')
os.makedirs(OUT, exist_ok=True)

D = {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), 'stations', sorted(d['acc']), flush=True)
regions = sorted(D)
MODELS = D[regions[0]]['models']
split = datetime.fromisoformat(D[regions[0]]['split'])
eval_from = (split + timedelta(days=EVAL_GAP)).isoformat()[:10]
print('split', split.date(), 'eval_from', eval_from, flush=True)


def parse_k1(k1):
    seas, lead, var, h6, regime = k1.split('|')
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var, int(lead), regime


def sum_acc(accs):
    out = defaultdict(lambda: [0.0, 0.0, 0])
    for a in accs:
        for k, v in a.items():
            if 'temperature_2m' not in k:
                continue
            o = out[k]; o[0] += v[0]; o[1] += v[1]; o[2] += v[2]
    return out


def tot_for(A):
    T = defaultdict(lambda: [0.0, 0.0, 0])
    for k, v in A.items():
        if k.startswith('k4:'):
            _, key, m = k.split(':')
            var = key.split('|')[1]
            t = T[(var, m)]; t[0] += v[0]; t[1] += v[1]; t[2] += v[2]
    return T


def est(levels, T, var, m, shrink=SHRINK):
    """experiment_ht10.py と同じ（粗い段から細かい段へ縮小推定、土台は全体の平均）"""
    tb, ts, tn = T.get((var, m), (0, 0, 0))
    if tn == 0:
        return None
    b, s = tb / tn, ts / tn
    return refine(levels, (b, s), m, shrink)


def refine(levels, prior, m, shrink):
    """土台 prior（バイアス, 二乗平均）から、levels の段（粗い順に適用）で縮小推定"""
    if prior is None:
        return None
    b, s = prior
    for A, k in reversed(levels):
        x = A.get(f'{k}:{m}')
        if not x or x[2] == 0:
            continue
        a = x[2] / (x[2] + shrink)
        b, s = a * x[0] / x[2] + (1 - a) * b, a * x[1] / x[2] + (1 - a) * s
    return b, s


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


def acc_from_rows(rows):
    """検証期間の行（空港の最初の N 日）から、学習期間と同じ形の集計を作る"""
    a = defaultdict(lambda: [0.0, 0.0, 0])
    for r in rows:
        ks, var, _, _ = parse_k1(r[2])
        if var != 'temperature_2m':
            continue
        for lv in LEVELS:
            for m, x in zip(MODELS, r[4:]):
                if x is None:
                    continue
                e = x - r[3]
                o = a[f'{lv}:{ks[lv]}:{m}']; o[0] += e; o[1] += e * e; o[2] += 1
    return a


SRC = [str(n) for n in NS] + ['full']
VARS = ['mean3', 'R5_loso'] + [f'OWN_{s}' for s in SRC] + [f'SH_{s}_{k}' for s in SRC for k in KS]
rows = []  # (地域, 空港, 日, リード, ccn, y, 予測の配列)
for rg in regions:
    sts = sorted(D[rg]['acc'])
    by_st = defaultdict(list)
    for r in D[rg]['test']:
        by_st[r[0]].append(r)
    for st in sts:
        A_lo = sum_acc([D[rg]['acc'][s] for s in sts if s != st]); T_lo = tot_for(A_lo)
        own = {}
        for n in NS:
            lim = (split + timedelta(days=n)).isoformat()[:13]
            own[str(n)] = sum_acc([acc_from_rows([r for r in by_st[st] if r[1] < lim])])
        own['full'] = sum_acc([D[rg]['acc'].get(st, {})])
        ownT = {s: tot_for(A) for s, A in own.items()}
        nown = {s: sum(v[2] for k, v in A.items() if k.startswith('k4:')) // max(1, len(MODELS)) for s, A in own.items()}
        print('own rows', rg, st, nown, flush=True)
        cache = {}
        for r in by_st[st]:
            if r[1][:10] < eval_from:
                continue
            k1, y, fs = r[2], r[3], r[4:]
            ks, var, lead, regime = parse_k1(k1)
            if var != 'temperature_2m':
                continue
            if k1 not in cache:
                lv_lo = [(A_lo, f'{lv}:{ks[lv]}') for lv in LEVELS]
                prior = [est(lv_lo, T_lo, var, m) for m in MODELS]
                c = {'R5_loso': prior}
                for s in SRC:
                    lv_own = [(own[s], f'{lv}:{ks[lv]}') for lv in LEVELS]
                    c[f'OWN_{s}'] = [est(lv_own, ownT[s], var, m) or pr for m, pr in zip(MODELS, prior)]
                    for K in KS:
                        c[f'SH_{s}_{K}'] = [refine(lv_own, pr, m, float(K)) for m, pr in zip(MODELS, prior)]
                cache[k1] = c
            c = cache[k1]
            p = [mean(fs)] + [combine(fs, c[v]) for v in VARS[1:]]
            if any(v is None for v in p):
                continue
            rows.append((rg, st, r[1][:10], lead, regime == CCN, y, p))
print('rows', len(rows), flush=True)
VI = {v: i for i, v in enumerate(VARS)}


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
    rm = np.sqrt((W @ sse.T) / (W @ cnt)[:, None])  # (NBOOT, VARS)
    for a, b in pairs:
        dd = rm[:, VI[a]] - rm[:, VI[b]]
        out['diff'][f'{a}-{b}'] = [round(float(out['rmse'][a] - out['rmse'][b]), 4), round(float(np.percentile(dd, 2.5)), 4), round(float(np.percentile(dd, 97.5)), 4)]
    return out


PAIRS = [('R5_loso', 'mean3')]
for s in SRC:
    PAIRS += [(f'OWN_{s}', 'R5_loso'), (f'OWN_{s}', 'mean3')]
    for K in KS:
        PAIRS += [(f'SH_{s}_{K}', f'OWN_{s}'), (f'SH_{s}_{K}', 'R5_loso'), (f'SH_{s}_{K}', 'mean3')]
res = {'regions': regions, 'stations': {rg: sorted(D[rg]['acc']) for rg in regions}, 'split': D[regions[0]]['split'], 'end': D[regions[0]]['end'],
       'eval_from': eval_from, 'vars': VARS, 'all': {}, 'ccn': {}, 'per_airport_lead1': {}}
for rg in regions + ['all']:
    for L in (1, 2, 3):
        base = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == L]
        res['all'][f'{rg}|{L}'] = summarize(base, PAIRS)
        res['ccn'][f'{rg}|{L}'] = summarize([r for r in base if r[4]], PAIRS)
        print(rg, L, 'all', json.dumps(res['all'][f'{rg}|{L}']['rmse'] if res['all'][f'{rg}|{L}'] else None), flush=True)
for st in sorted({r[1] for r in rows}):
    sel = [r for r in rows if r[1] == st and r[3] == 1]
    P = np.asarray([r[6] for r in sel]); Y = np.asarray([r[5] for r in sel])
    e = np.sqrt(((P - Y[:, None]) ** 2).mean(axis=0))
    res['per_airport_lead1'][st] = {'n': len(sel), **{v: round(float(e[VI[v]]), 3) for v in VARS}}

verdict = {}
ok_a = ok_b = ok_c = True
for rg in regions:
    a = res['all'][f'{rg}|1']['diff']
    v = {}
    for n in ('30', '90'):
        v[f'a_{n}'] = a[f'SH_{n}_200-OWN_{n}']; ok_a &= a[f'SH_{n}_200-OWN_{n}'][2] < 0
    for n in ('30', '90', '180'):
        v[f'b_{n}'] = a[f'SH_{n}_200-R5_loso']; ok_b &= a[f'SH_{n}_200-R5_loso'][1] <= 0
    v['c_full'] = a['SH_full_200-R5_loso']; ok_c &= a['SH_full_200-R5_loso'][2] < 0
    verdict[rg] = v
verdict.update({'a': bool(ok_a), 'b': bool(ok_b), 'c': bool(ok_c), 'supported': bool(ok_a and ok_b and ok_c)})
res['verdict'] = verdict
print('verdict', json.dumps(verdict), flush=True)
json.dump(res, open(os.path.join(OUT, 'ht10_ht4.json'), 'w'), indent=1)
