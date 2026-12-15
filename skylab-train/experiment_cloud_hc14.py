"""SkyLab 実験（H-C14、2026-12-15）：0〜6時間先の層の表（sky-1.6.0）も、下層と中層を分けると当たるか。

背景：1〜3日先の IFS の表では、「下層＋中層」（1−(1−低)(1−中)）を「下層 10 区分 × 中層 2 区分 × 上層 3 区分」に
分けると英国・欧州大陸・北欧北部で Brier が大きく下がった（H-C13、sky-1.8.0）。0〜6時間先の表（3モデル平均の層、
地域の学習期間で作る R_2d）にも同じことが言えるか。

データ：H-C6 のリード0の書き出し（実行 47977222557 の 9 地域＋48218646095 のアフリカ・中東）。
列：[地点, 時刻, リード, 晴れ間あり, 全雲量×3, 下層×3, 中層×3, 上層×3]。学習 START〜SPLIT、検証 SPLIT 以後。

比べるもの（どれもその地域の学習期間だけで作る）
  DEP16     ：今アプリにある 0〜6 時間の層の表（calibration.json の layered。英国・欧州大陸・北欧北部・日本だけ）
  R_2d      ：下層＋中層 10 区分 × 上層 3 区分（DEP16 と同じ作り方。再現の確認用）
  R_3d      ：下層 10 区分 × 中層 2 区分（<30, ≥30%）× 上層 3 区分（<30, 30〜70, ≥70%）＝ H-C14 の本命
  R_2d_loso / R_3d_loso ：検証する空港を除いて作る（その空港のデータを見ていない表）
  R_3d_m3   ：中層 3 区分（<20, 20〜50, ≥50%）（探索用。判定には使わない）
  REG       ：今アプリにある地域の表（全雲量、各モデル較正→平均→再較正、1 日先の表）＝ 層の表がない地域の今
  climatology：空港×月の晴れ間の割合（参考）

事前に決めた採用条件（2026-12-15、結果を見る前。BENCHMARK_RESULTS.md に記録）：
  地域ごとに (1) R_3d_loso − R_2d_loso の 95% 区間の上限 < 0 かつ (2) R_3d − DEP16 の 95% 区間の上限 < 0
  → その地域の 0〜6 時間の表を R_3d に替える採用候補（英国・欧州大陸・北欧北部・日本）。
  層の表がない米国・アラスカ/カナダは、R_3d_loso − REG の上限 < 0 なら採用候補（参考：1.6.0 では R_2d が不合格）。
  H-C14 の「支持」＝英国・欧州大陸・北欧北部の 3 地域で (1)(2) を満たす。
日単位ブロックのブートストラップ 1000 回。CORP 分解（MCB・DSC）。
"""
import glob, gzip, json, os
from datetime import datetime
import numpy as np
from sklearn.isotonic import IsotonicRegression

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT', 'out')
HB = [30, 70]

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    if d['rows'] and len(d['rows'][0]) >= 16:
        D[d['region']] = d
    print('loaded', d['region'], len(d['rows']), flush=True)
ALL = sorted(D)
split = datetime.fromisoformat(next(iter(D.values()))['split'])
cur = json.load(open(os.path.join(HERE, '..', 'apps', 'skylab', 'calibration.json')))
LAY = (cur.get('layered') or {}).get('regions', {})
assert (cur.get('layered') or {}).get('high_bins') == HB


def arr(region, L):
    rs = [r for r in D[region]['rows'] if r[2] == L and sum(x is not None for x in r[4:7]) >= 2
          and all(sum(x is not None for x in r[k:k + 3]) >= 2 for k in (7, 10, 13))]
    f = lambda a, b: np.nanmean(np.array([[np.nan if x is None else x for x in r[a:b]] for r in rs], float).reshape(-1, b - a), 1)
    tot, low, mid, high = f(4, 7), f(7, 10), f(10, 13), f(13, 16)
    pm = np.array([[np.nan if x is None else x for x in r[4:7]] for r in rs], float).reshape(-1, 3)
    return dict(pm=pm, test=np.array([datetime.fromisoformat(r[1]) >= split for r in rs], bool),
                day=np.array([datetime.fromisoformat(r[1]).date().toordinal() for r in rs], int),
                tot=tot, low=low, mid=mid, lm=100 * (1 - (1 - low / 100) * (1 - mid / 100)), high=high,
                y=np.array([r[3] for r in rs], float), st=np.array([r[0] for r in rs], dtype=object))


def cells(a, kind, m=None):
    """kind: '2d'＝下層＋中層 10 × 上層 3、'3d'＝下層 10 × 中層 2 × 上層 3、'3d_m3'＝下層 10 × 中層 3 × 上層 3"""
    sl = (lambda v: v[m]) if m is not None else (lambda v: v)
    x = sl(a['lm'] if kind == '2d' else a['low'])
    b = np.minimum(9, (np.clip(x, 0, 100) // 10).astype(int))
    hb = np.searchsorted(HB, sl(a['high']), side='right')
    if kind == '2d':
        return b + 10 * hb, 30
    MB = [30] if kind == '3d' else [20, 50]
    mb = np.searchsorted(MB, sl(a['mid']), side='right')
    return b + 10 * (mb * 3 + hb), 10 * 3 * (len(MB) + 1)


def table(a, m, kind):
    """10% 区分の表（ラプラス補正、雲が多いほど晴れ間が少なくなるよう 10 区分ごとに隣と平均）。H-C6 の table と同じ"""
    c, K = cells(a, kind, m)
    s = np.zeros(K); n = np.zeros(K)
    np.add.at(s, c, a['y'][m]); np.add.at(n, c, 1)
    ps = (s + 1) / (n + 2)
    for blk in range(K // 10):
        q = ps[10 * blk:10 * blk + 10]; w = n[10 * blk:10 * blk + 10]
        for _ in range(20):
            for i in range(9):
                if q[i + 1] > q[i]:
                    w0, w1 = w[i] + 1, w[i + 1] + 1
                    q[i] = q[i + 1] = (q[i] * w0 + q[i + 1] * w1) / (w0 + w1)
    return ps, n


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


def reg_pred(g, a, te):
    RG = (cur.get('regional') or {}).get('regions', {}).get(g)
    if not RG:
        return None
    R1 = RG['by_lead'][min(RG['by_lead'], key=lambda k: abs(int(k) - 1))]
    pmt = a['pm'][te]; MO = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']
    pp = np.full(pmt.shape, np.nan)
    for j, mo in enumerate(MO):
        if mo in R1['models']:
            ok = ~np.isnan(pmt[:, j])
            pp[ok, j] = np.array(R1['models'][mo])[np.minimum(9, np.clip(pmt[ok, j], 0, 100) // 10).astype(int)]
    cnt = (~np.isnan(pp)).sum(1); avg = np.nanmean(np.where(cnt[:, None] >= 2, pp, np.nan), 1)
    fb = np.array([r['p'] for r in R1['fallback']])[np.minimum(9, (np.clip(a['tot'][te], 0, 100) // 10).astype(int))]
    return np.where(cnt >= 2, np.interp(np.nan_to_num(avg), R1['recal']['x'], R1['recal']['y']), fb)


L = 0
result = {'hypothesis': 'H-C14', 'split': split.isoformat(), 'lead': L, 'regions': {}, 'rule': {}}
export = {'method': 'H-C14：その地域の学習期間・リード0の METAR で作った「下層 10% × 中層 2 区分（<30, ≥30）× 上層 3 区分（<30, 30〜70, ≥70）」の表',
          'mid_bins': [30], 'high_bins': HB, 'regions': {}}
for g in ALL:
    a = arr(g, L); te = a['test']; tr = ~te
    if te.sum() < 1000 or tr.sum() < 1000:
        print('skip', g, int(te.sum())); continue
    yte, day, stte = a['y'][te], a['day'][te], a['st'][te]
    P = {}
    for kind in ('2d', '3d', '3d_m3'):
        t = table(a, tr, kind)
        P['R_' + kind] = t[0][cells(a, kind, te)[0]]
        if kind == '3d':
            export['regions'][g] = {'table': [round(float(x), 4) for x in t[0]], 'n': [int(x) for x in t[1]]}
    for kind in ('2d', '3d'):
        p = np.zeros(int(te.sum()))
        for s in np.unique(stte):
            ms = stte == s
            t = table(a, tr & (a['st'] != s), kind)
            idx = np.where(te)[0][ms]
            mm = np.zeros(len(te), bool); mm[idx] = True
            p[ms] = t[0][cells(a, kind, mm)[0]]
        P[f'R_{kind}_loso'] = p
    if g in LAY:
        P['DEP16'] = np.array(LAY[g])[cells(a, '2d', te)[0]]
    rp = reg_pred(g, a, te)
    if rp is not None:
        P['REG'] = rp
    trm = np.array([datetime.fromordinal(int(x)).month for x in a['day'][tr]]); tem = np.array([datetime.fromordinal(int(x)).month for x in day])
    g0 = a['y'][tr].mean(); clim = {}
    for s, mo, yy in zip(a['st'][tr], trm, a['y'][tr]):
        c = clim.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
    P['climatology'] = np.array([(clim.get((s, mo), [0, 0])[0] + 20 * g0) / (clim.get((s, mo), [0, 0])[1] + 20) for s, mo in zip(stte, tem)])
    SE = {k: (p - yte) ** 2 for k, p in P.items()}
    r = {'n_test': int(te.sum()), 'n_train': int(tr.sum()), 'n_days': int(len(np.unique(day))), 'methods': {k: corp(p, yte) for k, p in P.items()}, 'ci': {}, 'stations': {}}
    r['ci']['R_3d_loso-R_2d_loso'] = boot_ci(SE['R_3d_loso'], SE['R_2d_loso'], day)
    r['ci']['R_3d-R_2d'] = boot_ci(SE['R_3d'], SE['R_2d'], day)
    r['ci']['R_3d_m3-R_3d'] = boot_ci(SE['R_3d_m3'], SE['R_3d'], day)
    if 'DEP16' in P:
        r['ci']['R_3d-DEP16'] = boot_ci(SE['R_3d'], SE['DEP16'], day)
        r['ci']['R_2d-DEP16'] = boot_ci(SE['R_2d'], SE['DEP16'], day)
    if 'REG' in P:
        r['ci']['R_3d_loso-REG'] = boot_ci(SE['R_3d_loso'], SE['REG'], day)
    for s in np.unique(stte):
        m = stte == s
        if m.sum() > 200:
            r['stations'][s] = {'n': int(m.sum()), **{k: round(float(SE[k][m].mean()), 4) for k in P}}
    # 雲の型ごと（中層が多いのに下層が少ない時間が、どれだけ効いているか）
    lowm = a['low'][te] < 30; midm = a['mid'][te] >= 30
    for nm, m in (('low<30&mid>=30', lowm & midm), ('low<30&mid<30', lowm & ~midm), ('low>=30', ~lowm)):
        r.setdefault('by_type', {})[nm] = {'n': int(m.sum()), 'y': round(float(yte[m].mean()), 3) if m.any() else None,
                                           **{k: round(float(SE[k][m].mean()), 4) for k in ('R_2d', 'R_3d') if m.any()}}
    result['regions'][g] = r
    print('region', g, r['n_test'], json.dumps({k: v['brier'] for k, v in r['methods'].items()}), json.dumps(r['ci']), flush=True)

chk = {}
for g in ('uk', 'europe', 'nordic_arctic', 'japan'):
    r = result['regions'].get(g)
    chk[g] = bool(r and r['ci']['R_3d_loso-R_2d_loso'][1] < 0 and r['ci'].get('R_3d-DEP16', [0, 1])[1] < 0)
for g in ('us', 'arctic_na'):
    r = result['regions'].get(g)
    chk[g] = bool(r and r['ci'].get('R_3d_loso-REG', [0, 1])[1] < 0)
result['rule'] = {'text': '層の表がある地域：R_3d_loso−R_2d_loso と R_3d−DEP16 の95%区間の上限がともに0未満。米国・アラスカ/カナダ：R_3d_loso−REG の上限が0未満。支持＝英国・欧州大陸・北欧北部で合格',
                  'checks': chk, 'supported': all(chk.get(g) for g in ('uk', 'europe', 'nordic_arctic'))}
print('rule', json.dumps(result['rule'], ensure_ascii=False))
os.makedirs(OUT, exist_ok=True)
json.dump(result, open(os.path.join(OUT, 'cloud_hc14.json'), 'w'), indent=1, ensure_ascii=False)
json.dump(export, open(os.path.join(OUT, 'cloud_hc14_tables.json'), 'w'), indent=1, ensure_ascii=False)
print('done')
