"""Works out the peer net worth ratio from NCUA's quarterly 5300 files and writes src/ncuaPeers.ts.

    python ncua-peers.py <folder of call-report-data-YYYY-MM.zip files>

The files come from https://ncua.gov/analysis/credit-union-corporate-call-report-data/quarterly-data
and stay outside the repository. The peer group is federally insured credit unions (CU_TYPE 1 and 2)
with total assets (account 010) over $1B in that quarter. The ratio is account 998, the net worth ratio
for prompt corrective action, which the files hold in hundredths of a percent.
"""
import csv, glob, io, os, re, statistics, sys, zipfile
from datetime import date

FIRST = '2023-12'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'ncuaPeers.ts')


def table(z, name):
    member = next(n for n in z.namelist() if n.lower() == name.lower())
    rows = csv.DictReader(io.TextIOWrapper(z.open(member), encoding='latin1'))
    keyed = ({k.upper(): v for k, v in r.items()} for r in rows)
    return {r['CU_NUMBER']: r for r in keyed}


def quarter(path):
    year, month = re.search(r'(\d{4})-(\d{2})\.zip$', path).groups()
    end = f'{year}-{month}-{30 if month in ("06", "09") else 31}'
    with zipfile.ZipFile(path) as z:
        main, more, who = table(z, 'FS220.txt'), table(z, 'FS220A.txt'), table(z, 'FOICU.txt')
    group = [c for c, r in main.items() if who[c]['CU_TYPE'] in ('1', '2') and float(r['ACCT_010'] or 0) > 1e9]
    ratios = [float(more[c]['ACCT_998']) / 100 for c in group]
    low, middle, high = statistics.quantiles(ratios, n=4, method='inclusive')
    return end, round(statistics.median(ratios) + 1e-9, 2), round(low + 1e-9, 2), round(high + 1e-9, 2), len(ratios)


def main(folder):
    paths = sorted(p for p in glob.glob(os.path.join(folder, 'call-report-data-*.zip')) if p[-11:-4] >= FIRST)
    found = [quarter(p) for p in paths]
    lines = ''.join(f"  ['{e}', {m}, {lo}, {hi}, {n}],\n" for e, m, lo, hi, n in found)
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/ncua-peers.py from NCUA’s quarterly 5300 files; do not edit by hand.\n'
            f'// Loaded {date.today().isoformat()}. Federally insured credit unions with over $1B in assets, net worth ratio (account 998).\n'
            'export const NCUA_NET_WORTH_PEERS: [end: string, median: number, lowerQuartile: number, upperQuartile: number, count: number][] = [\n'
            f'{lines}];\n'
        )
    for row in found:
        print(row)


if __name__ == '__main__':
    main(sys.argv[1])
