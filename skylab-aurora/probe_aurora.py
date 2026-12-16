"""H-A1/H-A2 の準備：オーロラの「正解ラベル」と説明変数の公開データが取れるか調べる（中身は数と先頭だけ記録）。
1) Dryad: Johnson ほか 2024「Classifications of auroral phenomena in THEMIS All-Sky images obtained via self-supervised learning」
   doi:10.5061/dryad.sbcc2frft（23GB の zip）。メタデータ・README・zip の中のファイル一覧（HTTP の範囲指定で末尾だけ読む）
2) OATH（Clausen & Nickisch 2018, CC BY 4.0）の README
3) GFZ の Kp（CC BY 4.0）の取得可否
出力：out/probe.json, out/probe.txt"""
import json, os, struct, urllib.request, urllib.parse, zlib, io, sys
OUT = os.environ.get('OUT', 'out'); os.makedirs(OUT, exist_ok=True)
UA = {'User-Agent': 'SkyLab research (github.com/cfukuwork-afk/app-server)'}
log = []
def P(*a):
    s = ' '.join(str(x) for x in a); print(s); log.append(s)
def get(url, rng=None, n=None, timeout=120):
    h = dict(UA)
    if rng: h['Range'] = rng
    r = urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=timeout)
    data = r.read(n) if n else r.read()
    return r, data
res = {}
# ---- 1) Dryad
try:
    doi = urllib.parse.quote('doi:10.5061/dryad.sbcc2frft', safe='')
    _, b = get(f'https://datadryad.org/api/v2/datasets/{doi}')
    ds = json.loads(b)
    res['dryad_meta'] = {k: ds.get(k) for k in ('title', 'license', 'publicationDate', 'relatedWorks', 'abstract', 'methods', 'usageNotes', 'storageSize')}
    res['dryad_meta']['authors'] = [a.get('firstName', '') + ' ' + a.get('lastName', '') for a in ds.get('authors', [])]
    P('DRYAD', json.dumps(res['dryad_meta'], ensure_ascii=False)[:3000])
    ver = ds['_links']['stash:version']['href']
    _, b = get('https://datadryad.org' + ver + '/files')
    files = json.loads(b)['_embedded']['stash:files']
    res['dryad_files'] = []
    for f in files:
        dl = 'https://datadryad.org' + f['_links']['stash:download']['href']
        res['dryad_files'].append({'path': f.get('path'), 'size': f.get('size'), 'dl': dl})
        P('FILE', f.get('path'), f.get('size'), dl)
        if f.get('path', '').lower().endswith(('.md', '.txt')):
            _, t = get(dl); res['readme'] = t.decode('utf8', 'replace'); P('README\n' + res['readme'][:6000])
    # zip の中央ディレクトリ（末尾）を範囲指定で読む
    z = [f for f in res['dryad_files'] if f['path'].endswith('.zip')]
    if z:
        url, size = z[0]['dl'], z[0]['size']
        r, tail = get(url, rng=f'bytes={size - 65536 - 22}-{size - 1}')
        P('range status', r.status, 'final url host', urllib.parse.urlparse(r.geturl()).netloc, 'len', len(tail))
        res['range_ok'] = (r.status == 206)
        i = tail.rfind(b'PK\x05\x06')
        if i >= 0:
            (_, _, _, _, nent, cdsize, cdoff, _) = struct.unpack('<IHHHHIIH', tail[i:i + 22])
            # zip64?
            j = tail.rfind(b'PK\x06\x06')
            if j >= 0:
                nent, cdsize, cdoff = struct.unpack('<QQQ', tail[j + 32:j + 56])
            P('zip entries', nent, 'cd size', cdsize, 'cd off', cdoff)
            res['zip'] = {'entries': nent, 'cd_size': cdsize}
            if cdsize < 200e6:
                _, cd = get(url, rng=f'bytes={cdoff}-{cdoff + cdsize - 1}', timeout=600)
                k, names = 0, []
                while k < len(cd) and cd[k:k + 4] == b'PK\x01\x02':
                    csz, usz = struct.unpack('<II', cd[k + 20:k + 28]); nl, el, cl = struct.unpack('<HHH', cd[k + 28:k + 34])
                    lho = struct.unpack('<I', cd[k + 42:k + 46])[0]
                    nm = cd[k + 46:k + 46 + nl].decode('utf8', 'replace')
                    ex = cd[k + 46 + nl:k + 46 + nl + el]
                    # zip64 extra
                    e = 0
                    while e + 4 <= len(ex):
                        hid, hsz = struct.unpack('<HH', ex[e:e + 4])
                        if hid == 1:
                            vals = list(struct.unpack('<' + 'Q' * (hsz // 8), ex[e + 4:e + 4 + hsz - hsz % 8]))
                            if usz == 0xFFFFFFFF: usz = vals.pop(0)
                            if csz == 0xFFFFFFFF: csz = vals.pop(0)
                            if lho == 0xFFFFFFFF: lho = vals.pop(0)
                        e += 4 + hsz
                    names.append((nm, csz, usz, lho)); k += 46 + nl + el + cl
                res['zip_names_n'] = len(names)
                res['zip_names_head'] = names[:60]
                for nm, c, u, o in names[:60]: P('  ', nm, c, u)
                # 一番小さいデータファイルの先頭を読む
                dat = [x for x in names if not x[0].endswith('/') and x[1] > 0]
                dat.sort(key=lambda x: x[1])
                for nm, c, u, o in dat[:2]:
                    _, lh = get(url, rng=f'bytes={o}-{o + 29}')
                    nl, el = struct.unpack('<HH', lh[26:30]); meth = struct.unpack('<H', lh[8:10])[0]
                    st = o + 30 + nl + el
                    _, raw = get(url, rng=f'bytes={st}-{st + min(c, 400000) - 1}')
                    txt = zlib.decompressobj(-15).decompress(raw) if meth == 8 else raw
                    P('SAMPLE', nm, 'method', meth, '\n' + txt[:3000].decode('utf8', 'replace'))
                    res.setdefault('samples', {})[nm] = txt[:3000].decode('utf8', 'replace')
except Exception as e:
    P('DRYAD ERROR', repr(e)[:500])
# ---- 2) OATH
try:
    _, t = get('https://ns9999k.webs.sigma2.no/10.11582_2021.00055/oath_v1.1/00_README')
    res['oath_readme'] = t.decode('utf8', 'replace')[:5000]; P('OATH\n' + res['oath_readme'])
except Exception as e:
    P('OATH ERROR', repr(e)[:300])
# ---- 3) Kp (GFZ)
for u in ('https://kp.gfz-potsdam.de/app/json/?start=2015-01-01T00:00:00Z&end=2015-01-02T00:00:00Z&index=Kp',
          'https://www-app3.gfz-potsdam.de/kp_index/Kp_ap_since_1932.txt'):
    try:
        _, t = get(u, n=3000); P('KP', u, '\n' + t[:1500].decode('utf8', 'replace')); res.setdefault('kp_ok', []).append(u)
    except Exception as e:
        P('KP ERROR', u, repr(e)[:200])
json.dump(res, open(f'{OUT}/probe.json', 'w'), ensure_ascii=False, indent=1)
open(f'{OUT}/probe.txt', 'w').write('\n'.join(log))
