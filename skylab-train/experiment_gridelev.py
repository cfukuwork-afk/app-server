"""SkyLab 実験 H-T9：晴れて風の弱い夜の空港ごとの冷え込みの外れは、Open-Meteo の標高補正（格子の標高 → 空港の標高）で説明できるか
（事前登録 2026-12-18、BENCHMARK_RESULTS.md）

背景：Open-Meteo は既定で、気温をモデルの格子の平均標高から 90m DEM の標高へ「一定の減率（約 0.7℃/100m）」で補正して返す
（elevation=nan で補正なし＝格子の平均標高の値）。晴れて風の弱い夜は地表付近が逆転層で、減率の向きが逆になるため、
格子が空港より高い（補正で暖める）空港ほど予報が暖かすぎる、と予想する。

手順：
 1. 各空港・各モデル（ecmwf_ifs025・icon_seamless・gfs_seamless）について、previous-runs API の temperature_2m_previous_day1 を
    既定（補正あり）と elevation=nan（補正なし）で同じ期間（冬 2025-01-06〜19、夏 2025-07-07〜20）取り、
    Δ_m = 平均(既定 − 補正なし)（℃、＋なら補正で暖めた）とその標準偏差、応答の elevation を記録する（予報の当たり外れは使わない）。
 2. 学習期間（skylab-temp-pool の書き出し trow-*）の空港ごとの「晴れて風の弱い夜」のバイアス（予報 − 実況）と Δ の相関（スピアマン）。
 3. 予測の検証（検証期間、どれも検証する空港を使わずに作る）：
    mean3    ：今のアプリ（3 モデルの単純平均）
    R5_loso  ：地域の表（2026-12-03）
    H9_loso  ：R5_loso の晴れて風の弱い夜の行だけ、各モデルに γ_m,L ×（Δ_m(空港) − 同じ地域の他の空港の Δ_m の件数加重平均）を足して引く。
               γ_m,L は全地域の他の空港の学習期間のバイアスを Δ_m に件数加重で回帰した傾き
    G_loso   ：晴れて風の弱い夜の行だけ、各モデルから全地域の他の空港の学習期間の平均バイアスを引いて平均（傾きなし）
    H9m_loso ：G_loso に傾き γ_m,L × Δ_m(空港) を足したもの（切片＋傾き）
    U_raw    ：探索用。晴れて風の弱い夜の行だけ、各モデルから Δ_m を引く（Open-Meteo の補正を取り消した値）。当てはめなし
 信頼区間：日単位ブロックのブートストラップ 1000 回
"""
import glob, gzip, json, math, os, time, urllib.parse, urllib.request
from collections import defaultdict
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
SHRINK = 200.0
os.makedirs(OUT, exist_ok=True)

D = {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), flush=True)
regions = sorted(D)
MODELS = D[regions[0]]['models']
coords = {st: c for rg in regions for st, c in D[rg]['coords'].items()}  # [lon, lat]
st_region = {st: rg for rg in regions for st in D[rg]['acc']}
PERIODS = [('2025-01-06', '2025-01-19'), ('2025-07-07', '2025-07-20')]


def get(url):
    if os.environ.get('FAKE_API'):
        return None
    for k in range(6):
        try:
            return json.load(urllib.request.urlopen(url, timeout=40))
        except Exception as e:
            print('retry', k, e, flush=True); time.sleep(8 * (k + 1))
    raise RuntimeError('API failed ' + url)


# ---------- 1. Open-Meteo の標高補正の量 ----------
# 2026-12-19：前回の実行（50215085675、120分で打ち切り）のログに残った Δ を種として読み、足りない分だけ取得する。
# 途中経過は毎回 gridelev_corr.json に書く（打ち切られても残る）
SEED = os.environ.get('CORR_SEED', 'results/gridelev/gridelev_corr_seed.json')
corr = json.load(open(SEED)) if os.path.exists(SEED) else {}
print('seed entries', sum(len(v) for v in corr.values()), flush=True)
for st in sorted(st_region):
    lon, lat = coords[st]
    corr.setdefault(st, {})
    for m in MODELS:
        if m in corr[st] and corr[st][m].get('delta') is not None:
            continue
        diffs, info = [], {}
        for a, b in PERIODS:
            vals = {}
            for mode in ('def', 'nan'):
                q = {'latitude': lat, 'longitude': lon, 'hourly': 'temperature_2m_previous_day1', 'models': m, 'start_date': a, 'end_date': b, 'timezone': 'GMT'}
                if mode == 'nan':
                    q['elevation'] = 'nan'
                j = get('https://previous-runs-api.open-meteo.com/v1/forecast?' + urllib.parse.urlencode(q))
                if j is None:  # 試験用
                    vals[mode] = [0.0] * 10; info[mode + '_elev'] = 0.0
                    continue
                vals[mode] = j['hourly']['temperature_2m_previous_day1']
                info[mode + '_elev'] = j.get('elevation')
                time.sleep(0.6)
            diffs += [x - y for x, y in zip(vals['def'], vals['nan']) if x is not None and y is not None]
        corr[st][m] = {'delta': round(float(np.mean(diffs)), 3) if diffs else None, 'sd': round(float(np.std(diffs)), 3) if diffs else None, 'n': len(diffs), **info}
        print('corr', st, m, corr[st][m], flush=True)
        json.dump(corr, open(os.path.join(OUT, 'gridelev_corr.json'), 'w'), indent=1)
json.dump(corr, open(os.path.join(OUT, 'gridelev_corr.json'), 'w'), indent=1)


def delta(st, m):
    return corr[st][m]['delta']


# ---------- 2. 学習期間のバイアスと Δ ----------
def ccn_bias(st, L, m):
    a = D[st_region[st]]['acc'][st].get(f'k3:{L}|temperature_2m|Nclrcalm:{m}')
    return (a[0] / a[2], a[2]) if a and a[2] else (None, 0)


def rankdata(x):
    o = np.argsort(x); r = np.empty(len(x)); r[o] = np.arange(len(x)); return r


def spearman(x, y, nperm=20000):
    x, y = np.array(x), np.array(y)
    rho = float(np.corrcoef(rankdata(x), rankdata(y))[0, 1])
    rng = np.random.default_rng(1)
    ry = rankdata(y); rx = rankdata(x)
    perm = np.array([np.corrcoef(rx, rng.permutation(ry))[0, 1] for _ in range(nperm)])
    return round(rho, 3), round(float((np.abs(perm) >= abs(rho)).mean()), 4)


explore = {}
for L in (1, 2, 3):
    xs, ys = [], []
    for st in sorted(st_region):
        ds = [delta(st, m) for m in MODELS if delta(st, m) is not None]
        bs = [ccn_bias(st, L, m)[0] for m in MODELS if ccn_bias(st, L, m)[0] is not None]
        if ds and bs:
            xs.append(float(np.mean(ds))); ys.append(float(np.mean(bs)))
    explore[f'lead{L}'] = {'n_airports': len(xs), 'spearman_rho_p': spearman(xs, ys), 'pearson': round(float(np.corrcoef(xs, ys)[0, 1]), 3)}
    print('corr lead', L, explore[f'lead{L}'], flush=True)


def fit(others, L, m):
    """件数加重の最小二乗：bias = c + γ Δ"""
    X, Y, W = [], [], []
    for s in others:
        b, n = ccn_bias(s, L, m)
        dl = delta(s, m)
        if b is None or dl is None:
            continue
        X.append(dl); Y.append(b); W.append(n)
    X, Y, W = map(np.array, (X, Y, W))
    if len(X) < 4:
        return 0.0, 0.0, 0.0
    xm, ym = (W * X).sum() / W.sum(), (W * Y).sum() / W.sum()
    vx = (W * (X - xm) ** 2).sum()
    g = (W * (X - xm) * (Y - ym)).sum() / vx if vx > 1e-9 else 0.0
    return ym - g * xm, g, ym


# ---------- 3. 表（experiment_terrain.py と同じ） ----------
def sum_acc(stations):
    out = defaultdict(lambda: [0.0, 0.0, 0])
    for st in stations:
        a = D[st_region[st]]['acc'].get(st)
        if a is None:
            continue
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


def est(levels, T, var, m):
    tb, ts, tn = T.get((var, m), (0, 0, 0))
    if tn == 0:
        return None
    b, s = tb / tn, ts / tn
    for A, k in reversed(levels):
        x = A.get(f'{k}:{m}')
        if not x or x[2] == 0:
            continue
        a = x[2] / (x[2] + SHRINK)
        b, s = a * x[0] / x[2] + (1 - a) * b, a * x[1] / x[2] + (1 - a) * s
    return b, s


def combine(fs, bs, adj=None):
    num = den = 0.0
    for i, (x, e) in enumerate(zip(fs, bs)):
        if x is None or e is None:
            continue
        b, s = e
        if adj:
            b += adj[i]
        w = 1.0 / max(s - b * b if not adj else s - e[0] * e[0], 1e-9)
        num += w * (x - b); den += w
    return num / den if den else None


def parse_k1(k1):
    seas, lead, var, h6, regime = k1.split('|')
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var


gammas = {}
rows = []
for rg in regions:
    sts = sorted(D[rg]['acc'])
    for st in sts:
        others = [s for s in sts if s != st]
        gothers = [s for s in st_region if s != st]
        A_lo = sum_acc(others); T_lo = tot_for(A_lo)
        par = {}
        for L in (1, 2, 3):
            for i, m in enumerate(MODELS):
                c, g, ym = fit(gothers, L, m)
                # 同じ地域の他の空港の Δ の件数加重平均（R5 の表が暗に持っている Δ）
                num = den = 0.0
                for s in others:
                    b, n = ccn_bias(s, L, m)
                    if delta(s, m) is not None and n:
                        num += n * delta(s, m); den += n
                dbar = num / den if den else 0.0
                dst = delta(st, m) or 0.0
                par[(L, i)] = {'c': c, 'g': g, 'ym': ym, 'dbar': dbar, 'dst': dst}
            gammas[f'{st}|lead{L}'] = {m: round(par[(L, i)]['g'], 3) for i, m in enumerate(MODELS)}
        cache = {}
        for r in D[rg]['test']:
            if r[0] != st or '|temperature_2m|' not in r[2]:
                continue
            k1, y, fs = r[2], r[3], r[4:]
            fv = [x for x in fs if x is not None]
            if len(fv) < 2:
                continue
            seas, lead, _, h6, regime = k1.split('|')
            L = int(lead)
            if k1 not in cache:
                ks, var = parse_k1(k1)
                cache[k1] = [est([(A_lo, f'k1:{ks["k1"]}'), (A_lo, f'k2:{ks["k2"]}'), (A_lo, f'k3:{ks["k3"]}'), (A_lo, f'k4:{ks["k4"]}')], T_lo, var, m) for m in MODELS]
            bs = cache[k1]
            p = {'mean3': sum(fv) / len(fv), 'R5_loso': combine(fs, bs)}
            if regime == 'Nclrcalm':
                P = [par[(L, i)] for i in range(len(MODELS))]
                p['H9_loso'] = combine(fs, bs, [q['g'] * (q['dst'] - q['dbar']) for q in P])
                g_ = [x - q['ym'] for x, q in zip(fs, P) if x is not None]
                h_ = [x - (q['c'] + q['g'] * q['dst']) for x, q in zip(fs, P) if x is not None]
                u_ = [x - q['dst'] for x, q in zip(fs, P) if x is not None]
                p['G_loso'] = sum(g_) / len(g_); p['H9m_loso'] = sum(h_) / len(h_); p['U_raw'] = sum(u_) / len(u_)
            else:
                p['H9_loso'] = p['R5_loso']
                p['G_loso'] = p['H9m_loso'] = p['U_raw'] = p['mean3']
            rows.append((rg, st, r[1][:10], L, regime, y, p))
    print('pooled', rg, len(rows), flush=True)

VARIANTS = ['mean3', 'R5_loso', 'H9_loso', 'G_loso', 'H9m_loso', 'U_raw']
REFS = {'H9_loso': ['R5_loso', 'mean3'], 'H9m_loso': ['G_loso', 'mean3'], 'G_loso': ['mean3'], 'U_raw': ['mean3'], 'R5_loso': ['mean3']}


def summarize(sel):
    sel = [r for r in sel if all(r[6].get(v) is not None for v in VARIANTS)]
    if len(sel) < 200:
        return None
    days = sorted(set(r[2] for r in sel)); di = {d: i for i, d in enumerate(days)}
    dix = np.array([di[r[2]] for r in sel]); y = np.array([r[5] for r in sel])
    nb = np.bincount(dix, None, len(days))
    rng = np.random.default_rng(0); B = rng.integers(0, len(days), (1000, len(days)))
    se = {v: np.bincount(dix, (np.array([r[6][v] for r in sel]) - y) ** 2, len(days)) for v in VARIANTS}
    boot = {v: np.sqrt(se[v][B].sum(1) / nb[B].sum(1)) for v in VARIANTS}
    out = {'n': len(sel), 'days': len(days)}
    for v in VARIANTS:
        res = {'rmse': round(float(np.sqrt(se[v].sum() / nb.sum())), 4)}
        for ref in REFS.get(v, []):
            d = boot[v] - boot[ref]
            res[f'ci_vs_{ref}'] = [round(float(np.percentile(d, 2.5)), 4), round(float(np.percentile(d, 97.5)), 4)]
        out[v] = res
    return out


result = {'corr': corr, 'explore': explore, 'gammas_loso': gammas, 'overall': {}, 'clear_calm_night': {}, 'per_station_ccn': {}}
for rg in regions + ['all']:
    for L in (1, 2, 3):
        sel = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == L]
        result['overall'][f'{rg}|lead{L}'] = summarize(sel)
        result['clear_calm_night'][f'{rg}|lead{L}'] = summarize([r for r in sel if r[4] == 'Nclrcalm'])
        print(rg, L, 'all', json.dumps(result['overall'][f'{rg}|lead{L}']), flush=True)
        print(rg, L, 'ccn', json.dumps(result['clear_calm_night'][f'{rg}|lead{L}']), flush=True)
for st in sorted(st_region):
    result['per_station_ccn'][st] = summarize([r for r in rows if r[1] == st and r[3] == 1 and r[4] == 'Nclrcalm'])
json.dump(result, open(os.path.join(OUT, 'gridelev.json'), 'w'), indent=1)
print('done', flush=True)
