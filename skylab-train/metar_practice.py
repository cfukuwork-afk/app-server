"""SkyLab（H-C8）：METAR が上層雲を報告するかどうかを、予報を使わずに METAR だけから測る。

各空港について、学習期間（既定 2024-09-01〜2025-08-31、検証期間は使わない）の METAR から
  hi_bkn ：雲底 20,000ft 以上の BKN/OVC を含む報告の割合（H-C8 で事前に決めた指標）
  hi_any ：雲底 20,000ft 以上の層（FEW/SCT/BKN/OVC）を含む報告の割合（参考）
  cavok  ：CAVOK・NSC・NCD を含む報告の割合（参考）
を数え、地域ごとに空港の中央値をとる。
事前に決めた区分（2026-12-11、比較の結果を見る前）：地域の hi_bkn の中央値が 0.01（報告の 1%）以上なら
「上層雲を数える地域（high）」、それ未満なら「数えない地域（icao）」。
空港の一覧は、書き出し済みの雲の行（DUMPS の crow_*.json.gz）から取る。結果は OUT/metar_practice.json。
"""
import csv, glob, gzip, io, json, os, re, statistics, time, urllib.parse, urllib.request

OUT = os.environ.get('OUT', 'out')
START, END = os.environ.get('P_START', '2024-09-01'), os.environ.get('P_END', '2025-08-31')
TH = float(os.environ.get('P_TH', '0.01'))
LAYER = re.compile(r'\b(FEW|SCT|BKN|OVC)(\d{3})')


def get(url, tries=6):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'skylab-research'}), timeout=120) as r:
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
    n = hb = ha = cv = 0
    for r in csv.DictReader(io.StringIO(txt)):
        m = (r.get('metar') or '').split(' RMK')[0].split(' TEMPO')[0].split(' BECMG')[0]
        if not m:
            continue
        n += 1
        lay = [(c, int(h) * 100) for c, h in LAYER.findall(m)]
        hb += any(c in ('BKN', 'OVC') and h >= 20000 for c, h in lay)
        ha += any(h >= 20000 for c, h in lay)
        cv += bool(re.search(r'\b(CAVOK|NSC|NCD)\b', m))
    return {'n': n, 'hi_bkn': round(hb / max(n, 1), 4), 'hi_any': round(ha / max(n, 1), 4), 'cavok': round(cv / max(n, 1), 4)}


res = {'period': [START, END], 'threshold_hi_bkn': TH, 'regions': {}}
for p in sorted(glob.glob(os.environ.get('DUMPS', 'dumps') + '/**/crow_*.json.gz', recursive=True)):
    d = json.load(gzip.open(p, 'rt'))
    g = d['region']; sts = {}
    for st in sorted(d['coords']):
        try:
            sts[st] = station(st)
        except Exception as e:
            print('skip', g, st, e, flush=True); continue
        print(g, st, sts[st], flush=True)
    ok = [v for v in sts.values() if v['n'] > 1000]
    med = lambda k: round(statistics.median([v[k] for v in ok]), 4) if ok else None
    r = {'stations': sts, 'hi_bkn': med('hi_bkn'), 'hi_any': med('hi_any'), 'cavok': med('cavok')}
    r['group'] = None if r['hi_bkn'] is None else ('high' if r['hi_bkn'] >= TH else 'icao')
    res['regions'][g] = r
    print('region', g, {k: r[k] for k in ('hi_bkn', 'hi_any', 'cavok', 'group')}, flush=True)
os.makedirs(OUT, exist_ok=True)
json.dump(res, open(os.path.join(OUT, 'metar_practice.json'), 'w'), indent=1)
