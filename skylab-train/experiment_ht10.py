"""SkyLab 実験 H-T10：晴れて風の弱い夜に、空港が格子より高い（Δ<0、Open-Meteo の標高補正が気温を下げている）ときだけ
補正を取り消すと、3 モデルの単純平均（mean3）と地域の表（R5_loso）より当たるか（事前登録 2026-12-20、BENCHMARK_RESULTS.md）

H-T10 は 2026-12-19 の 28 空港（英国・北欧北部・アラスカ/カナダ・日本）の探索を見て作った案なので、
検証はその 28 空港を使わない新しい空港（欧州大陸 14・米国本土 12、skylab-ht10 の dump で取る）だけで行う。

手順：
 1. 各空港・各モデル（ecmwf_ifs025・icon_seamless・gfs_seamless）の Δ_m（℃）＝ previous-runs API の temperature_2m_previous_day1 を
    既定（補正あり）と elevation=nan（補正なし）で同じ期間（冬 2025-01-06〜19、夏 2025-07-07〜20）取った差の平均（H-T9 と同じ方法）。
    予報の当たり外れは使わない。
 2. 検証期間（SPLIT 以後）の気温の行で比べる：
    mean3    ：今のアプリ（3 モデルの単純平均）
    R5_loso  ：地域の表（天気の型つき、その空港を除いて作る。experiment_temp_pool.py と同じ）
    H10      ：晴れて風の弱い夜（regime = Nclrcalm）の行だけ、Δ_m < 0 のモデルの予報から Δ_m を引いて（補正を取り消して）から 3 モデル平均。
               それ以外の行は mean3 と同じ。当てはめなし
    H10_R5   ：（副）R5_loso の入力の予報に同じ取り消しを入れたもの
    U_raw    ：（探索）晴れて風の弱い夜の行だけ、Δ_m の符号によらず全部取り消す（2026-12-19 の U_raw）
 信頼区間：日単位ブロックのブートストラップ 1000 回（地域ごと）。
 事前に決めた条件（H-T10 支持）：
   (a) 晴れて風の弱い夜・翌日の気温 RMSE で H10 − mean3 の 95% 区間の上限が 0 未満の地域が半分以上（2 地域のうち 1 つ以上）
   (b) 同じく下限が 0 より大きい（有意に悪化）地域がない
   (c) 全時間・翌日で H10 − mean3 の下限が 0 以下（悪化しない）がすべての地域
"""
import glob, gzip, json, math, os, time, urllib.parse, urllib.request
from collections import defaultdict
import numpy as np

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
SHRINK = 200.0
NBOOT = int(os.environ.get('NBOOT', '1000'))
os.makedirs(OUT, exist_ok=True)

D = {}
for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['test']), 'stations', sorted(d['acc']), flush=True)
regions = sorted(D)
MODELS = D[regions[0]]['models']
coords = {st: c for rg in regions for st, c in D[rg]['coords'].items()}  # [lon, lat]
st_region = {st: rg for rg in regions for st in D[rg]['acc']}
PERIODS = [('2025-01-06', '2025-01-19'), ('2025-07-07', '2025-07-20')]
CCN = 'Nclrcalm'


def get(url):
    if os.environ.get('FAKE_API'):
        return None
    for k in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'SkyLab research'}), timeout=60) as r:
                return json.load(r)
        except Exception as e:
            w = 60 * (k + 1) if '429' in str(e) else 8 * (k + 1)
            print('retry', k, e, 'wait', w, flush=True); time.sleep(w)
    return 'FAIL'


# ---------- 1. Δ ----------
corr = {}
for st in sorted(st_region):
    lon, lat = coords[st]
    corr[st] = {}
    for m in MODELS:
        diffs, info, ok = [], {}, True
        for a, b in PERIODS:
            vals = {}
            for mode in ('def', 'nan'):
                q = {'latitude': lat, 'longitude': lon, 'hourly': 'temperature_2m_previous_day1', 'models': m, 'start_date': a, 'end_date': b, 'timezone': 'GMT'}
                if mode == 'nan':
                    q['elevation'] = 'nan'
                j = get('https://previous-runs-api.open-meteo.com/v1/forecast?' + urllib.parse.urlencode(q))
                if j is None:  # 試験用：空港名から決まる疑似の Δ
                    vals[mode] = [(hash(st + m) % 9 - 4) / 5.0 if mode == 'def' else 0.0] * 10; info[mode + '_elev'] = 0.0
                    continue
                if j == 'FAIL' or 'hourly' not in j:
                    ok = False; break
                vals[mode] = j['hourly']['temperature_2m_previous_day1']
                info[mode + '_elev'] = j.get('elevation')
                time.sleep(0.6)
            if not ok:
                break
            diffs += [x - y for x, y in zip(vals['def'], vals['nan']) if x is not None and y is not None]
        corr[st][m] = {'delta': round(float(np.mean(diffs)), 3) if (ok and diffs) else None, 'sd': round(float(np.std(diffs)), 3) if (ok and diffs) else None,
                       'n': len(diffs), **info}
        print('corr', st, m, corr[st][m], flush=True)
        json.dump(corr, open(os.path.join(OUT, 'ht10_corr.json'), 'w'), indent=1)


def delta(st, m):
    return corr[st][MODELS[m] if isinstance(m, int) else m]['delta']


# ---------- 2. 地域の表（experiment_temp_pool.py と同じ） ----------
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
    return {'k1': k1, 'k2': f'{seas}|{lead}|{var}|{h6}', 'k3': f'{lead}|{var}|{regime}', 'k4': f'{lead}|{var}'}, var, int(lead), regime


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else None


VARS = ['mean3', 'R5_loso', 'H10', 'H10_R5', 'U_raw']
rows = []  # (地域, 空港, 日, リード, ccn, y, {変種: 予測})
for rg in regions:
    sts = sorted(D[rg]['acc'])
    for st in sts:
        A_lo = sum_acc([s for s in sts if s != st]); T_lo = tot_for(A_lo)
        cache = {}
        dl = [delta(st, i) for i in range(len(MODELS))]
        for r in D[rg]['test']:
            if r[0] != st:
                continue
            k1, y, fs = r[2], r[3], r[4:]
            ks, var, lead, regime = parse_k1(k1)
            if var != 'temperature_2m':
                continue
            ccn = regime == CCN
            if k1 not in cache:
                cache[k1] = [est([(A_lo, f'{lv}:{ks[lv]}') for lv in ('k1', 'k2', 'k3', 'k4')], T_lo, var, m) for m in MODELS]
            bs = cache[k1]
            f10 = [None if x is None else (x - d if (ccn and d is not None and d < 0) else x) for x, d in zip(fs, dl)]
            fu = [None if x is None else (x - d if (ccn and d is not None) else x) for x, d in zip(fs, dl)]
            p = {'mean3': mean(fs), 'R5_loso': combine(fs, bs), 'H10': mean(f10), 'H10_R5': combine(f10, bs), 'U_raw': mean(fu)}
            if any(v is None for v in p.values()):
                continue
            rows.append((rg, st, r[1][:10], lead, ccn, y, p))
print('rows', len(rows), flush=True)


# ---------- 3. 集計とブートストラップ ----------
def summarize(sel, pairs):
    """sel：行の一覧。RMSE と、pairs の差（a − b）の日単位ブロックのブートストラップ 95% 区間"""
    if not sel:
        return None
    days = sorted({r[2] for r in sel}); di = {d: i for i, d in enumerate(days)}
    sse = {v: np.zeros(len(days)) for v in VARS}; cnt = np.zeros(len(days))
    for r in sel:
        i = di[r[2]]; cnt[i] += 1
        for v in VARS:
            sse[v][i] += (r[6][v] - r[5]) ** 2
    out = {'n': int(cnt.sum()), 'days': len(days), 'rmse': {v: round(float(math.sqrt(sse[v].sum() / cnt.sum())), 3) for v in VARS}, 'diff': {}}
    rng = np.random.default_rng(7)
    W = rng.multinomial(len(days), [1 / len(days)] * len(days), size=NBOOT).astype(float)
    n_b = W @ cnt
    rm = {v: np.sqrt((W @ sse[v]) / n_b) for v in VARS}
    for a, b in pairs:
        dd = rm[a] - rm[b]
        out['diff'][f'{a}-{b}'] = [round(float(out['rmse'][a] - out['rmse'][b]), 4), round(float(np.percentile(dd, 2.5)), 4), round(float(np.percentile(dd, 97.5)), 4)]
    return out


PAIRS = [('H10', 'mean3'), ('H10', 'R5_loso'), ('H10_R5', 'R5_loso'), ('R5_loso', 'mean3'), ('U_raw', 'mean3'), ('U_raw', 'H10')]
res = {'regions': regions, 'stations': {rg: sorted(D[rg]['acc']) for rg in regions}, 'split': D[regions[0]]['split'], 'end': D[regions[0]]['end'],
       'delta': corr, 'ccn': {}, 'all': {}, 'per_airport_ccn_lead1': {}}
for rg in regions + ['all']:
    for L in (1, 2, 3):
        base = [r for r in rows if (rg == 'all' or r[0] == rg) and r[3] == L]
        res['ccn'][f'{rg}|{L}'] = summarize([r for r in base if r[4]], PAIRS)
        res['all'][f'{rg}|{L}'] = summarize(base, PAIRS)
        print(rg, L, 'ccn', json.dumps(res['ccn'][f'{rg}|{L}']), flush=True)
        print(rg, L, 'all', json.dumps(res['all'][f'{rg}|{L}']), flush=True)
for st in sorted(st_region):
    sel = [r for r in rows if r[1] == st and r[3] == 1 and r[4]]
    if sel:
        e = {v: round(math.sqrt(sum((r[6][v] - r[5]) ** 2 for r in sel) / len(sel)), 3) for v in VARS}
        bias = round(sum(r[6]['mean3'] - r[5] for r in sel) / len(sel), 3)
        res['per_airport_ccn_lead1'][st] = {'n': len(sel), 'bias_mean3': bias, 'delta': [delta(st, i) for i in range(len(MODELS))], **e}

# 判定
verdict = {}
better = worse = 0
allok = True
for rg in regions:
    c = res['ccn'][f'{rg}|1']; a = res['all'][f'{rg}|1']
    if c is None or a is None:
        continue
    lo, hi = c['diff']['H10-mean3'][1:]
    better += hi < 0; worse += lo > 0
    allok &= a['diff']['H10-mean3'][1] <= 0
    verdict[rg] = {'ccn_H10-mean3': c['diff']['H10-mean3'], 'all_H10-mean3': a['diff']['H10-mean3']}
verdict['a_better_regions'] = int(better); verdict['b_worse_regions'] = int(worse); verdict['c_alltime_not_worse'] = bool(allok)
verdict['supported'] = bool(better * 2 >= len(regions) and worse == 0 and allok)
res['verdict'] = verdict
print('verdict', json.dumps(verdict), flush=True)
json.dump(res, open(os.path.join(OUT, 'ht10.json'), 'w'), indent=1)
