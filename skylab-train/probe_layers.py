"""H-C6 の診断：Open-Meteo の過去の予報（previous-runs API）に、雲の層（下層・中層・上層）の値が入っているか調べる。
2026-12-07 の書き出しでは、全地域で層の列がすべて空だった（全雲量は埋まっていた）。"""
import json, urllib.request, urllib.parse
def get(base, hourly, models, s='2025-10-01', e='2025-10-02', lat=51.47, lon=-0.45):
    q = urllib.parse.urlencode({'latitude': lat, 'longitude': lon, 'hourly': ','.join(hourly), 'models': models,
                                'start_date': s, 'end_date': e, 'timezone': 'GMT'})
    try:
        j = json.loads(urllib.request.urlopen(urllib.request.Request(base + '?' + q, headers={'User-Agent': 'SkyLab research'}), timeout=120).read())
    except Exception as ex:
        print('ERR', base, hourly, models, str(ex)[:200]); return
    H = j.get('hourly', {})
    print(base.split('//')[1].split('/')[0], models, {k: sum(x is not None for x in v) for k, v in H.items() if k != 'time'} or str(j)[:300])
PR = 'https://previous-runs-api.open-meteo.com/v1/forecast'
HF = 'https://historical-forecast-api.open-meteo.com/v1/forecast'
for m in ('ecmwf_ifs025', 'icon_seamless', 'gfs_seamless', 'ecmwf_ifs025,icon_seamless,gfs_seamless'):
    get(PR, ['cloud_cover_previous_day1', 'cloud_cover_low_previous_day1', 'cloud_cover_mid_previous_day1', 'cloud_cover_high_previous_day1'], m)
    get(PR, ['cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high'], m)
    get(HF, ['cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high'], m)
for s in ('2024-04-01', '2025-01-15', '2026-11-01'):
    get(PR, ['cloud_cover_low_previous_day1', 'cloud_cover_high_previous_day3'], 'ecmwf_ifs025,icon_seamless,gfs_seamless', s=s, e=s)
