"""SkyLab 実験（H-A9、2026-12-26 事前登録、BENCHMARK_RESULTS.md）：SWPC の公式の 3日予報（Kp）に、
27日前の Kp と直近の平均を足して再較正すると、公式予報だけより当たるか。

データ：
- SWPC 3-Day Forecast の過去分（NOAA NCEI の保存場所 swpc-products/daily_reports/3day_forecast、米国政府の著作物）。
  各日 00:30 UTC の発行分の「NOAA Kp index breakdown」（3日×8区間）を読み、日ごとの最大を取る
- GFZ の Kp（実況、CC BY 4.0、Matzka ほか 2021）
予報の形（H-A7 と同じ）：D 日の終わり（24 UTC）に D+k 日の Kp_max を当てる。D+1 日 00:30 の SWPC 発行分の
1日目＝k1、2日目＝k2、3日目＝k3。H-A7 と重なる k=2・3 を主に見る
比べるもの：S0 SWPC の日最大そのまま／S1 SWPC の線形の再較正／S2 S1＋27日前（R27・R26・R28・R54）＋直近27・81日の平均（主）／
M2 H-A7 のモデル（1995〜2016 で学習、SWPC を使わない）。確率（Kp≥4・≥5）：LS1（SWPC だけのロジスティック）／LS2（＋R・C）／平年値（学習期間の出現率）／S0 の 0/1
期間：学習 2022-03-01〜2024-12-31（SWPC 予報の対象日）、検証 2025-01-01〜。区間は 27日ブロックのブートストラップ1000回
判定（事前）：k=2・3 の両方で S2−S1 の MSE の区間の上限 < 0、かつ LS2−LS1 の Brier(Kp≥5) の区間の上限 < 0 → 支持
"""
import json, os, re, time, urllib.request
from datetime import date, timedelta
import numpy as np
from sklearn.linear_model import LinearRegression, LogisticRegression

OUT = os.environ.get('OUT', 'out'); os.makedirs(OUT, exist_ok=True)
BASE = 'https://www.ngdc.noaa.gov/stp/space-weather/swpc-products/daily_reports/3day_forecast/'
UA = {'User-Agent': 'SkyLab research (non-commercial)'}
MON = {m: i + 1 for i, m in enumerate('Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split())}


def get(u, tries=4):
    for i in range(tries):
        try:
            return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=60).read().decode('utf-8', 'replace')
        except Exception as e:
            err = e; time.sleep(3 * (i + 1))
    raise err


def parse(txt, issue_day):
    """「NOAA Kp index breakdown」の表から {日付: 日最大} を返す。読めなければ None"""
    lines = txt.splitlines()
    i = next((j for j, l in enumerate(lines) if 'Kp index breakdown' in l), None)
    if i is None:
        return None
    hdr = next((l for l in lines[i + 1:i + 4] if re.search(r'[A-Z][a-z]{2}\s+\d{1,2}', l)), None)
    if not hdr:
        return None
    ds = []
    for m, d in re.findall(r'([A-Z][a-z]{2})\s+(\d{1,2})', hdr):
        y = issue_day.year + (1 if MON[m] < issue_day.month - 6 else 0) - (1 if MON[m] > issue_day.month + 6 else 0)
        ds.append(date(y, MON[m], int(d)))
    vals = []
    for l in lines[i + 1:i + 14]:
        if re.match(r'\s*\d\d-\d\dUT', l):
            nums = [float(x) for x in re.findall(r'(?<![\d.])(\d\.\d\d)(?![\d.])', l.split('UT', 1)[1])]
            if len(nums) == len(ds):
                vals.append(nums)
    if len(vals) != 8 or len(ds) != 3:
        return None
    return {d.isoformat(): max(v[c] for v in vals) for c, d in enumerate(ds)}


# 1) SWPC の過去の予報（00:30 発行分）
cache = os.path.join(OUT, 'swpc_3day_daymax.json')
fc = json.load(open(cache)) if os.path.exists(cache) else {}
probe = {}
if not fc:
    years = re.findall(r'href="(\d{4})/"', get(BASE))
    for y in years:
        for mo in re.findall(r'href="(\d\d)/"', get(f'{BASE}{y}/')):
            try:
                lst = get(f'{BASE}{y}/{mo}/')
            except Exception as e:
                probe[f'{y}/{mo}'] = 'ERR ' + str(e)[:100]; continue
            names = sorted(set(re.findall(r'href="(\d{12}three_day_forecast\.txt)"', lst)))
            probe[f'{y}/{mo}'] = len(names)
            for nm in names:
                if nm[8:12] != '0030':
                    continue
                iss = date(int(nm[:4]), int(nm[4:6]), int(nm[6:8]))
                try:
                    p = parse(get(f'{BASE}{y}/{mo}/{nm}'), iss)
                except Exception as e:
                    p = None
                if p:
                    fc[iss.isoformat()] = p
                time.sleep(0.15)
            print('swpc', y, mo, len(names), 'parsed total', len(fc), flush=True)
    json.dump(fc, open(cache, 'w'))
print('SWPC issues parsed', len(fc), flush=True)

# 2) GFZ の Kp
txt = open(os.environ['KP_FILE']).read() if os.environ.get('KP_FILE') else get('https://kp.gfz-potsdam.de/app/files/Kp_ap_since_1932.txt')
day = {}
for line in txt.splitlines():
    if not line.strip() or line.startswith('#'):
        continue
    f = line.split(); kp = float(f[7])
    if kp < 0:
        continue
    day.setdefault(date(int(f[0]), int(f[1]), int(f[2])), []).append(kp)
days = sorted(d for d, v in day.items() if len(v) == 8)
kmax = {d: max(day[d]) for d in days}; kmean = {d: sum(day[d]) / 8 for d in days}
last = days[-1]


def feat_hist(D, T):
    need = [D - timedelta(days=i) for i in range(81)] + [T - timedelta(days=j) for j in (26, 27, 28, 54)]
    if T not in kmax or any(x not in kmax for x in need):
        return None
    P = [kmax[D], kmean[D]]
    C = [np.mean([kmax[D - timedelta(days=i)] for i in range(27)]), np.mean([kmax[D - timedelta(days=i)] for i in range(81)])]
    R = [kmax[T - timedelta(days=j)] for j in (27, 26, 28, 54)]
    return P, C, R


def block_ci(e1, e0, Ts, reps=1000):
    b = np.array([t.toordinal() // 27 for t in Ts]); u, inv = np.unique(b, return_inverse=True)
    s1 = np.bincount(inv, e1); s0 = np.bincount(inv, e0); n = np.bincount(inv)
    idx = np.random.default_rng(0).integers(0, len(u), size=(reps, len(u)))
    diff = s1[idx].sum(1) / n[idx].sum(1) - s0[idx].sum(1) / n[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


TR = (date(2022, 3, 1), date(2024, 12, 31)); TE0 = date(2025, 1, 1)
H0 = (date(1995, 1, 1), date(2016, 12, 31))
res = {'source_swpc': BASE, 'license_swpc': 'US Government work (NOAA SWPC via NCEI)', 'source_kp': 'GFZ Kp CC BY 4.0', 'n_issues': len(fc),
       'kp_last_day': last.isoformat(), 'train': [str(TR[0]), str(TR[1])], 'test_from': str(TE0), 'probe_months': probe, 'leads': {}}
for k in (1, 2, 3):
    # H-A7 の M2（SWPC なし）を 1995〜2016 で当てはめる
    hx, hy = [], []
    for D in days:
        T = D + timedelta(days=k)
        if not (H0[0] <= D and T <= H0[1]):
            continue
        r = feat_hist(D, T)
        if r:
            hx.append(r[0] + r[1] + r[2]); hy.append(kmax[T])
    m2h = LinearRegression().fit(np.array(hx), np.array(hy))
    rows = []
    for iss, p in fc.items():
        I = date.fromisoformat(iss); D = I - timedelta(days=1); T = D + timedelta(days=k)
        s = p.get(T.isoformat())
        if s is None:
            continue
        r = feat_hist(D, T)
        if r is None:
            continue
        rows.append((T, s, r[0] + r[1] + r[2], kmax[T]))
    tr = [x for x in rows if TR[0] <= x[0] <= TR[1]]; te = sorted([x for x in rows if x[0] >= TE0])
    if len(tr) < 200 or len(te) < 100:
        res['leads'][str(k)] = {'n_train': len(tr), 'n_test': len(te), 'skip': True}; continue
    X1 = lambda R: np.array([[x[1]] for x in R]); X2 = lambda R: np.array([[x[1]] + x[2] for x in R]); XH = lambda R: np.array([x[2] for x in R])
    Y = lambda R: np.array([x[3] for x in R])
    s1 = LinearRegression().fit(X1(tr), Y(tr)); s2 = LinearRegression().fit(X2(tr), Y(tr))
    y = Y(te); Ts = [x[0] for x in te]
    F = {'S0': X1(te)[:, 0], 'S1': s1.predict(X1(te)), 'S2': s2.predict(X2(te)), 'M2_hist': m2h.predict(XH(te)), 'clim': np.full(len(y), Y(tr).mean())}
    se = {m: (v - y) ** 2 for m, v in F.items()}
    o = {'n_train': len(tr), 'n_test': len(te), 'test_last': str(te[-1][0]), 'obs_mean': round(float(y.mean()), 3), 'swpc_mean': round(float(F['S0'].mean()), 3),
         'rmse': {m: round(float(np.sqrt(v.mean())), 4) for m, v in se.items()}, 'mae': {m: round(float(np.abs(F[m] - y).mean()), 4) for m in F},
         'ci_mse_S2_minus_S1': block_ci(se['S2'], se['S1'], Ts), 'ci_mse_S1_minus_S0': block_ci(se['S1'], se['S0'], Ts),
         'ci_mse_S2_minus_M2hist': block_ci(se['S2'], se['M2_hist'], Ts),
         'coef_S1': [round(float(s1.intercept_), 3)] + [round(float(c), 3) for c in s1.coef_],
         'coef_S2': dict(zip(['icpt', 'SWPC', 'Pmax', 'Pmean', 'C27', 'C81', 'R27', 'R26', 'R28', 'R54'], [round(float(s2.intercept_), 3)] + [round(float(c), 3) for c in s2.coef_]))}
    for th in (4, 5):
        yb_tr = (Y(tr) >= th).astype(int); yb = (y >= th).astype(float)
        l1 = LogisticRegression(max_iter=2000).fit(X1(tr), yb_tr); l2 = LogisticRegression(max_iter=2000).fit(X2(tr), yb_tr)
        P = {'clim': np.full(len(y), yb_tr.mean()), 'S0_01': (F['S0'] >= th - 0.17).astype(float), 'LS1': l1.predict_proba(X1(te))[:, 1], 'LS2': l2.predict_proba(X2(te))[:, 1]}
        bs = {m: (v - yb) ** 2 for m, v in P.items()}
        o[f'kp{th}'] = {'rate_test': round(float(yb.mean()), 4), 'rate_train': round(float(yb_tr.mean()), 4), 'brier': {m: round(float(v.mean()), 5) for m, v in bs.items()},
                        'bss_vs_clim': {m: round(float(1 - v.mean() / bs['clim'].mean()), 4) for m, v in bs.items()},
                        'ci_brier_LS2_minus_LS1': block_ci(bs['LS2'], bs['LS1'], Ts), 'ci_brier_LS1_minus_clim': block_ci(bs['LS1'], bs['clim'], Ts)}
    res['leads'][str(k)] = o
    print(k, o['n_train'], o['n_test'], o['rmse'], o['ci_mse_S2_minus_S1'], 'kp5', o['kp5']['brier'], o['kp5']['ci_brier_LS2_minus_LS1'], flush=True)
ok = [res['leads'].get(str(k), {}) for k in (2, 3)]
res['rule_support'] = all(('ci_mse_S2_minus_S1' in a) and a['ci_mse_S2_minus_S1'][1] < 0 and a['kp5']['ci_brier_LS2_minus_LS1'][1] < 0 for a in ok)
print('RULE', res['rule_support'], flush=True)
json.dump(res, open(os.path.join(OUT, 'kp_swpc.json'), 'w'), indent=1, ensure_ascii=False)
