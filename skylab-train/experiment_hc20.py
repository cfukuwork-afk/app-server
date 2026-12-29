"""SkyLab 実験（H-C20、2026-12-29 事前登録）：東アジアの晴れ間の表（B4M、1〜3日先）は「国」でまとめると、地域（東アジア12空港）でまとめるより当たる。

背景（H-C17 の結果、実行 52215243800、事前登録の外の観察）：中国6空港（すべて欧州型）は同じ型＝中国の他の空港だけで作ると大きく良くなり
（B4M 1日先 0.1633→0.1262）、台湾2空港は米国型でまとめると良くなった（RCTP 0.1824→0.1346）が、韓国の米国型3空港は型でまとめると悪化し、
仁川 RKSI は日本と一緒にすると大きく悪化した（0.1421→0.2031）。型ではなく「国」（中国・韓国・台湾）が効いている可能性がある。
注意：同じ検証期間（2025-09-01〜）を H-C17 で一度見ているので、支持でも探索的な結果として「採用候補」までにし、新しい期間で確かめ直す。

国：ICAO の頭文字（Z＝中国、RK＝韓国、RC＝台湾、RJ/RO＝日本）。データ・学習期間・検証期間・区間は H-C17 と同じ。
比べるもの（どれもその空港を除いて作る）：CUR（地域外の表）／B4M_reg_loso（東アジアの他の11空港）／B4M_type_loso（H-C17 の型）／
  **B4M_cty_loso（同じ国の他の空港）**／B4M_cty_reg（国の表と地域の表の平均：空港の少ない国の保険）
事前に決めた判定（結果を見る前）
  主：東アジア12空港すべてで B4M_cty_loso − B4M_reg_loso の95%区間の上限が 1・2・3日先すべてで 0 未満 → 支持
  副：中国・韓国・台湾のそれぞれで B4M_cty_loso − B4M_reg_loso の上限 < 0（3リードとも）を国ごとに記録。韓国は予想が分かれる（RKSI は国でまとめると良く、米国型3空港は型より地域の方が良かった）
  採用候補：主が支持で、かつ B4M_cty_loso − CUR の上限が 3リードとも 0 未満
"""
import json, os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ['MODE'] = 'eval'
src = open(os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), encoding='utf-8').read()
src = src[:src.index("res = {'split'")]
G = {'__file__': os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), '__name__': 'hc17'}
exec(compile(src, 'experiment_cloud_ifs_layers.py', 'exec'), G)
arr, B4L, B4M, dep_predict, corp, boot_ci, LEADS, D, I = (G[k] for k in ('arr', 'B4L', 'B4M', 'dep_predict', 'corp', 'boot_ci', 'LEADS', 'D', 'I'))
OUT = os.environ.get('OUT', 'out')

bands = json.load(open(os.environ['BANDS']))


def cty(s):
    return 'cn' if s.startswith('Z') else 'kr' if s.startswith('RK') else 'tw' if s.startswith('RC') else 'jp' if s[:2] in ('RJ', 'RO') else '?'

TYPE, BAND = {}, {}
for g, v in bands['regions'].items():
    for s, x in v['stations'].items():
        if x.get('n', 0) < 1000:
            continue
        BAND[s] = {k: x[k] for k in ('n', 'mid_only', 'hi_bkn', 'cavok')}
        TYPE[s] = 'eu' if x['mid_only'] < 0.01 else ('jp' if x['hi_bkn'] < 0.05 else 'us')
print('TYPES', TYPE, flush=True)

REGS = [g for g in ('east_asia',) if g in D and g in I]
print('regions', REGS, flush=True)


def cat(L):
    parts = []
    for g in REGS:
        A = arr(g, L); A['reg'] = np.array([g] * len(A['y'])); parts.append(A)
    return {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}


res = {'types': TYPE, 'bands': BAND, 'regions': REGS, 'by_lead': {}}
for L in LEADS:
    A = cat(L)
    tr, te = ~A['test'], A['test']
    ty = np.array([TYPE.get(s, '?') for s in A['st']])
    cy = np.array([cty(s) for s in A['st']])
    P = {k: np.full(len(A['y']), np.nan) for k in ('CUR', 'B4M_reg_loso', 'B4M_type_loso', 'B4M_cty_loso', 'B4M_cty_reg')}
    # 今のアプリ：日本＝B4L（日本の表）、東アジア＝DEP（地域外の表）
    for g in REGS:
        if g == 'japan':
            continue
        m = (A['reg'] == g) & te
        P['CUR'][m], _ = dep_predict(g, A['X'][m], L)
    for s in np.unique(A['st']):
        mte = te & (A['st'] == s)
        if not mte.any():
            continue
        g = A['reg'][mte][0]; t = TYPE.get(s, '?')
        for name, cls, pool in (('B4M_reg_loso', B4M, A['reg'] == g), ('B4M_type_loso', B4M, ty == t), ('B4M_cty_loso', B4M, cy == cty(s))):
            mtr = tr & pool & (A['st'] != s)
            if mtr.sum() > 500 and t != '?':
                P[name][mte] = cls(A, mtr).predict(A, mte)
        P['B4M_cty_reg'][mte] = 0.5 * (P['B4M_cty_loso'][mte] + P['B4M_reg_loso'][mte])
    ok = te & np.all([~np.isnan(v) for v in P.values()], axis=0)
    y = A['y']
    se = {k: (v - y) ** 2 for k, v in P.items()}
    out = {'n_test': int(te.sum()), 'n_ok': int(ok.sum()), 'groups': {}, 'stations': {}}
    groups = {'east_asia_all': A['reg'] == 'east_asia', 'cn': cy == 'cn', 'kr': cy == 'kr', 'tw': cy == 'tw'}
    for gn, gm in groups.items():
        m = ok & gm
        if m.sum() < 300:
            out['groups'][gn] = {'n': int(m.sum())}; continue
        day = A['day'][m]
        r = {'n': int(m.sum()), 'days': int(len(np.unique(day))), 'stations': sorted(set(A['st'][m])),
             'scores': {k: corp(v[m], y[m]) for k, v in P.items()}}
        r['climatology_rate'] = round(float(y[m].mean()), 4)
        r['ci'] = {'cty−reg': boot_ci(se['B4M_cty_loso'][m], se['B4M_reg_loso'][m], day),
                   'cty−CUR': boot_ci(se['B4M_cty_loso'][m], se['CUR'][m], day),
                   'cty−type': boot_ci(se['B4M_cty_loso'][m], se['B4M_type_loso'][m], day),
                   'ctyreg−reg': boot_ci(se['B4M_cty_reg'][m], se['B4M_reg_loso'][m], day),
                   'reg−CUR': boot_ci(se['B4M_reg_loso'][m], se['CUR'][m], day)}
        out['groups'][gn] = r
        print('L', L, gn, r['n'], {k: v['brier'] for k, v in r['scores'].items()}, r['ci'], flush=True)
    for s in np.unique(A['st'][ok]):
        m = ok & (A['st'] == s)
        out['stations'][s] = {'type': TYPE.get(s), 'n': int(m.sum()), **{k: round(float(se[k][m].mean()), 4) for k in P}}
    res['by_lead'][str(L)] = out

g = lambda L, gn, k: res['by_lead'][str(L)]['groups'].get(gn, {}).get('ci', {}).get(k, [None, 1])[1]
res['decision'] = {
    'main_cty_better_than_reg': all(g(L, 'east_asia_all', 'cty−reg') < 0 for L in LEADS),
    'by_country_cty_better_than_reg': {c: all(g(L, c, 'cty−reg') < 0 for L in LEADS) for c in ('cn', 'kr', 'tw')},
    'candidate_cty_better_than_CUR': all(g(L, 'east_asia_all', 'cty−CUR') < 0 for L in LEADS),
}
res['decision']['adoption_candidate'] = res['decision']['main_cty_better_than_reg'] and res['decision']['candidate_cty_better_than_CUR']
print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_hc20.json'), 'w'), indent=1, ensure_ascii=False)
print('done')
