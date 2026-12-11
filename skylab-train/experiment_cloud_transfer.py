"""SkyLab 実験（H-C3）：検証地域の外で、晴れ間の確率の表はどれを使うべきか。新しい地域（欧州大陸・米国本土）で確かめる。
雲の行は experiment_cloud_pool.py の MODE=dump で書き出したもの（地点・時刻・リード・晴れ間の有無・ECMWF/ICON/GFS の雲量）。

既知の地域（REF：uk, nordic_arctic, arctic_na, japan）の学習期間で作った表を、新しい地域（NEW）の検証期間に当てる。
  cur        ：いまのアプリ（英国・4 モデル平均の表）。検証地域の外では今これが使われる
  B_pool4    ：既知の 4 地域をまとめて作った表（各モデル較正→平均→等張回帰で再較正）
  B_nonuk    ：英国を除く既知の 3 地域で作った表
  B_nearest  ：空港の重心が一番近い既知の地域の表（事前に決めた規則。検証データで選ばない）
  B_region   ：新しい地域の学習期間（同じ空港）で作った表。採用したときの空港での成績
  B_loso     ：新しい地域の「その空港を除いた」空港の学習期間で作った表。採用したときの、空港以外の地点での成績の代わり
  climatology：その空港×月の晴れ間の割合（学習期間）
日単位ブロックのブートストラップ（1000 回）で Brier の差（変種 − cur）の 95% 区間。CORP 分解（Dimitriadis, Gneiting & Jordan 2021）。
METAR の雲の報告の癖の確認：3 モデル平均の雲量 90% 以上のときの「晴れ間あり」の割合を地域ごとに出す。
採用候補として、新しい地域の B_region の表を calibration.json の regional と同じ形で書き出す。
"""
import glob, gzip, json, math, os
from datetime import datetime
import numpy as np
from sklearn.isotonic import IsotonicRegression

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT', 'out')
REF = os.environ.get('REF', 'uk,nordic_arctic,arctic_na,japan').split(',')
NEW = os.environ.get('NEW', 'europe,us').split(',')
APP_MODELS = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['rows']), sorted(d['coords']))
REF = [g for g in REF if g in D]; NEW = [g for g in NEW if g in D]
split = datetime.fromisoformat(next(iter(D.values()))['split'])
cur = json.load(open(os.path.join(HERE, '..', 'apps', 'skylab', 'calibration.json')))


def arr(region, L):
    rs = [r for r in D[region]['rows'] if r[2] == L and sum(x is not None for x in r[4:]) >= 2]
    t = np.array([datetime.fromisoformat(r[1]) >= split for r in rs])
    day = np.array([datetime.fromisoformat(r[1]).date().toordinal() for r in rs])
    X = np.array([[np.nan if x is None else x for x in r[4:]] for r in rs], float)
    y = np.array([r[3] for r in rs], float)
    st = np.array([r[0] for r in rs])
    return dict(test=t, day=day, X=X, y=y, st=st)


def bin_table(xs, ys):
    s = np.zeros(10); n = np.zeros(10)
    b = np.minimum(9, (np.asarray(xs) // 10).astype(int))
    np.add.at(s, b, ys); np.add.at(n, b, 1)
    ps = (s + 1) / (n + 2)
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = n[i] + 1, n[i + 1] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    return ps, n


def apply_tab(ps, xs):
    return ps[np.minimum(9, (np.asarray(xs) // 10).astype(int))]


class B:
    def __init__(self, X, y):
        self.tabs = []
        for j in range(X.shape[1]):
            m = ~np.isnan(X[:, j])
            self.tabs.append(bin_table(X[m, j], y[m])[0])
        self.iso = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(self._mean(X), y)
        self.a3 = bin_table(np.nanmean(X, 1), y)[0]

    def _mean(self, X):
        P = np.full(X.shape, np.nan)
        for j, tab in enumerate(self.tabs):
            m = ~np.isnan(X[:, j])
            P[m, j] = apply_tab(tab, X[m, j])
        return np.nanmean(P, 1)

    def predict(self, X):
        return self.iso.predict(self._mean(X))

    def export(self, n):
        return {'models': {m: [round(float(p), 4) for p in t] for m, t in zip(APP_MODELS, self.tabs)},
                'recal': {'x': [round(float(v), 4) for v in self.iso.X_thresholds_], 'y': [round(float(v), 4) for v in self.iso.y_thresholds_]},
                'fallback': [{'lo': 10 * i, 'hi': 10 * (i + 1), 'p': round(float(p), 4)} for i, p in enumerate(self.a3)], 'n_train': int(n)}


def cur_predict(X, L):
    ps = np.array([r['p'] for r in cur['by_lead'][str(L)]['table']])
    return apply_tab(ps, np.clip(np.nanmean(X, 1), 0, 100))


DEP = (cur.get('regional') or {}).get('regions', {})


def deployed_predict(g, X, L):
    """いまアプリに入っている地域の表（calibration.json の regional）をそのまま当てる。なければ None"""
    t = DEP.get(g, {}).get('by_lead', {}).get(str(L))
    if not t:
        return None
    P = np.full(X.shape, np.nan)
    for j, m in enumerate(APP_MODELS):
        ok = ~np.isnan(X[:, j])
        P[ok, j] = apply_tab(np.array(t['models'][m]), np.clip(X[ok, j], 0, 100))
    return np.interp(np.nanmean(P, 1), t['recal']['x'], t['recal']['y'])


def corp(p, y):
    pc = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(p, y).predict(p)
    bs = np.mean((p - y) ** 2); bsc = np.mean((pc - y) ** 2); unc = np.mean((y.mean() - y) ** 2)
    return {'brier': round(float(bs), 4), 'MCB': round(float(bs - bsc), 4), 'DSC': round(float(unc - bsc), 4), 'UNC': round(float(unc), 4)}


def boot_ci(se1, se0, day, reps=1000):
    days, inv = np.unique(day, return_inverse=True)
    d1 = np.bincount(inv, se1); d0 = np.bincount(inv, se0); dn = np.bincount(inv)
    idx = np.random.default_rng(0).integers(0, len(days), size=(reps, len(days)))
    diff = d1[idx].sum(1) / dn[idx].sum(1) - d0[idx].sum(1) / dn[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


def centroid(g):
    xs = [np.radians(v[:2]) for v in D[g]['coords'].values()]
    v = np.mean([[math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)] for lo, la in xs], 0)
    return v / np.linalg.norm(v)


nearest = {g: max(REF, key=lambda h: float(centroid(g) @ centroid(h))) for g in NEW}
print('nearest', nearest)
RAD = (cur.get('regional') or {}).get('radius_km', 300)
APPNOW = {}


def near_deployed(c, exclude=None):
    """空港の座標 c（経度, 緯度）から radius_km 以内にある既存の地域（いちばん近い空港の地域）。なければ None"""
    best, bd = None, 1e9
    lo, la = math.radians(c[0]), math.radians(c[1])
    for g2, R in DEP.items():
        if g2 == exclude:
            continue
        for lo2, la2 in R['stations'].values():
            lo2, la2 = math.radians(lo2), math.radians(la2)
            km = 6371 * math.acos(max(-1, min(1, math.sin(la) * math.sin(la2) + math.cos(la) * math.cos(la2) * math.cos(lo - lo2))))
            if km < bd:
                best, bd = g2, km
    return best if bd <= RAD else None
result = {'ref': REF, 'new': NEW, 'nearest': nearest, 'split': split.isoformat(), 'by_lead': {}, 'metar_quirk': {}}
export = {'method': 'B_region：各モデル（ECMWF・ICON・GFS）を 10% 刻みの表で較正 → 平均 → 等張回帰で再較正（experiment_cloud_transfer.py）', 'regions': {}}
leads = sorted({r[2] for d in D.values() for r in d['rows']})
for L in leads:
    A = {g: arr(g, L) for g in REF + NEW}
    tr = {g: (A[g]['X'][~A[g]['test']], A[g]['y'][~A[g]['test']]) for g in REF + NEW}

    def build(gs):
        return B(np.vstack([tr[g][0] for g in gs]), np.concatenate([tr[g][1] for g in gs]))
    Mref = {'B_pool4': build(REF), 'B_nonuk': build([g for g in REF if g != 'uk'])}
    for g in REF + NEW:  # METAR の癖：雲量 90% 以上の予報での晴れ間ありの割合（学習＋検証の全期間）
        m = np.nanmean(A[g]['X'], 1) >= 90
        result['metar_quirk'].setdefault(g, {})[str(L)] = {'n': int(m.sum()), 'p_clearish_given_cloud90': round(float(A[g]['y'][m].mean()), 3) if m.any() else None,
                                                           'p_clearish_all': round(float(A[g]['y'].mean()), 3)}
    res = {}
    for g in NEW:
        a = A[g]; te = a['test']
        if te.sum() < 1000:
            continue
        Xte, yte, day, stte = a['X'][te], a['y'][te], a['day'][te], a['st'][te]
        reg = B(*tr[g])
        export['regions'].setdefault(g, {'stations': D[g]['coords'], 'by_lead': {}})['by_lead'][str(L)] = reg.export(len(tr[g][1]))
        P = {'cur': cur_predict(Xte, L), 'B_pool4': Mref['B_pool4'].predict(Xte), 'B_nonuk': Mref['B_nonuk'].predict(Xte),
             'B_nearest': build([nearest[g]]).predict(Xte), 'B_region': reg.predict(Xte)}
        loso = np.full(len(yte), np.nan); trst = a['st'][~te]
        for s in np.unique(stte):
            k = trst != s
            if k.sum() > 1000:
                loso[stte == s] = B(tr[g][0][k], tr[g][1][k]).predict(Xte[stte == s])
        P['B_loso'] = loso
        dp = deployed_predict(g, Xte, L)
        if dp is not None:
            P['deployed'] = dp
        # 2026-12-11：app_now ＝ 今アプリがその空港で使う表（既存の地域の空港から radius_km 以内ならその地域の表、外なら cur）
        an = P['cur'].copy()
        for s in np.unique(stte):
            dg = near_deployed(D[g]['coords'][s], exclude=g)
            if dg:
                mm = stte == s; v = deployed_predict(dg, Xte[mm], L)
                if v is not None:
                    an[mm] = v
                    APPNOW[s] = dg
        P['app_now'] = an
        trm = np.array([datetime.fromordinal(int(x)).month for x in a['day'][~te]]); tem = np.array([datetime.fromordinal(int(x)).month for x in day])
        g0 = tr[g][1].mean(); clim = {}
        for s, mo, yy in zip(trst, trm, tr[g][1]):
            c = clim.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
        P['climatology'] = np.array([(clim.get((s, mo), [0, 0])[0] + 20 * g0) / (clim.get((s, mo), [0, 0])[1] + 20) for s, mo in zip(stte, tem)])
        se0 = (P['cur'] - yte) ** 2
        r = {'n_test': int(te.sum()), 'n_days': int(len(np.unique(day))), 'n_train': int(len(tr[g][1])), 'methods': {}, 'stations': {}}
        for k, p in P.items():
            ok = ~np.isnan(p)
            d = corp(p[ok], yte[ok])
            if k != 'cur':
                se = (p[ok] - yte[ok]) ** 2
                d['diff_vs_cur'] = round(float(se.mean() - se0[ok].mean()), 4); d['ci95_vs_cur'] = boot_ci(se, se0[ok], day[ok])
                d['n'] = int(ok.sum())
            r['methods'][k] = d
        sep = (P['B_pool4'] - yte) ** 2
        for k in ('B_region', 'B_loso'):
            ok = ~np.isnan(P[k]); se = (P[k][ok] - yte[ok]) ** 2
            r['methods'][k]['ci95_vs_app_now'] = boot_ci(se, (P['app_now'][ok] - yte[ok]) ** 2, day[ok])
            r['methods'][k]['ci95_vs_B_pool4'] = boot_ci(se, sep[ok], day[ok])
            if 'deployed' in P:
                r['methods'][k]['ci95_vs_deployed'] = boot_ci(se, (P['deployed'][ok] - yte[ok]) ** 2, day[ok])
        for s in np.unique(stte):
            m = (stte == s) & ~np.isnan(P['B_loso'])
            if m.sum() > 200:
                r['stations'][s] = {'n': int(m.sum()), **{k: round(float(((P[k][m] - yte[m]) ** 2).mean()), 4) for k in ('cur', 'app_now', 'B_pool4', 'B_loso', 'B_region', 'climatology', 'deployed') if k in P},
                                    'ci95_loso_vs_cur': boot_ci((P['B_loso'][m] - yte[m]) ** 2, (P['cur'][m] - yte[m]) ** 2, day[m])}
        res[g] = r
        print('lead', L, g, json.dumps({k: (v['brier'], v.get('ci95_vs_cur')) for k, v in r['methods'].items()}))
    result['by_lead'][str(L)] = res
# 事前の採用条件（2026-12-11、H-C3 と同じ形＋今アプリが使う表との比較）：B_loso が 1・2・3 日先のすべてで cur と app_now の両方より良く、差の95%区間が0をまたがない
result['app_now_region'] = APPNOW
result['rule'] = {}
for g in NEW:
    ch = {}
    for L in ('1', '2', '3'):
        m = result['by_lead'].get(L, {}).get(g, {}).get('methods', {}).get('B_loso')
        ch[L] = bool(m and m['ci95_vs_cur'][1] < 0 and m['ci95_vs_app_now'][1] < 0)
    result['rule'][g] = {'checks': ch, 'passed': len(ch) == 3 and all(ch.values())}
print('rule', json.dumps(result['rule']))
os.makedirs(OUT, exist_ok=True)
json.dump(result, open(os.path.join(OUT, 'cloud_transfer.json'), 'w'), indent=1)
json.dump(export, open(os.path.join(OUT, 'cloud_transfer_tables.json'), 'w'), indent=1)
print(json.dumps(result['metar_quirk']))
print('done')
