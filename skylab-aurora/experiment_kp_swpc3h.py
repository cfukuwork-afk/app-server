"""SkyLab 実験（H-A10、2026-12-27 事前登録、BENCHMARK_RESULTS.md）：SWPC の 3日予報の「3時間ごとの Kp」を、
何日目か（1・2・3日目）ごとの直線で直すと、そのまま使うより当たるか。あわせて H-A9 で読めなかった 2022-03〜08 の予報文の原因を調べる。

データ：SWPC 3-Day Forecast の過去分（NOAA NCEI、米国政府の著作物）の 00:30 UTC 発行分の「NOAA Kp index breakdown」（3日×8区間）、
GFZ の Kp（3時間値、CC BY 4.0、Matzka ほか 2021）
予報の形：I 日 00:30 発行の表の c 日目（c=1,2,3）・区間 s（00-03UT〜21-24UT）の値で、その区間の実況 Kp を当てる
比べるもの：S0 SWPC の値そのまま／S1 c ごとの直線（主）／S1s c ごと＋区間ごとの切片／Pers 発行直前の区間（前日 21-24UT）の実況／clim 学習期間の平均
確率（Kp≥5、参考に ≥4・≥6）：S0_01（予報 ≥ 閾値なら 1）／LS1（c ごとのロジスティック）／clim（学習期間の出現率）
期間：学習 2022-03-01〜2024-12-31（区間の日付）、検証 2025-01-01〜。区間は 27日ブロックのブートストラップ1000回
判定（事前）：c=1・2・3 のすべてで S1−S0 の MSE の区間の上限 < 0 → 支持。副：c=1・2 で LS1−clim と LS1−S0_01 の Brier(Kp≥5) の上限 < 0
注意：検証期間 2025-01〜 は H-A9（日最大）で一度使った。3時間値は対象が別だが、2027 年の新しい期間で確かめ直す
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
    """「Kp index breakdown」の表から ([日付3つ], 8×3 の値) を返す。読めなければ (None, 理由)。
    H-A9 版より緩くした：大文字小文字、見出しの位置（10行以内）、数値の書式（2・2.33・2.67 など、(G1) の注記つき）"""
    lines = txt.splitlines()
    i = next((j for j, l in enumerate(lines) if 'kp index breakdown' in l.lower()), None)
    if i is None:
        return None, 'no_breakdown'
    hdr = next((l for l in lines[i + 1:i + 10] if len(re.findall(r'[A-Z][a-z]{2}\s+\d{1,2}', l)) >= 3), None)
    if not hdr:
        return None, 'no_header'
    ds = []
    for m, d in re.findall(r'([A-Z][a-z]{2})\s+(\d{1,2})', hdr)[:3]:
        if m not in MON:
            return None, 'bad_month'
        y = issue_day.year + (1 if MON[m] < issue_day.month - 6 else 0) - (1 if MON[m] > issue_day.month + 6 else 0)
        ds.append(date(y, MON[m], int(d)))
    vals = []
    for l in lines[i + 1:i + 20]:
        mm = re.match(r'\s*(\d\d)-(\d\d)\s*UT', l)
        if mm:
            rest = re.sub(r'\(G\d\)', ' ', l[mm.end():])
            nums = [float(x) for x in re.findall(r'(?<![\d.])(\d(?:\.\d+)?)(?![\d.])', rest)]
            if len(nums) != 3:
                return None, 'ncol_%d' % len(nums)
            vals.append(nums)
    if len(vals) != 8:
        return None, 'nrow_%d' % len(vals)
    return ([d.isoformat() for d in ds], vals), 'ok'


# 1) SWPC の 00:30 発行分
cache = os.path.join(OUT, 'swpc_3day_3h.json')
fc = json.load(open(cache)) if os.path.exists(cache) else {}
probe, fails, samples = {}, {}, {}
if not fc:
    years = re.findall(r'href="(\d{4})/"', get(BASE))
    for y in years:
        for mo in re.findall(r'href="(\d\d)/"', get(f'{BASE}{y}/')):
            try:
                lst = get(f'{BASE}{y}/{mo}/')
            except Exception as e:
                probe[f'{y}/{mo}'] = 'ERR ' + str(e)[:100]; continue
            names = sorted(set(re.findall(r'href="([^"]*three_day_forecast[^"]*\.txt)"', lst, re.I)))
            if not names:  # ファイル名の書式が違う月：一覧の先頭を記録
                samples[f'{y}/{mo}_listing'] = lst[:3000]
            probe[f'{y}/{mo}'] = len(names)
            ok = 0
            for nm in names:
                dg = re.match(r'(\d{8})(\d{4})', nm)
                if not dg or dg.group(2) != '0030':
                    continue
                s = dg.group(1); iss = date(int(s[:4]), int(s[4:6]), int(s[6:8]))
                try:
                    t = get(f'{BASE}{y}/{mo}/{nm}')
                    p, why = parse(t, iss)
                except Exception as e:
                    p, why, t = None, 'fetch_err', ''
                if p:
                    fc[iss.isoformat()] = p; ok += 1
                else:
                    fails.setdefault(f'{y}/{mo}', {}).setdefault(why, 0); fails[f'{y}/{mo}'][why] += 1
                    if f'{y}/{mo}' not in samples:
                        samples[f'{y}/{mo}'] = nm + '\n' + t[:4000]
                time.sleep(0.15)
            print('swpc', y, mo, len(names), 'ok', ok, 'total', len(fc), fails.get(f'{y}/{mo}'), flush=True)
    json.dump(fc, open(cache, 'w'))
json.dump({'probe': probe, 'fails': fails}, open(os.path.join(OUT, 'parse_report.json'), 'w'), indent=1)
json.dump(samples, open(os.path.join(OUT, 'unparsed_samples.json'), 'w'), indent=1)
print('SWPC issues parsed', len(fc), flush=True)

# 2) GFZ の Kp（3時間値）
txt = open(os.environ['KP_FILE']).read() if os.environ.get('KP_FILE') else get('https://kp.gfz-potsdam.de/app/files/Kp_ap_since_1932.txt')
kp = {}
for line in txt.splitlines():
    if not line.strip() or line.startswith('#'):
        continue
    f = line.split(); v = float(f[7])
    if v < 0:
        continue
    kp[(date(int(f[0]), int(f[1]), int(f[2])), int(float(f[3])) // 3)] = v


def block_ci(e1, e0, Ts, reps=1000):
    b = np.array([t.toordinal() // 27 for t in Ts]); u, inv = np.unique(b, return_inverse=True)
    s1 = np.bincount(inv, e1); s0 = np.bincount(inv, e0); n = np.bincount(inv)
    idx = np.random.default_rng(0).integers(0, len(u), size=(reps, len(u)))
    diff = s1[idx].sum(1) / n[idx].sum(1) - s0[idx].sum(1) / n[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


TR = (date(2022, 3, 1), date(2024, 12, 31)); TE0 = date(2025, 1, 1)
by_month = {}
for iss in fc:
    by_month[iss[:7]] = by_month.get(iss[:7], 0) + 1
res = {'hyp': 'H-A10', 'source_swpc': BASE, 'source_kp': 'GFZ Kp CC BY 4.0', 'n_issues': len(fc), 'issues_by_month': by_month,
       'parse_fails': fails, 'train': [str(TR[0]), str(TR[1])], 'test_from': str(TE0), 'c': {}}
for c in (1, 2, 3):
    rows = []
    for iss, (ds, vals) in fc.items():
        I = date.fromisoformat(iss); T = date.fromisoformat(ds[c - 1])
        pers = kp.get((I - timedelta(days=1), 7))
        for s in range(8):
            y = kp.get((T, s))
            if y is None or pers is None:
                continue
            rows.append((T, s, vals[s][c - 1], pers, y))
    tr = [x for x in rows if TR[0] <= x[0] <= TR[1]]; te = sorted([x for x in rows if x[0] >= TE0])
    if len(tr) < 1000 or len(te) < 500:
        res['c'][str(c)] = {'n_train': len(tr), 'n_test': len(te), 'skip': True}; continue
    A = lambda R, j: np.array([x[j] for x in R], float)
    oh = lambda R: np.eye(8)[[x[1] for x in R]]
    X1 = lambda R: A(R, 2)[:, None]; X1s = lambda R: np.hstack([X1(R), oh(R)[:, 1:]])
    ytr, y = A(tr, 4), A(te, 4); Ts = [x[0] for x in te]
    s1 = LinearRegression().fit(X1(tr), ytr); s1s = LinearRegression().fit(X1s(tr), ytr)
    F = {'S0': A(te, 2), 'S1': s1.predict(X1(te)), 'S1s': s1s.predict(X1s(te)), 'Pers': A(te, 3), 'clim': np.full(len(y), ytr.mean())}
    se = {m: (v - y) ** 2 for m, v in F.items()}
    o = {'n_train': len(tr), 'n_test': len(te), 'test_last': str(te[-1][0]), 'obs_mean': round(float(y.mean()), 3), 'swpc_mean': round(float(F['S0'].mean()), 3),
         'rmse': {m: round(float(np.sqrt(v.mean())), 4) for m, v in se.items()}, 'mae': {m: round(float(np.abs(F[m] - y).mean()), 4) for m in F},
         'ci_mse_S1_minus_S0': block_ci(se['S1'], se['S0'], Ts), 'ci_mse_S1s_minus_S1': block_ci(se['S1s'], se['S1'], Ts),
         'ci_mse_S1_minus_Pers': block_ci(se['S1'], se['Pers'], Ts), 'ci_mse_S1_minus_clim': block_ci(se['S1'], se['clim'], Ts),
         'coef_S1': [round(float(s1.intercept_), 3), round(float(s1.coef_[0]), 3)]}
    # 予報の値ごとの実況の平均（信頼度の表）
    o['by_fc'] = {}
    for v in sorted(set(np.round(F['S0'], 2))):
        m = np.round(F['S0'], 2) == v
        if m.sum() >= 20:
            o['by_fc'][str(v)] = [int(m.sum()), round(float(y[m].mean()), 3), round(float(F['S1'][m].mean()), 3)]
    for th in (4, 5, 6):
        yb_tr = (ytr >= th).astype(int); yb = (y >= th).astype(float)
        l1 = LogisticRegression(max_iter=2000).fit(X1(tr), yb_tr)
        P = {'clim': np.full(len(y), yb_tr.mean()), 'S0_01': (F['S0'] >= th - 0.17).astype(float), 'LS1': l1.predict_proba(X1(te))[:, 1]}
        bs = {m: (v - yb) ** 2 for m, v in P.items()}
        hit = (P['S0_01'] == 1) & (yb == 1); fa = (P['S0_01'] == 1) & (yb == 0); miss = (P['S0_01'] == 0) & (yb == 1)
        o[f'kp{th}'] = {'rate_test': round(float(yb.mean()), 4), 'rate_train': round(float(yb_tr.mean()), 4),
                        'brier': {m: round(float(v.mean()), 5) for m, v in bs.items()},
                        'bss_vs_clim': {m: round(float(1 - v.mean() / bs['clim'].mean()), 4) for m, v in bs.items()},
                        'ci_brier_LS1_minus_clim': block_ci(bs['LS1'], bs['clim'], Ts), 'ci_brier_LS1_minus_S0_01': block_ci(bs['LS1'], bs['S0_01'], Ts),
                        'S0_01_hit_fa_miss': [int(hit.sum()), int(fa.sum()), int(miss.sum())],
                        'S0_01_CSI': round(float(hit.sum() / max(1, hit.sum() + fa.sum() + miss.sum())), 4),
                        'coef_LS1': [round(float(l1.intercept_[0]), 3), round(float(l1.coef_[0][0]), 3)]}
    res['c'][str(c)] = o
    print(c, o['n_train'], o['n_test'], o['rmse'], o['ci_mse_S1_minus_S0'], 'kp5', o['kp5']['brier'], flush=True)
cs = [res['c'].get(str(c), {}) for c in (1, 2, 3)]
res['rule_main'] = all('ci_mse_S1_minus_S0' in a and a['ci_mse_S1_minus_S0'][1] < 0 for a in cs)
res['rule_sub'] = all('kp5' in a and a['kp5']['ci_brier_LS1_minus_clim'][1] < 0 and a['kp5']['ci_brier_LS1_minus_S0_01'][1] < 0 for a in cs[:2])
print('RULE main', res['rule_main'], 'sub', res['rule_sub'], flush=True)
json.dump(res, open(os.path.join(OUT, 'kp_swpc3h.json'), 'w'), indent=1, ensure_ascii=False)
