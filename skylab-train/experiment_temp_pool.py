"""SkyLab 実験：気温・風の「地点を使わない」補正表（H-T5 をアプリに入れるための確認、H-T4 の続き）
アプリ（apps/skylab）は ECMWF・ICON・GFS の 3 モデルの単純平均で気温・風を出し、空港以外の任意の地点で使う。
空港ごとの補正表はアプリで使えないので、「地域の表（地点を区別しない）」が、見たことのない空港で単純平均に勝つかを確かめる。

  mean3      ：今のアプリ（3 モデルの単純平均）
  site_t5    ：空港ごとの表（季節×リード×時間帯×天気の型）。アプリでは使えない（上限の目安）
  R_loso     ：地域の表（季節×リード×時間帯、天気の型なし）を、その空港を除いた同じ地域の空港で作る（見たことのない地点の代わり）
  R5_loso    ：同上に天気の型（昼夜×雲量予報3区分×風予報2区分）を足す
  R5_in      ：R5 をその空港も含めて作る（アプリで地域の表を空港の近くに使う場合。楽観的）
  R5_loro    ：R5 をその地域以外の全地域で作る（検証地域の外で使う場合）
重み：各モデルのバイアスと誤差分散を区分ごとに推定し（件数が少ない区分は粗い区分へ縮小、k=200）、バイアスを引いて逆分散で重み付け。

MODE=dump：backfill_train.py の取得・突き合わせを使い、(a) 学習期間（SPLIT より前）の空港ごとの集計（区分ごとの誤差の和・二乗和・件数）
           (b) 検証期間の行（空港・時刻・変数・リード・区分キー・3 モデルの予報・実況）を書き出す
MODE=pool：全部読み、検証期間で比べる。日単位ブロックのブートストラップ（1000 回）で RMSE の差（変種 − mean3）の 95% 区間。
           採用候補の地域表を temp_pool_tables.json に書く（アプリが読める形）
"""
import glob, gzip, json, math, os, sys
from collections import defaultdict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
MODE = os.environ.get('MODE', 'dump')
OUT = os.environ.get('OUT', 'out')
# APP_MODELS：書き出すモデル（既定はアプリの3モデル）。H-T14 では gfs_global を足した4モデルで書き出す（天気の型は既定の3モデルのまま）
APP_MODELS = os.environ.get('APP_MODELS', 'ecmwf_ifs025,icon_seamless,gfs_seamless').split(',')
SHRINK = 200.0


def sun_elev(lat, lon, t):
    """簡易の太陽高度（度）。昼夜の判定用（experiment_regime.py と同じ式）"""
    d = t.timetuple().tm_yday
    g = 2 * math.pi / 365 * (d - 1 + (t.hour - 12) / 24)
    decl = 0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g) - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g)
    eqt = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g) - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    tst = t.hour * 60 + t.minute + eqt + 4 * lon
    ha = math.radians(tst / 4 - 180)
    la = math.radians(lat)
    return math.degrees(math.asin(max(-1, min(1, math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(ha)))))


def keys(season, lead, var, h6, regime):
    """細かい順の区分キー。k1：季節×リード×変数×時間帯×天気の型、k2：天気の型なし、k3：リード×変数×天気の型、k4：リード×変数"""
    return {'k1': f'{season}|{lead}|{var}|{h6}|{regime}', 'k2': f'{season}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}


if MODE == 'dump':
    src = open(os.path.join(HERE, 'backfill_train.py'), encoding='utf-8').read()
    src = src[:src.index('split = datetime.fromisoformat(SPLIT)')]
    src = src.replace("crow.append(", "(lambda *a, **k: None)(")  # 雲の行は作らない
    # 天気の型の判定に使う雲量・風の予報の平均を、アプリと同じ 3 モデルで作る
    for old in ("cs = [fv.get((CLOUD, l, m)) for m in MODELS]", "ws = [fv.get(('wind_speed_10m', l, m)) for m in MODELS]"):
        assert old in src
        src = src.replace(old, old.replace('for m in MODELS', "for m in ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']"))
    G = {'__file__': os.path.join(HERE, 'backfill_train.py'), '__name__': 'bt'}
    exec(compile(src, 'backfill_train.py', 'exec'), G)
    say, season, coords = G['say'], G['season'], G['coords']
    split = datetime.fromisoformat(G['SPLIT'])
    region = os.environ.get('REGION', 'region')
    acc = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0, 0]))  # 空港 → "level:key:model" → [誤差和, 二乗和, 件数]
    test = []
    nrow = 0
    for r in G['rows']:
        f = [r['f'].get(m) for m in APP_MODELS]
        fv = [x for x in f if x is not None]
        if len(fv) < 2 or r['lead'] not in (1, 2, 3):
            continue
        lon, lat = coords[r['st']][:2]
        # 天気の型：アプリと同じ 3 モデルの雲量・風の予報の平均（発行時点で分かる値）
        cm, wm = r.get('cm'), r.get('wm')
        night = sun_elev(lat, lon, r['t']) < 0
        cc = 'c?' if cm is None else ('clr' if cm < 30 else ('mid' if cm < 70 else 'ovc'))
        wc = 'w?' if wm is None else ('calm' if wm < 3 else 'wind')
        regime = ('N' if night else 'D') + cc + wc
        ks = keys(season(r['t']), r['lead'], r['var'], r['t'].hour // 6, regime)
        if r['t'] < split:
            for lv, k in ks.items():
                for m, x in zip(APP_MODELS, f):
                    if x is None:
                        continue
                    e = x - r['y']
                    a = acc[r['st']][f'{lv}:{k}:{m}']
                    a[0] += e; a[1] += e * e; a[2] += 1
        else:
            test.append([r['st'], r['t'].isoformat()[:13], ks['k1'], round(r['y'], 2)] + [None if x is None else round(x, 2) for x in f])
        nrow += 1
    with gzip.open(os.path.join(OUT, f'trow_{region}.json.gz'), 'wt') as fo:
        json.dump({'region': region, 'models': APP_MODELS, 'coords': {st: coords[st][:2] for st in G['STATIONS']}, 'split': G['SPLIT'], 'start': G['START'], 'end': G['END'],
                   'acc': {st: dict(a) for st, a in acc.items()}, 'test': test}, fo)
    say('dumped', region, 'rows', nrow, 'test', len(test))
    sys.exit(0)

# ---------------- pool ----------------
import numpy as np

os.makedirs(OUT, exist_ok=True)
D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), flush=True)
regions = sorted(D)
st_region = {st: rg for rg in regions for st in D[rg]['acc']}


def sum_acc(stations):
    """空港の集まりの集計を足し合わせる"""
    out = defaultdict(lambda: [0.0, 0.0, 0])
    for st in stations:
        for rg in regions:
            a = D[rg]['acc'].get(st)
            if a is None:
                continue
            for k, v in a.items():
                o = out[k]; o[0] += v[0]; o[1] += v[1]; o[2] += v[2]
    return out


def tot_for(A):
    """全体（変数×モデル）の和。k4（リード×変数）を足し合わせる"""
    T = defaultdict(lambda: [0.0, 0.0, 0])
    for k, v in A.items():
        if k.startswith('k4:'):
            _, key, m = k.split(':')
            var = key.split('|')[1]
            t = T[(var, m)]; t[0] += v[0]; t[1] += v[1]; t[2] += v[2]
    return T


def est(levels, T, var, m):
    """levels：細かい順の [(集計, キー)]。粗い順に縮小推定してバイアスと二乗平均を返す（experiment_regime.py の Hier と同じ）"""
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


CHAINS = {
    'R': ['k2', 'k4'],              # 天気の型なし
    'R5': ['k1', 'k2', 'k3', 'k4'],  # 天気の型つき
}

cache = {}


def region_pred(name, chain, A, T, k1, fs):
    ck = (name, k1)
    if ck not in cache:
        ks, var = parse_k1(k1)
        cache[ck] = [est([(A, f'{lv}:{ks[lv]}') for lv in chain], T, var, m) for m in APP_MODELS]
    return combine(fs, cache[ck])


rows = []  # (地域, 空港, 日, 変数, リード, 天気の型, y, {変種: 予測})
for rg in regions:
    sts = sorted(D[rg]['acc'])
    A_in = sum_acc(sts); T_in = tot_for(A_in)
    A_loro = sum_acc([s for r2 in regions if r2 != rg for s in D[r2]['acc']]); T_loro = tot_for(A_loro)
    for st in sts:
        A_lo = sum_acc([s for s in sts if s != st]); T_lo = tot_for(A_lo)
        A_st = sum_acc([st])
        cache.clear()
        for r in D[rg]['test']:
            if r[0] != st:
                continue
            k1, y, fs = r[2], r[3], r[4:]
            ks, var = parse_k1(k1)
            fv = [x for x in fs if x is not None]
            p = {'mean3': sum(fv) / len(fv)}
            for i, m in enumerate(APP_MODELS):
                p[m] = fs[i]
            p['R_loso'] = region_pred('R_loso', CHAINS['R'], A_lo, T_lo, k1, fs)
            p['R5_loso'] = region_pred('R5_loso', CHAINS['R5'], A_lo, T_lo, k1, fs)
            p['R5_in'] = region_pred('R5_in', CHAINS['R5'], A_in, T_in, k1, fs)
            p['R5_loro'] = region_pred('R5_loro', CHAINS['R5'], A_loro, T_loro, k1, fs)
            # 空港ごとの表（experiment_regime.py の t5_regime と同じ段：空港の k1 → 空港の k2 → 地域の k3）
            ck = ('site', k1)
            if ck not in cache:
                cache[ck] = [est([(A_st, f'k1:{ks["k1"]}'), (A_st, f'k2:{ks["k2"]}'), (A_in, f'k3:{ks["k3"]}')], T_in, var, m) for m in APP_MODELS]
            p['site_t5'] = combine(fs, cache[ck])
            seas, lead, _, h6, regime = k1.split('|')
            rows.append((rg, st, r[1][:10], var, int(lead), regime, y, p))
    print('pooled', rg, flush=True)

VARIANTS = ['mean3'] + APP_MODELS + ['R_loso', 'R5_loso', 'R5_in', 'R5_loro', 'site_t5']


def summarize(sel):
    sel = [r for r in sel if all(r[7].get(v) is not None for v in ['mean3', 'R_loso', 'R5_loso', 'R5_in', 'R5_loro', 'site_t5'])]
    if len(sel) < 200:
        return None
    days = sorted(set(r[2] for r in sel)); di = {d: i for i, d in enumerate(days)}
    dix = np.array([di[r[2]] for r in sel])
    y = np.array([r[6] for r in sel])
    base = np.array([r[7]['mean3'] for r in sel])
    sb = np.bincount(dix, (base - y) ** 2, len(days)); nb = np.bincount(dix, None, len(days))
    rng = np.random.default_rng(0)
    B = rng.integers(0, len(days), (1000, len(days)))
    out = {'n': len(sel), 'days': len(days)}
    for v in VARIANTS:
        pv = np.array([np.nan if r[7].get(v) is None else r[7][v] for r in sel], float)
        ok = ~np.isnan(pv)
        if v in APP_MODELS:
            out[v] = round(float(np.sqrt(np.mean((pv[ok] - y[ok]) ** 2))), 4)
            continue
        rm = float(np.sqrt(np.mean((pv - y) ** 2)))
        res = {'rmse': round(rm, 4)}
        if v != 'mean3':
            s1 = np.bincount(dix, (pv - y) ** 2, len(days))
            d = np.sqrt(s1[B].sum(1) / nb[B].sum(1)) - np.sqrt(sb[B].sum(1) / nb[B].sum(1))
            res['diff'] = round(rm - float(np.sqrt(np.mean((base - y) ** 2))), 4)
            res['ci95'] = [round(float(np.percentile(d, 2.5)), 4), round(float(np.percentile(d, 97.5)), 4)]
        out[v] = res
    return out


result = {'regions': regions, 'models': APP_MODELS, 'split': D[regions[0]]['split'], 'end': {rg: D[rg]['end'] for rg in regions}, 'overall': {}, 'per_station': {}, 'clear_calm_night': {}}
for rg in regions + ['all']:
    for var in ('temperature_2m', 'wind_speed_10m'):
        for L in (1, 2, 3):
            sel = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == var and r[4] == L]
            result['overall'][f'{rg}|{var}|lead{L}'] = summarize(sel)
            result['clear_calm_night'][f'{rg}|{var}|lead{L}'] = summarize([r for r in sel if r[5] == 'Nclrcalm'])
            print(rg, var, L, json.dumps(result['overall'][f'{rg}|{var}|lead{L}']), flush=True)
sts = sorted(set(r[1] for r in rows))
for st in sts:
    for var in ('temperature_2m', 'wind_speed_10m'):
        result['per_station'][f'{st}|{var}'] = summarize([r for r in rows if r[1] == st and r[3] == var and r[4] == 1])
json.dump(result, open(os.path.join(OUT, 'temp_pool.json'), 'w'), indent=1)

# アプリが読める地域表（R5_in と同じ作り方）：地域 → k1 → [各モデルの (バイアス, 誤差分散)]
tables = {'version': 'temp-regional-1', 'models': APP_MODELS, 'shrink': SHRINK, 'split': D[regions[0]]['split'], 'regions': {}}
seasons, hs = ['DJF', 'MAM', 'JJA', 'SON'], range(4)
regs = [d + c + w for d in 'DN' for c in ('clr', 'mid', 'ovc', 'c?') for w in ('calm', 'wind', 'w?')]
for rg in regions:
    A = sum_acc(sorted(D[rg]['acc'])); T = tot_for(A)
    tab = {}
    for var in ('temperature_2m', 'wind_speed_10m'):
        for L in (1, 2, 3):
            for se in seasons:
                for h in hs:
                    for reg in regs:
                        k1 = f'{se}|{L}|{var}|{h}|{reg}'
                        ks, _ = parse_k1(k1)
                        e = [est([(A, f'{lv}:{ks[lv]}') for lv in CHAINS['R5']], T, var, m) for m in APP_MODELS]
                        tab[k1] = [None if x is None else [round(x[0], 3), round(max(x[1] - x[0] ** 2, 1e-6), 3)] for x in e]
    tables['regions'][rg] = {'stations': D[rg]['coords'], 'table': tab}
json.dump(tables, open(os.path.join(OUT, 'temp_pool_tables.json'), 'w'))
print('done', flush=True)
