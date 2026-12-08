"""参考文献の書誌を Crossref（一次の書誌データベース）で照会する。入力：refs_queries.txt（1行1件の検索文）。
出力：results/refs/refs_YYYYMMDD.json（各件の上位2件：DOI・題名・著者・誌名・年・巻・頁）。書誌だけで本文は取らない。"""
import json, os, time, urllib.parse, urllib.request
from datetime import date
HERE = os.path.dirname(os.path.abspath(__file__))
qs = [l.strip() for l in open(os.path.join(HERE, 'refs_queries.txt'), encoding='utf-8') if l.strip() and not l.startswith('#')]
out = []
for q in qs:
    url = 'https://api.crossref.org/works?' + urllib.parse.urlencode({'query.bibliographic': q, 'rows': 2, 'mailto': 'skylab-bot@users.noreply.github.com',
                                                                     'select': 'DOI,title,author,container-title,issued,volume,issue,page,type'})
    for i in range(4):
        try:
            j = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'SkyLab research (mailto:skylab-bot@users.noreply.github.com)'}), timeout=60).read())
            break
        except Exception as e:
            j = {'error': str(e)}; time.sleep(5 * (i + 1))
    hits = []
    for it in j.get('message', {}).get('items', []):
        hits.append({'doi': it.get('DOI'), 'title': (it.get('title') or [''])[0], 'authors': [a.get('family', '') + ' ' + (a.get('given') or '')[:1] for a in it.get('author', [])],
                     'venue': (it.get('container-title') or [''])[0], 'year': (it.get('issued', {}).get('date-parts') or [[None]])[0][0],
                     'volume': it.get('volume'), 'issue': it.get('issue'), 'page': it.get('page'), 'type': it.get('type')})
    out.append({'query': q, 'hits': hits, 'error': j.get('error')})
    print(q[:60], '->', hits[0]['doi'] if hits else j.get('error'), flush=True)
    time.sleep(1)
d = os.path.join(HERE, 'results', 'refs'); os.makedirs(d, exist_ok=True)
json.dump(out, open(os.path.join(d, f'refs_{date.today():%Y%m%d}.json'), 'w'), indent=1, ensure_ascii=False)
