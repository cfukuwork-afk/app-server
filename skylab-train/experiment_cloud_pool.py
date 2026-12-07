"""SkyLab 実験：晴れ間の確率の「全地域まとめた表」（H-C2 をアプリに入れるための確認）
アプリ（apps/skylab/api.js）は ECMWF・ICON・GFS の 3 モデルを使い、空港以外の任意の地点で確率を出す。
そこで、地点を使わない方式だけを、アプリと同じ 3 モデルで比べる。

  cur      ：いまアプリが使っている calibration.json（英国 12 空港・4 モデル平均で作った表）を 3 モデル平均に当てる
  A3_pool  ：3 モデル平均 → 10% 刻みの表（全地域の学習期間をまとめて作る）
  B_pool   ：各モデルを 10% 刻みの表で較正 → 平均 → 等張回帰で再較正（全地域まとめて作る）
  *_region：同じ方式を「その地域の学習期間だけ」で作る（アプリで地域ごとの表を使う場合）
  *_loro   ：同じ方式を「その地域を除いた地域」だけで作る（見たことのない地域での成績＝世界のどこでも通用するか）

MODE=dump：backfill_train.py の取得・突き合わせを使い、雲の行（地点・時刻・リード・晴れ間の有無・各モデルの雲量）を書き出す
MODE=pool：dump を全部読み、学習期間（SPLIT より前）で作って検証期間（SPLIT 以後）で比べる。
日単位ブロックのブートストラップ（1000 回）で Brier の差の 95% 区間。CORP 分解（Dimitriadis, Gneiting & Jordan 2021）。
採用候補の表を cloud_pool_calibration.json に書く（アプリが読める形）。
"""
import glob, gzip, json, os, sys
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
MODE = os.environ.get('MODE', 'dump')
OUT = os.environ.get('OUT', 'out')
APP_MODELS = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']

if MODE == 'dump':
    src = open(os.path.join(HERE, 'backfill_train.py'), encoding='utf-8').read()
    src = src[:src.index('split = datetime.fromisoformat(SPLIT)')]
    old = "crow.append(dict(st=st, t=t, lead=l, mean=sum(fs) / len(fs), spread=max(fs) - min(fs), y=O[t]['clearish']))"
    assert old in src
    src = src.replace(old, "crow.append(dict(st=st, t=t, lead=l, y=O[t]['clearish'], fm={m: fv.get((CLOUD, l, m)) for m in MODELS}))")
    # 気温・風の行は作らない（メモリ節約）
    src = src.replace("rows.append(", "(lambda *a, **k: None)(")
    G = {'__file__': os.path.join(HERE, 'backfill_train.py'), '__name__': 'bt'}
    exec(compile(src, 'backfill_train.py', 'exec'), G)
    region = os.environ.get('REGION', 'region')
    rows = [[r['st'], r['t'].isoformat(), r['lead'], r['y']] + [r['fm'].get(m) for m in APP_MODELS] for r in G['crow']]
    if G.get('EXTRA_CLOUD'):  # H-C6：各行の末尾に 下層×3モデル・中層×3・上層×3（APP_MODELS の順）
        rows = [row + [r.get('lay', {}).get((v, m)) for v in G['EXTRA_CLOUD'] for m in APP_MODELS] for row, r in zip(rows, G['crow'])]
    with gzip.open(os.path.join(OUT, f'crow_{region}.json.gz'), 'wt') as f:
        json.dump({'region': region, 'models': APP_MODELS, 'coords': {st: G['coords'][st][:2] for st in G['STATIONS']}, 'split': G['SPLIT'], 'start': G['START'], 'end': G['END'], 'rows': rows}, f)
    G['say']('dumped', region, len(rows))
    G['say']('rawfix（CAVOK などを原文から判定した行）', G.get('RAWFIX'))
    sys.exit(0)

import numpy as np
from sklearn.isotonic import IsotonicRegression

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    D[d['region']] = d
    print('loaded', d['region'], len(d['rows']))
regions = sorted(D)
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
    """いまの方式と同じ：10% 刻み、ラプラス補正、雲が多いほど晴れ間が少なくなるよう隣と平均"""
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


class Method:
    """学習データ（X: 各モデルの雲量, y）から作り、X から確率を返す"""
    def __init__(self, kind, X, y):
        self.kind = kind
        if kind == 'A3':
            self.tab, self.n = bin_table(np.nanmean(X, 1), y)
        else:
            self.tabs = []
            for j in range(X.shape[1]):
                m = ~np.isnan(X[:, j])
                self.tabs.append(bin_table(X[m, j], y[m])[0])
            pm = self._mean(X)
            self.iso = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(pm, y)

    def _mean(self, X):
        P = np.full(X.shape, np.nan)
        for j, tab in enumerate(self.tabs):
            m = ~np.isnan(X[:, j])
            P[m, j] = apply_tab(tab, X[m, j])
        return np.nanmean(P, 1)

    def predict(self, X):
        if self.kind == 'A3':
            return apply_tab(self.tab, np.nanmean(X, 1))
        return self.iso.predict(self._mean(X))

    def export(self):
        if self.kind == 'A3':
            return {'table': [{'lo': 10 * i, 'hi': 10 * (i + 1), 'p': round(float(p), 4)} for i, p in enumerate(self.tab)]}
        return {'models': {m: [round(float(p), 4) for p in t] for m, t in zip(APP_MODELS, self.tabs)},
                'recal': {'x': [round(float(v), 4) for v in self.iso.X_thresholds_], 'y': [round(float(v), 4) for v in self.iso.y_thresholds_]}}


def cur_predict(X, L):
    tab = cur['by_lead'][str(L)]['table']
    ps = np.array([r['p'] for r in tab])
    return apply_tab(ps, np.clip(np.nanmean(X, 1), 0, 100))


def corp(p, y):
    ir = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(p, y)
    pc = ir.predict(p)
    bs = np.mean((p - y) ** 2); bsc = np.mean((pc - y) ** 2); unc = np.mean((y.mean() - y) ** 2)
    return {'brier': round(float(bs), 4), 'MCB': round(float(bs - bsc), 4), 'DSC': round(float(unc - bsc), 4), 'UNC': round(float(unc), 4)}


def boot_ci(se1, se0, day, reps=1000):
    days, inv = np.unique(day, return_inverse=True)
    d1 = np.bincount(inv, se1); d0 = np.bincount(inv, se0); dn = np.bincount(inv)
    rng = np.random.default_rng(0)
    idx = rng.integers(0, len(days), size=(reps, len(days)))
    diff = d1[idx].sum(1) / dn[idx].sum(1) - d0[idx].sum(1) / dn[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


result = {'regions': regions, 'models': APP_MODELS, 'split': split.isoformat(), 'baseline': 'cur（いまの calibration.json を 3 モデル平均に当てる）', 'by_lead': {}}
export = {'definition': cur.get('definition'), 'method': 'B_pool：各モデル（ECMWF・ICON・GFS）を 10% 刻みの表で較正 → 平均 → 等張回帰で再較正。全地域の学習期間をまとめて作成',
          'models': APP_MODELS, 'train_period': [next(iter(D.values()))['start'], split.date().isoformat()], 'regions': regions, 'by_lead': {}}
leads = sorted({r[2] for d in D.values() for r in d['rows']})
for L in leads:
    A = {g: arr(g, L) for g in regions}
    trX = {g: A[g]['X'][~A[g]['test']] for g in regions}
    trY = {g: A[g]['y'][~A[g]['test']] for g in regions}
    allX = np.vstack([trX[g] for g in regions]); allY = np.concatenate([trY[g] for g in regions])
    pool = {k: Method(k, allX, allY) for k in ('A3', 'B')}
    res = {'n_train_pooled': int(len(allY)), 'regions': {}}
    allp = {k: [] for k in ('cur', 'A3_pool', 'B_pool', 'A3_loro', 'B_loro', 'A3_region', 'B_region', 'climatology')}; ally = []; allday = []
    for g in regions:
        a = A[g]; te = a['test']
        if te.sum() < 1000:
            continue
        Xte, yte, day = a['X'][te], a['y'][te], a['day'][te]
        oX = np.vstack([trX[h] for h in regions if h != g]); oY = np.concatenate([trY[h] for h in regions if h != g])
        P = {'cur': cur_predict(Xte, L),
             'A3_pool': pool['A3'].predict(Xte), 'B_pool': pool['B'].predict(Xte),
             'A3_loro': Method('A3', oX, oY).predict(Xte), 'B_loro': Method('B', oX, oY).predict(Xte)}
        regm = {k: Method(k, trX[g], trY[g]) for k in ('A3', 'B')}
        P['A3_region'] = regm['A3'].predict(Xte); P['B_region'] = regm['B'].predict(Xte)
        export.setdefault('regions_tables', {}).setdefault(g, {'stations': D[g].get('coords', {}), 'by_lead': {}})['by_lead'][str(L)] = dict(
            regm['B'].export(), fallback=regm['A3'].export()['table'], n_train=int(len(trY[g])))
        # 平年値（その地域の学習期間の晴れ間の割合、地点×月）
        trst = a['st'][~te]; trm = np.array([datetime.fromordinal(int(x)).month for x in a['day'][~te]])
        tem = np.array([datetime.fromordinal(int(x)).month for x in day]); g0 = trY[g].mean(); clim = {}
        for s, mo, yy in zip(trst, trm, trY[g]):
            c = clim.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
        P['climatology'] = np.array([(clim.get((s, mo), [0, 0])[0] + 20 * g0) / (clim.get((s, mo), [0, 0])[1] + 20) for s, mo in zip(a['st'][te], tem)])
        se0 = (P['cur'] - yte) ** 2; seA = (P['A3_pool'] - yte) ** 2
        r = {'n_test': int(te.sum()), 'n_days': int(len(np.unique(day))), 'methods': {}}
        for k, p in P.items():
            se = (p - yte) ** 2
            d = corp(p, yte)
            if k != 'cur':
                d['diff_vs_cur'] = round(float(se.mean() - se0.mean()), 4); d['ci95_vs_cur'] = boot_ci(se, se0, day)
            if k == 'B_region':
                d['diff_vs_A3_region'] = round(float(se.mean() - ((P['A3_region'] - yte) ** 2).mean()), 4)
                d['ci95_vs_A3_region'] = boot_ci(se, (P['A3_region'] - yte) ** 2, day)
            if k.startswith('B'):
                d['diff_vs_A3_pool'] = round(float(se.mean() - seA.mean()), 4); d['ci95_vs_A3_pool'] = boot_ci(se, seA, day)
            r['methods'][k] = d
            allp[k].append(p)
        ally.append(yte); allday.append(day + 1000000 * regions.index(g))
        res['regions'][g] = r
        print('lead', L, g, json.dumps({k: (v['brier'], v.get('ci95_vs_cur')) for k, v in r['methods'].items()}))
    # 全地域まとめ（地域ごとの日を別のブロックとして扱う）
    y = np.concatenate(ally); day = np.concatenate(allday); P = {k: np.concatenate(v) for k, v in allp.items()}
    se0 = (P['cur'] - y) ** 2
    res['all'] = {k: dict(corp(p, y), **({} if k == 'cur' else {'ci95_vs_cur': boot_ci((p - y) ** 2, se0, day)})) for k, p in P.items()}
    res['all']['n_test'] = int(len(y))
    result['by_lead'][str(L)] = res
    export['by_lead'][str(L)] = dict(pool['B'].export(), fallback=pool['A3'].export()['table'], n_train=int(len(allY)),
                                     brier_test={k: res['all'][k]['brier'] for k in ('cur', 'A3_pool', 'B_pool', 'climatology')})
os.makedirs(OUT, exist_ok=True)
json.dump(result, open(os.path.join(OUT, 'cloud_pool.json'), 'w'), indent=1)
json.dump(export, open(os.path.join(OUT, 'cloud_pool_calibration.json'), 'w'), indent=1)
print('done')
