"""SkyLab 実験 H-T13：晴れて風の弱い夜の気温予報のバイアス（空港ごと）は、空港の周りの都市化（建物の割合）で向きが決まるか
（事前登録 2026-12-22、研究ノート BENCHMARK_RESULTS.md）

予報を使わない確認（相関）だけ。予測の検証はこの結果が支持のときに別途行う。
 1. 空港ごとの学習期間（split より前）の「晴れて風の弱い夜」（3モデル平均の雲量<30%・風<3m/s・夜）の
    1〜3日先の気温のバイアス（予報 − 実況、3モデルのバイアスの平均）を trow-* の acc から読む（k3:{L}|temperature_2m|Nclrcalm:{model}）
 2. ESA WorldCover 2021 v200（10m、CC BY 4.0、AWS Open Data の esa-worldcover バケット）から、
    空港（METAR の座標）を中心とした半径 2・5・10km の円内の区分の割合を数える（50=建物 が主、10=樹木・40=農地・80=水 は探索用）
 3. 主の検定（事前に決めた条件）：1日先のバイアスと 5km の建物の割合の、地域内の相関
    （それぞれ地域の平均を引いた値のスピアマン ρ、地域の中だけで並べ替える検定 20000 回）。
    支持＝ρ<0 かつ p<0.05。全空港をまとめた相関・2/3日先・2km/10km は報告のみ
"""
import glob, gzip, json, math, os
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
os.makedirs(OUT, exist_ok=True)
RADII = (2.0, 5.0, 10.0)
CLASSES = {10: 'tree', 40: 'crop', 50: 'built', 80: 'water'}

D, st_region, coords = {}, {}, {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    for st in d['acc']:
        if st in st_region:
            print('dup', st, d['region'], st_region[st], flush=True)
            continue
        st_region[st] = d['region']; coords[st] = d['coords'][st]  # [lon, lat]
    print('loaded', d['region'], 'split', d['split'], 'airports', len(d['acc']), flush=True)
MODELS = D[next(iter(D))]['models']


def ccn_bias(st, L):
    bs, ns = [], []
    for m in MODELS:
        a = D[st_region[st]]['acc'][st].get(f'k3:{L}|temperature_2m|Nclrcalm:{m}')
        if a and a[2]:
            bs.append(a[0] / a[2]); ns.append(a[2])
    return (float(np.mean(bs)), int(min(ns))) if len(bs) == len(MODELS) else (None, 0)


# ---------- WorldCover ----------
def tile_name(lat, lon):
    la = int(math.floor(lat / 3.0) * 3); lo = int(math.floor(lon / 3.0) * 3)
    return f"ESA_WorldCover_10m_2021_v200_{'N' if la >= 0 else 'S'}{abs(la):02d}{'E' if lo >= 0 else 'W'}{abs(lo):03d}_Map.tif"


def landcover(lat, lon):
    import rasterio
    from rasterio.windows import from_bounds
    rmax = max(RADII)
    dlat = rmax / 111.32; dlon = rmax / (111.32 * math.cos(math.radians(lat)))
    tiles = {tile_name(a, b) for a in (lat - dlat, lat + dlat) for b in (lon - dlon, lon + dlon)}
    cnt = {r: {'n': 0, **{c: 0 for c in CLASSES}} for r in RADII}
    for t in sorted(tiles):
        url = os.environ.get('LC_BASE', '/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/') + t
        try:
            ds = rasterio.open(url)
        except Exception as e:
            print('tile missing', t, e, flush=True)  # 海だけのタイルは無い
            continue
        with ds:
            b = ds.bounds
            w = from_bounds(max(b.left, lon - dlon), max(b.bottom, lat - dlat), min(b.right, lon + dlon), min(b.top, lat + dlat), ds.transform)
            from rasterio.windows import Window
            c0, r0 = max(0, int(math.floor(w.col_off))), max(0, int(math.floor(w.row_off)))
            w = Window(c0, r0, min(ds.width - c0, int(math.ceil(w.width)) + 1), min(ds.height - r0, int(math.ceil(w.height)) + 1))
            arr = ds.read(1, window=w)
            tr = ds.window_transform(w)
        step = 3  # 30m ごとに数える（10m 画素の間引き）
        arr = arr[::step, ::step]
        rows = np.arange(arr.shape[0]) * step + 0.5; cols = np.arange(arr.shape[1]) * step + 0.5
        plon = tr.c + cols * tr.a; plat = tr.f + rows * tr.e
        dy = (plat[:, None] - lat) * 111.32; dx = (plon[None, :] - lon) * 111.32 * math.cos(math.radians(lat))
        dist = np.sqrt(dy * dy + dx * dx)
        for r in RADII:
            m = dist <= r
            cnt[r]['n'] += int(m.sum())
            for c in CLASSES:
                cnt[r][c] += int((m & (arr == c)).sum())
    out = {}
    for r in RADII:
        n = cnt[r]['n']
        out[f'{int(r)}km'] = {CLASSES[c]: (round(cnt[r][c] / n, 4) if n else None) for c in CLASSES} | {'n_px': n}
    return out


SEED = os.environ.get('LC_SEED', 'results/ht13/ht13_landcover.json')
lc = json.load(open(SEED)) if os.path.exists(SEED) else {}
for st in sorted(st_region):
    if st in lc:
        continue
    lon, lat = coords[st]
    lc[st] = landcover(lat, lon)
    print('lc', st, lat, lon, json.dumps(lc[st]['5km']), flush=True)
    json.dump(lc, open(os.path.join(OUT, 'ht13_landcover.json'), 'w'), indent=1)
json.dump(lc, open(os.path.join(OUT, 'ht13_landcover.json'), 'w'), indent=1)


# ---------- 相関 ----------
def rankdata(x):
    o = np.argsort(x, kind='mergesort'); r = np.empty(len(x)); r[o] = np.arange(len(x)); return r


def spearman_perm(x, y, groups=None, nperm=20000):
    x, y = np.asarray(x, float), np.asarray(y, float)
    rx, ry = rankdata(x), rankdata(y)
    rho = float(np.corrcoef(rx, ry)[0, 1])
    rng = np.random.default_rng(13)
    cnt = 0
    idx = [np.where(groups == g)[0] for g in np.unique(groups)] if groups is not None else [np.arange(len(x))]
    for _ in range(nperm):
        yp = y.copy()
        for ii in idx:
            yp[ii] = y[rng.permutation(ii)]
        if abs(np.corrcoef(rx, rankdata(yp))[0, 1]) >= abs(rho) - 1e-12:
            cnt += 1
    return round(rho, 3), round(cnt / nperm, 4)


def demean(v, g):
    v = np.asarray(v, float).copy()
    for k in np.unique(g):
        v[g == k] -= v[g == k].mean()
    return v


res = {'airports': {}, 'tests': {}, 'regions': sorted(D), 'split': {k: D[k]['split'] for k in D}}
for st in sorted(st_region):
    res['airports'][st] = {'region': st_region[st], 'lonlat': coords[st], **{f'bias_lead{L}': ccn_bias(st, L)[0] for L in (1, 2, 3)},
                           'n_lead1': ccn_bias(st, 1)[1], 'lc5': lc[st]['5km'], 'lc2': lc[st]['2km'], 'lc10': lc[st]['10km']}
for L in (1, 2, 3):
    for rad in ('2km', '5km', '10km'):
        for cls in ('built', 'tree', 'crop', 'water'):
            sts = [s for s in sorted(st_region) if ccn_bias(s, L)[0] is not None and lc[s][rad][cls] is not None]
            b = np.array([ccn_bias(s, L)[0] for s in sts]); x = np.array([lc[s][rad][cls] for s in sts]); g = np.array([st_region[s] for s in sts])
            key = f'lead{L}|{rad}|{cls}'
            primary = (L == 1 and rad == '5km' and cls == 'built')
            npm = 20000 if primary else 4000
            res['tests'][key] = {'n': len(sts), 'pooled': spearman_perm(x, b, None, npm), 'within_region': spearman_perm(demean(x, g), demean(b, g), g, npm)}
            print(key, res['tests'][key], flush=True)
p = res['tests']['lead1|5km|built']['within_region']
res['verdict'] = {'primary': 'lead1|5km|built within_region', 'rho_p': p, 'supported': bool(p[0] < 0 and p[1] < 0.05)}
print('verdict', res['verdict'], flush=True)
json.dump(res, open(os.path.join(OUT, 'ht13.json'), 'w'), indent=1)
