"""リードごとの誤差の点検（2026-12-21）
H-T10 の結果で、米国の「晴れて風の弱い夜」は翌日（リード1）の 3 モデル平均の RMSE（1.886℃）が 2 日先（1.580℃）より悪かった。
普通は先ほど悪くなるので、(1) 天気の型をリードごとに決めているため行の集合が違う効果か、(2) どれかのモデルのリード1の過去予報の不具合かを分ける。
trow-*（experiment_temp_pool.py の dump）だけを使う。予報の当たり外れから何かを当てはめることはしない（点検のみ）。
"""
import glob, gzip, json, math, os
from collections import defaultdict

DUMPS = os.environ.get('DUMPS', 'dumps')
OUT = os.environ.get('OUT', 'out')
os.makedirs(OUT, exist_ok=True)
res = {}


def stat(errs):
    n = len(errs)
    if n == 0:
        return None
    return {'n': n, 'bias': round(sum(errs) / n, 3), 'rmse': round(math.sqrt(sum(e * e for e in errs) / n), 3)}


for p in sorted(glob.glob(DUMPS + '/**/trow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    rg, models = d['region'], d['models']
    by = defaultdict(list)          # (集合, リード, 変種) → 誤差
    ccn_at = defaultdict(dict)      # (空港, 時刻) → {リード: 型}
    rows = []
    for r in d['test']:
        st, t, k1, y, fs = r[0], r[1], r[2], r[3], r[4:]
        seas, lead, var, h6, regime = k1.split('|')
        if var != 'temperature_2m':
            continue
        lead = int(lead)
        ccn_at[(st, t)][lead] = regime
        rows.append((st, t, lead, h6, regime, y, fs))
    for st, t, lead, h6, regime, y, fs in rows:
        fv = [x for x in fs if x is not None]
        m3 = sum(fv) / len(fv)
        regs = ccn_at[(st, t)]
        both = all(regs.get(L) == 'Nclrcalm' for L in (1, 2, 3))
        anyc = any(regs.get(L) == 'Nclrcalm' for L in (1, 2, 3))
        for name, ok in (('all', True), ('ccn_own', regime == 'Nclrcalm'), ('ccn_all3', both), ('ccn_any', anyc),
                         ('night', regime.startswith('N'))):
            if not ok:
                continue
            by[(name, lead, 'mean3')].append(m3 - y)
            for m, x in zip(models, fs):
                if x is not None:
                    by[(name, lead, m)].append(x - y)
            if name in ('all', 'ccn_own'):
                by[(name + '_h' + h6, lead, 'mean3')].append(m3 - y)
                by[(name + '_' + st, lead, 'mean3')].append(m3 - y)
    out = {}
    for (name, lead, v), e in sorted(by.items()):
        out.setdefault(name, {}).setdefault(f'lead{lead}', {})[v] = stat(e)
    # 同じ時刻でリードごとに型が変わる割合
    tr = defaultdict(int)
    for regs in ccn_at.values():
        tr[''.join('C' if regs.get(L) == 'Nclrcalm' else '-' for L in (1, 2, 3))] += 1
    out['ccn_pattern_L1L2L3'] = dict(tr)
    res[rg] = out
    for name in ('all', 'night', 'ccn_own', 'ccn_all3', 'ccn_any'):
        for L in (1, 2, 3):
            print(rg, name, L, json.dumps(out.get(name, {}).get(f'lead{L}')), flush=True)
    print(rg, 'pattern', json.dumps(dict(tr)), flush=True)
json.dump(res, open(os.path.join(OUT, 'ht10_diag_leads.json'), 'w'), indent=1)
