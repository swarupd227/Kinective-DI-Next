"""Downloads the FDIC's Summary of Deposits (every bank branch's deposits, as of each June 30), nationwide.

    python fdic-sod.py <folder to keep the downloads in> [states such as WA,OR; default every state]

The figures come from the FDIC's public BankFind service (https://api.fdic.gov/banks/sod); no key is needed.
The downloads stay outside the repository. Deposit amounts are thousands of dollars. Writes
data/fdic-sod.json.gz: per year, one row per branch [cert, bank name, county, state, branch number, city,
deposits]. The one-bank-per-row summary a market share needs is worked out by the app from these rows.
"""
import gzip, json, os, sys, time, urllib.parse, urllib.request

FIELDS = 'CERT,YEAR,NAMEFULL,STALPBR,CNTYNAMB,BRNUM,CITYBR,DEPSUMBR,BKCLASS'
YEARS = range(2022, 2027)
HERE = os.path.dirname(os.path.abspath(__file__))


def download(folder, state, year):
    path = os.path.join(folder, f'sod-{state}-{year}.json')
    if not os.path.exists(path):
        rows, offset = [], 0
        while True:
            query = urllib.parse.urlencode({'filters': f'YEAR:{year}' if state == 'US' else f'YEAR:{year} AND STALPBR:{state}', 'fields': FIELDS, 'limit': 10000, 'offset': offset, 'format': 'json'})
            request = urllib.request.Request(f'https://api.fdic.gov/banks/sod?{query}', headers={'User-Agent': 'peer-data-loader'})
            with urllib.request.urlopen(request, timeout=300) as answer:
                body = json.load(answer)
            page = [r['data'] for r in body['data']]
            rows += page
            offset += len(page)
            if not page or offset >= body['meta']['total']:
                break
            time.sleep(1)
        if not rows:
            raise SystemExit(f'{state} {year}: no branches')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(rows, f)
        print(state, year, len(rows), 'branches downloaded', flush=True)
        time.sleep(1)
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def main():
    folder = sys.argv[1]
    states = sys.argv[2].split(',') if len(sys.argv) > 2 else ['US']
    os.makedirs(folder, exist_ok=True)
    out = {}
    for year in YEARS:
        rows = []
        for state in states:
            for r in download(folder, state, year):
                rows.append([str(r['CERT']), r['NAMEFULL'], r['CNTYNAMB'], r['STALPBR'], r['BRNUM'], r['CITYBR'], int(r['DEPSUMBR'] or 0)])
        out[str(year)] = rows
    target = os.path.join(HERE, '..', 'data', 'fdic-sod.json.gz')
    with gzip.open(target, 'wt', encoding='utf-8') as f:
        json.dump({'states': states, 'years': out}, f, separators=(',', ':'))
    print('wrote', os.path.normpath(target), os.path.getsize(target) // 1024, 'KB')


main()
