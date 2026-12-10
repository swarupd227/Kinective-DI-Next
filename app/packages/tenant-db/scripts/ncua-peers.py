"""Works out the peer figures from NCUA's quarterly 5300 files and writes src/ncuaPeers.ts.

    python ncua-peers.py <folder of call-report-data-YYYY-MM.zip files>

The files come from https://ncua.gov/analysis/credit-union-corporate-call-report-data/quarterly-data
and stay outside the repository. The peer group is federally insured credit unions (CU_TYPE 1 and 2)
with total assets (account 010) over $1B in that quarter. The ratio is account 998, the net worth ratio
for prompt corrective action, which the files hold in hundredths of a percent.

The other measures use the formulas DI applies to the institution's own 5300, so the two compare like for
like: earnings are annualized and divided by period-end total assets (NCUA's own report averages assets),
charge-offs by average loans as NCUA does, and growth is on the same quarter a year earlier. Only the
latest quarter is kept for them, with the cut at each percentile so DI can say where a figure ranks.
"""
import csv, glob, io, json, os, re, statistics, sys, zipfile
from datetime import date

FIRST = '2023-12'
MEASURES = ['return_on_assets', 'net_interest_margin', 'efficiency_ratio', 'net_charge_off_ratio', 'delinquency_ratio_60_plus', 'loan_to_share_ratio', 'loan_growth', 'deposit_growth', 'member_growth', 'net_worth_ratio']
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


def number(row, code):
    value = (row or {}).get('ACCT_' + code)
    return float(value) if value not in (None, '') else None


def accounts(path):
    with zipfile.ZipFile(path) as z:
        found = table(z, 'FOICU.txt')
        for name in ('FS220.txt', 'FS220A.txt', 'FS220P.txt'):
            for cu, row in table(z, name).items():
                found.setdefault(cu, {}).update(row)
    return found


def ratios_of(now, year_ago, year_end, month):
    annual = 12 / month
    n = lambda code, row=now: number(row, code)
    formulas = {
        'return_on_assets': lambda: n('661A') * annual / n('010') * 100,
        'net_interest_margin': lambda: n('IS0010') * annual / n('010') * 100,
        'efficiency_ratio': lambda: n('671') / (n('IS0010') + n('117')) * 100,
        'net_charge_off_ratio': lambda: (n('550') - n('551')) * annual / ((n('025B') + n('025B', year_end)) / 2) * 100,
        'delinquency_ratio_60_plus': lambda: n('041B') / n('025B') * 100,
        'loan_to_share_ratio': lambda: n('025B') / n('018') * 100,
        'loan_growth': lambda: (n('025B') / n('025B', year_ago) - 1) * 100,
        'deposit_growth': lambda: (n('018') / n('018', year_ago) - 1) * 100,
        'member_growth': lambda: (n('083') / n('083', year_ago) - 1) * 100,
        'net_worth_ratio': lambda: n('998') / 100,
    }
    out = {}
    for key, formula in formulas.items():
        try:
            out[key] = formula()
        except (TypeError, ZeroDivisionError):
            pass  # a credit union that did not file the account, or did not exist a year ago
    return out


def cuts(values):
    """The value at each percentile, 0 to 100."""
    ordered = sorted(values)
    at = lambda p: ordered[int(p * (len(ordered) - 1) // 100)] + (ordered[min(int(p * (len(ordered) - 1) // 100) + 1, len(ordered) - 1)] - ordered[int(p * (len(ordered) - 1) // 100)]) * (p * (len(ordered) - 1) % 100) / 100
    return [round(at(p), 3) for p in range(101)]


def measures(paths):
    latest = paths[-1]
    year, month = re.search(r'(\d{4})-(\d{2})\.zip$', latest).groups()
    beside = lambda quarter: accounts(os.path.join(os.path.dirname(latest), f'call-report-data-{quarter}.zip'))
    now, year_ago, year_end = accounts(latest), beside(f'{int(year) - 1}-{month}'), beside(f'{int(year) - 1}-12')
    group = [c for c, r in now.items() if r.get('CU_TYPE') in ('1', '2') and (number(r, '010') or 0) > 1e9]
    rows = [ratios_of(now[c], year_ago.get(c), year_end.get(c), int(month)) for c in group]
    out = []
    for key in rows[0]:
        values = [r[key] for r in rows if key in r]
        out.append((key, round(statistics.median(values) + 1e-9, 2), len(values), cuts(values)))
    return out


def members(paths):
    """Every federally insured credit union over $1B in the latest quarter: who it is, each scorecard
    measure, and its net worth ratio in each quarter loaded."""
    latest = paths[-1]
    year, month = re.search(r'(\d{4})-(\d{2})\.zip$', latest).groups()
    beside = lambda quarter: accounts(os.path.join(os.path.dirname(latest), f'call-report-data-{quarter}.zip'))
    now, year_ago, year_end = accounts(latest), beside(f'{int(year) - 1}-{month}'), beside(f'{int(year) - 1}-12')
    by_quarter = [accounts(p) for p in paths if p[-11:-4] >= FIRST]
    group = [c for c, r in now.items() if r.get('CU_TYPE') in ('1', '2') and (number(r, '010') or 0) > 1e9]
    out = []
    for c in sorted(group, key=lambda c: -number(now[c], '010')):
        ratios = ratios_of(now[c], year_ago.get(c), year_end.get(c), int(month))
        history = [None if number(q.get(c), '998') is None else round(number(q[c], '998') / 100, 2) for q in by_quarter]
        values = [None if k not in ratios else round(ratios[k], 3) for k in MEASURES]
        out.append([c, now[c]['CU_NAME'].strip(), now[c]['CITY'].strip(), now[c]['STATE'].strip(), round(number(now[c], '010')), values, history])
    return out


def write_members(paths):
    rows = ''.join(f'  {json.dumps(m, separators=(",", ":"))},\n' for m in members(paths))
    with open(os.path.join(os.path.dirname(OUT), 'ncuaMembers.ts'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/ncua-peers.py from NCUA\u2019s quarterly 5300 files; do not edit by hand.\n'
            f'export const NCUA_MEMBER_MEASURES = {json.dumps(MEASURES)} as const;\n'
            'export type NcuaMember = [number: string, name: string, city: string, state: string, assets: number, values: (number | null)[], netWorthByQuarter: (number | null)[]];\n'
            f'export const NCUA_MEMBERS = [\n{rows}] as unknown as NcuaMember[];\n'
        )


def write_trends(paths):
    """The same credit unions' measures in each quarter loaded, so a peer group can be followed over time."""
    folder = os.path.dirname(paths[-1])
    cache = {}

    def of(quarter):
        if quarter not in cache:
            cache[quarter] = accounts(os.path.join(folder, f'call-report-data-{quarter}.zip'))
        return cache[quarter]

    quarters = [p[-11:-4] for p in paths]
    now = of(quarters[-1])
    group = [c for c, r in now.items() if r.get('CU_TYPE') in ('1', '2') and (number(r, '010') or 0) > 1e9]
    series = {c: [[] for _ in MEASURES] for c in group}
    for q in quarters:
        year, month = int(q[:4]), q[5:]
        this, year_ago, year_end = of(q), of(f'{year - 1}-{month}'), of(f'{year - 1}-12')
        for c in group:
            ratios = ratios_of(this[c], year_ago.get(c), year_end.get(c), int(month)) if c in this else {}
            for i, key in enumerate(MEASURES):
                series[c][i].append(None if key not in ratios else round(ratios[key], 2))
    ends = [f'{q}-{30 if q[5:] in ("06", "09") else 31}' for q in quarters]
    rows = ''.join(f'  "{c}":{json.dumps(series[c], separators=(",", ":"))},\n' for c in sorted(group, key=int))
    with open(os.path.join(os.path.dirname(OUT), 'ncuaTrends.ts'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/ncua-peers.py from NCUA’s quarterly 5300 files; do not edit by hand.\n'
            '// Per charter number: one list per measure (NCUA_MEMBER_MEASURES order), one value per quarter.\n'
            f'export const NCUA_TREND_QUARTERS = {json.dumps(ends)};\n'
            f'export const NCUA_TRENDS = {{\n{rows}}} as unknown as Record<string, (number | null)[][]>;\n'
        )


def write_margin(paths):
    """What each credit union's margin is made of, per quarter, as annualized percents of total assets:
    interest on loans (110 less refunds 119), the rest of interest income (115), interest paid (350),
    and loans as a percent of assets."""
    folder = os.path.dirname(paths[-1])
    quarters = [p[-11:-4] for p in paths]
    found = {q: accounts(os.path.join(folder, f'call-report-data-{q}.zip')) for q in quarters}
    now = found[quarters[-1]]
    group = [c for c, r in now.items() if r.get('CU_TYPE') in ('1', '2') and (number(r, '010') or 0) > 1e9]
    series = {c: [] for c in group}
    off = []
    for q in quarters:
        annual = 12 / int(q[5:])
        for c in group:
            row = found[q].get(c)
            n = lambda code: number(row, code)
            try:
                loans = n('110') - (n('119') or 0)
                of_assets = lambda v: round(v * annual / n('010') * 100, 3)
                series[c].append([of_assets(loans), of_assets(n('115') - loans), of_assets(n('350')), round(n('025B') / n('010') * 100, 2)])
                off.append(abs(of_assets(n('115') - n('350')) - of_assets(n('IS0010'))))
            except (TypeError, ZeroDivisionError):
                series[c].append(None)
    print('margin parts against filed net interest income: largest difference', round(max(off), 3), 'median', round(statistics.median(off), 3))
    ends = [f'{q}-{30 if q[5:] in ("06", "09") else 31}' for q in quarters]
    rows = ''.join(f'  "{c}":{json.dumps(series[c], separators=(",", ":"))},\n' for c in sorted(group, key=int))
    with open(os.path.join(os.path.dirname(OUT), 'ncuaMargin.ts'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/ncua-peers.py from NCUA’s quarterly 5300 files; do not edit by hand.\n'
            '// Per charter number, per quarter: [loan interest, other interest income, interest paid, loans], each a percent of assets.\n'
            f'export const NCUA_MARGIN_QUARTERS = {json.dumps(ends)};\n'
            f'export const NCUA_MARGIN = {{\n{rows}}} as unknown as Record<string, ([number, number, number, number] | null)[]>;\n'
        )


def write_universe(paths):
    """Every federally insured credit union, of any size, with each measure and the margin parts in each
    quarter loaded: data/ncua-credit-unions.json.gz, which the demo patch loads into the ncua_cu and
    ncua_quarter tables. Rows are [charter, name, city, state, assets, quarters], one entry per quarter:
    the ten measures, then loan interest, other interest income, interest paid and loans (percent of assets),
    or null where the credit union filed nothing that quarter."""
    import gzip
    folder = os.path.dirname(paths[-1])
    cache = {}

    def of(quarter):
        if quarter not in cache:
            cache[quarter] = accounts(os.path.join(folder, f'call-report-data-{quarter}.zip'))
        return cache[quarter]

    quarters = [p[-11:-4] for p in paths]
    now = of(quarters[-1])
    group = [c for c, r in now.items() if r.get('CU_TYPE') in ('1', '2') and (number(r, '010') or 0) > 0]
    out = {c: [] for c in group}
    for q in quarters:
        year, month = int(q[:4]), q[5:]
        this, year_ago, year_end = of(q), of(f'{year - 1}-{month}'), of(f'{year - 1}-12')
        annual = 12 / int(month)
        for c in group:
            row = this.get(c)
            if not row or not number(row, '010'):
                out[c].append(None)
                continue
            ratios = ratios_of(row, year_ago.get(c), year_end.get(c), int(month))
            entry = [None if k not in ratios else round(ratios[k], 3) for k in MEASURES]
            try:
                loans = number(row, '110') - (number(row, '119') or 0)
                of_assets = lambda v: round(v * annual / number(row, '010') * 100, 3)
                entry += [of_assets(loans), of_assets(number(row, '115') - loans), of_assets(number(row, '350')), round(number(row, '025B') / number(row, '010') * 100, 2)]
            except (TypeError, ZeroDivisionError):
                entry += [None, None, None, None]
            out[c].append(entry)
        cache.pop(f'{year - 2}-{month}', None)
    ends = [f'{q}-{30 if q[5:] in ("06", "09") else 31}' for q in quarters]
    rows = [[c, now[c]['CU_NAME'].strip(), now[c]['CITY'].strip(), now[c]['STATE'].strip(), round(number(now[c], '010')), out[c]] for c in sorted(group, key=lambda c: -number(now[c], '010'))]
    target = os.path.join(os.path.dirname(OUT), '..', 'data')
    os.makedirs(target, exist_ok=True)
    with gzip.open(os.path.join(target, 'ncua-credit-unions.json.gz'), 'wt', encoding='utf-8', compresslevel=9) as f:
        json.dump({'measures': MEASURES, 'quarters': ends, 'creditUnions': rows}, f, separators=(',', ':'))
    print('credit unions written:', len(rows))


def main(folder):
    paths = sorted(p for p in glob.glob(os.path.join(folder, 'call-report-data-*.zip')) if p[-11:-4] >= FIRST)
    found = [quarter(p) for p in paths]
    lines = ''.join(f"  ['{e}', {m}, {lo}, {hi}, {n}],\n" for e, m, lo, hi, n in found)
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/ncua-peers.py from NCUA’s quarterly 5300 files; do not edit by hand.\n'
            f'// Loaded {date.today().isoformat()}. Federally insured credit unions with over $1B in assets; net worth ratio (account 998) by quarter.\n'
            'export const NCUA_NET_WORTH_PEERS: [end: string, median: number, lowerQuartile: number, upperQuartile: number, count: number][] = [\n'
            f'{lines}];\n'
            '\n// The latest quarter, per scorecard measure: the median, how many filed it, and the value at percentiles 0 to 100.\n'
            'export const NCUA_PEER_MEASURES: Record<string, { median: number; count: number; cuts: number[] }> = {\n'
            + ''.join(f"  {k}: {{ median: {m}, count: {n}, cuts: [{', '.join(str(x) for x in c)}] }},\n" for k, m, n, c in measures(paths))
            + '};\n'
        )
    write_members(paths)
    write_trends(paths)
    write_margin(paths)
    for row in found:
        print(row)


if __name__ == '__main__':
    main(sys.argv[1])
