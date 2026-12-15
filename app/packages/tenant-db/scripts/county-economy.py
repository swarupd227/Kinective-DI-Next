# Home prices, household income and poverty for every county, in one small file the database loads.
#
#   FHFA county house price index:  https://www.fhfa.gov/hpi/download/annual/hpi_at_county.xlsx
#   Census SAIPE state and county:  https://www2.census.gov/programs-surveys/saipe/datasets/2025/2025-state-and-county/est25all.xls
#
# Run from packages/tenant-db with the two files in one folder:  python -P scripts/county-economy.py <folder>
# Needs openpyxl and xlrd. County names are spelled as the FDIC's deposit file spells them, so the two join.
import gzip, json, os, re, sys

import openpyxl, xlrd

folder = sys.argv[1]
YEARS = 6


def key(state, name):
    return state, re.sub(r'[^a-z]', '', name.lower())


def bare(name):
    return re.sub(r' (County|Parish|Borough|Census Area|Municipality|City and Borough|Planning Region)$', '', name)


def number(v):
    return v if isinstance(v, (int, float)) else None


# The Census file stores some codes as numbers and others as text.
def code(v, width):
    return str(int(float(v))).zfill(width)


with gzip.open(os.path.join('data', 'fdic-sod.json.gz'), 'rt', encoding='utf-8') as f:
    sod = json.load(f)['years']
spelled = {key(r[3], r[2]): r[2] for year in sorted(sod) for r in sod[year] if r[2] and r[3]}

# Census: one header block, then the country, then each state followed by its counties.
sheet = xlrd.open_workbook(os.path.join(folder, 'est25all.xls')).sheet_by_index(0)
head = [str(h) for h in sheet.row_values(3)]
INCOME, POVERTY = head.index('Median Household Income'), head.index('Poverty Percent, All Ages')
income_year = int(re.match(r'(\d{4})', sheet.cell_value(1, 0)).group(1))
national, states, counties = None, {}, {}
for i in range(4, sheet.nrows):
    row = sheet.row_values(i)
    if row[0] == '' or row[1] == '':
        continue
    fips = code(row[0], 2) + code(row[1], 3)
    figures = {'income': number(row[INCOME]), 'poverty': number(row[POVERTY])}
    if row[2] == 'US':
        national = figures
    elif fips.endswith('000'):
        states[row[2]] = figures
    else:
        counties[fips] = {'state': row[2], 'name': bare(row[3]), **figures, 'hpi': {}}

# FHFA: one row per county and year; '.' where the county had too few sales.
book = openpyxl.load_workbook(os.path.join(folder, 'hpi_at_county.xlsx'), read_only=True)
rows = book.worksheets[0].iter_rows(values_only=True)
for row in rows:
    if row[0] == 'State':
        break
for state, name, fips, year, change, index, *_ in rows:
    if not fips:
        continue
    fips = str(fips).zfill(5)
    county = counties.setdefault(fips, {'state': state, 'name': name, 'income': None, 'poverty': None, 'hpi': {}})
    county['hpi'][int(year)] = (number(change), number(index))

hpi_year = max(y for c in counties.values() for y in c['hpi'])
out = []
for fips, c in sorted(counties.items()):
    latest, earlier = c['hpi'].get(hpi_year), c['hpi'].get(hpi_year - 5)
    five = round((latest[1] / earlier[1] - 1) * 100, 2) if latest and earlier and latest[1] and earlier[1] else None
    series = [[y, c['hpi'][y][0]] for y in range(hpi_year - YEARS + 1, hpi_year + 1) if y in c['hpi'] and c['hpi'][y][0] is not None]
    name = spelled.get(key(c['state'], c['name']), c['name'])
    out.append([c['state'], name, fips, c['income'], c['poverty'], series, five])

target = os.path.join('data', 'county-economy.json.gz')
with gzip.open(target, 'wt', encoding='utf-8') as f:
    json.dump({'incomeYear': income_year, 'hpiYear': hpi_year, 'national': national, 'states': states, 'counties': out}, f, separators=(',', ':'))

found = {key(c[0], c[1]) for c in out}
missing = [k for k in spelled if k not in found and k[0] not in ('PR', 'GU', 'VI', 'AS', 'MP', 'FM', 'MH', 'PW')]
print(f'{len(out)} counties, income {income_year}, home prices {hpi_year}, {os.path.getsize(target) // 1024} KB')
print(f'{len(missing)} counties with deposits but no figures: {sorted(missing)[:20]}')
