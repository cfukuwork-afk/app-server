"""SkyLab 実験（H-C17、2026-12-28 事前登録）：晴れ間の表を「地域」ではなく「空港の METAR の型」でまとめると当たるか。

背景：H-C10 で、METAR の「晴れ間あり」の定義は空港ごとに3つの型に分かれると分かった（欧州型＝5,000ft より下の BKN/OVC だけ数える、
日本型＝中層まで数える、米国型＝上層まで数える）。H-C18 で東アジアに B4M（IFS 層の表）を当てると全体では効いたが、
台湾 RCKH・RCTP は悪化した。東アジアは中国（欧州型の書き方）と台湾・韓国（日本型・米国型）が混ざっている。

型（学習期間 2024-09-01〜2025-08-31 の METAR だけで決める。区切りは 2026-12-16 に H-C17 として事前に決めたもの）：
  mid_only < 0.01 → 欧州型 eu ／ mid_only ≥ 0.01 かつ hi_bkn < 0.05 → 日本型 jp ／ それ以外 → 米国型 us

データ：日本8空港（crow-japan）と東アジア12空港（cex-east_asia）の雲の行、IFS 9km（ifs-japan・ifs-east_asia、4日おきの00Z実行）。
学習 〜2025-08-31、検証 2025-09-01〜（学習に使っていない期間）。リード 1・2・3 日。

比べるもの（どれも「その空港を除いて」作る）
  CUR         ：今のアプリ。日本＝B4L（日本の表、その空港も含めて作る＝アプリと同じ）、東アジア＝地域外の表（DEP）
  B4L_reg_loso／B4M_reg_loso ：同じ地域の他の空港で作る
  B4L_type_loso／B4M_type_loso：同じ型の他の空港（日本＋東アジアをまたいでまとめる）で作る

事前に決めた判定（結果を見る前）
  (a) H-C17 の元の主張「日本型の空港は下層＋中層を1つの軸にした表（B4L）の方が当たる」：
      日本型の全空港（両地域）で B4L_type_loso − B4M_type_loso の95%区間の上限が 1・2・3日先のすべてで 0 未満 → 支持
  (b) H-C17b「型でまとめる方が地域でまとめるより当たる」：
      東アジアの日本型の空港で B4M_type_loso − B4M_reg_loso の上限が 1・2・3日先のすべてで 0 未満 → 支持
  (c) 日本の採用候補：日本の空港で B4M_type_loso − CUR（今の B4L）の上限が 1・2・3日先のすべてで 0 未満 → 採用候補
区間：日単位ブロックのブートストラップ1000回。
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
TYPE, BAND = {}, {}
for g, v in bands['regions'].items():
    for s, x in v['stations'].items():
        if x.get('n', 0) < 1000:
            continue
        BAND[s] = {k: x[k] for k in ('n', 'mid_only', 'hi_bkn', 'cavok')}
        TYPE[s] = 'eu' if x['mid_only'] < 0.01 else ('jp' if x['hi_bkn'] < 0.05 else 'us')
print('TYPES', TYPE, flush=True)

REGS = [g for g in ('japan', 'east_asia') if g in D and g in I]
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
    P = {k: np.full(len(A['y']), np.nan) for k in ('CUR', 'B4L_reg_loso', 'B4M_reg_loso', 'B4L_type_loso', 'B4M_type_loso')}
    # 今のアプリ：日本＝B4L（日本の表）、東アジア＝DEP（地域外の表）
    mj = A['reg'] == 'japan'
    if mj.any():
        b = B4L(A, tr & mj); P['CUR'][te & mj] = b.predict(A, te & mj)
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
        for name, cls, pool in (('B4L_reg_loso', B4L, A['reg'] == g), ('B4M_reg_loso', B4M, A['reg'] == g),
                                ('B4L_type_loso', B4L, ty == t), ('B4M_type_loso', B4M, ty == t)):
            mtr = tr & pool & (A['st'] != s)
            if mtr.sum() > 500 and t != '?':
                P[name][mte] = cls(A, mtr).predict(A, mte)
    ok = te & np.all([~np.isnan(v) for v in P.values()], axis=0)
    y = A['y']
    se = {k: (v - y) ** 2 for k, v in P.items()}
    out = {'n_test': int(te.sum()), 'n_ok': int(ok.sum()), 'groups': {}, 'stations': {}}
    groups = {'jp_all': ty == 'jp', 'jp_east_asia': (ty == 'jp') & (A['reg'] == 'east_asia'), 'jp_japan': (ty == 'jp') & (A['reg'] == 'japan'),
              'eu_east_asia': (ty == 'eu') & (A['reg'] == 'east_asia'), 'us_east_asia': (ty == 'us') & (A['reg'] == 'east_asia'),
              'east_asia_all': A['reg'] == 'east_asia', 'japan_all': A['reg'] == 'japan'}
    for gn, gm in groups.items():
        m = ok & gm
        if m.sum() < 300:
            out['groups'][gn] = {'n': int(m.sum())}; continue
        day = A['day'][m]
        r = {'n': int(m.sum()), 'days': int(len(np.unique(day))), 'stations': sorted(set(A['st'][m])),
             'scores': {k: corp(v[m], y[m]) for k, v in P.items()}}
        r['climatology_rate'] = round(float(y[m].mean()), 4)
        r['ci'] = {'B4L_type−B4M_type': boot_ci(se['B4L_type_loso'][m], se['B4M_type_loso'][m], day),
                   'B4M_type−B4M_reg': boot_ci(se['B4M_type_loso'][m], se['B4M_reg_loso'][m], day),
                   'B4L_type−B4L_reg': boot_ci(se['B4L_type_loso'][m], se['B4L_reg_loso'][m], day),
                   'B4M_type−CUR': boot_ci(se['B4M_type_loso'][m], se['CUR'][m], day),
                   'B4M_reg−CUR': boot_ci(se['B4M_reg_loso'][m], se['CUR'][m], day),
                   'B4L_type−CUR': boot_ci(se['B4L_type_loso'][m], se['CUR'][m], day)}
        out['groups'][gn] = r
        print('L', L, gn, r['n'], {k: v['brier'] for k, v in r['scores'].items()}, r['ci'], flush=True)
    for s in np.unique(A['st'][ok]):
        m = ok & (A['st'] == s)
        out['stations'][s] = {'type': TYPE.get(s), 'n': int(m.sum()), **{k: round(float(se[k][m].mean()), 4) for k in P}}
    res['by_lead'][str(L)] = out

g = lambda L, gn, k: res['by_lead'][str(L)]['groups'].get(gn, {}).get('ci', {}).get(k, [None, 1])[1]
res['decision'] = {
    'a_HC17_B4L_better_for_jp': all(g(L, 'jp_all', 'B4L_type−B4M_type') < 0 for L in LEADS),
    'b_type_pool_better_east_asia_jp': all(g(L, 'jp_east_asia', 'B4M_type−B4M_reg') < 0 for L in LEADS),
    'c_japan_candidate_B4M_type': all(g(L, 'japan_all', 'B4M_type−CUR') < 0 for L in LEADS),
}
print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_hc17.json'), 'w'), indent=1, ensure_ascii=False)
print('done')
