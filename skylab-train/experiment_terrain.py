"""SkyLab 実験 H-T6：晴れて風の弱い夜の冷え込み補正は空港の地形で決まるか（事前登録 2026-12-17、BENCHMARK_RESULTS.md）
skylab-temp-pool の書き出し（trow_*.json.gz：学習期間の空港ごとの集計＋検証期間の行）を使い、気温だけを比べる。

地形：Open-Meteo の標高 API（Copernicus DEM GLO-90）で、空港の標高 z0 と、半径 2・5・10 km × 8 方位の 24 点の標高を取り、
  TPI = z0 − 24 点の平均（m）。区分（事前に決めた区切り）：TPI ≤ −10 → V（低い：谷・盆地）、TPI ≥ +10 → H（高い）、それ以外 → F（平ら）
変種（どれも検証する空港を使わずに作る）：
  mean3    ：今のアプリ（3 モデルの単純平均）
  R5_loso  ：地域の表（季節×リード×6時間帯×天気の型）、同じ地域の他の空港で作る（2026-12-03 の比較相手）
  T6_loso  ：R5_loso の一番細かい段の上に「同じ地域・同じ地形区分の他の空港」の段を足す（縮小 k=200）
  T6x_loso ：T6_loso に加えて、リード×天気の型の段に「全地域の同じ地形区分の他の空港」を挟む（探索用、判定に使わない）
信頼区間：日単位ブロックのブートストラップ 1000 回。差は「変種 − mean3」と「変種 − R5_loso」
"""
import glob, gzip, json, math, os, time, urllib.request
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

# ---------- 地形 ----------
RADII, NDIR = (2.0, 5.0, 10.0), 8


def elev(points):
    if os.environ.get('FAKE_ELEV'):  # 試験用
        return [float((i * 37) % 50) for i in range(len(points))]
    out = []
    for i in range(0, len(points), 90):
        chunk = points[i:i + 90]
        url = 'https://api.open-meteo.com/v1/elevation?latitude=' + ','.join(f'{la:.5f}' for la, lo in chunk) + '&longitude=' + ','.join(f'{lo:.5f}' for la, lo in chunk)
        for k in range(5):
            try:
                out += json.load(urllib.request.urlopen(url, timeout=60))['elevation']
                break
            except Exception as e:
                print('elev retry', k, e, flush=True); time.sleep(5 * (k + 1))
        else:
            raise RuntimeError('elevation API failed')
        time.sleep(1)
    return out


terrain = {}
pts, idx = [], []
for st in sorted(st_region):
    lon, lat = coords[st]
    pts.append((lat, lon)); idx.append((st, 'z0'))
    for r in RADII:
        for j in range(NDIR):
            th = 2 * math.pi * j / NDIR
            pts.append((lat + r / 111.32 * math.cos(th), lon + r / (111.32 * math.cos(math.radians(lat))) * math.sin(th))); idx.append((st, r))
zs = elev(pts)
tmp = defaultdict(lambda: {'ring': []})
for (st, k), z in zip(idx, zs):
    if k == 'z0':
        tmp[st]['z0'] = z
    else:
        tmp[st]['ring'].append(z)
for st, v in tmp.items():
    tpi = v['z0'] - sum(v['ring']) / len(v['ring'])
    cls = 'V' if tpi <= -10 else ('H' if tpi >= 10 else 'F')
    terrain[st] = {'region': st_region[st], 'z0': v['z0'], 'ring_mean': round(sum(v['ring']) / len(v['ring']), 1), 'ring_min': min(v['ring']), 'ring_max': max(v['ring']),
                   'sea_frac': round(sum(1 for z in v['ring'] if z <= 0) / len(v['ring']), 3), 'tpi': round(tpi, 1), 'class': cls}
    print('terrain', st, terrain[st], flush=True)
json.dump(terrain, open(os.path.join(OUT, 'terrain_sites.json'), 'w'), indent=1)


# ---------- 表 ----------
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
    """levels：細かい順の [(集計, 'lv:key')]。粗い順に縮小推定（experiment_temp_pool.py と同じ）"""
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


def combine(fs, bs):
    num = den = 0.0
    for x, e in zip(fs, bs):
        if x is None or e is None:
            continue
        b, s = e
        w = 1.0 / max(s - b * b, 1e-9)
        num += w * (x - b); den += w
    return num / den if den else None


def parse_k1(k1):
    seas, lead, var, h6, regime = k1.split('|')
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var


rows = []
for rg in regions:
    sts = sorted(D[rg]['acc'])
    for st in sts:
        cls = terrain[st]['class']
        others = [s for s in sts if s != st]
        same = [s for s in others if terrain[s]['class'] == cls]
        gsame = [s for s in st_region if s != st and terrain[s]['class'] == cls]
        A_lo = sum_acc(others); T_lo = tot_for(A_lo)
        A_same = sum_acc(same); A_gsame = sum_acc(gsame)
        cache = {}
        for r in D[rg]['test']:
            if r[0] != st or '|temperature_2m|' not in r[2]:
                continue
            k1, y, fs = r[2], r[3], r[4:]
            if k1 not in cache:
                ks, var = parse_k1(k1)
                ch = {
                    'R5_loso': [(A_lo, f'k1:{ks["k1"]}'), (A_lo, f'k2:{ks["k2"]}'), (A_lo, f'k3:{ks["k3"]}'), (A_lo, f'k4:{ks["k4"]}')],
                    'T6_loso': [(A_same, f'k1:{ks["k1"]}'), (A_lo, f'k1:{ks["k1"]}'), (A_lo, f'k2:{ks["k2"]}'), (A_lo, f'k3:{ks["k3"]}'), (A_lo, f'k4:{ks["k4"]}')],
                    'T6x_loso': [(A_same, f'k1:{ks["k1"]}'), (A_lo, f'k1:{ks["k1"]}'), (A_lo, f'k2:{ks["k2"]}'), (A_gsame, f'k3:{ks["k3"]}'), (A_lo, f'k3:{ks["k3"]}'), (A_lo, f'k4:{ks["k4"]}')],
                }
                cache[k1] = {n: [est(c, T_lo, var, m) for m in MODELS] for n, c in ch.items()}
            fv = [x for x in fs if x is not None]
            if len(fv) < 2:
                continue
            p = {'mean3': sum(fv) / len(fv)}
            for n, bs in cache[k1].items():
                p[n] = combine(fs, bs)
            seas, lead, _, h6, regime = k1.split('|')
            rows.append((rg, st, r[1][:10], int(lead), regime, y, p))
    print('pooled', rg, len(rows), flush=True)

VARIANTS = ['mean3', 'R5_loso', 'T6_loso', 'T6x_loso']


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
        rm = float(np.sqrt(se[v].sum() / nb.sum()))
        res = {'rmse': round(rm, 4)}
        for ref in ('mean3', 'R5_loso'):
            if v == ref or (ref == 'R5_loso' and v == 'mean3'):
                continue
            d = boot[v] - boot[ref]
            res[f'ci_vs_{ref}'] = [round(float(np.percentile(d, 2.5)), 4), round(float(np.percentile(d, 97.5)), 4)]
        out[v] = res
    return out


result = {'terrain': terrain, 'overall': {}, 'clear_calm_night': {}, 'per_station_ccn': {}, 'per_station': {}}
for rg in regions + ['all']:
    for L in (1, 2, 3):
        sel = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == L]
        result['overall'][f'{rg}|lead{L}'] = summarize(sel)
        result['clear_calm_night'][f'{rg}|lead{L}'] = summarize([r for r in sel if r[4] == 'Nclrcalm'])
        print(rg, L, 'all', json.dumps(result['overall'][f'{rg}|lead{L}']), flush=True)
        print(rg, L, 'ccn', json.dumps(result['clear_calm_night'][f'{rg}|lead{L}']), flush=True)
for st in sorted(st_region):
    sel = [r for r in rows if r[1] == st and r[3] == 1]
    result['per_station'][st] = summarize(sel)
    result['per_station_ccn'][st] = summarize([r for r in sel if r[4] == 'Nclrcalm'])
# 探索：学習期間の空港ごとの「晴れて風の弱い夜・翌日」の 3 モデル平均のバイアス（予報−実況）と TPI の関係
bias = {}
for st in st_region:
    a = D[st_region[st]]['acc'][st]
    s = n = 0
    for k, v in a.items():
        if k.startswith('k3:1|temperature_2m|Nclrcalm:'):
            s += v[0]; n += v[2]
    bias[st] = round(s / n, 3) if n else None
result['train_ccn_bias_lead1'] = bias
xs = [(terrain[s]['tpi'], bias[s]) for s in bias if bias[s] is not None]
if len(xs) > 3:
    result['corr_tpi_bias'] = round(float(np.corrcoef([x for x, _ in xs], [b for _, b in xs])[0, 1]), 3)
json.dump(result, open(os.path.join(OUT, 'terrain.json'), 'w'), indent=1)
print('corr_tpi_bias', result.get('corr_tpi_bias'), flush=True)
print('done', flush=True)
