// Written by scripts/fdic-banks.py from the FDIC’s Call Report figures; do not edit by hand.
// Loaded 2026-12-10. Commercial banks with $1B to $3B in assets, quarter ended 2026-06-30.
export const FDIC_PEER_QUARTER = '2026-06-30';
export const FDIC_PEER_COUNT = 534;
export const FDIC_PEER_MEASURES: Record<string, { median: number; count: number }> = {
  return_on_assets: { median: 1.24, count: 534 },
  net_interest_margin: { median: 3.76, count: 534 },
  efficiency_ratio: { median: 59.69, count: 534 },
  net_charge_off_ratio: { median: 0.03, count: 532 },
  delinquency_ratio_60_plus: { median: 0.49, count: 532 },
  loan_to_share_ratio: { median: 85.88, count: 534 },
  loan_growth: { median: 6.2, count: 532 },
  deposit_growth: { median: 5.33, count: 534 },
  net_worth_ratio: { median: 10.45, count: 534 },
  non_interest_income_share: { median: 13.79, count: 534 },
  provision_to_average_loans: { median: 0.13, count: 532 },
  allowance_to_loans: { median: 1.18, count: 532 },
};
