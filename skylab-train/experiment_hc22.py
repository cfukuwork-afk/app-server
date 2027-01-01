"""SkyLab 実験（H-C22、2027-01-01 事前登録）：空港ごとに「国の表」と「地域の表」を学習期間の中だけで選ぶ方法（SEL、H-C21）は、
東アジア以外でも、地域の表だけより 1〜3日先の晴れ間の確率（B4M）が当たるか。あわせて、新しい3地域で地域の表（B4M、その空港を除く）が
今アプリで使う地域外の表より当たるか（H-C18 と同じ条件）を見る。

地域（REGIONS、既定）：新しい3地域（s_america・s_asia・oceania＝今まで一度も検証に使っていない空港）と、
見たことのある2地域（mexico_ca・mideast。H-C18 で検証期間を見ているので探索的として別に記録）。
国＝ICAO の先頭2文字（インドの VI・VA・VO・VE は1つ、オーストラリアは Y）。SEL を使うのは、その地域に同じ国の空港が3つ以上ある空港だけ。

選び方（H-C21 と同じ、結果を見る前に決めたもの）：学習期間（〜2025-08-31）を偶数月・奇数月に分け、片方で表を作り（その空港を除く）、
もう片方でその空港の Brier を測る（2つを合計）。
  CUR ：今のアプリ（地域外の表）
  REG ：地域の表（同じ地域の他の空港、学習期間すべて）
  CTY ：国の表（同じ国の他の空港）
  SEL ：空港ごとに学習期間内の Brier が小さい方（CTY か REG）
  WGT ：w×CTY＋(1−w)×REG、w を {0, 0.25, 0.5, 0.75, 1} から学習期間内で選ぶ
事前に決めた判定（新しい3地域の SEL の対象の空港まとめ、日単位ブロックのブートストラップ1000回の95%区間）
  主：SEL − REG の上限が 1・2・3日先すべてで 0 未満 → 支持
  副1：SEL − CTY の上限が 1・2・3日先すべてで 0 未満（記録）
  副2（H-C18 と同じ）：地域ごとに REG − CUR の上限が 1・2・3日先すべてで 0 未満 → その地域の表の採用候補（全空港）
"""
import json, os
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ['MODE'] = 'eval'
src = open(os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), encoding='utf-8').read()
src = src[:src.index("res = {'split'")]
G = {'__file__': os.path.join(HERE, 'experiment_cloud_ifs_layers.py'), '__name__': 'hc22'}
exec(compile(src, 'experiment_cloud_ifs_layers.py', 'exec'), G)
arr, B4M, dep_predict, corp, boot_ci, LEADS, D, I = (G[k] for k in ('arr', 'B4M', 'dep_predict', 'corp', 'boot_ci', 'LEADS', 'D', 'I'))
OUT = os.environ.get('OUT', 'out')
NEW = [g for g in os.environ.get('NEW', 's_america,s_asia,oceania').split(',') if g]
SEEN = [g for g in os.environ.get('SEEN', 'mexico_ca,mideast').split(',') if g]
WS = [0.0, 0.25, 0.5, 0.75, 1.0]
KEYS = ('CUR', 'REG', 'CTY', 'SEL', 'WGT', 'clim')


def cty(s):
    if s[:2] in ('VI', 'VA', 'VO', 'VE'):
        return 'in'
    if s[0] == 'Y':
        return 'au'
    return s[:2]


def run_region(g, L):
    A = arr(g, L)
    tr, te = ~A['test'], A['test']
    if tr.sum() < 500 or te.sum() < 500:
        return None
    cy = np.array([cty(s) for s in A['st']])
    nst = {c: len(set(A['st'][cy == c])) for c in set(cy)}
    even = A['mon'] % 2 == 0
    n = len(A['y'])
    P = {k: np.full(n, np.nan) for k in KEYS}
    P['CUR'][te], _ = dep_predict(g, A['X'][te], L)
    cl = {}
    for s, mo, yy in zip(A['st'][tr], A['mon'][tr], A['y'][tr]):
        c = cl.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
    P['clim'][te] = [(cl.get((s, mo), [0, 0])[0] + 1) / (cl.get((s, mo), [0, 0])[1] + 2) for s, mo in zip(A['st'][te], A['mon'][te])]
    elig = np.zeros(n, bool)
    choice = {}
    for s in np.unique(A['st']):
        mte = te & (A['st'] == s)
        if not mte.any():
            continue
        c = cty(s)
        reg_fit = tr & (A['st'] != s)
        if reg_fit.sum() <= 500:
            continue
        P['REG'][mte] = B4M(A, reg_fit).predict(A, mte)
        pools = {'REG': np.ones(n, bool), 'CTY': cy == c}
        if nst[c] < 3 or (tr & pools['CTY'] & (A['st'] != s)).sum() <= 500:
            continue
        inner = {'REG': [], 'CTY': []}; yy = []
        for f in (even, ~even):
            mv = tr & ~f & (A['st'] == s)
            if not mv.any():
                continue
            for k, pool in pools.items():
                inner[k].append(B4M(A, tr & f & pool & (A['st'] != s)).predict(A, mv))
            yy.append(A['y'][mv])
        pr = {k: np.concatenate(v) for k, v in inner.items()}; yy = np.concatenate(yy)
        bw = {w: float(np.mean((w * pr['CTY'] + (1 - w) * pr['REG'] - yy) ** 2)) for w in WS}
        wbest = min(WS, key=lambda w: (bw[w], abs(w - 0.5)))
        sel = 'CTY' if bw[1.0] < bw[0.0] else 'REG'
        P['CTY'][mte] = B4M(A, tr & pools['CTY'] & (A['st'] != s)).predict(A, mte)
        P['SEL'][mte] = P[sel][mte]
        P['WGT'][mte] = wbest * P['CTY'][mte] + (1 - wbest) * P['REG'][mte]
        elig[mte] = True
        choice[s] = {'country': c, 'sel': sel, 'w': wbest, 'inner_n': int(len(yy)), 'inner_brier': {str(w): round(v, 4) for w, v in bw.items()}}
    return dict(A=A, P=P, elig=elig, choice=choice, cy=cy)


def summarize(parts, m_key, pairs):
    y = np.concatenate([p['A']['y'][p['A']['test']] for p in parts])
    day = np.concatenate([p['A']['day'][p['A']['test']] for p in parts])
    m = np.concatenate([p[m_key][p['A']['test']] for p in parts])
    P = {k: np.concatenate([p['P'][k][p['A']['test']] for p in parts]) for k in KEYS}
    need = ('CUR', 'REG', 'clim') + (('CTY', 'SEL', 'WGT') if m_key == 'elig' else ())
    ok = m & np.all([~np.isnan(P[k]) for k in need], axis=0)
    if ok.sum() < 300:
        return {'n': int(ok.sum())}
    se = {k: (P[k][ok] - y[ok]) ** 2 for k in need}
    return {'n': int(ok.sum()), 'days': int(len(np.unique(day[ok]))), 'climatology_rate': round(float(y[ok].mean()), 4),
            'scores': {k: corp(P[k][ok], y[ok]) for k in need},
            'ci': {f'{a}−{b}': boot_ci(se[a], se[b], day[ok]) for a, b in pairs if a in se and b in se}}


PAIRS_SEL = (('SEL', 'REG'), ('SEL', 'CTY'), ('WGT', 'REG'), ('WGT', 'CTY'), ('CTY', 'REG'), ('SEL', 'CUR'), ('REG', 'CUR'))
PAIRS_REG = (('REG', 'CUR'), ('REG', 'clim'), ('CUR', 'clim'))
res = {'regions_found': sorted(g for g in D if g in I), 'new': NEW, 'seen': SEEN, 'by_lead': {}, 'choices': {}}
print('regions', res['regions_found'], flush=True)
for L in LEADS:
    parts = {}
    for g in NEW + SEEN:
        if g in D and g in I:
            r = run_region(g, L)
            if r is not None:
                r['all'] = np.ones(len(r['A']['y']), bool)
                parts[g] = r
                res['choices'].setdefault(g, {})[str(L)] = r['choice']
                print('L', L, g, 'choices', {s: (c['country'], c['sel'], c['w']) for s, c in r['choice'].items()}, flush=True)
    out = {'sel_groups': {}, 'reg_groups': {}, 'stations': {}}
    newp = [parts[g] for g in NEW if g in parts]
    seenp = [parts[g] for g in SEEN if g in parts]
    if newp:
        out['sel_groups']['new'] = summarize(newp, 'elig', PAIRS_SEL)
    if seenp:
        out['sel_groups']['seen'] = summarize(seenp, 'elig', PAIRS_SEL)
    for g, p in parts.items():
        out['sel_groups'][g] = summarize([p], 'elig', PAIRS_SEL)
        out['reg_groups'][g] = summarize([p], 'all', PAIRS_REG)
        A, P = p['A'], p['P']
        for s in np.unique(A['st'][A['test']]):
            m = A['test'] & (A['st'] == s)
            out['stations'][s] = {'region': g, 'n': int(m.sum()), **{k: (None if np.isnan(P[k][m]).all() else round(float(np.nanmean((P[k][m] - A['y'][m]) ** 2)), 4)) for k in KEYS}}
    for gn, r in list(out['sel_groups'].items()) + [('reg:' + k, v) for k, v in out['reg_groups'].items()]:
        print('L', L, gn, r.get('n'), {k: v['brier'] for k, v in r.get('scores', {}).items()}, r.get('ci'), flush=True)
    res['by_lead'][str(L)] = out


def up(L, grp, a, kind='sel_groups'):
    r = res['by_lead'][str(L)][kind].get(grp, {})
    return r.get('ci', {}).get(a, [None, None])[1]


res['decision'] = {
    'main_SEL_lt_REG_new': all((up(L, 'new', 'SEL−REG') or 1) < 0 for L in LEADS),
    'sub1_SEL_lt_CTY_new': all((up(L, 'new', 'SEL−CTY') or 1) < 0 for L in LEADS),
    'seen_SEL_lt_REG': all((up(L, 'seen', 'SEL−REG') or 1) < 0 for L in LEADS),
    'sub2_REG_lt_CUR': {g: all((up(L, g, 'REG−CUR', 'reg_groups') or 1) < 0 for L in LEADS) for g in NEW + SEEN},
}
print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_hc22.json'), 'w'), indent=1, ensure_ascii=False)
print('done')
