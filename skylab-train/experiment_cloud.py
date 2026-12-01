"""SkyLab 実験：晴れ間の確率（METAR に BKN/OVC/VV がない）の作り方を比べる
- H-C2：各モデルの雲量を「それぞれ較正してから混ぜる」（英国気象庁 IMPROVER の方式）と、今の「平均してから較正する」のどちらが良いか
- H-T2（雲版）：勾配ブースティング（各モデルの雲量・幅・地点・時刻・季節）
- H-V1：Brier の差に日単位ブロックのブートストラップで 95% 信頼区間。CORP 方式（等張回帰）で Brier を
  較正の悪さ（MCB）・見分ける力（DSC）・不確かさ（UNC）に分解する（Dimitriadis, Gneiting & Jordan 2021, PNAS）

取得は backfill_train.py と同じ（その「取得〜突き合わせ」部分を実行。雲の行に各モデルの値を足すため 1 行だけ置き換える）。
学習（較正）は SPLIT より前、検証は SPLIT 以後だけ。比較相手：生の雲量・平年値（地点×月）・最良の単一モデル（較正済み）・今の方式。
"""
import json, math, os
from collections import defaultdict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, 'backfill_train.py'), encoding='utf-8').read()
src = src[:src.index('split = datetime.fromisoformat(SPLIT)')]
old = "crow.append(dict(st=st, t=t, lead=l, mean=sum(fs) / len(fs), spread=max(fs) - min(fs), y=O[t]['clearish']))"
assert old in src
src = src.replace(old, "crow.append(dict(st=st, t=t, lead=l, mean=sum(fs) / len(fs), spread=max(fs) - min(fs), y=O[t]['clearish'], fm={m: fv.get((CLOUD, l, m)) for m in MODELS}))")
G = {'__file__': os.path.join(HERE, 'backfill_train.py'), '__name__': 'bt'}
if os.environ.get('SYNTH'):  # 通信なしの動作確認用（合成データ。結果には使わない）
    import random
    from datetime import timedelta
    rnd = random.Random(1); Ms = ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless', 'ukmo_seamless']; cr = []
    for st in ('AAAA', 'BBBB'):
        t = datetime(2025, 1, 1)
        while t < datetime(2025, 12, 1):
            truth = rnd.random() * 100
            for l in (1, 5):
                fm = {m: (None if j and rnd.random() < 0.1 else min(100, max(0, truth + rnd.gauss(0, 25 + 5 * j + 3 * l)))) for j, m in enumerate(Ms)}
                fs = [x for x in fm.values() if x is not None]
                cr.append(dict(st=st, t=t, lead=l, mean=sum(fs) / len(fs), spread=max(fs) - min(fs), y=int(truth + rnd.gauss(0, 15) < 55), fm=fm))
            t += timedelta(hours=3)
    G.update(crow=cr, MODELS=Ms, STATIONS=['AAAA', 'BBBB'], say=print, OUT=os.environ.get('OUT', '.'), rows=[], START='2025-01-01', SPLIT='2025-08-01', END='2025-12-01')
else:
    exec(compile(src, 'backfill_train.py', 'exec'), G)
crow, MODELS, STATIONS, say, OUT = G['crow'], G['MODELS'], G['STATIONS'], G['say'], G['OUT']
del G['rows'][:]  # 気温・風の行は使わない（メモリ節約）
split = datetime.fromisoformat(G['SPLIT'])
REGION = os.environ.get('REGION', 'region')

import numpy as np
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression

LEADS = sorted({r['lead'] for r in crow})
sts = sorted({r['st'] for r in crow})


def bin_table(xs, ys, w=None):
    """今の方式：雲量 10% 刻みの表、ラプラス補正、隣と平均して単調（雲が多いほど晴れ間は少ない）にする"""
    s = np.zeros(10); n = np.zeros(10)
    b = np.minimum(9, (np.asarray(xs) // 10).astype(int))
    np.add.at(s, b, ys); np.add.at(n, b, 1)
    ps = (s + 1) / (n + 2)
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = n[i] + 1, n[i + 1] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    return ps, s, n


def apply_tab(ps, xs):
    return ps[np.minimum(9, (np.asarray(xs) // 10).astype(int))]


def st_tables(rs, getx, k=200.0):
    """地点別の表（件数が少ないと全体の表に寄せる）"""
    xs = np.array([getx(r) for r in rs]); ys = np.array([r['y'] for r in rs], float)
    g, _, _ = bin_table(xs, ys)
    out = {}
    stv = np.array([r['st'] for r in rs])
    for st in sts:
        m = stv == st
        if not m.any():
            out[st] = g; continue
        _, s, n = bin_table(xs[m], ys[m])
        out[st] = (s + k * g) / (n + k)
    return g, out


def logit(p):
    p = np.clip(p, 1e-4, 1 - 1e-4)
    return np.log(p / (1 - p))


def corp(p, y):
    """CORP の分解：等張回帰で再較正した確率 pc を使い、BS = MCB − DSC + UNC"""
    ir = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(p, y)
    pc = ir.predict(p)
    bs = np.mean((p - y) ** 2); bsc = np.mean((pc - y) ** 2); unc = np.mean((y.mean() - y) ** 2)
    return {'brier': round(float(bs), 4), 'MCB': round(float(bs - bsc), 4), 'DSC': round(float(unc - bsc), 4), 'UNC': round(float(unc), 4)}


def reliability(p, y, nb=10):
    b = np.minimum(nb - 1, (p * nb).astype(int))
    out = []
    for i in range(nb):
        m = b == i
        if m.sum() >= 50:
            out.append([round(i / nb, 1), int(m.sum()), round(float(p[m].mean()), 3), round(float(y[m].mean()), 3)])
    return out


def boot_ci(se1, se0, day, reps=1000):
    """日単位ブロックのブートストラップ：Brier の差（変種 − 基準）の 95% 区間"""
    days, inv = np.unique(day, return_inverse=True)
    d1 = np.bincount(inv, se1); d0 = np.bincount(inv, se0); dn = np.bincount(inv)
    rng = np.random.default_rng(0)
    idx = rng.integers(0, len(days), size=(reps, len(days)))
    diff = d1[idx].sum(1) / dn[idx].sum(1) - d0[idx].sum(1) / dn[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


result = {'region': REGION, 'stations': sts, 'models': MODELS, 'period': {'train': [G['START'], G['SPLIT']], 'test': [G['SPLIT'], G['END']]},
          'definition': 'y=1：METAR に BKN/OVC/VV の層がない（空の 5/8 以上を覆う雲がない）', 'by_lead': {}, 'per_station_lead1': {}}

for L in LEADS:
    tr = [r for r in crow if r['lead'] == L and r['t'] < split]
    te = [r for r in crow if r['lead'] == L and r['t'] >= split]
    if len(tr) < 1000 or len(te) < 1000:
        continue
    ytr = np.array([r['y'] for r in tr], float); yte = np.array([r['y'] for r in te], float)
    stte = np.array([r['st'] for r in te]); day = np.array([r['t'].date().toordinal() for r in te])
    P = {}
    P['raw_mean'] = np.array([1 - r['mean'] / 100 for r in te])
    # 平年値：地点×月の晴れ間の割合（学習期間）
    cl = defaultdict(lambda: [0, 0]); clg = ytr.mean()
    for r in tr:
        a = cl[(r['st'], r['t'].month)]; a[0] += r['y']; a[1] += 1
    P['climatology'] = np.array([(cl[(r['st'], r['t'].month)][0] + 20 * clg) / (cl[(r['st'], r['t'].month)][1] + 20) for r in te])
    # A：今の方式（平均してから較正、全地点で 1 つの表）
    ps, _, _ = bin_table([r['mean'] for r in tr], ytr)
    P['A_mean_then_cal'] = apply_tab(ps, [r['mean'] for r in te])
    # A_iso：平均してから等張回帰で較正
    ir = IsotonicRegression(increasing=False, y_min=0, y_max=1, out_of_bounds='clip').fit([r['mean'] for r in tr], ytr)
    P['A_iso'] = ir.predict([r['mean'] for r in te])
    # A_st：平均してから地点別に較正
    g, tabs = st_tables(tr, lambda r: r['mean'])
    P['A_station'] = np.array([apply_tab(tabs[r['st']], [r['mean']])[0] for r in te])
    # 各モデルを較正（全体の表・地点別の表）
    cal_g, cal_s, single = {}, {}, {}
    for m in MODELS:
        trm = [r for r in tr if r['fm'].get(m) is not None]
        if len(trm) < 500:
            continue
        cal_g[m], _, _ = bin_table([r['fm'][m] for r in trm], np.array([r['y'] for r in trm], float))
        _, cal_s[m] = st_tables(trm, lambda r, m=m: r['fm'][m])
    def per_model(rs, tables=None):
        out = np.full((len(rs), len(cal_g)), np.nan)
        for j, m in enumerate(cal_g):
            for i, r in enumerate(rs):
                x = r['fm'].get(m)
                if x is not None:
                    out[i, j] = (tables[m][r['st']] if tables else cal_g[m])[min(9, int(x // 10))]
        return out
    Mte, Mtr = per_model(te), per_model(tr)
    Mte_s, Mtr_s = per_model(te, cal_s), per_model(tr, cal_s)
    names = list(cal_g)
    # 最良の単一モデル（較正済み）：学習期間の Brier で選ぶ
    trb = {m: np.nanmean((Mtr[:, j] - ytr) ** 2) for j, m in enumerate(names)}
    bm = min(trb, key=trb.get); jb = names.index(bm)
    fill = np.where(np.isnan(Mte[:, jb]), P['A_mean_then_cal'], Mte[:, jb])  # そのモデルが欠けた時刻は今の方式で埋める
    P['best_single_cal'] = fill
    # B：それぞれ較正してから平均（H-C2）
    P['B_cal_then_mean'] = np.nanmean(Mte, 1)
    P['B_station'] = np.nanmean(Mte_s, 1)
    # B_recal：それぞれ較正 → 平均 → もう一度較正（平均すると確率が 0.5 側へ縮むため。IMPROVER も最後に較正し直す）
    ir2 = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(np.nanmean(Mtr_s, 1), ytr)
    P['B_station_recal'] = ir2.predict(np.nanmean(Mte_s, 1))
    # B_global_recal：地点を使わない版（アプリは空港以外の任意の地点で使うため、地点別の表が無くても使えるか）
    ir3 = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(np.nanmean(Mtr, 1), ytr)
    P['B_global_recal'] = ir3.predict(np.nanmean(Mte, 1))
    # C：較正済みの各モデルの対数オッズをロジスティック回帰で重み付け（欠けは他の平均で埋める）
    def lfeat(M):
        mu = np.nanmean(M, 1, keepdims=True)
        M2 = np.where(np.isnan(M), mu, M)
        return np.hstack([logit(M2), np.nanstd(M, 1, keepdims=True)])
    lr = LogisticRegression(C=1.0, max_iter=500).fit(lfeat(Mtr_s), ytr)
    P['C_stack_station'] = lr.predict_proba(lfeat(Mte_s))[:, 1]
    # D：勾配ブースティング（各モデルの雲量・幅・地点・時刻・季節）
    try:
        from sklearn.ensemble import HistGradientBoostingClassifier
        def gx(rs):
            out = []
            for r in rs:
                f = [np.nan if r['fm'].get(m) is None else r['fm'][m] for m in MODELS]
                doy = r['t'].timetuple().tm_yday
                out.append(f + [r['mean'], r['spread'], r['t'].hour, math.sin(2 * math.pi * doy / 365.25), math.cos(2 * math.pi * doy / 365.25), sts.index(r['st'])])
            return np.array(out, float)
        gb = HistGradientBoostingClassifier(max_iter=300, learning_rate=0.05, max_leaf_nodes=31, min_samples_leaf=200, l2_regularization=1.0,
                                            categorical_features=[len(MODELS) + 5], random_state=0).fit(gx(tr), ytr)
        P['D_gbm'] = gb.predict_proba(gx(te))[:, 1]
    except Exception as e:
        say('gbm skipped', e)
    base = 'A_mean_then_cal'
    se0 = (P[base] - yte) ** 2
    res = {'n_train': len(tr), 'n_test': len(te), 'n_days_test': int(len(np.unique(day))), 'best_single_model': bm, 'methods': {}}
    for k, p in P.items():
        se = (p - yte) ** 2
        d = corp(p, yte)
        d['BSS_vs_climatology'] = round(float(1 - se.mean() / ((P['climatology'] - yte) ** 2).mean()), 4)
        if k != base:
            d['diff_vs_A'] = round(float(se.mean() - se0.mean()), 4)
            d['ci95'] = boot_ci(se, se0, day)
        if k in ('A_mean_then_cal', 'B_cal_then_mean', 'B_station_recal', 'B_global_recal', 'C_stack_station', 'D_gbm'):
            d['reliability'] = reliability(p, yte)
        res['methods'][k] = d
    result['by_lead'][str(L)] = res
    say('lead', L, json.dumps({k: {a: b for a, b in v.items() if a != 'reliability'} for k, v in res['methods'].items()}))
    if L == 1:
        for st in sts:
            m = stte == st
            if m.sum() < 300:
                continue
            o = {'n': int(m.sum())}
            for k in ('climatology', 'A_mean_then_cal', 'A_station', 'B_cal_then_mean', 'B_station', 'B_station_recal', 'B_global_recal', 'C_stack_station', 'D_gbm', 'best_single_cal'):
                if k in P:
                    o[k] = round(float(np.mean((P[k][m] - yte[m]) ** 2)), 4)
            result['per_station_lead1'][st] = o
json.dump(result, open(os.path.join(OUT, 'cloud_exp.json'), 'w'), indent=1, default=str)
say('done')
