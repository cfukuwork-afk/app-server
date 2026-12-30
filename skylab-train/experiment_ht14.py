"""SkyLab 実験 H-T14（2026-12-30 事前登録、BENCHMARK_RESULTS.md）：北米では gfs_seamless（短いリードは地域モデル
HRRR/RRFS、それ以後は GFS）の代わりに gfs_global（GFS だけ）を 3 モデルに入れると、学習期間で作った地域の表が
見たことのない期間で当たるか。

書き出し（experiment_temp_pool.py の dump、APP_MODELS=ecmwf_ifs025,icon_seamless,gfs_seamless,gfs_global）を読み、
同じ行（4 モデルすべてが出ている時刻）で 2 つのモデルの組を比べる：
  S = ECMWF・ICON・gfs_seamless（今のアプリ）
  G = ECMWF・ICON・gfs_global
それぞれで
  mean3    ：3 モデルの単純平均
  R5_loso  ：地域の表（その空港を除いた同じ地域群の空港の学習期間、H-T4 と同じ縮小 K=200）
  SH_full  ：空港の学習期間の表を R5_loso へ縮小（H-T4 の SH_full、更新しない）
期間：検証期間全体（SPLIT 以後）、2026-07-01 以後、2026-11-03 以後（NCEP の RRFS 運用開始＝SCN26-48 の発効日）。
区間：日単位ブロックのブートストラップ 1000 回の 95% 区間。
事前に決めた条件（主＝全空港まとめ、気温、全時間）：
  (a) リード 1 で R5_loso[G] − R5_loso[S] の上限 < 0
  (b) リード 2・3 で R5_loso[G] − R5_loso[S] の下限 ≤ 0（有意に悪化しない）
  (c) 2026-07-01 以後のリード 1 で R5_loso[G] − R5_loso[S] の点推定 < 0
  すべて満たせば支持。風・mean3・SH_full・地域別・晴れて風の弱い夜は報告のみ。
"""
import glob, gzip, json, math, os
from collections import defaultdict
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
NBOOT = int(os.environ.get('NBOOT', '1000'))
K = 200.0
CCN = 'Nclrcalm'
LEVELS = ('k1', 'k2', 'k3', 'k4')
SETS = {'S': ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless'], 'G': ['ecmwf_ifs025', 'icon_seamless', 'gfs_global']}
PERIODS = {'all': '0000', 'h2': '2026-07-01', 'rrfs': '2026-11-03'}
os.makedirs(OUT, exist_ok=True)

D = {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), sorted(d['acc']), d['models'], d['split'], d.get('end'), flush=True)
regions = sorted(D)
MODELS = D[regions[0]]['models']
assert all(m in MODELS for s in SETS.values() for m in s), MODELS
MI = {m: i for i, m in enumerate(MODELS)}
# 地域の表は全地域群（米国の 2 群）をまとめ、その空港を除いて作る
ACC = {st: a for rg in regions for st, a in D[rg]['acc'].items()}
ST_RG = {st: rg for rg in regions for st in D[rg]['acc']}


def parse_k1(k1):
    seas, lead, var, h6, regime = k1.split('|')
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var, int(lead), regime


def sum_acc(accs):
    out = defaultdict(lambda: [0.0, 0.0, 0.0])
    for a in accs:
        for k, v in a.items():
            o = out[k]; o[0] += v[0]; o[1] += v[1]; o[2] += v[2]
    return out


def tot_for(A):
    T = defaultdict(lambda: [0.0, 0.0, 0.0])
    for k, v in A.items():
        if k.startswith('k4:'):
            _, key, m = k.split(':')
            var = key.split('|')[1]
            t = T[(var, m)]; t[0] += v[0]; t[1] += v[1]; t[2] += v[2]
    return T


def refine(get, keys, prior, m):
    if prior is None:
        return None
    b, s = prior
    for k in reversed(keys):
        x = get(f'{k}:{m}')
        if not x or x[2] <= 1e-9:
            continue
        a = x[2] / (x[2] + K)
        b, s = a * x[0] / x[2] + (1 - a) * b, a * x[1] / x[2] + (1 - a) * s
    return b, s


def combine(fs, bs):
    num = den = 0.0
    for x, e in zip(fs, bs):
        b, s = e
        w = 1.0 / max(s - b * b, 1e-9)
        num += w * (x - b); den += w
    return num / den


VARS = [f'{v}[{s}]' for s in SETS for v in ('mean3', 'R5_loso', 'SH_full')]
VI = {v: i for i, v in enumerate(VARS)}
rows = []  # (地域群, 空港, 日, 変数, リード, ccn, y, 予測)
ident = defaultdict(lambda: [0, 0])  # リード → [gfs_seamless == gfs_global の行, 行]
for st in sorted(ACC):
    A_lo = sum_acc([ACC[s] for s in ACC if s != st]); T_lo = tot_for(A_lo)
    A_st = ACC[st]
    cache = {}
    n = 0
    for r in D[ST_RG[st]]['test']:
        if r[0] != st:
            continue
        fs = r[4:]
        if any(x is None for x in fs):
            continue
        k1, y = r[2], r[3]
        ks, var, lead, regime = parse_k1(k1)
        if var == 'temperature_2m':
            c = ident[lead]; c[1] += 1; c[0] += abs(fs[MI['gfs_seamless']] - fs[MI['gfs_global']]) < 0.05
        if k1 not in cache:
            keys = [f'{lv}:{ks[lv]}' for lv in LEVELS]
            e = {}
            for m in set(sum(SETS.values(), [])):
                tb, ts, tn = T_lo.get((var, m), (0, 0, 0))
                pr = refine(A_lo.get, keys, (tb / tn, ts / tn), m) if tn else None
                e[m] = (pr, refine(A_st.get, keys, pr, m))
            cache[k1] = e
        e = cache[k1]
        p = []
        ok = True
        for s, ms in SETS.items():
            f = [fs[MI[m]] for m in ms]
            if any(e[m][0] is None for m in ms):
                ok = False; break
            p += [sum(f) / 3, combine(f, [e[m][0] for m in ms]), combine(f, [e[m][1] for m in ms])]
        if not ok:
            continue
        rows.append((ST_RG[st], st, r[1][:10], var, lead, regime == CCN, y, p)); n += 1
    print('station', st, 'rows', n, flush=True)
print('rows', len(rows), flush=True)


def summarize(sel):
    if not sel:
        return None
    days = sorted({r[2] for r in sel}); di = {d: i for i, d in enumerate(days)}
    sse = np.zeros((len(VARS), len(days))); cnt = np.zeros(len(days))
    for r in sel:
        i = di[r[2]]; cnt[i] += 1
        sse[:, i] += (np.asarray(r[7]) - r[6]) ** 2
    out = {'n': int(cnt.sum()), 'days': len(days), 'rmse': {v: round(float(math.sqrt(sse[VI[v]].sum() / cnt.sum())), 4) for v in VARS}, 'diff': {}}
    rng = np.random.default_rng(7)
    W = rng.multinomial(len(days), [1 / len(days)] * len(days), size=NBOOT).astype(float)
    rm = np.sqrt((W @ sse.T) / (W @ cnt)[:, None])
    pairs = [(f'{v}[G]', f'{v}[S]') for v in ('mean3', 'R5_loso', 'SH_full')] + [('R5_loso[S]', 'mean3[S]'), ('R5_loso[G]', 'mean3[S]'), ('SH_full[G]', 'SH_full[S]')]
    for a, b in pairs:
        dd = rm[:, VI[a]] - rm[:, VI[b]]
        out['diff'][f'{a}-{b}'] = [round(float(out['rmse'][a] - out['rmse'][b]), 4), round(float(np.percentile(dd, 2.5)), 4), round(float(np.percentile(dd, 97.5)), 4)]
    return out


res = {'regions': regions, 'stations': sorted(ACC), 'models': MODELS, 'sets': SETS, 'periods': PERIODS, 'K': K,
       'identical_frac_temp': {L: round(c[0] / c[1], 4) for L, c in sorted(ident.items()) if c[1]}, 'res': {}}
print('identical gfs_seamless==gfs_global (temp)', res['identical_frac_temp'], flush=True)
for var in ('temperature_2m', 'wind_speed_10m'):
    for pn, p0 in PERIODS.items():
        for grp in regions + ['all']:
            for L in (1, 2, 3):
                base = [r for r in rows if r[3] == var and r[4] == L and r[2] >= p0 and (grp == 'all' or r[0] == grp)]
                res['res'][f'{var}|{pn}|{grp}|{L}|all'] = summarize(base)
                res['res'][f'{var}|{pn}|{grp}|{L}|ccn'] = summarize([r for r in base if r[5]])
                x = res['res'][f'{var}|{pn}|{grp}|{L}|all']
                print(var, pn, grp, L, x and x['n'], x and json.dumps(x['rmse']), x and x['diff']['R5_loso[G]-R5_loso[S]'], flush=True)
per = {}
for st in sorted({r[1] for r in rows}):
    sel = [r for r in rows if r[1] == st and r[3] == 'temperature_2m' and r[4] == 1]
    if sel:
        P = np.asarray([r[7] for r in sel]); Y = np.asarray([r[6] for r in sel])
        e = np.sqrt(((P - Y[:, None]) ** 2).mean(axis=0))
        per[st] = {'n': len(sel), **{v: round(float(e[VI[v]]), 3) for v in VARS}}
res['per_airport_temp_lead1'] = per
g = lambda pn, L: res['res'][f'temperature_2m|{pn}|all|{L}|all']['diff']['R5_loso[G]-R5_loso[S]']
a = g('all', 1)[2] < 0
b = all(g('all', L)[1] <= 0 for L in (2, 3))
c = g('h2', 1)[0] < 0
res['verdict'] = {'lead1': g('all', 1), 'lead2': g('all', 2), 'lead3': g('all', 3), 'h2_lead1': g('h2', 1), 'a': a, 'b': b, 'c': c, 'supported': bool(a and b and c)}
print('verdict', json.dumps(res['verdict']), flush=True)
json.dump(res, open(os.path.join(OUT, 'ht14.json'), 'w'), indent=1)
