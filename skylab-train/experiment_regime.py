"""SkyLab 実験：H-T4（データの少ない地点は地域の補正へ寄せる）・H-T5（晴れて風の弱い夜の補正）・H-T2（GBM の特徴量追加）
・H-V1（日単位ブロックのブートストラップで差の 95% 信頼区間）

データの取得は backfill_train.py と同じ（そのファイルの「取得〜突き合わせ」部分をそのまま実行する）。
学習は SPLIT より前、検証は SPLIT 以後だけ。比較相手：最良の単一モデル・単純平均・今の SkyLab（地点×季節×リード×時間帯の重み付け）。
"""
import json, math, os, random, sys
from collections import defaultdict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, 'backfill_train.py'), encoding='utf-8').read()
src = src[:src.index('split = datetime.fromisoformat(SPLIT)')]  # 取得と突き合わせだけ（評価部分は実行しない）
G = {'__file__': os.path.join(HERE, 'backfill_train.py'), '__name__': 'bt'}
exec(compile(src, 'backfill_train.py', 'exec'), G)
rows, MODELS, STATIONS, coords, say, OUT, season = G['rows'], G['MODELS'], G['STATIONS'], G['coords'], G['say'], G['OUT'], G['season']
split = datetime.fromisoformat(G['SPLIT'])
REGION = os.environ.get('REGION', 'region')


def sun_elev(lat, lon, t):
    """簡易の太陽高度（度）。昼夜の判定用（誤差 1° 程度で十分）"""
    d = t.timetuple().tm_yday
    g = 2 * math.pi / 365 * (d - 1 + (t.hour - 12) / 24)
    decl = 0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g) - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g)
    eqt = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g) - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    tst = t.hour * 60 + t.minute + eqt + 4 * lon
    ha = math.radians(tst / 4 - 180)
    la = math.radians(lat)
    return math.degrees(math.asin(max(-1, min(1, math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(ha)))))


for r in rows:
    lon, lat = coords[r['st']][:2]
    r['sun'] = sun_elev(lat, lon, r['t'])
    night = r['sun'] < 0
    cm, wm = r.get('cm'), r.get('wm')
    cc = 'c?' if cm is None else ('clr' if cm < 30 else ('mid' if cm < 70 else 'ovc'))
    wc = 'w?' if wm is None else ('calm' if wm < 3 else 'wind')
    r['regime'] = ('N' if night else 'D') + cc + wc
    r['ccn'] = night and cc == 'clr' and wc == 'calm'   # 晴れて風の弱い夜

train = [r for r in rows if r['t'] < split]
test = [r for r in rows if r['t'] >= split]
say('experiment train', len(train), 'test', len(test))
ntrain_st = defaultdict(int)
for r in train:
    if r['lead'] == 1 and r['var'] == 'temperature_2m':
        ntrain_st[r['st']] += 1


class Hier:
    """階層つきの縮小推定：細かい区分 → 粗い区分 → 全体 の順に、件数が少ないほど上の段の値へ寄せる。
    chain(r) は細かい順のキーの列を返す。各モデルのバイアスと（バイアスを引いた）誤差分散を推定し、逆分散で重み付け。"""
    def __init__(self, chain, shrink=200.0):
        self.chain, self.k = chain, shrink

    def fit(self, rs):
        self.acc = defaultdict(lambda: [0.0, 0.0, 0])
        self.tot = defaultdict(lambda: [0.0, 0.0, 0])
        for r in rs:
            ks = self.chain(r)
            for m, f in r['f'].items():
                if f is None:
                    continue
                e = f - r['y']
                for a in [self.acc[(k, m)] for k in ks] + [self.tot[m]]:
                    a[0] += e; a[1] += e * e; a[2] += 1
        return self

    def est(self, ks, m):
        tb, ts, tn = self.tot[m]
        if tn == 0:
            return None
        b, s = tb / tn, ts / tn
        for k in reversed(ks):  # 粗い段から順に細かくしていく
            x = self.acc.get((k, m))
            if not x or x[2] == 0:
                continue
            a = x[2] / (x[2] + self.k)
            b, s = a * x[0] / x[2] + (1 - a) * b, a * x[1] / x[2] + (1 - a) * s
        return b, s

    def predict(self, r):
        ks = self.chain(r)
        num = den = 0.0
        for m, f in r['f'].items():
            if f is None:
                continue
            bs = self.est(ks, m)
            if bs is None:
                continue
            b, s = bs
            w = 1.0 / max(s - b * b, 1e-9)
            num += w * (f - b); den += w
        return num / den if den else None


def h6(r):
    return r['t'].hour // 6


chains = {
    # 今の SkyLab と同じ区分（地点×季節×リード×変数×時間帯 → 全体）
    'base': lambda r: [(r['st'], season(r['t']), r['lead'], r['var'], h6(r))],
    # H-T4：地点の区分の上に「地域」の区分を挟む（地点のデータが少ないと地域の値に寄る）
    't4_region': lambda r: [(r['st'], season(r['t']), r['lead'], r['var'], h6(r)), ('R', season(r['t']), r['lead'], r['var'], h6(r)), ('R', r['lead'], r['var'])],
    # H-T5：天気の型（昼夜 × 雲量予報 3 区分 × 風予報 2 区分）を最も細かい段に足す
    't5_regime': lambda r: [(r['st'], season(r['t']), r['lead'], r['var'], h6(r), r['regime']), (r['st'], season(r['t']), r['lead'], r['var'], h6(r)), ('R', r['lead'], r['var'], r['regime'])],
    't4t5': lambda r: [(r['st'], season(r['t']), r['lead'], r['var'], h6(r), r['regime']), (r['st'], season(r['t']), r['lead'], r['var'], h6(r)),
                      ('R', season(r['t']), r['lead'], r['var'], h6(r), r['regime']), ('R', season(r['t']), r['lead'], r['var'], h6(r)), ('R', r['lead'], r['var'], r['regime']), ('R', r['lead'], r['var'])],
    # H-T5 の別案：細かい区分の上の段を「地点×天気の型（季節・時間帯をまとめる）」にする（型ごとの件数を多くとれる）
    't5_flat': lambda r: [(r['st'], season(r['t']), r['lead'], r['var'], h6(r), r['regime']), (r['st'], r['lead'], r['var'], r['regime']), ('R', r['lead'], r['var'], r['regime'])],
}

preds = defaultdict(dict)  # 変種 → id(r) → 予測
for name, ch in chains.items():
    for v in ('temperature_2m', 'wind_speed_10m'):
        h = Hier(ch).fit([r for r in train if r['var'] == v])
        for r in test:
            if r['var'] == v:
                p = h.predict(r)
                if p is not None:
                    preds[name][id(r)] = p
        if name == 'base':
            # GBM の学習用に、学習期間の base の予測も持っておく（残差を学習させる）
            for r in train:
                if r['var'] == v:
                    r['base_in'] = h.predict(r)
    say('fitted', name)

# H-T2：base の残差を GBM で学習（特徴量：各モデルと平均の差・幅・雲量/風の予報・太陽高度・時刻・季節・リード・地点）
try:
    import numpy as np
    from sklearn.ensemble import HistGradientBoostingRegressor
    sts = sorted(STATIONS)

    def X(rs):
        out = []
        for r in rs:
            f = [r['f'].get(m) for m in MODELS]
            f = [np.nan if x is None else x for x in f]
            mu = np.nanmean(f)
            doy = r['t'].timetuple().tm_yday
            out.append([x - mu for x in f] + [mu, np.nanstd(f), np.nan if r.get('cm') is None else r['cm'], np.nan if r.get('wm') is None else r['wm'],
                        r['sun'], r['lead'], r['t'].hour, math.sin(2 * math.pi * doy / 365.25), math.cos(2 * math.pi * doy / 365.25), sts.index(r['st'])])
        return np.array(out, dtype=float)
    for v in ('temperature_2m', 'wind_speed_10m'):
        tr = [r for r in train if r['var'] == v and r.get('base_in') is not None]
        te = [r for r in test if r['var'] == v and id(r) in preds['base']]
        g = HistGradientBoostingRegressor(max_iter=300, learning_rate=0.05, max_leaf_nodes=31, min_samples_leaf=200, l2_regularization=1.0,
                                          categorical_features=[len(MODELS) + 9], random_state=0)
        g.fit(X(tr), np.array([r['y'] - r['base_in'] for r in tr]))
        corr = g.predict(X(te))
        for r, c in zip(te, corr):
            preds['t2_gbm_resid'][id(r)] = preds['base'][id(r)] + float(c)
    say('fitted gbm')
except Exception as e:
    say('gbm skipped', e)


def summarize(sel, label):
    """sel の行について、各変種・単純平均・単一モデルの RMSE と、base との差の 95% 信頼区間（日単位ブロックのブートストラップ）"""
    sel = [r for r in sel if id(r) in preds['base']]
    if len(sel) < 100:
        return None
    out = {'n': len(sel)}
    singles = {}
    for m in MODELS:
        e = [(r['f'][m] - r['y']) ** 2 for r in sel if r['f'].get(m) is not None]
        if e:
            singles[m] = math.sqrt(sum(e) / len(e))
    if singles:
        bm = min(singles, key=singles.get)
        out['best_single'] = [bm, round(singles[bm], 4)]
    mean_e = []
    for r in sel:
        vals = [x for x in r['f'].values() if x is not None]
        mean_e.append((sum(vals) / len(vals) - r['y']) ** 2)
    out['mean_of_models'] = round(math.sqrt(sum(mean_e) / len(mean_e)), 4)
    day_of = [r['t'].date() for r in sel]
    days = sorted(set(day_of))
    di = {d: i for i, d in enumerate(days)}
    base_se = [(preds['base'][id(r)] - r['y']) ** 2 for r in sel]
    for name in preds:
        if not all(id(r) in preds[name] for r in sel):
            continue
        se = [(preds[name][id(r)] - r['y']) ** 2 for r in sel]
        rm = math.sqrt(sum(se) / len(se))
        res = {'rmse': round(rm, 4)}
        if name != 'base':
            # 日ごとに二乗誤差の和と件数を集め、日を復元抽出して RMSE の差（変種 − base）の分布を作る
            A = [[0.0, 0.0, 0] for _ in days]
            for s1, s0, d in zip(se, base_se, day_of):
                a = A[di[d]]; a[0] += s1; a[1] += s0; a[2] += 1
            rnd = random.Random(0)
            diffs = []
            for _ in range(1000):
                s1 = s0 = n = 0
                for _ in range(len(days)):
                    a = A[rnd.randrange(len(days))]
                    s1 += a[0]; s0 += a[1]; n += a[2]
                diffs.append(math.sqrt(s1 / n) - math.sqrt(s0 / n))
            diffs.sort()
            res['diff_vs_base'] = round(rm - math.sqrt(sum(base_se) / len(base_se)), 4)
            res['ci95'] = [round(diffs[25], 4), round(diffs[974], 4)]
        out[name] = res
    say(label, json.dumps(out))
    return out


result = {'region': REGION, 'stations': STATIONS, 'period': {'train': [G['START'], G['SPLIT']], 'test': [G['SPLIT'], G['END']]},
          'n_train_lead1_temp': dict(ntrain_st), 'overall': {}, 'per_station': {}, 'clear_calm_night': {}}
for v in ('temperature_2m', 'wind_speed_10m'):
    for l in (1, 5, 'all'):
        sel = [r for r in test if r['var'] == v and (l == 'all' or r['lead'] == l)]
        result['overall'][f'{v}|lead{l}'] = summarize(sel, f'{v} lead{l}')
        result['clear_calm_night'][f'{v}|lead{l}'] = summarize([r for r in sel if r['ccn']], f'{v} lead{l} clear-calm-night')
    for st in STATIONS:
        sel = [r for r in test if r['var'] == v and r['lead'] == 1 and r['st'] == st]
        result['per_station'].setdefault(st, {})[v] = summarize(sel, f'{st} {v} lead1')
        sel = [r for r in sel if r['ccn']]
        result['per_station'][st][v + '|ccn'] = summarize(sel, f'{st} {v} lead1 ccn')
json.dump(result, open(os.path.join(OUT, 'regime.json'), 'w'), indent=1, default=str)
say('done')
