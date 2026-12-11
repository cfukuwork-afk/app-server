"""SkyLab 実験（H-C6）：雲を「層」に分けると、地域をまたいで使える晴れ間の表になるか。

背景（H-C4、2026-12-06）：全地域の空港をまとめた 1 枚の表（全雲量 → 晴れ間の確率）は、見たことのない地域
（熱帯アジア・アフリカ/中東）で今の英国の表より悪かった。雲量予報 90% 以上で「晴れ間あり」の割合は、
米国 0.055・日本 0.12 に対し熱帯アジア 0.58・アフリカ/中東 0.60 と地域で大きく違う。
METAR の「晴れ間あり」（BKN/OVC/VV がない）は、上層の巻雲をほとんど数えない（CAVOK/NSC、米国 ASOS は 12,000ft まで）。
一方モデルの全雲量は上層雲を含む。→ 下層・中層の雲量で表を作れば、この「ずれ」が地域で揃い、地域をまたげるはず。

比べるもの（アプリと同じ 3 モデル：ECMWF・ICON・GFS。各層は 3 モデルの平均）
  cur        ：今のアプリの地域外の表（by_lead、英国 12 空港・全雲量）
  LORO_tot   ：その地域を除いた全地域で作る全雲量の表（H-C4 の LORO_a3 と同じ）
  LORO_lm    ：その地域を除いた全地域で作る「下層＋中層」の表（重なりは無作為：1−(1−低)(1−中)）
  LORO_2d    ：その地域を除いた全地域で作る「下層＋中層 10 区分 × 上層 3 区分（<30, 30〜70, ≥70%）」の表 ＝ 主に見るもの
  R_tot / R_lm / R_2d ：その地域の学習期間で作る（参考：地域の表も層に分けると良くなるか）
  climatology：空港×月の晴れ間の割合（学習期間。任意の地点では使えない参考値）
学習 START〜SPLIT、検証 SPLIT 以後（学習に使っていない期間）。地域の件数差は重みで揃える。
日単位ブロックのブートストラップ 1000 回で Brier の差の 95% 区間。CORP 分解（MCB・DSC）。

事前に決めた採用条件（2026-12-07、結果を見る前）：
  (a) LORO_2d が、見たことのない 4 地域（oceania, trop_asia, s_america, africa_me）すべて・1 日先と 3 日先の両方で
      cur より Brier が小さく、差の 95% 区間が 0 をまたがない
  (b) かつ LORO_2d が LORO_tot より良い地域が 4 地域中 3 以上（1 日先）
  → 地域外の表を「全 10 地域で作った 2D の表」に置き換える採用候補（エンジンの変更が要るので、
    テストを足して別の日に入れる）。満たさなければ記録だけ。
"""
import glob, gzip, json, os
from datetime import datetime
import numpy as np
from sklearn.isotonic import IsotonicRegression

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT', 'out')
NEW = os.environ.get('NEW', 'oceania,trop_asia,s_america,africa_me').split(',')
HB = [30, 70]  # 上層の区分

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    if d['rows'] and len(d['rows'][0]) >= 16:
        D[d['region']] = d
    print('loaded', d['region'], len(d['rows']), sorted(d['coords']), flush=True)
ALL = sorted(D); NEW = [g for g in NEW if g in D]
split = datetime.fromisoformat(next(iter(D.values()))['split'])
cur = json.load(open(os.path.join(HERE, '..', 'apps', 'skylab', 'calibration.json')))
# H-C8（2026-12-11）：PRACTICE に metar_practice.json を渡すと、「上層雲を報告するか」が同じ地域だけで作る層の表（LORO_2d_same）も比べる
PR = json.load(open(os.environ['PRACTICE'])) if os.environ.get('PRACTICE') and os.path.exists(os.environ['PRACTICE']) else None
GRP = {g: (PR['regions'].get(g) or {}).get('group') for g in D} if PR else {}
if PR:
    print('practice', json.dumps({g: [GRP[g], (PR['regions'].get(g) or {}).get('hi_bkn')] for g in D}), flush=True)


def arr(region, L):
    rs = [r for r in D[region]['rows'] if r[2] == L and sum(x is not None for x in r[4:7]) >= 2
          and all(sum(x is not None for x in r[k:k + 3]) >= 2 for k in (7, 10, 13))]
    # 2026-12-08：条件に合う行が 0 件だと 1 次元の配列になり落ちた（実行 47740657348）。形を固定する
    f = lambda a, b: np.nanmean(np.array([[np.nan if x is None else x for x in r[a:b]] for r in rs], float).reshape(-1, b - a), 1)
    # 列：[地点, 時刻, リード, 晴れ間あり, 全雲量×3, 下層×3, 中層×3, 上層×3]（各 3 モデルは APP_MODELS の順）
    tot, low, mid, high = f(4, 7), f(7, 10), f(10, 13), f(13, 16)
    pm = np.array([[np.nan if x is None else x for x in r[4:7]] for r in rs], float).reshape(-1, 3)
    return dict(pm=pm, test=np.array([datetime.fromisoformat(r[1]) >= split for r in rs], bool),
                day=np.array([datetime.fromisoformat(r[1]).date().toordinal() for r in rs], int),
                tot=tot, lm=100 * (1 - (1 - low / 100) * (1 - mid / 100)), high=high,
                y=np.array([r[3] for r in rs], float), st=np.array([r[0] for r in rs], dtype=object))


def cells(x, h=None, two=False):
    b = np.minimum(9, (np.clip(x, 0, 100) // 10).astype(int))
    return b + 10 * np.searchsorted(HB, h, side='right') if two else b


def table(parts, key, two):
    """10%（×上層 3 区分）の表。地域ごとの重みを揃える。ラプラス補正、雲が多いほど晴れ間が少なくなるよう隣と平均"""
    K = 30 if two else 10
    # 地域 g の行の重み w_g = N / (G * N_g)（どの地域も合計の重みが同じ）
    G = sum(1 for a in parts if len(a['y'])); N = sum(len(a['y']) for a in parts)
    s = np.zeros(K); n = np.zeros(K); nraw = np.zeros(K)
    for a in parts:
        if not len(a['y']):
            continue
        w = N / (G * len(a['y']))
        c = cells(a[key], a['high'], two)
        np.add.at(s, c, a['y'] * w); np.add.at(n, c, w); np.add.at(nraw, c, 1)
    ps = (s + 1) / (n + 2)
    for blk in range(K // 10):
        q = ps[10 * blk:10 * blk + 10]; m = n[10 * blk:10 * blk + 10]
        for _ in range(20):
            for i in range(9):
                if q[i + 1] > q[i]:
                    w0, w1 = m[i] + 1, m[i + 1] + 1
                    q[i] = q[i + 1] = (q[i] * w0 + q[i + 1] * w1) / (w0 + w1)
    return ps, nraw


def predict(tab, a, m, key, two):
    return tab[0][cells(a[key][m], a['high'][m], two)]


def corp(p, y):
    pc = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(p, y).predict(p)
    bs = np.mean((p - y) ** 2); bsc = np.mean((pc - y) ** 2); unc = np.mean((y.mean() - y) ** 2)
    return {'brier': round(float(bs), 4), 'MCB': round(float(bs - bsc), 4), 'DSC': round(float(unc - bsc), 4)}


def boot_ci(se1, se0, day, reps=1000):
    days, inv = np.unique(day, return_inverse=True)
    d1 = np.bincount(inv, se1); d0 = np.bincount(inv, se0); dn = np.bincount(inv)
    idx = np.random.default_rng(0).integers(0, len(days), size=(reps, len(days)))
    diff = d1[idx].sum(1) / dn[idx].sum(1) - d0[idx].sum(1) / dn[idx].sum(1)
    return [round(float(np.percentile(diff, 2.5)), 4), round(float(np.percentile(diff, 97.5)), 4)]


def sub(a, m):
    return {k: (v[m] if isinstance(v, np.ndarray) else v) for k, v in a.items()}


VARIANTS = {'tot': ('tot', False), 'lm': ('lm', False), '2d': ('lm', True)}
result = {'regions': ALL, 'new': NEW, 'split': split.isoformat(), 'by_lead': {}, 'quirk': {}, 'rule': {}}
export = {'method': 'ALL_2d：全地域（重みを揃える）の学習期間、下層＋中層（1−(1−低)(1−中)）10% × 上層 3 区分（<30, 30〜70, ≥70）の表（experiment_cloud_layers.py、H-C6）',
          'regions': ALL, 'high_bins': HB, 'by_lead': {}}
leads = sorted({r[2] for d in D.values() for r in d['rows']})
# 診断：地域・リードごとに、各列（全雲量・下層・中層・上層 × 3 モデル）が埋まっている割合
for g in ALL:
    for L in leads:
        rr = [r for r in D[g]['rows'] if r[2] == L]
        fill = [round(sum(r[k] is not None for r in rr) / max(1, len(rr)), 3) for k in range(4, 16)]
        print('fill', g, L, len(rr), fill, flush=True)
        result['quirk'].setdefault(g, {}).setdefault('fill', {})[str(L)] = fill
for L in leads:
    A = {g: arr(g, L) for g in ALL}
    TR = {g: sub(A[g], ~A[g]['test']) for g in ALL}
    for g in ALL:
        a = A[g]
        q = {}
        for nm, m in (('tot90', a['tot'] >= 90), ('lm90', a['lm'] >= 90), ('lm<20_high>=70', (a['lm'] < 20) & (a['high'] >= 70))):
            q[nm] = {'n': int(m.sum()), 'p_clearish': round(float(a['y'][m].mean()), 3) if m.any() else None}
        result['quirk'].setdefault(g, {})[str(L)] = q
    t2 = table([TR[g] for g in ALL], 'lm', True)
    export['by_lead'][str(L)] = {'table': [{'lm_lo': 10 * (i % 10), 'lm_hi': 10 * (i % 10 + 1), 'high_bin': i // 10, 'n': int(t2[1][i]), 'p': round(float(t2[0][i]), 4)} for i in range(30)]}
    res = {}
    for g in ALL:
        a = A[g]; te = a['test']
        if te.sum() < 1000 or (~te).sum() < 1000:
            print('skip', g, L, int(te.sum())); continue
        yte, day, stte = a['y'][te], a['day'][te], a['st'][te]
        others = [TR[h] for h in ALL if h != g]
        # アプリは日単位で最も近いリードの表を使う（リード 0 には 1 日先の表）
        ck = min(cur['by_lead'], key=lambda k: abs(int(k) - max(L, 1)))
        ps = np.array([r['p'] for r in cur['by_lead'][ck]['table']])
        P = {'cur': ps[cells(a['tot'][te])]}
        for k, (key, two) in VARIANTS.items():
            P['LORO_' + k] = predict(table(others, key, two), a, te, key, two)
            P['R_' + k] = predict(table([TR[g]], key, two), a, te, key, two)
        # 2026-12-11：今アプリにある地域の表（各モデル較正→平均→再較正、H-C2。リード0にはアプリと同じく1日先の表）と比べる
        RG = (cur.get('regional') or {}).get('regions', {}).get(g)
        if RG:
            R1 = RG['by_lead'][min(RG['by_lead'], key=lambda k: abs(int(k) - 1))]
            pmt = a['pm'][te]; MO = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']
            pp = np.full(pmt.shape, np.nan)
            for j, mo in enumerate(MO):
                if mo in R1['models']:
                    ok = ~np.isnan(pmt[:, j])
                    pp[ok, j] = np.array(R1['models'][mo])[np.minimum(9, np.clip(pmt[ok, j], 0, 100) // 10).astype(int)]
            cnt = (~np.isnan(pp)).sum(1); avg = np.nanmean(np.where(cnt[:, None] >= 2, pp, np.nan), 1)
            fb = np.array([r['p'] for r in R1['fallback']])[cells(a['tot'][te])]
            P['DEP'] = np.where(cnt >= 2, np.interp(np.nan_to_num(avg), R1['recal']['x'], R1['recal']['y']), fb)
            T2 = table([TR[g]], 'lm', True)
            export.setdefault('regional', {}).setdefault(str(L), {})[g] = [round(float(x), 4) for x in T2[0]]
            export['regional'].setdefault('n_' + str(L), {})[g] = [int(x) for x in T2[1]]
        same = [TR[h] for h in ALL if h != g and GRP.get(h) is not None and GRP.get(h) == GRP.get(g)]
        if same:
            P['LORO_2d_same'] = predict(table(same, 'lm', True), a, te, 'lm', True)
        trm = np.array([datetime.fromordinal(int(x)).month for x in TR[g]['day']]); tem = np.array([datetime.fromordinal(int(x)).month for x in day])
        g0 = TR[g]['y'].mean(); clim = {}
        for s, mo, yy in zip(TR[g]['st'], trm, TR[g]['y']):
            c = clim.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
        P['climatology'] = np.array([(clim.get((s, mo), [0, 0])[0] + 20 * g0) / (clim.get((s, mo), [0, 0])[1] + 20) for s, mo in zip(stte, tem)])
        se0 = (P['cur'] - yte) ** 2; seT = (P['LORO_tot'] - yte) ** 2
        r = {'n_test': int(te.sum()), 'n_days': int(len(np.unique(day))), 'methods': {}, 'stations': {}}
        for k, p in P.items():
            d = corp(p, yte)
            if k != 'cur':
                se = (p - yte) ** 2
                d['ci95_vs_cur'] = boot_ci(se, se0, day)
                if k.startswith('LORO_') and k != 'LORO_tot':
                    d['ci95_vs_LORO_tot'] = boot_ci(se, seT, day)
                if k == 'R_2d' and 'DEP' in P:
                    d['ci95_vs_DEP'] = boot_ci(se, (P['DEP'] - yte) ** 2, day)
                if k == 'LORO_2d_same':
                    d['ci95_vs_LORO_2d'] = boot_ci(se, (P['LORO_2d'] - yte) ** 2, day)
                    d['group'] = GRP.get(g); d['from'] = [h for h in ALL if h != g and GRP.get(h) == GRP.get(g)]
                if k in ('R_lm', 'R_2d'):
                    d['ci95_vs_R_tot'] = boot_ci(se, (P['R_tot'] - yte) ** 2, day)
            r['methods'][k] = d
        for s in np.unique(stte):
            m = stte == s
            if m.sum() > 200:
                r['stations'][s] = {'n': int(m.sum()), **{k: round(float(((P[k][m] - yte[m]) ** 2).mean()), 4) for k in P}}
        res[g] = r
        print('lead', L, g, r['n_test'], json.dumps({k: (v['brier'], v.get('ci95_vs_cur'), v.get('ci95_vs_LORO_tot') or v.get('ci95_vs_R_tot')) for k, v in r['methods'].items()}), flush=True)
    result['by_lead'][str(L)] = res

ok_a, beat = {}, 0
RL = [x for x in os.environ.get('RULE_LEADS', '1,3').split(',') if x in result['by_lead']]
BL = RL[0] if RL else '1'
for g in NEW:
    for L in RL:
        m = result['by_lead'].get(L, {}).get(g, {}).get('methods', {}).get('LORO_2d')
        ok_a[f'{g}|{L}'] = bool(m and m['ci95_vs_cur'][1] < 0)
    m = result['by_lead'].get(BL, {}).get(g, {}).get('methods', {})
    if m.get('LORO_2d') and m['LORO_2d']['brier'] < m['LORO_tot']['brier']:
        beat += 1
result['rule'] = {'text': f'(a) LORO_2d が新しい4地域すべて・リード {RL} で cur より良く95%区間が0をまたがない (b) LORO_2d が LORO_tot より良い地域が3以上（リード {BL}）',
                  'checks_a': ok_a, 'beat_tot': beat, 'passed': bool(ok_a) and all(ok_a.values()) and len(NEW) >= 4 and beat >= 3}
if PR:
    # H-C8 の事前の採用条件（2026-12-09 に決めたもの）
    c8 = {}
    for L in RL:
        for g in ALL:
            m = result['by_lead'].get(L, {}).get(g, {}).get('methods', {}).get('LORO_2d_same')
            if g in ('japan', 'us'):
                c8[f'{g}|{L}'] = bool(m and m['ci95_vs_cur'][1] < 0 and m['ci95_vs_LORO_2d'][1] < 0)
            else:
                c8[f'{g}|{L}'] = bool(m is None and GRP.get(g) is not None or (m and m['ci95_vs_LORO_2d'][1] <= 0.002))
    result['rule_c8'] = {'text': '日本・米国で LORO_2d_same が cur と LORO_2d の両方に勝ち（95%区間が0をまたがない）、他の8地域で LORO_2d より悪化しない（差の区間の上限 +0.002 以下）',
                         'groups': GRP, 'checks': c8, 'passed': bool(c8) and all(c8.values())}
    print('rule_c8', json.dumps(result['rule_c8'], ensure_ascii=False))
print('rule', json.dumps(result['rule'], ensure_ascii=False))
print('quirk', json.dumps(result['quirk']))
os.makedirs(OUT, exist_ok=True)
json.dump(result, open(os.path.join(OUT, 'cloud_layers.json'), 'w'), indent=1)
json.dump(export, open(os.path.join(OUT, 'cloud_layers_tables.json'), 'w'), indent=1)
print('done')
