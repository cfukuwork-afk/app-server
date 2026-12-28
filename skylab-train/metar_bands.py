"""SkyLab（H-C10）：日本の METAR の「晴れ間あり」がモデルの下層・中層の雲量と合わない理由を、予報を使わずに METAR だけで調べる。
各空港の学習期間（既定 2024-09-01〜2025-08-31。検証期間は使わない）の METAR（定時・特別）について
  base_<帯>：一番低い BKN/OVC（VV を含む）の雲底がその高さの帯にある報告の割合（帯：<5000ft／5000〜9999／10000〜19999／≥20000／BKN・OVC なし）
  mid_only：BKN/OVC が 10,000ft 以上だけにある報告の割合（＝下層は晴れ間ありだが中・上層が覆う報告）
  hi_bkn：雲底 20,000ft 以上の BKN/OVC を含む報告の割合（2026-12-28 追加、H-C17 の型分け）
  any_ge10k：10,000ft 以上の層（FEW 以上）を1つでも書いた報告の割合（中層の雲を書く習慣があるか）
  cavok：CAVOK・NSC・NCD の割合、auto：AUTO の割合、n：報告数
地域ごとに空港の中央値。結果は OUT/metar_bands.json
事前に決めた判定（2026-12-16、計算の前）：日本の base_10000_19999 の中央値が、英国・欧州大陸・北欧北部の中央値の最大値の2倍以上なら
「日本は中層の BKN/OVC を多く報告する（観測の習慣・気候の側）」→ H-C10 の (a) を支持。2倍未満なら (a) は不支持で、(b) モデル側の過小評価を疑う。
"""
import csv, io, json, os, re, statistics, time, urllib.parse, urllib.request
OUT = os.environ.get('OUT', 'out')
START, END = os.environ.get('P_START', '2024-09-01'), os.environ.get('P_END', '2025-08-31')
REG = json.loads(os.environ['REGIONS'])
LAYER = re.compile(r'\b(FEW|SCT|BKN|OVC|VV)(\d{3})')
BANDS = [('lt5000', 0, 5000), ('5000_9999', 5000, 10000), ('10000_19999', 10000, 20000), ('ge20000', 20000, 10**9)]

def get(url, tries=6):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'skylab-research'}), timeout=180) as r:
                return r.read().decode()
        except Exception as e:
            print('retry', i, e, flush=True); time.sleep(15 * (i + 1))
    raise RuntimeError(url)

def station(st):
    y0, m0, d0 = map(int, START.split('-')); y1, m1, d1 = map(int, END.split('-'))
    q = urllib.parse.urlencode([('station', st), ('data', 'metar'), ('tz', 'Etc/UTC'), ('format', 'onlycomma'), ('latlon', 'no'),
                                ('missing', 'empty'), ('report_type', '3'), ('report_type', '4'),
                                ('year1', y0), ('month1', m0), ('day1', d0), ('year2', y1), ('month2', m1), ('day2', d1)])
    txt = get('https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?' + q)
    c = {k: 0 for k in ['n', 'none', 'mid_only', 'hi_bkn', 'any_ge10k', 'cavok', 'auto'] + ['base_' + b[0] for b in BANDS]}
    for r in csv.DictReader(io.StringIO(txt)):
        m = (r.get('metar') or '').split(' RMK')[0].split(' TEMPO')[0].split(' BECMG')[0]
        if not m: continue
        c['n'] += 1
        lay = [(k, int(h) * 100) for k, h in LAYER.findall(m)]
        bo = [h for k, h in lay if k in ('BKN', 'OVC', 'VV')]
        if bo:
            lo = min(bo)
            for nm, a, b in BANDS:
                if a <= lo < b: c['base_' + nm] += 1
            c['mid_only'] += lo >= 10000
        else:
            c['none'] += 1
        c['any_ge10k'] += any(h >= 10000 for k, h in lay)
        c['hi_bkn'] += any(k in ('BKN', 'OVC') and h >= 20000 for k, h in lay)  # H-C17：雲底 20,000ft 以上の BKN/OVC を含む報告（metar_practice の hi_bkn と同じ定義）
        c['cavok'] += bool(re.search(r'\b(CAVOK|NSC|NCD)\b', m))
        c['auto'] += bool(re.search(r'\bAUTO\b', m))
    n = max(c['n'], 1)
    return {k: (v if k == 'n' else round(v / n, 4)) for k, v in c.items()}

res = {'period': [START, END], 'regions': {}}
for g, sts in REG.items():
    S = {}
    for st in sts:
        try: S[st] = station(st)
        except Exception as e: print('skip', g, st, e, flush=True); continue
        print(g, st, S[st], flush=True)
    ok = [v for v in S.values() if v['n'] > 1000]
    keys = [k for k in (ok[0] if ok else {}) if k != 'n']
    res['regions'][g] = {'stations': S, 'median': {k: round(statistics.median(v[k] for v in ok), 4) for k in keys}, 'n_ok': len(ok)}
    print('REGION', g, res['regions'][g]['median'], flush=True)
med = lambda g: res['regions'].get(g, {}).get('median', {}).get('base_10000_19999')
eu = [med(g) for g in ('uk', 'europe', 'nordic_arctic') if med(g) is not None]
if med('japan') is not None and eu:
    ref = max(eu); res['decision'] = {'japan': med('japan'), 'eu_max': ref, 'ratio': round(med('japan') / ref, 2) if ref else None,
                                      'a_supported': bool(ref == 0 and med('japan') > 0 or (ref and med('japan') >= 2 * ref))}
    print('DECISION', res['decision'], flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'metar_bands.json'), 'w'), indent=1)
