"""SkyLab 実験（H-C21、2026-12-31 事前登録）：東アジアの晴れ間の表（B4M、1〜3日先）で、空港ごとに「国の表」と「地域の表」を
学習期間の中だけで選ぶ（または混ぜる）と、国の表だけ・地域の表だけより当たるか。

背景（H-C20、実行 52438788704）：国の表（同じ国の他の空港）は東アジア11空港まとめて地域の表より良い（1日先 0.1649→0.1371）が、
広州 ZGGG（0.1647→0.2081）と韓国3空港（金海 0.1126→0.1299 など）は国の表で悪化した。
注意：検証期間（2025-09-01〜）は H-C17・H-C20 で見ているので、支持でも探索的。選び方は学習期間だけで決めるので、
「検証期間を見て空港ごとに選ぶ」ことはしない。

選び方（結果を見る前に決めたもの）：学習期間（〜2025-08-31）を偶数月・奇数月の2つに分け、片方で表を作り（その空港を除く）
もう片方でその空港の Brier を測る（2つを合計）。
  REG ：地域の表（東アジアの他の11空港、学習期間すべて）
  CTY ：国の表（同じ国の他の空港。仁川 RKSI も含める＝韓国の他の3空港）
  SEL ：空港ごとに、学習期間内の Brier が小さい方（CTY か REG）
  WGT ：空港ごとに、w×CTY＋(1−w)×REG の w を {0, 0.25, 0.5, 0.75, 1} から学習期間内の Brier で選ぶ
  SHR ：件数で縮小、w = m/(m+1)（m＝同じ国の他の空港の数：中国5→0.83、韓国3→0.75、台湾1→0.5）。学習期間の当たりは見ない
  CUR ：今のアプリ（地域外の表）
事前に決めた判定（12空港まとめ、日単位ブロックのブートストラップ1000回の95%区間）
  主：SEL − CTY と SEL − REG の上限が 1・2・3日先すべてで 0 未満 → 支持
  副：WGT・SHR で同じ比較を記録。ZGGG と韓国4空港で SEL が REG を選ぶかを記録
"""
import json, os
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ['MODE'] = 'eval'
src = open(os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), encoding='utf-8').read()
src = src[:src.index("res = {'split'")]
G = {'__file__': os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), '__name__': 'hc21'}
exec(compile(src, 'experiment_cloud_ifs_layers.py', 'exec'), G)
arr, B4M, dep_predict, corp, boot_ci, LEADS, D, I = (G[k] for k in ('arr', 'B4M', 'dep_predict', 'corp', 'boot_ci', 'LEADS', 'D', 'I'))
OUT = os.environ.get('OUT', 'out')
WS = [0.0, 0.25, 0.5, 0.75, 1.0]


def cty(s):
    return 'cn' if s.startswith('Z') else 'kr' if s.startswith('RK') else 'tw' if s.startswith('RC') else '?'


res = {'by_lead': {}, 'choices': {}}
for L in LEADS:
    A = arr('east_asia', L)
    tr, te = ~A['test'], A['test']
    cy = np.array([cty(s) for s in A['st']])
    even = A['mon'] % 2 == 0
    P = {k: np.full(len(A['y']), np.nan) for k in ('CUR', 'REG', 'CTY', 'SEL', 'WGT', 'SHR')}
    P['CUR'][te], _ = dep_predict('east_asia', A['X'][te], L)
    choice = {}
    for s in np.unique(A['st']):
        mte = te & (A['st'] == s)
        c = cty(s)
        if not mte.any() or c == '?':
            continue
        pools = {'REG': np.ones(len(A['y']), bool), 'CTY': cy == c}
        if (tr & pools['CTY'] & (A['st'] != s)).sum() <= 500:
            continue
        # 学習期間の中の交差（偶数月で作って奇数月で測る、その逆）
        inner = {'REG': [], 'CTY': []}; yy = []
        for f in (even, ~even):
            mv = tr & ~f & (A['st'] == s)
            if not mv.any():
                continue
            for k, pool in pools.items():
                mfit = tr & f & pool & (A['st'] != s)
                inner[k].append(B4M(A, mfit).predict(A, mv))
            yy.append(A['y'][mv])
        pr = {k: np.concatenate(v) for k, v in inner.items()}; yy = np.concatenate(yy)
        bw = {w: float(np.mean((w * pr['CTY'] + (1 - w) * pr['REG'] - yy) ** 2)) for w in WS}
        wbest = min(WS, key=lambda w: (bw[w], abs(w - 0.5)))
        sel = 'CTY' if bw[1.0] < bw[0.0] else 'REG'
        m = int(len(set(A['st'][cy == c])) - 1)
        wshr = m / (m + 1)
        full = {k: B4M(A, tr & pool & (A['st'] != s)).predict(A, mte) for k, pool in pools.items()}
        P['REG'][mte], P['CTY'][mte] = full['REG'], full['CTY']
        P['SEL'][mte] = full[sel]
        P['WGT'][mte] = wbest * full['CTY'] + (1 - wbest) * full['REG']
        P['SHR'][mte] = wshr * full['CTY'] + (1 - wshr) * full['REG']
        choice[s] = {'sel': sel, 'w': wbest, 'w_shr': round(wshr, 3), 'inner_n': int(len(yy)), 'inner_brier': {str(w): round(v, 4) for w, v in bw.items()}}
    res['choices'][str(L)] = choice
    print('L', L, 'choices', choice, flush=True)
    ok = te & np.all([~np.isnan(v) for v in P.values()], axis=0)
    y = A['y']
    se = {k: (v - y) ** 2 for k, v in P.items()}
    out = {'n_test': int(te.sum()), 'n_ok': int(ok.sum()), 'groups': {}, 'stations': {}}
    groups = {'all': np.ones(len(y), bool), 'cn': cy == 'cn', 'kr': cy == 'kr', 'tw': cy == 'tw'}
    for gn, gm in groups.items():
        m = ok & gm
        if m.sum() < 300:
            out['groups'][gn] = {'n': int(m.sum())}; continue
        day = A['day'][m]
        r = {'n': int(m.sum()), 'days': int(len(np.unique(day))), 'stations': sorted(set(A['st'][m])),
             'scores': {k: corp(v[m], y[m]) for k, v in P.items()}, 'climatology_rate': round(float(y[m].mean()), 4)}
        r['ci'] = {f'{a}−{b}': boot_ci(se[a][m], se[b][m], day)
                   for a, b in (('SEL', 'CTY'), ('SEL', 'REG'), ('WGT', 'CTY'), ('WGT', 'REG'), ('SHR', 'CTY'), ('SHR', 'REG'), ('CTY', 'REG'), ('SEL', 'CUR'))}
        out['groups'][gn] = r
        print('L', L, gn, r['n'], {k: v['brier'] for k, v in r['scores'].items()}, r['ci'], flush=True)
    for s in np.unique(A['st'][ok]):
        m = ok & (A['st'] == s)
        out['stations'][s] = {'n': int(m.sum()), **{k: round(float(se[k][m].mean()), 4) for k in P}}
    res['by_lead'][str(L)] = out

g = lambda L, a: res['by_lead'][str(L)]['groups']['all']['ci'][a][1]
res['decision'] = {'main_SEL_better_than_CTY_and_REG': all(g(L, 'SEL−CTY') < 0 and g(L, 'SEL−REG') < 0 for L in LEADS),
                   'WGT_better_than_both': all(g(L, 'WGT−CTY') < 0 and g(L, 'WGT−REG') < 0 for L in LEADS),
                   'SHR_better_than_both': all(g(L, 'SHR−CTY') < 0 and g(L, 'SHR−REG') < 0 for L in LEADS)}
print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_hc21.json'), 'w'), indent=1, ensure_ascii=False)
print('done')
