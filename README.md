# Infusion peak-shift simulator

Synthetic data for a class demonstration. Not real patient or hospital data.

A browser-based scenario tool for a fictional outpatient cancer infusion network
with three sites ("Main campus", "Regional site A", "Regional site B"). It tests
two levers:

1. **Capacity:** move short, single-drug visits out of the weekday midday peak,
   to later the same day, a regional site or home, and see how much peak nurse
   workload falls and how much room opens for new patients.
2. **Revenue:** if a payer's site-of-care rule is enforced, see how much revenue
   is kept through the center's own non-hospital channel versus lost to the
   payer's vendor.

All sample data and default assumptions are invented, for illustration only.
Student prototype built for Dana-Farber Cancer Institute by an MIT Sloan
Healthcare Lab team. Not an official Dana-Farber tool. All data shown is
synthetic: the sample data describes a fictional infusion network, not
Dana-Farber's own sites, staffing or revenue.

The organization name in the header is plain text set by `ORG_NAME` at the top
of `index.html`. The blue and gold colors are inspired by the client's visual
identity; no logo, wordmark, images or external fonts are used.

## Opening it online

If this repository is published with GitHub Pages, the simulator opens at the
Pages address in any desktop browser, with nothing to install. It is designed
for laptop and desktop screens (1280 pixels wide or more), not phones.

## How to open it

Double-click `index.html`. It opens in Chrome, Edge or Safari and works offline.
There are no external libraries, fonts, web requests or analytics. Files you load
with "Load your data" are read in the browser only and never uploaded.

- **Reset** puts every input back to its default. Reload the page to go back to
  the sample data after loading your own.
- **Download results** saves a CSV with the summary figures and the hourly
  before/after values for the current view.
- Best viewed at 1280 pixels wide or more.

## Files

| File | What it is |
|---|---|
| `index.html` | The page: layout, controls, charts and explanations. `ORG_NAME` is at the top. |
| `calc.js` | Every calculation, as pure functions with no page code. Runs in the browser and in Node. |
| `sample_data.js` | The sample CSV files embedded as JavaScript strings. Written by the script below; do not edit by hand. |
| `tools/make_sample_data_js.py` | Copies the CSVs in `data/` into `sample_data.js`. |
| `tests/check_calculations.js` | Calculation checks, run with Node. |
| `generate_sample_data.py` | Generates the synthetic sample data (Python 3 standard library). |
| `data/` | The sample CSV files and `README_data.md` (data dictionary, generation method, calibration). |

## Regenerating the sample data and sample_data.js

```bash
python3 generate_sample_data.py
```

```bash
python3 tools/make_sample_data_js.py
```

The first command writes the CSVs in `data/` (the default seed, 2027, gives the same
files every time; use `--seed` for another sample). The second copies them into
`sample_data.js` so the page can load them without a web server.

## Running the tests

```bash
node tests/check_calculations.js
```

The tests check that:
- (a) with no shift and the rule off, results equal the baseline and match
  `data/sample_hourly_summary_SYNTHETIC.csv`;
- (b) visits and nurse minutes always add back up to the baseline;
- (c) destination shares always total 100%;
- (d) a small hand-calculated example matches `calc.js`;
- (f) bad files give clear errors.

They also print (e), the default scenario's summary figures.

## Loading your own data

Use "Load your data" and choose the visits, staffing and sites CSV files (the
waitlist file is optional), in exactly the sample format described in
`data/README_data.md`. Each file's columns and values are checked (dates, times,
numbers, Y/N, known visit types, sites and staffing that match), and problems are
listed by row. Without a waitlist file, the refill cap is turned off. Weekly
figures divide totals by the number of distinct values in the `week` column.

## How it calculates

The page section "How this is calculated" gives every formula in plain English,
plus a worked example for any hour you click in the chart. In short:

- Chair minutes in an hour = a visit's minutes inside that hour.
- Nurse minutes in an hour = nurse_minutes × (chair minutes in the hour ÷ actual_minutes).
- Nurse capacity = nurses on shift × 60 × productive share (default 85%).
- Utilization = demand ÷ capacity. Overload = demand above capacity, in nurse-hours.

Main simplifications:
- Moved visits are added to receiving hours as nurse and chair minutes, not
  rebooked as individual appointments.
- Moved nurse time can land in any hour up to closing, and is not checked against
  closing time.
- Chairs are not modelled as a limit.
- Hourly figures cover opening hours only.
- "Peak nurse-hours freed" is measured before refill.
