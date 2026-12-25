"""SkyLab 実験（H-A7、2026-12-25 事前登録）：2〜4日先の日ごとの最大 Kp の予報に「27日前の Kp」を足すと当たるか。

データ：GFZ Kp（Kp_ap_since_1932.txt、CC BY 4.0、Matzka ほか 2021 doi:10.1029/2020SW002641）
予報：D 日の終わりに、D 日までの Kp だけで D+k 日（k=2,3,4）の Kp_max を当てる
M0 平年値／Mp 持続／Mr 27日前そのまま／M1 線形（P＋C）／M2 線形（P＋C＋R）。確率（Kp≥4・≥5）はロジスティック回帰 L1／L2 と平年値
学習 1995-01-01〜2016-12-31、検証 2017-01-01〜。区間は 27日ブロックのブートストラップ1000回
判定：M2−M1 の区間の上限が k=2,3,4 のすべてで RMSE と Brier(Kp≥5) の両方とも 0 未満 → 支持
"""
import json, os, urllib.request
from datetime import date, timedelta
import numpy as np
from sklearn.linear_model import LinearRegression, LogisticRegression

OUT = os.environ.get('OUT', 'out'); os.makedirs(OUT, exist_ok=True)
URL = 'https://kp.gfz-potsdam.de/app/files/Kp_ap_since_1932.txt'
txt = open(os.environ['KP_FILE']).read() if os.environ.get('KP_FILE') else urllib.request.urlopen(urllib.request.Request(URL, headers={'User-Agent': 'SkyLab research (non-commercial)'}), timeout=120).read().decode()
day = {}
for line in txt.splitlines():
    if not line.strip() or line.startswith('#'):
        continue
    f = line.split()
    kp = float(f[7])
    if kp < 0:
        continue
    d = date(int(f[0]), int(f[1]), int(f[2]))
    day.setdefault(d, []).append(kp)
days = sorted(d for d, v in day.items() if len(v) == 8)
last = days[-1]
print('Kp days', days[0], last, len(days), flush=True)
kmax = {d: max(day[d]) for d in days}; kmean = {d: sum(day[d]) / 8 for d in days}

TRAIN = (date(1995, 1, 1), date(2016, 12, 31)); TEST0 = date(2017, 1, 1)
PERIODS = {'all_2017-': (TEST0, last), '2017-2019': (TEST0, date(2019, 12, 31)), '2020-': (date(2020, 1, 1), last)}


def feats(D, k):
    T = D + timedelta(days=k)
    need = [D - timedelta(days=i) for i in range(81)] + [T - timedelta(days=j) for j in (26, 27, 28, 54)]
    if T not in kmax or any(x not in kmax for x in need):
        return None
    P = [kmax[D], kmean[D]]
    C = [np.mean([kmax[D - timedelta(days=i)] for i in range(27)]), np.mean([kmax[D - timedelta(days=i)] for i in range(81)])]
    R = [kmax[T - timedelta(days=j)] for j in (27, 26, 28, 54)]
    return P, C, R, kmax[T], T


def block_ci(e1, e0, Ts, reps=1000):
    b = np.array([t.toordinal() // 27 for t in Ts]); u, inv = np.unique(b, return_inverse=True)
    s1 = np.bincount(inv, e1); s0 = np.bincount(inv, e0); n = np.bincount(inv)
    idx = np.random.default_rng(0).integers(0, len(u), size=(reps, len(u)))
    diff = s1[idx].sum(1) / n[idx].sum(1) - s0[idx].sum(1) / n[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


res = {'source': URL, 'license': 'CC BY 4.0 (GFZ)', 'last_day': last.isoformat(), 'train': [t.isoformat() for t in TRAIN], 'leads': {}}
for k in (2, 3, 4):
    rows = {}
    for D in days:
        r = feats(D, k)
        if r:
            rows[D] = r
    tr = [D for D in rows if TRAIN[0] <= D <= TRAIN[1] and rows[D][4] <= TRAIN[1]]
    te = [D for D in rows if rows[D][4] >= TEST0 and D >= TEST0]
    X1 = lambda Ds: np.array([rows[D][0] + rows[D][1] for D in Ds])
    X2 = lambda Ds: np.array([rows[D][0] + rows[D][1] + rows[D][2] for D in Ds])
    y = lambda Ds: np.array([rows[D][3] for D in Ds])
    ytr = y(tr)
    m1 = LinearRegression().fit(X1(tr), ytr); m2 = LinearRegression().fit(X2(tr), ytr)
    out = {'n_train': len(tr), 'coef_M2': dict(zip(['Pmax', 'Pmean', 'C27', 'C81', 'R27', 'R26', 'R28', 'R54'], [round(float(c), 4) for c in m2.coef_])), 'periods': {}}
    probs = {}
    for th in (4, 5):
        yb = (ytr >= th).astype(int)
        l1 = LogisticRegression(max_iter=2000).fit(X1(tr), yb); l2 = LogisticRegression(max_iter=2000).fit(X2(tr), yb)
        probs[th] = (l1, l2, yb.mean())
    for pn, (a, b) in PERIODS.items():
        Ds = [D for D in te if a <= rows[D][4] <= b]
        if len(Ds) < 100:
            continue
        Y = y(Ds); Ts = [rows[D][4] for D in Ds]
        F = {'M0': np.full(len(Y), ytr.mean()), 'Mp': np.array([rows[D][0][0] for D in Ds]), 'Mr': np.array([rows[D][2][0] for D in Ds]),
             'M1': m1.predict(X1(Ds)), 'M2': m2.predict(X2(Ds))}
        se = {m: (v - Y) ** 2 for m, v in F.items()}
        o = {'n': len(Ds), 'obs_mean': round(float(Y.mean()), 3),
             'rmse': {m: round(float(np.sqrt(v.mean())), 4) for m, v in se.items()},
             'mae': {m: round(float(np.abs(F[m] - Y).mean()), 4) for m in F},
             'ci_mse_M2_minus_M1': block_ci(se['M2'], se['M1'], Ts), 'ci_mse_M1_minus_Mp': block_ci(se['M1'], se['Mp'], Ts)}
        for th, (l1, l2, base) in probs.items():
            yb = (Y >= th).astype(float)
            p = {'clim': np.full(len(Y), base), 'L1': l1.predict_proba(X1(Ds))[:, 1], 'L2': l2.predict_proba(X2(Ds))[:, 1]}
            bs = {m: (v - yb) ** 2 for m, v in p.items()}
            o[f'kp{th}'] = {'rate': round(float(yb.mean()), 4), 'brier': {m: round(float(v.mean()), 5) for m, v in bs.items()},
                            'bss_vs_clim': {m: round(float(1 - v.mean() / bs['clim'].mean()), 4) for m, v in bs.items()},
                            'ci_brier_L2_minus_L1': block_ci(bs['L2'], bs['L1'], Ts)}
        out['periods'][pn] = o
        print(k, pn, o['n'], o['rmse'], o['ci_mse_M2_minus_M1'], 'kp5', o['kp5']['brier'], o['kp5']['ci_brier_L2_minus_L1'], flush=True)
    res['leads'][str(k)] = out
A = [res['leads'][str(k)]['periods']['all_2017-'] for k in (2, 3, 4)]
res['rule_support'] = all(a['ci_mse_M2_minus_M1'][1] < 0 and a['kp5']['ci_brier_L2_minus_L1'][1] < 0 for a in A)
print('RULE', res['rule_support'])
# SWPC の過去の予報が保存されているか（比較相手の候補、今回の判定には使わない）
probe = {}
for u in ['https://ftp.swpc.noaa.gov/pub/warehouse/', 'https://ftp.swpc.noaa.gov/pub/warehouse/2024/']:
    try:
        probe[u] = urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'SkyLab research'}), timeout=60).read().decode('utf-8', 'replace')[:4000]
    except Exception as e:
        probe[u] = 'ERR ' + str(e)[:200]
res['swpc_archive_probe'] = probe
json.dump(res, open(os.path.join(OUT, 'kp27.json'), 'w'), indent=1, ensure_ascii=False)
