"""Downloads every bank's quarterly Call Report figures from the FDIC and works out the bank peer data.

    python fdic-banks.py <folder to keep the downloads in>

The figures come from the FDIC's public BankFind service (https://api.fdic.gov/banks/financials), which
publishes what banks file on their Call Reports; no key is needed. The downloads stay outside the
repository. Amounts there are thousands of dollars, and income figures are year to date.

The measures use the formulas DI applies to the bank's own Call Report, so the two compare like for like:
earnings are annualized and divided by period-end figures, the net interest margin by earning assets,
charge-offs by the average of this quarter's loans and last year-end's, and growth is on the same quarter a
year earlier. Writes data/fdic-banks.json.gz (every bank, for the database) and src/fdicPeers.ts (the
medians of commercial banks with $1B to $3B in assets, for the board scorecard).
"""
import gzip, json, os, statistics, sys, time, urllib.parse, urllib.request
from datetime import date

FIELDS = 'CERT,REPDTE,NAMEFULL,CITY,STALP,BKCLASS,ASSET,NETINC,NIM,ERNAST,NONII,NONIX,RBC1AAJ,NTLNLS,LNLSGR,NCLNLS,DEP,ELNATR,LNATRES,ILNLS,INTINC,EINTEXP'
# The same order as the credit unions' measures, so peer choices can read both. A bank has no members.
MEASURES = ['return_on_assets', 'net_interest_margin', 'efficiency_ratio', 'net_charge_off_ratio', 'delinquency_ratio_60_plus', 'loan_to_share_ratio', 'loan_growth', 'deposit_growth', 'member_growth', 'net_worth_ratio']
# Scorecard measures only banks have.
BANK_ONLY = ['non_interest_income_share', 'provision_to_average_loans', 'allowance_to_loans']
# National, state member and state nonmember banks: the FDIC's commercial bank charter classes.
COMMERCIAL = ('N', 'SM', 'NM')
YEARS = [(y, m) for y in range(2022, 2027) for m in ('03-31', '06-30', '09-30', '12-31')]
ENDS = [f'{y}-{m}' for y, m in YEARS if '2022-12-31' <= f'{y}-{m}' <= '2026-06-30']
HISTORY = [e for e in ENDS if e >= '2023-12-31']
HERE = os.path.dirname(os.path.abspath(__file__))


def download(folder, end):
    path = os.path.join(folder, f'fdic-{end}.json')
    if not os.path.exists(path):
        query = urllib.parse.urlencode({'filters': f'REPDTE:{end.replace("-", "")}', 'fields': FIELDS, 'limit': 10000, 'format': 'json'})
        request = urllib.request.Request(f'https://api.fdic.gov/banks/financials?{query}', headers={'User-Agent': 'peer-data-loader'})
        with urllib.request.urlopen(request, timeout=300) as answer:
            body = json.load(answer)
        rows = [r['data'] for r in body['data']]
        if len(rows) != body['meta']['total'] or not rows:
            raise SystemExit(f'{end}: got {len(rows)} of {body["meta"]["total"]} banks')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(rows, f)
        print(end, len(rows), 'banks downloaded', flush=True)
        time.sleep(1)
    with open(path, encoding='utf-8') as f:
        return {str(r['CERT']): r for r in json.load(f)}


def ratios_of(now, year_ago, year_end, month):
    annual = 12 / month
    n = lambda key, row=now: float(row[key])
    formulas = {
        'return_on_assets': lambda: n('NETINC') * annual / n('ASSET') * 100,
        'net_interest_margin': lambda: n('NIM') * annual / n('ERNAST') * 100,
        'efficiency_ratio': lambda: n('NONIX') / (n('NIM') + n('NONII')) * 100,
        'net_charge_off_ratio': lambda: n('NTLNLS') * annual / ((n('LNLSGR') + n('LNLSGR', year_end)) / 2) * 100,
        # Noncurrent loans (90 days past due or nonaccrual). Not the same as 60 days past due, so the scorecard does not use it.
        'delinquency_ratio_60_plus': lambda: n('NCLNLS') / n('LNLSGR') * 100,
        'loan_to_share_ratio': lambda: n('LNLSGR') / n('DEP') * 100,
        'loan_growth': lambda: (n('LNLSGR') / n('LNLSGR', year_ago) - 1) * 100,
        'deposit_growth': lambda: (n('DEP') / n('DEP', year_ago) - 1) * 100,
        # Tier 1 leverage ratio, the bank's counterpart to a credit union's net worth ratio.
        'net_worth_ratio': lambda: n('RBC1AAJ'),
        'non_interest_income_share': lambda: n('NONII') / (n('NIM') + n('NONII')) * 100,
        'provision_to_average_loans': lambda: n('ELNATR') * annual / ((n('LNLSGR') + n('LNLSGR', year_end)) / 2) * 100,
        'allowance_to_loans': lambda: n('LNATRES') / n('LNLSGR') * 100,
    }
    out = {}
    for key, formula in formulas.items():
        try:
            out[key] = formula()
        except (TypeError, KeyError, ZeroDivisionError):
            pass  # a bank that did not report the figure, or did not exist a year ago
    return out


def margin_of(row, month):
    """Interest on loans, other interest income, interest paid and loans, each as a percent of earning assets."""
    try:
        of = lambda v: round(v * 12 / month / float(row['ERNAST']) * 100, 3)
        loans = float(row['ILNLS'])
        return [of(loans), of(float(row['INTINC']) - loans), of(float(row['EINTEXP'])), round(float(row['LNLSGR']) / float(row['ERNAST']) * 100, 2)]
    except (TypeError, KeyError, ZeroDivisionError):
        return [None, None, None, None]


def main(folder):
    os.makedirs(folder, exist_ok=True)
    filed = {end: download(folder, end) for end in ENDS}
    latest = HISTORY[-1]
    group = [c for c, r in filed[latest].items() if (r.get('ASSET') or 0) > 0]
    quarters = {c: [] for c in group}
    ratios_now = {}
    for end in HISTORY:
        year, month = int(end[:4]), int(end[5:7])
        year_ago, year_end = filed[f'{year - 1}{end[4:]}'], filed[f'{year - 1}-12-31']
        for c in group:
            row = filed[end].get(c)
            if not row or not row.get('ASSET'):
                quarters[c].append(None)
                continue
            ratios = ratios_of(row, year_ago.get(c), year_end.get(c), month)
            if end == latest:
                ratios_now[c] = ratios
            of = lambda keys: [None if k not in ratios else round(ratios[k], 3) for k in keys]
            # Per quarter: the ten shared measures, the four margin parts, then the three only banks have.
            quarters[c].append(of(MEASURES) + margin_of(row, month) + of(BANK_ONLY))

    now = filed[latest]
    rows = [[c, (now[c].get('NAMEFULL') or '').strip(), (now[c].get('CITY') or '').strip(), now[c].get('STALP') or '', round(now[c]['ASSET'] * 1000), now[c].get('BKCLASS') or '', quarters[c]] for c in sorted(group, key=lambda c: -now[c]['ASSET'])]
    os.makedirs(os.path.join(HERE, '..', 'data'), exist_ok=True)
    with gzip.open(os.path.join(HERE, '..', 'data', 'fdic-banks.json.gz'), 'wt', encoding='utf-8', compresslevel=9) as f:
        json.dump({'measures': MEASURES, 'bankOnly': BANK_ONLY, 'quarters': HISTORY, 'banks': rows}, f, separators=(',', ':'))

    peers = [c for c in group if now[c].get('BKCLASS') in COMMERCIAL and 1_000_000 <= now[c]['ASSET'] <= 3_000_000]
    lines = ''
    for key in MEASURES + BANK_ONLY:
        values = [ratios_now[c][key] for c in peers if key in ratios_now.get(c, {})]
        if values:
            lines += f'  {key}: {{ median: {round(statistics.median(values) + 1e-9, 2)}, count: {len(values)} }},\n'
    with open(os.path.join(HERE, '..', 'src', 'fdicPeers.ts'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(
            '// Written by scripts/fdic-banks.py from the FDIC’s Call Report figures; do not edit by hand.\n'
            f'// Loaded {date.today().isoformat()}. Commercial banks with $1B to $3B in assets, quarter ended {latest}.\n'
            f"export const FDIC_PEER_QUARTER = '{latest}';\n"
            f'export const FDIC_PEER_COUNT = {len(peers)};\n'
            f'export const FDIC_PEER_MEASURES: Record<string, {{ median: number; count: number }}> = {{\n{lines}}};\n'
        )
    print('banks written:', len(rows), 'peer group:', len(peers))
    print(lines)


if __name__ == '__main__':
    main(sys.argv[1])
