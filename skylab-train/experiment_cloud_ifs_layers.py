"""SkyLab 実験（H-C11）：ECMWF IFS の「単独実行」（Open-Meteo Single Runs API、2024-03-14 から全予報時間を保存）の
層別の雲量を使うと、1〜3 日先の晴れ間の確率が、今アプリにある地域の表（全雲量、3 モデル）より当たるか。

背景：H-C6（2026-12-09/11）で層の表は 0〜6 時間先で大きく効いた（英国 0.2019→0.1854）が、previous-runs API は
「N 日前の実行」の層の雲を返さないため 1 日先以上を検証できなかった。Single Runs API なら ECMWF の層が過去の任意の実行で取れる。

MODE=probe ：API の形（モデル名・層の有無・複数地点）を確かめる
MODE=fetch ：地域の空港ごとに、STEP 日おきの 00Z 実行の雲（全・下・中・上）を 1〜4 日先まで取る → ifs_<region>.json.gz
MODE=eval  ：experiment_cloud_pool.py の書き出し（ctr-*：地点・時刻・リード・晴れ間・3 モデルの全雲量）と突き合わせて比べる
  リード L 日の行（時刻 t）には、日付(t) − L 日の 00Z 実行の値を当てる（予報時間 24L〜24L+23 時間。
  previous-runs の「N 日前」（約 24L 時間前の最新の実行）より平均で少し長いので、層の表に不利な側）

比べるもの（同じ行・検証期間 SPLIT 以後）
  DEP      ：今アプリにある地域の表（calibration.json の regional：3 モデルの全雲量を各モデル較正→平均→再較正）
  I_tot    ：IFS（9km）の全雲量 1 つの表（その地域の学習期間）
  I_2d     ：IFS の「下層＋中層（1−(1−低)(1−中)）10 区分 × 上層 3 区分（<30, 30〜70, ≥70）」の表
  B4L      ：3 モデルの全雲量の表 ＋ IFS の 2D 表 の 4 つを平均 → 等張回帰で再較正（今の方式に層を 1 つ足したもの）
  B4L_loso ：B4L をその空港を除いた同じ地域の空港で作る（空港以外の地点での成績の代わり）＝ 主に見るもの
  climatology：空港×月の晴れ間の割合（学習期間、任意の地点では使えない参考）

VARIANT=hc13（H-C13、2026-12-14 事前登録）：IFS の表を「下層 10 区分 × 中層 2 区分（<30, ≥30）× 上層 3 区分」の 3D にした
  I_3d／B4M（3 モデルの全雲量の表＋IFS 3D 表を平均→再較正）／B4M_loso を足し、B4M_loso − B4L_loso（今アプリにある sky-1.7.0 の方式）の
  95% 区間を出す。採用条件：地域ごとに区間の上限が 1・2・3 日先のすべてで 0 未満 → その地域だけ B4M に替える候補。
  H-C13 の「支持」は日本で条件を満たし、かつ他の地域で悪化しない（区間の上限 +0.002 以下）こと。

事前に決めた採用条件（2026-12-12、結果を見る前。BENCHMARK_RESULTS.md にも記録）：
  地域ごとに、B4L_loso − DEP の 95% 区間（日単位ブロックのブートストラップ 1000 回）の上限が 1・2・3 日先のすべてで 0 未満
  → その地域で、6 時間より先 3 日先までに B4L の表を使う「採用候補」。エンジンの変更（ECMWF の層の取得）が要るので、
    テストを足してから入れる。満たさない地域は今のまま。
"""
import gzip, json, os, sys, time, urllib.parse, urllib.request
from datetime import date, datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get('OUT', 'out')
MODE = os.environ.get('MODE', 'probe')
API = 'https://single-runs-api.open-meteo.com/v1/forecast'
VARS = ['cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high']
IFS = os.environ.get('IFS_MODEL', 'ecmwf_ifs')


def get(params, tries=8):
    url = API + '?' + urllib.parse.urlencode(params)
    for i in range(tries):
        try:
            return json.loads(urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'SkyLab research (non-commercial)'}), timeout=180).read())
        except urllib.error.HTTPError as e:
            body = e.read()[:300]
            if e.code == 400:
                return {'error': True, 'status': 400, 'reason': body.decode('utf-8', 'replace')}
            wait = 65 if e.code == 429 else 10 * (i + 1)
            print('HTTP', e.code, body[:120], 'wait', wait, flush=True); time.sleep(wait)
        except Exception as e:
            print('ERR', str(e)[:120], flush=True); time.sleep(10 * (i + 1))
    return None


if MODE == 'probe':
    for m in ('ecmwf_ifs', 'ecmwf_ifs025', 'ecmwf_ifs_hres_9km', 'icon_seamless'):
        for run in ('2024-06-01T00:00', '2025-10-01T00:00'):
            j = get({'latitude': '51.47,48.35', 'longitude': '-0.45,11.79', 'hourly': ','.join(VARS), 'models': m, 'run': run, 'forecast_days': 4, 'timezone': 'GMT'}, tries=2)
            if j is None:
                print(m, run, 'None'); continue
            if isinstance(j, dict) and j.get('error'):
                print(m, run, 'ERROR', j.get('reason')); continue
            js = j if isinstance(j, list) else [j]
            for k in js:
                H = k.get('hourly', {})
                print(m, run, 'pts', len(js), 'elev', k.get('elevation'), {v: (sum(x is not None for x in H.get(v, [])), H.get(v, [None] * 30)[24:27]) for v in VARS}, 'first', H.get('time', [''])[0], 'n', len(H.get('time', [])))
    sys.exit(0)

if MODE == 'fetch':
    region = os.environ['REGION']
    import glob
    dump = json.load(gzip.open(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)[0], 'rt'))
    coords = {s: v[:2] for s, v in dump['coords'].items()}  # {st: [lon, lat]}
    print('coords', coords, 'dump end', dump['end'], flush=True)
    start = date.fromisoformat(os.environ.get('START', '2024-03-16'))
    end = min(date.fromisoformat(dump['end']), date.fromisoformat(os.environ.get('END', '2026-12-10')))
    step = int(os.environ.get('STEP', '3'))
    sts = sorted(coords)
    path = os.path.join(OUT, f'ifs_{region}.json.gz')
    os.makedirs(OUT, exist_ok=True)
    data = {}
    d = start; nreq = 0; t0 = time.time()
    while d <= end:
        j = get({'latitude': ','.join(str(coords[s][1]) for s in sts), 'longitude': ','.join(str(coords[s][0]) for s in sts),
                 'hourly': ','.join(VARS), 'models': IFS, 'run': d.isoformat() + 'T00:00', 'forecast_days': 4, 'timezone': 'GMT'})
        nreq += 1
        if j is None or (isinstance(j, dict) and j.get('error')):
            print('skip', d, (j or {}).get('reason') if isinstance(j, dict) else None, flush=True)
        else:
            js = j if isinstance(j, list) else [j]
            for s, k in zip(sts, js):
                H = k['hourly']
                data.setdefault(s, {})[d.isoformat()] = [H[v][:96] for v in VARS]
        # 無料枠（1 分 600・1 時間 5000 回、地点数で数える）を守る
        calls = nreq * len(sts)
        el = time.time() - t0
        need = calls / 4500 * 3600
        if need > el:
            time.sleep(min(need - el, 30))
        if nreq % 50 == 0:
            print(region, d, 'req', nreq, 'calls', calls, 'elapsed', int(el), flush=True)
        d += timedelta(days=step)
    with gzip.open(path, 'wt') as f:
        json.dump({'region': region, 'model': IFS, 'vars': VARS, 'step': step, 'data': data}, f)
    print('saved', path, {s: len(v) for s, v in data.items()})
    sys.exit(0)

# ---------------- MODE=eval ----------------
import glob, math
import numpy as np
from sklearn.isotonic import IsotonicRegression

APP_MODELS = ['ecmwf_ifs025', 'icon_seamless', 'gfs_seamless']
HB = [30, 70]
MB = [30]
VARIANT = os.environ.get('VARIANT', '')
cur = json.load(open(os.path.join(HERE, '..', 'apps', 'skylab', 'calibration.json')))
DEP = (cur.get('regional') or {}).get('regions', {})
LEADS = [int(x) for x in os.environ.get('LEADS', '1,2,3').split(',')]

D = {}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt')); D[d['region']] = d
I = {}
for p in sorted(glob.glob(os.environ.get('IFSDIR', 'ifs') + '/**/ifs_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt')); I[d['region']] = d
REG = [g for g in D if g in I]
print('regions', REG, flush=True)
split = datetime.fromisoformat(next(iter(D.values()))['split'])


def bin_table(xs, ys):
    s = np.zeros(10); n = np.zeros(10)
    b = np.minimum(9, (np.asarray(xs) // 10).astype(int))
    np.add.at(s, b, ys); np.add.at(n, b, 1)
    ps = (s + 1) / (n + 2)
    for _ in range(20):
        for i in range(9):
            if ps[i + 1] > ps[i]:
                w0, w1 = n[i] + 1, n[i + 1] + 1
                ps[i] = ps[i + 1] = (ps[i] * w0 + ps[i + 1] * w1) / (w0 + w1)
    return ps


def apply_tab(ps, xs):
    return ps[np.minimum(9, (np.clip(np.asarray(xs), 0, 100) // 10).astype(int))]


def hb(h):
    return np.digitize(h, HB)


def tab2d(lm, h, y):
    return [bin_table(lm[hb(h) == k], y[hb(h) == k]) for k in range(3)]


def apply2d(T, lm, h):
    out = np.empty(len(lm)); k = hb(h)
    for i in range(3):
        m = k == i
        out[m] = apply_tab(T[i], lm[m])
    return out


def tab3d(lo, mi, h, y):
    k = np.digitize(mi, MB) * 3 + hb(h)
    return [bin_table(lo[k == i], y[k == i]) for i in range(6)]


def apply3d(T, lo, mi, h):
    out = np.empty(len(lo)); k = np.digitize(mi, MB) * 3 + hb(h)
    for i in range(6):
        m = k == i
        out[m] = apply_tab(T[i], lo[m])
    return out


def arr(g, L):
    rows = D[g]['rows']; data = I[g]['data']
    out = []
    for r in rows:
        if r[2] != L or sum(x is not None for x in r[4:7]) < 2:
            continue
        t = datetime.fromisoformat(r[1])
        run = (t.date() - timedelta(days=L)).isoformat()
        v = data.get(r[0], {}).get(run)
        if not v:
            continue
        k = 24 * L + t.hour
        if k >= len(v[0]) or any(v[j][k] is None for j in range(4)):
            continue
        out.append((r, t, [v[j][k] for j in range(4)]))
    X = np.array([[np.nan if x is None else x for x in r[4:7]] for r, _, _ in out], float).reshape(-1, 3)
    Z = np.array([z for _, _, z in out], float).reshape(-1, 4)
    lm = 100 - (100 - Z[:, 1]) * (100 - Z[:, 2]) / 100
    return dict(X=X, tot=Z[:, 0], lm=lm, lo=Z[:, 1], mi=Z[:, 2], hi=Z[:, 3], y=np.array([r[3] for r, _, _ in out], float),
                st=np.array([r[0] for r, _, _ in out]), test=np.array([t >= split for _, t, _ in out], bool),
                day=np.array([t.date().toordinal() for _, t, _ in out]), mon=np.array([t.month for _, t, _ in out]))


def dep_predict(g, X, L):
    t = DEP.get(g, {}).get('by_lead', {}).get(str(L))
    if not t:
        ps = np.array([r['p'] for r in cur['by_lead'][str(L)]['table']])
        return apply_tab(ps, np.nanmean(X, 1)), 'cur'
    P = np.full(X.shape, np.nan)
    for j, m in enumerate(APP_MODELS):
        ok = ~np.isnan(X[:, j])
        P[ok, j] = apply_tab(np.array(t['models'][m]), X[ok, j])
    return np.interp(np.nanmean(P, 1), t['recal']['x'], t['recal']['y']), 'regional'


class B4L:
    three = False

    def __init__(self, A, m):
        X, y = A['X'][m], A['y'][m]
        self.tabs = [bin_table(X[~np.isnan(X[:, j]), j], y[~np.isnan(X[:, j])]) for j in range(3)]
        self.t2 = tab3d(A['lo'][m], A['mi'][m], A['hi'][m], y) if self.three else tab2d(A['lm'][m], A['hi'][m], y)
        self.iso = IsotonicRegression(y_min=0, y_max=1, out_of_bounds='clip').fit(self._mean(A, m), y)

    def _mean(self, A, m):
        X = A['X'][m]
        P = np.full((len(X), 4), np.nan)
        for j, tab in enumerate(self.tabs):
            ok = ~np.isnan(X[:, j]); P[ok, j] = apply_tab(tab, X[ok, j])
        P[:, 3] = apply3d(self.t2, A['lo'][m], A['mi'][m], A['hi'][m]) if self.three else apply2d(self.t2, A['lm'][m], A['hi'][m])
        return np.nanmean(P, 1)

    def predict(self, A, m):
        return self.iso.predict(self._mean(A, m))

    def export(self, n):
        lay = {'high_bins': HB, 'tables': [[round(float(p), 4) for p in t] for t in self.t2]}
        if self.three:
            lay = {'x': 'low', 'mid_bins': MB, 'high_bins': HB, 'index': 'mid_bin*3+high_bin', 'tables': lay['tables']}
        return {'models': {mm: [round(float(p), 4) for p in t] for mm, t in zip(APP_MODELS, self.tabs)},
                'ifs_layered' + ('_3d' if self.three else ''): lay,
                'recal': {'x': [round(float(v), 4) for v in self.iso.X_thresholds_], 'y': [round(float(v), 4) for v in self.iso.y_thresholds_]}, 'n_train': int(n)}


class B4M(B4L):
    three = True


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


res = {'split': split.isoformat(), 'ifs_model': next(iter(I.values()))['model'], 'regions': {}}
tables = {}
for g in REG:
    res['regions'][g] = {}
    for L in LEADS:
        A = arr(g, L)
        tr, te = ~A['test'], A['test']
        if tr.sum() < 500 or te.sum() < 500:
            print(g, L, 'too few', tr.sum(), te.sum()); continue
        y = A['y'][te]
        P = {}
        P['DEP'], kind = dep_predict(g, A['X'][te], L)
        P['I_tot'] = apply_tab(bin_table(A['tot'][tr], A['y'][tr]), A['tot'][te])
        P['I_2d'] = apply2d(tab2d(A['lm'][tr], A['hi'][tr], A['y'][tr]), A['lm'][te], A['hi'][te])
        b = B4L(A, tr); P['B4L'] = b.predict(A, te)
        tables.setdefault(g, {})[str(L)] = b.export(tr.sum())
        lo = np.full(len(A['y']), np.nan)
        for s in np.unique(A['st']):
            mtr = tr & (A['st'] != s); mte = A['st'] == s
            if mtr.sum() > 500:
                lo[mte] = B4L(A, mtr).predict(A, mte)
        P['B4L_loso'] = lo[te]
        if VARIANT == 'hc13':
            P['I_3d'] = apply3d(tab3d(A['lo'][tr], A['mi'][tr], A['hi'][tr], A['y'][tr]), A['lo'][te], A['mi'][te], A['hi'][te])
            bm = B4M(A, tr); P['B4M'] = bm.predict(A, te)
            tables.setdefault(g, {})[str(L) + '_B4M'] = bm.export(tr.sum())
            lo2 = np.full(len(A['y']), np.nan)
            for s in np.unique(A['st']):
                mtr = tr & (A['st'] != s); mte = A['st'] == s
                if mtr.sum() > 500:
                    lo2[mte] = B4M(A, mtr).predict(A, mte)
            P['B4M_loso'] = lo2[te]
        cl = {}
        for s, mo, yy in zip(A['st'][tr], A['mon'][tr], A['y'][tr]):
            c = cl.setdefault((s, mo), [0, 0]); c[0] += yy; c[1] += 1
        P['climatology'] = np.array([(cl.get((s, mo), [0, 0])[0] + 1) / (cl.get((s, mo), [0, 0])[1] + 2) for s, mo in zip(A['st'][te], A['mon'][te])])
        ok = ~np.isnan(P['B4L_loso']) & ~np.isnan(P.get('B4M_loso', P['B4L_loso']))
        se = {k: (v[ok] - y[ok]) ** 2 for k, v in P.items()}
        day = A['day'][te][ok]
        r = {'n': int(ok.sum()), 'days': int(len(np.unique(day))), 'dep_kind': kind,
             'scores': {k: corp(v[ok], y[ok]) for k, v in P.items()},
             'ci_vs_DEP': {k: boot_ci(se[k], se['DEP'], day) for k in P if k != 'DEP'}}
        stw = {}
        for s in np.unique(A['st'][te][ok]):
            m = A['st'][te][ok] == s
            stw[s] = [round(float(se['DEP'][m].mean()), 4), round(float(se['B4L_loso'][m].mean()), 4), int(m.sum())]
            if VARIANT == 'hc13':
                stw[s].append(round(float(se['B4M_loso'][m].mean()), 4))
        r['stations_DEP_vs_B4L_loso'] = stw
        if VARIANT == 'hc13':
            r['ci_B4M_loso_vs_B4L_loso'] = boot_ci(se['B4M_loso'], se['B4L_loso'], day)
            r['ci_I_3d_vs_I_2d'] = boot_ci(se['I_3d'], se['I_2d'], day)
        res['regions'][g][str(L)] = r
        print(g, L, json.dumps({k: v['brier'] for k, v in r['scores'].items()}), 'n', r['n'], 'ci', r['ci_vs_DEP']['B4L_loso'], 'hc13', r.get('ci_B4M_loso_vs_B4L_loso'), flush=True)
    rr = res['regions'][g]
    res['regions'][g]['rule_pass'] = all(str(L) in rr and rr[str(L)]['ci_vs_DEP']['B4L_loso'][1] < 0 for L in LEADS)
    if VARIANT == 'hc13':
        rr['rule_hc13_better'] = all(str(L) in rr and rr[str(L)]['ci_B4M_loso_vs_B4L_loso'][1] < 0 for L in LEADS)
        rr['rule_hc13_not_worse'] = all(str(L) in rr and rr[str(L)]['ci_B4M_loso_vs_B4L_loso'][1] <= 0.002 for L in LEADS)
        print('RULE_HC13', g, rr['rule_hc13_better'], rr['rule_hc13_not_worse'], flush=True)
        # H-C18（2026-12-25 事前登録）：B4M_loso − DEP の区間の上限が 1・2・3 日先のすべてで 0 未満
        rr['rule_pass_b4m'] = all(str(L) in rr and rr[str(L)]['ci_vs_DEP']['B4M_loso'][1] < 0 for L in LEADS)
        print('RULE_B4M', g, rr['rule_pass_b4m'], flush=True)
    print('RULE', g, res['regions'][g]['rule_pass'], flush=True)

os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'cloud_ifs_layers.json'), 'w'), indent=1, ensure_ascii=False)
json.dump(tables, open(os.path.join(OUT, 'cloud_ifs_layers_tables.json'), 'w'))
print('done')
