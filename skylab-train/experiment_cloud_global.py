"""SkyLab 実験（H-C4）：地域の表がない場所（検証地域の空港から 300km より外）で使う晴れ間の表はどれが良いか。
今のアプリは、地域の外では calibration.json の by_lead（英国 12 空港・修正前のラベルで作った 1 枚の表。3 モデル平均の雲量 → 確率）を使う。
英国は METAR の癖（雲量 100% でも 3 割は晴れ間あり）が強く、世界の他の場所では外れやすいと考えられる。

新しい地域（南半球・熱帯：オセアニア、熱帯アジア・インド、南米、アフリカ・中東）を「見たことのない地域」として検証する。
アプリにそのまま入れられる形（by_lead：3 モデル平均の雲量 10% 刻みの表 1 枚）を主に比べる。
  cur          ：今のアプリの by_lead（英国の表）
  G6_a3        ：既知の 6 地域（uk, nordic_arctic, arctic_na, japan, europe, us）をまとめた 1 枚の表
  G5nonuk_a3   ：英国を除いた既知 5 地域の 1 枚の表
  LORO_a3      ：その地域を除いた全地域（既知 6 ＋ 他の新地域）の 1 枚の表 ＝「全球の空港を増やした表」を見たことのない地域に当てた成績
  LORO_B       ：同じ地域の組で、各モデル較正→平均→等張回帰（地域の表と同じ形。エンジンの変更が要る）
  B_region     ：その地域の学習期間で作った表（参考：地域の表を作った場合の上限に近い値）
  climatology  ：空港×月の晴れ間の割合（学習期間）
既知の地域にも LORO_a3 と cur を出す（参考。既知の地域ではアプリは地域の表を使う）。
日単位ブロックのブートストラップ（1000 回）で Brier の差（変種 − cur）の 95% 区間。CORP 分解（Dimitriadis, Gneiting & Jordan 2021）。

事前に決めた採用条件（2026-12-06、結果を見る前）：
  LORO_a3 が、新しい 4 地域すべて・1〜3 日先のすべてで cur より Brier が小さく、差の 95% 区間が 0 をまたがない
  → calibration.json の by_lead を「全 10 地域の学習期間で作った 1 枚の表」（ALL_a3、global_by_lead として書き出す）に置き換える。エンジンのコードは変えない。
"""
import glob, gzip, json, os
from datetime import datetime
import numpy as np
from sklearn.isotonic import IsotonicRegression

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT', 'out')
KNOWN = os.environ.get('KNOWN', 'uk,nordic_arctic,arctic_na,japan,europe,us').split(',')
NEW = os.environ.get('NEW', 'oceania,trop_asia,s_america,africa_me').split(',')
APP_MODELS = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    if d['rows']:
        D[d['region']] = d
    print('loaded', d['region'], len(d['rows']), sorted(d['coords']))
KNOWN = [g for g in KNOWN if g in D]; NEW = [g for g in NEW if g in D]
ALL = KNOWN + NEW
split = datetime.fromisoformat(next(iter(D.values()))['split'])
cur = json.load(open(os.path.join(HERE, '..', 'apps', 'skylab', 'calibration.json')))


def arr(region, L):
    rs = [r for r in D[region]['rows'] if r[2] == L and sum(x is not None for x in r[4:]) >= 2]
    t = np.array([datetime.fromisoformat(r[1]) >= split for r in rs], bool)
    day = np.array([datetime.fromisoformat(r[1]).date().toordinal() for r in rs])
    X = np.array([[np.nan if x is None else x for x in r[4:]] for r in rs], float).reshape(-1, 3)
    y = np.array([r[3] for r in rs], float)
    st = np.array([r[0] for r in rs])
    return dict(test=t, day=day, X=X, y=y, st=st)


def bin_table(xs, ys):
    """今の方式と同じ：10% 刻み、ラプラス補正、雲が多いほど晴れ間が少なくなるよう隣と平均"""
    s = np.zeros(10); n = np.zeros(10)
    b = np.minimum(9, (np.clip(np.asarray(xs), 0, 100) // 10).astype(int))
    np.add.at(s, b, ys); np.add.at(n, b, 1)
    ps = (s + 1) / (n + 2)
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = n[i] + 1, n[i + 1] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    return ps, n


def apply_tab(ps, xs):
    return ps[np.minimum(9, (np.clip(np.asarray(xs), 0, 100) // 10).astype(int))]


def balanced(Xs, ys):
    """地域ごとの件数の差で 1 地域が表を支配しないよう、各地域の重みを同じにする（行を重複させず、重みで）"""
    w = np.concatenate([np.full(len(y), 1.0 / max(1, len(y))) for y in ys])
    return np.vstack(Xs), np.concatenate(ys), w * len(w) / w.sum()


def wbin_table(xs, ys, w):
    s = np.zeros(10); n = np.zeros(10)
    b = np.minimum(9, (np.clip(np.asarray(xs), 0, 100) // 10).astype(int))
    np.add.at(s, b, ys * w); np.add.at(n, b, w)
    ps = (s + 1) / (n + 2)
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = n[i] + 1, n[i + 1] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    return ps, n


class A3:
    """3 モデル平均 → 10% 刻みの 1 枚の表（アプリの by_lead と同じ形）。地域の重みを揃える"""
    def __init__(self, parts):
        X, y, w = balanced([p[0] for p in parts], [p[1] for p in parts])
        self.m = np.nanmean(X, 1)
        self.ps, self.n = wbin_table(self.m, y, w)
        self.nraw = bin_table(self.m, y)[1]

    def predict(self, X):
        return apply_tab(self.ps, np.nanmean(X, 1))

    def export(self):
        return [{'lo': 10 * i, 'hi': 10 * (i + 1), 'n': int(self.nraw[i]), 'p': round(float(p), 4)} for i, p in enumerate(self.ps)]


class BB:
    def __init__(self, parts):
        X, y, w = balanced([p[0] for p in parts], [p[1] for p in parts])
        self.tabs = []
        for j in range(X.shape[1]):
            m = ~np.isnan(X[:, j])
            self.tabs.append(wbin_table(X[m, j], y[m], w[m])[0])
        self.iso = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(self._mean(X), y, sample_weight=w)

    def _mean(self, X):
        P = np.full(X.shape, np.nan)
        for j, tab in enumerate(self.tabs):
            m = ~np.isnan(X[:, j])
            P[m, j] = apply_tab(tab, X[m, j])
        return np.nanmean(P, 1)

    def predict(self, X):
        return self.iso.predict(self._mean(X))


def cur_predict(X, L):
    ps = np.array([r['p'] for r in cur['by_lead'][str(L)]['table']])
    return apply_tab(ps, np.nanmean(X, 1))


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


result = {'known': KNOWN, 'new': NEW, 'split': split.isoformat(), 'stations': {g: D[g]['coords'] for g in ALL}, 'by_lead': {}, 'metar_quirk': {}, 'rule': {}}
export = {'method': 'ALL_a3：全地域（地域ごとの重みを揃える）の学習期間、3 モデル平均の雲量 10% 刻みの表（experiment_cloud_global.py、H-C4）', 'regions': ALL, 'by_lead': {}}
leads = sorted({r[2] for d in D.values() for r in d['rows']})
for L in leads:
    A = {g: arr(g, L) for g in ALL}
    tr = {g: (A[g]['X'][~A[g]['test']], A[g]['y'][~A[g]['test']]) for g in ALL}
    for g in ALL:
        m = np.nanmean(A[g]['X'], 1) >= 90
        result['metar_quirk'].setdefault(g, {})[str(L)] = {'n': int(m.sum()), 'p_clearish_given_cloud90': round(float(A[g]['y'][m].mean()), 3) if m.any() else None,
                                                           'p_clearish_all': round(float(A[g]['y'].mean()), 3) if len(A[g]['y']) else None}
    allA3 = A3([tr[g] for g in ALL])
    export['by_lead'][str(L)] = {'table': allA3.export(), 'n_train': int(sum(len(tr[g][1]) for g in ALL))}
    G6 = A3([tr[g] for g in KNOWN]); G5 = A3([tr[g] for g in KNOWN if g != 'uk'])
    res = {}
    for g in ALL:
        a = A[g]; te = a['test']
        if te.sum() < 1000:
            print('skip', g, L, int(te.sum())); continue
        Xte, yte, day, stte = a['X'][te], a['y'][te], a['day'][te], a['st'][te]
        others = [h for h in ALL if h != g]
        P = {'cur': cur_predict(Xte, L), 'LORO_a3': A3([tr[h] for h in others]).predict(Xte), 'LORO_B': BB([tr[h] for h in others]).predict(Xte),
             'B_region': BB([tr[g]]).predict(Xte)}
        if g in NEW:
            P['G6_a3'] = G6.predict(Xte); P['G5nonuk_a3'] = G5.predict(Xte)
        trst = a['st'][~te]
        trm = np.array([datetime.fromordinal(int(x)).month for x in a['day'][~te]]); tem = np.array([datetime.fromordinal(int(x)).month for x in day])
        g0 = tr[g][1].mean(); clim = {}
        for s, mo, yy in zip(trst, trm, tr[g][1]):
            c = clim.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
        P['climatology'] = np.array([(clim.get((s, mo), [0, 0])[0] + 20 * g0) / (clim.get((s, mo), [0, 0])[1] + 20) for s, mo in zip(stte, tem)])
        se0 = (P['cur'] - yte) ** 2
        r = {'n_test': int(te.sum()), 'n_days': int(len(np.unique(day))), 'n_train': int(len(tr[g][1])), 'methods': {}, 'stations': {}}
        for k, p in P.items():
            d = corp(p, yte)
            if k != 'cur':
                se = (p - yte) ** 2
                d['diff_vs_cur'] = round(float(se.mean() - se0.mean()), 4); d['ci95_vs_cur'] = boot_ci(se, se0, day)
            r['methods'][k] = d
        for s in np.unique(stte):
            m = stte == s
            if m.sum() > 200:
                r['stations'][s] = {'n': int(m.sum()), **{k: round(float(((P[k][m] - yte[m]) ** 2).mean()), 4) for k in P},
                                    'ci95_loro_vs_cur': boot_ci((P['LORO_a3'][m] - yte[m]) ** 2, se0[m], day[m])}
        res[g] = r
        print('lead', L, g, r['n_test'], json.dumps({k: (v['brier'], v.get('ci95_vs_cur')) for k, v in r['methods'].items()}), flush=True)
    result['by_lead'][str(L)] = res

ok = {}
for g in NEW:
    for L in ('1', '2', '3'):
        m = result['by_lead'].get(L, {}).get(g, {}).get('methods', {}).get('LORO_a3')
        ok[f'{g}|{L}'] = bool(m and m['ci95_vs_cur'][1] < 0)
result['rule'] = {'text': 'LORO_a3 が新しい地域すべて・1〜3 日先で cur より良く 95% 区間が 0 をまたがない', 'checks': ok,
                  'passed': bool(ok) and all(ok.values()) and len(NEW) >= 3}
print('rule', json.dumps(result['rule']))
os.makedirs(OUT, exist_ok=True)
json.dump(result, open(os.path.join(OUT, 'cloud_global.json'), 'w'), indent=1)
json.dump(export, open(os.path.join(OUT, 'cloud_global_tables.json'), 'w'), indent=1)
print(json.dumps(result['metar_quirk']))
print('done')
