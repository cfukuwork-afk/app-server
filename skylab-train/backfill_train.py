"""SkyLab 学習ジョブ（GitHub Actions で実行）
1) Open-Meteo Previous Runs API から「当時出ていた予報」（1〜5日前に出た予報）を4モデル分取得
2) Iowa Environmental Mesonet の METAR 過去データから実況を取得
3) 時刻で突き合わせ、前半期間で学習・後半期間で検証（期間で分けるので未来の情報は混ざらない）
4) 単一モデル／単純平均／SkyLab 重み付け（blend）／勾配ブースティング（GBM）の誤差を比べ results/ に保存
"""
import csv, gzip, io, json, math, os, sys, time, urllib.parse, urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
sys.path.insert(0, os.path.dirname(__file__))
from blend import Blender, Sample, evaluate

START = os.environ.get('START', '2024-03-01')
END = os.environ.get('END') or (datetime.now(timezone.utc) - timedelta(days=2)).date().isoformat()
SPLIT = os.environ.get('SPLIT', '2025-09-01')          # これより前で学習、以後で検証
STATIONS = os.environ.get('STATIONS', 'EGSC,EGLL,EGPH,EGPB,EGCC,EGGD,EGAA,EGPD,EGBB,EGNT,EGHH,EGPK').split(',')
MODELS = os.environ.get('MODELS', 'ecmwf_ifs025,gfs_seamless,icon_seamless,ukmo_seamless').split(',')
# REQUIRE：比べる相手のモデルが出ている時刻だけに絞る（取得はするが、学習・平均には使わない）。条件をそろえた比較用
REQUIRE = os.environ.get('REQUIRE', '')
FETCH = MODELS + ([REQUIRE] if REQUIRE and REQUIRE not in MODELS else [])
LEADS = [int(x) for x in os.environ.get('LEADS', '1,2,3,5').split(',')]
VARS = {'temperature_2m': 'tmpc', 'wind_speed_10m': 'wind_ms'}
# CLOUD_ONLY=1：雲量だけ取る（晴れ間の実験用。Open-Meteo の重み付き呼び出し数が約 4 分の 1 になる）
CLOUD_ONLY = os.environ.get('CLOUD_ONLY', '0') == '1'
if CLOUD_ONLY:
    VARS = {}
# CLOUD_LAYERS=1：下層・中層・上層の雲量も取る（H-C6 の実験用。crow の各行に lay として入る）
EXTRA_CLOUD = ['cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high'] if os.environ.get('CLOUD_LAYERS', '0') == '1' else []
CLOUD = 'cloud_cover'  # 雲は回帰ではなく「晴れ間（BKN/OVC/VV の層がない）」の確率の較正に使う
OUT = os.environ.get('OUT', 'results')
os.makedirs(OUT + '/cache', exist_ok=True)
log = open(OUT + '/log.txt', 'a')
def say(*a):
    print(*a); print(*a, file=log); log.flush()

def get(url, tries=int(os.environ.get('GET_TRIES', '4'))):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'SkyLab research'}), timeout=120) as r:
                b = r.read()
                return gzip.decompress(b) if b[:2] == b'\x1f\x8b' else b
        except Exception as e:
            # 429（回数制限）のときは長く待つ。GET_TRIES で回数を増やせる
            w = min(600, 60 * (i + 1)) if '429' in str(e) else 10 * (i + 1)
            say('retry', i, url[:120], e, 'wait', w); time.sleep(w)
    raise RuntimeError('failed ' + url)

def cached(name, url):
    p = f'{OUT}/cache/{name}'
    if os.path.exists(p):
        return open(p, 'rb').read()
    b = get(url); open(p, 'wb').write(b); return b

# 観測点の座標（IEM のメタデータ）
# NETWORKS：IEM の観測網（国ごと）。複数指定で世界の空港をまとめて扱う
NETWORKS = os.environ.get('NETWORKS', 'GB__ASOS').split(',')
coords = {}
for nw in NETWORKS:
    try:
        meta = json.loads(cached(f'{nw}.json', f'https://mesonet.agron.iastate.edu/geojson/network/{nw}.geojson'))
        coords.update({f['properties']['sid']: f['geometry']['coordinates'] for f in meta['features']})
    except Exception as e:
        say('network skip', nw, e)
STATIONS = [s for s in STATIONS if s in coords]
say('stations', STATIONS)

# OBS_RAW=1（既定）：METAR の原文も取り、skyc が空の行（CAVOK・NSC・NCD・SKC・CLR）を原文から判定する。0 で 2026-12-04 までの動き
OBS_RAW = os.environ.get('OBS_RAW', '1') == '1'
RAWFIX = {}
_RM = None
def raw_clearish(m):
    """METAR 原文から晴れ間の有無。判定できなければ None"""
    global _RM
    import re
    if _RM is None:
        _RM = (re.compile(r'\b(BKN|OVC)(\d{3}|///)'), re.compile(r'\bVV(\d{3}|///)'), re.compile(r'\b(FEW|SCT)(\d{3}|///)'), re.compile(r'\b(CAVOK|NSC|NCD|SKC|CLR)\b'))
    body = m.split(' RMK')[0].split(' TEMPO')[0].split(' BECMG')[0]
    if _RM[0].search(body) or _RM[1].search(body):
        return 0
    if _RM[2].search(body) or _RM[3].search(body):
        return 1
    return None

def obs(st):
    d0, d1 = datetime.fromisoformat(START), datetime.fromisoformat(END) + timedelta(days=1)
    raw = [('data', 'metar')] if OBS_RAW else []
    q = urllib.parse.urlencode([('station', st), ('data', 'tmpf'), ('data', 'sknt'), ('data', 'skyc1'), ('data', 'skyc2'), ('data', 'skyc3'), ('data', 'skyc4')] + raw + [('tz', 'Etc/UTC'), ('format', 'onlycomma'),
        ('latlon', 'no'), ('missing', 'empty'), ('trace', 'empty'), ('report_type', '3'), ('report_type', '4'),
        ('year1', d0.year), ('month1', d0.month), ('day1', d0.day), ('year2', d1.year), ('month2', d1.month), ('day2', d1.day)])
    txt = cached(f'{"obsm" if OBS_RAW else "obsc"}_{st}_{END}.csv', 'https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?' + q).decode()
    best = {}  # 正時 → (時刻差分, 値)  正時の ±15 分以内で最も近い報告
    for r in csv.DictReader(io.StringIO(txt)):
        try:
            t = datetime.strptime(r['valid'], '%Y-%m-%d %H:%M')
        except Exception:
            continue
        h = (t + timedelta(minutes=30)).replace(minute=0)
        dm = abs((t - h).total_seconds()) / 60
        if dm > 15:
            continue
        v = {}
        if r.get('tmpf'):
            v['tmpc'] = (float(r['tmpf']) - 32) * 5 / 9
        if r.get('sknt'):
            v['wind_ms'] = float(r['sknt']) * 0.514444
        sk = [r.get(f'skyc{i}') or '' for i in range(1, 5)]
        if any(sk):  # 雲の報告がある行だけ。BKN/OVC/VV（空の 5/8 以上）が一つもなければ「晴れ間あり」
            v['clearish'] = 0 if any(x.strip() in ('BKN', 'OVC', 'VV') for x in sk) else 1
        elif OBS_RAW:  # 2026-12-05 修正：CAVOK・NSC などは IEM の skyc が空になり、晴れの報告が落ちていた（欧州で約半数）
            c = raw_clearish(r.get('metar') or '')
            if c is not None:
                v['clearish'] = c; RAWFIX[st] = RAWFIX.get(st, 0) + 1
        if v and (h not in best or dm < best[h][0]):
            best[h] = (dm, v)
    return {h: v for h, (dm, v) in best.items()}

def fcst(st):
    lon, lat = coords[st][:2]
    # リード 0（2026-12-08）：previous-runs API は雲の層（下層・中層・上層）を「previous_dayN」では返さない（全部空）。
    # 接尾辞なしの値（各時刻のいちばん新しい実行＝0〜24 時間先）だけは層が入っているので、LEADS に 0 を入れるとそれを取る
    pd = lambda v, l: v if l == 0 else f'{v}_previous_day{l}'
    hourly = [pd(v, l) for v in list(VARS) + [CLOUD] + EXTRA_CLOUD for l in LEADS]
    out = defaultdict(dict)  # (時刻) → {(var, lead, model): 値}
    d = datetime.fromisoformat(START)
    while d <= datetime.fromisoformat(END):
        e = min(d + timedelta(days=89), datetime.fromisoformat(END))
        q = urllib.parse.urlencode({'latitude': lat, 'longitude': lon, 'hourly': ','.join(hourly), 'models': ','.join(FETCH),
            'start_date': d.date().isoformat(), 'end_date': e.date().isoformat(), 'wind_speed_unit': 'ms', 'timezone': 'GMT'})
        j = json.loads(cached(f'fc_{st}_{d.date()}_{e.date()}' + ('' if len(FETCH) == 4 else '_' + str(len(FETCH))) + ('_c' if CLOUD_ONLY else '') + ('_lay' + ''.join(map(str, LEADS)) if EXTRA_CLOUD else '') + '.json', 'https://previous-runs-api.open-meteo.com/v1/forecast?' + q))
        if 'hourly' not in j:
            say('no hourly', st, d.date(), str(j)[:200])
        else:
            H = j['hourly']
            for i, ts in enumerate(H['time']):
                t = datetime.fromisoformat(ts)
                for v in list(VARS) + [CLOUD] + EXTRA_CLOUD:
                    for l in LEADS:
                        for m in FETCH:
                            x = H.get(f'{pd(v, l)}_{m}')
                            if x and x[i] is not None:
                                out[t][(v, l, m)] = x[i]
        d = e + timedelta(days=1); time.sleep(1)
    return out

def season(t):
    return ['DJF', 'DJF', 'MAM', 'MAM', 'MAM', 'JJA', 'JJA', 'JJA', 'SON', 'SON', 'SON', 'DJF'][t.month - 1]

rows = []  # 1行 = 観測点・時刻・変数・リード
crow = []  # 雲：予報の平均・幅と「晴れ間あり」の実況
for st in STATIONS:
    try:
        O, F = obs(st), fcst(st)
    except Exception as e:
        say('skip', st, e); continue
    n = 0
    for t, fv in F.items():
        if t not in O:
            continue
        for v, ov in VARS.items():
            if ov not in O[t]:
                continue
            for l in LEADS:
                if REQUIRE and fv.get((v, l, REQUIRE)) is None:
                    continue
                fs = {m: fv.get((v, l, m)) for m in MODELS}
                if sum(x is not None for x in fs.values()) < 2:
                    continue
                # cm・wm：同じリードの各モデルの雲量・風速の平均（発行時点で分かる値。H-T5 の「晴れて風の弱い夜」の判定に使う）
                cs = [fv.get((CLOUD, l, m)) for m in MODELS]; cs = [x for x in cs if x is not None]
                ws = [fv.get(('wind_speed_10m', l, m)) for m in MODELS]; ws = [x for x in ws if x is not None]
                rows.append(dict(st=st, t=t, var=v, lead=l, f=fs, y=O[t][ov],
                                 cm=sum(cs) / len(cs) if cs else None, wm=sum(ws) / len(ws) if ws else None)); n += 1
        if 'clearish' in O[t]:
            for l in LEADS:
                if REQUIRE and fv.get((CLOUD, l, REQUIRE)) is None:
                    continue
                fs = [fv.get((CLOUD, l, m)) for m in MODELS]
                fs = [x for x in fs if x is not None]
                if len(fs) >= 2:
                    crow.append(dict(st=st, t=t, lead=l, mean=sum(fs) / len(fs), spread=max(fs) - min(fs), y=O[t]['clearish']))
                    if EXTRA_CLOUD:
                        crow[-1]['lay'] = {(v, m): fv.get((v, l, m)) for v in EXTRA_CLOUD for m in MODELS}
    say(st, 'obs', len(O), 'fc', len(F), 'pairs', n)

split = datetime.fromisoformat(SPLIT)
train = [r for r in rows if r['t'] < split]
test = [r for r in rows if r['t'] >= split]
say('train', len(train), 'test', len(test))

def key(r):
    return (r['st'], season(r['t']), r['lead'], r['var'], r['t'].hour // 6)

result = {'period': {'train': [START, SPLIT], 'test': [SPLIT, END]}, 'stations': STATIONS, 'models': MODELS, 'require': REQUIRE, 'by': {}}
# GBM（sklearn があれば）：各モデルの予報・その差・時刻・季節・リードを特徴量に、実況を直接当てる
try:
    from sklearn.ensemble import HistGradientBoostingRegressor
    import numpy as np
except Exception:
    HistGradientBoostingRegressor = None

for v in VARS:
    for l in LEADS + ['all']:
        tr = [r for r in train if r['var'] == v and (l == 'all' or r['lead'] == l)]
        te = [r for r in test if r['var'] == v and (l == 'all' or r['lead'] == l)]
        if not tr or not te:
            continue
        b = Blender(shrink_n=200).fit(Sample(key(r), r['f'], r['y']) for r in tr)
        ev = evaluate(b, [Sample(key(r), r['f'], r['y']) for r in te])
        if HistGradientBoostingRegressor:
            sts = sorted(STATIONS)
            def X(rs):
                out = []
                for r in rs:
                    f = [r['f'][m] if r['f'][m] is not None else np.nan for m in MODELS]
                    mean = np.nanmean(f)
                    out.append(f + [mean, np.nanstd(f), r['lead'], r['t'].hour, math.sin(2 * math.pi * r['t'].timetuple().tm_yday / 365.25),
                                    math.cos(2 * math.pi * r['t'].timetuple().tm_yday / 365.25), sts.index(r['st'])])
                return np.array(out)
            g = HistGradientBoostingRegressor(max_iter=400, learning_rate=0.05, l2_regularization=1.0, categorical_features=[len(MODELS) + 6], random_state=0)
            g.fit(X(tr), np.array([r['y'] for r in tr]))
            e = g.predict(X(te)) - np.array([r['y'] for r in te])
            ev['skylab_gbm'] = {'rmse': float(np.sqrt(np.mean(e * e))), 'mae': float(np.mean(np.abs(e))), 'n': len(e)}
        result['by'][f'{v}|lead{l}'] = ev
        say(v, l, json.dumps({k: round(x['rmse'], 3) for k, x in ev.items()}))
json.dump(result, open(OUT + '/skill.json', 'w'), indent=1)

# ---- 地点ごとの成績（翌日の気温・風）：どこで効いて、どこで効かないかを見る
per = {}
for st in STATIONS:
    for v in VARS:
        tr = [r for r in train if r['var'] == v and r['lead'] == 1 and r['st'] == st]
        te = [r for r in test if r['var'] == v and r['lead'] == 1 and r['st'] == st]
        if len(tr) < 500 or len(te) < 200:
            continue
        b = Blender(shrink_n=200).fit(Sample(key(r), r['f'], r['y']) for r in tr)
        ev = evaluate(b, [Sample(key(r), r['f'], r['y']) for r in te])
        singles = {m: x['rmse'] for m, x in ev.items() if m in MODELS}
        best = min(singles, key=singles.get) if singles else None
        per.setdefault(st, {'lat': coords[st][1], 'lon': coords[st][0]})[v] = {'best_single': best, 'best_single_rmse': round(singles[best], 3) if best else None,
            'mean_rmse': round(ev['mean_of_models']['rmse'], 3), 'skylab_rmse': round(ev['skylab_blend']['rmse'], 3), 'n_test': len(te)}
json.dump(per, open(OUT + '/per_station.json', 'w'), indent=1)
say('per_station', len(per))

# ---- 雲：予報（4モデル平均の雲量）→「晴れ間あり」の確率の較正表。学習期間で作り、検証期間で Brier スコアを比べる
def brier(ps, ys):
    return sum((p - y) ** 2 for p, y in zip(ps, ys)) / max(1, len(ys))
cal = {'definition': 'clearish = METAR に BKN/OVC/VV の層がない（空の 5/8 以上を覆う雲がない）', 'bins': list(range(0, 101, 10)), 'by_lead': {}}
for l in LEADS:
    tr = [r for r in crow if r['lead'] == l and r['t'] < split]
    te = [r for r in crow if r['lead'] == l and r['t'] >= split]
    if not tr or not te:
        continue
    tab = []
    for b in range(10):
        lo, hi = b * 10, b * 10 + 10
        sel = [r['y'] for r in tr if lo <= r['mean'] < hi or (b == 9 and r['mean'] == 100)]
        tab.append({'lo': lo, 'hi': hi, 'n': len(sel), 'p': (sum(sel) + 1) / (len(sel) + 2)})  # ラプラス補正
    # 単調にする（雲量予報が多いほど晴れ間の確率は下がるはず）：隣と平均して逆転を消す
    ps = [x['p'] for x in tab]
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = tab[i]['n'] + 1, tab[i + 1]['n'] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    for x, p in zip(tab, ps):
        x['p'] = round(p, 4)
    pick = lambda m: ps[min(9, int(m // 10))]
    ys = [r['y'] for r in te]
    raw = [1 - r['mean'] / 100 for r in te]
    clim = sum(r['y'] for r in tr) / len(tr)
    cal['by_lead'][str(l)] = {'table': tab, 'test_n': len(te), 'brier_calibrated': round(brier([pick(r['mean']) for r in te], ys), 4),
                              'brier_raw_cloudcover': round(brier(raw, ys), 4), 'brier_climatology': round(brier([clim] * len(ys), ys), 4), 'climatology': round(clim, 4)}
    say('cloud lead', l, json.dumps({k: v for k, v in cal['by_lead'][str(l)].items() if k != 'table'}))
json.dump(cal, open(OUT + '/cloud_calibration.json', 'w'), indent=1)
