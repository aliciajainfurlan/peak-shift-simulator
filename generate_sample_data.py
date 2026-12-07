#!/usr/bin/env python3
"""
generate_sample_data.py

Synthetic data for a class demonstration. Not real patient or hospital data.

Builds a small, invented dataset for a "peak-shift simulator" of a fictional
outpatient cancer infusion network with three sites. Every number below is
made up. Nothing is copied from, looked up from or modelled on a real
organization.

Uses the Python 3 standard library only. Run it like this:

    python3 generate_sample_data.py              # default seed 2027
    python3 generate_sample_data.py --seed 42    # a different random sample

The same seed always produces byte-for-byte identical files.

Files written (in ./data unless --outdir is given):
    sample_visits_SYNTHETIC.csv          one row per visit
    sample_staffing_SYNTHETIC.csv        nurses on shift by site, weekday, hour
    sample_sites_SYNTHETIC.csv           chairs and opening hours per site
    sample_waitlist_SYNTHETIC.csv        patients waiting to start, per day
    sample_hourly_summary_SYNTHETIC.csv  derived workload by site, weekday, hour
    README_data.md                       data dictionary and calibration results
"""

import argparse
import csv
import datetime
import math
import os
import random

# =============================================================================
# PARAMETERS: every assumption lives here, as a named constant.
# =============================================================================

DEFAULT_SEED = 2027
DEFAULT_OUTDIR = "data"

# ---- Calendar: 4 weeks of weekdays (20 operating days) ----------------------
START_DATE = datetime.date(2027, 3, 1)   # a Monday
END_DATE = datetime.date(2027, 3, 26)    # a Friday
WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"]

# ---- Sites -----------------------------------------------------------------
SITES = ["Main campus", "Regional site A", "Regional site B"]
REGIONAL_SITES = ["Regional site A", "Regional site B"]

# Opening hours (visits may not be booked to end after closing time).
SITE_HOURS = {
    "Main campus":     ("07:00", "20:00"),
    "Regional site A": ("08:00", "18:00"),
    "Regional site B": ("08:00", "18:00"),
}

# Infusion chairs per site (CALIBRATED, rounded to the nearest 5).
CHAIRS = {
    "Main campus":     120,
    "Regional site A": 35,
    "Regional site B": 20,
}

# ---- Volume: target average visits per day ---------------------------------
DAILY_VISIT_TARGET = {
    "Main campus":     {"Mon": 210, "Tue": 235, "Wed": 235, "Thu": 215, "Fri": 150},
    "Regional site A": {"Mon": 70,  "Tue": 70,  "Wed": 70,  "Thu": 70,  "Fri": 50},
    "Regional site B": {"Mon": 40,  "Tue": 40,  "Wed": 40,  "Thu": 40,  "Fri": 30},
}
SURGE_SITE = "Main campus"   # site that gets the random surge days
SURGE_DAY_COUNT = 2          # how many surge days
SURGE_EXTRA_SHARE = 0.12     # surge days get about 12% extra volume

# ---- Visit types -------------------------------------------------------------
VISIT_TYPES = [
    "combination_chemo",
    "single_drug_maintenance",
    "short_injection",
    "supportive_hydration",
    "transfusion",
]

# Share of visits by type: Main campus vs. the regional sites (percent).
TYPE_SHARE = {
    "Main campus": {"combination_chemo": 30, "single_drug_maintenance": 25,
                    "short_injection": 20, "supportive_hydration": 15,
                    "transfusion": 10},
    "Regional":    {"combination_chemo": 25, "single_drug_maintenance": 30,
                    "short_injection": 25, "supportive_hydration": 15,
                    "transfusion": 5},
}

# Actual chair time in minutes: (mean, standard deviation, minimum, maximum).
ACTUAL_MINUTES = {
    "combination_chemo":       (240, 60, 150, 420),
    "single_drug_maintenance": (60, 15, 30, 120),
    "short_injection":         (15, 5, 5, 30),
    "supportive_hydration":    (120, 30, 60, 240),
    "transfusion":             (180, 40, 90, 300),
}

# Booked (scheduled) chair time in minutes.
BOOKED_MINUTES = {
    "combination_chemo":       240,
    "single_drug_maintenance": 60,
    "short_injection":         15,
    "supportive_hydration":    120,
    "transfusion":             120,
}

# Active nursing minutes during the visit: (mean, standard deviation).
NURSE_MINUTES = {
    "combination_chemo":       (75, 15),
    "single_drug_maintenance": (30, 8),
    "short_injection":         (12, 3),
    "supportive_hydration":    (35, 10),
    "transfusion":             (50, 10),
}
MIN_NURSE_MINUTES = 2        # every visit needs at least this much nursing

# Window in which visits of each type may start (before clipping to site hours).
START_WINDOW = {
    "combination_chemo":       ("07:30", "12:00"),
    "single_drug_maintenance": ("08:00", "17:00"),
    "short_injection":         ("08:00", "17:30"),
    "supportive_hydration":    ("09:00", "16:00"),
    "transfusion":             ("08:00", "14:00"),
}

# Busiest part of each start window (start time >= first and < second).
BUSIEST_WINDOW = {
    "combination_chemo":       ("08:30", "10:00"),
    "single_drug_maintenance": ("10:00", "13:00"),
    "short_injection":         ("10:30", "13:30"),
    "supportive_hydration":    ("11:30", "14:30"),
    "transfusion":             ("11:00", "13:00"),
}
SLOT_MINUTES = 15        # start times fall on 15-minute increments
BUSY_SLOT_WEIGHT = 4     # a 15-min slot in the busiest window is 4x as likely

# ---- Payers and revenue ----------------------------------------------------
PAYER_SHARE = {"Commercial_A": 15, "Commercial_other": 35,
               "Medicare": 40, "Medicaid": 10}
REVENUE_MULTIPLIER = {"Commercial_A": 1.0, "Commercial_other": 1.0,
                      "Medicare": 0.6, "Medicaid": 0.4}
BASE_REVENUE_USD = {     # illustrative net revenue for a commercial payer
    "combination_chemo":       2000,
    "single_drug_maintenance": 1200,
    "short_injection":         250,
    "supportive_hydration":    500,
    "transfusion":             800,
}
REVENUE_NOISE_SHARE = 0.10   # each visit varies +/-10% around its base
REVENUE_ROUND_TO = 5         # round revenue to the nearest $5

# Commercial_A has a site-of-care rule for maintenance patients past their
# introductory doses.
SITE_OF_CARE_RULE_PAYER = "Commercial_A"
SITE_OF_CARE_RULE_TYPE = "single_drug_maintenance"
SITE_OF_CARE_RULE_SHARE = 0.85

# Share of each type flagged as a clinically movable candidate (others: 0).
MOVABLE_SHARE = {"single_drug_maintenance": 0.90, "short_injection": 0.95}

# A visit may not be booked to end after closing; the actual visit may run
# past closing by at most this many minutes.
MAX_OVERRUN_MINUTES = 60

# ---- Nurse staffing (CALIBRATED) -------------------------------------------
# Nurses on shift for each opening hour, starting at the site's opening hour.
# The same pattern is used every weekday, so lower-volume Fridays show slack.
STAFFING = {
    # hour:           07  08  09  10  11  12  13  14  15  16  17  18  19
    "Main campus":     [6, 14, 22, 26, 30, 30, 26, 22, 18, 12, 8, 5, 4],
    # hour:           08  09  10  11  12  13  14  15  16  17
    "Regional site A": [4, 7, 12, 15, 15, 14, 10, 7, 5, 3],
    "Regional site B": [3, 5, 7, 8, 8, 8, 5, 4, 3, 2],
}
PRODUCTIVE_SHARE = 0.85   # 15% of each nurse-hour goes to breaks/documentation

# ---- Waitlist --------------------------------------------------------------
WAITLIST_RANGE = {        # patients cleared to start but not yet scheduled
    "Main campus":     (15, 30),
    "Regional site A": (3, 8),
    "Regional site B": (3, 8),
}
WAITLIST_MAX_DAILY_CHANGE = {"Main campus": 4,
                             "Regional site A": 2, "Regional site B": 2}

# ---- Calibration targets (used only by the checks) -------------------------
PEAK_HOURS = [10, 11, 12, 13]           # 10:00-14:00
CORE_PEAK_HOURS = [11, 12]              # 11:00-13:00
MAIN_PEAK_UTIL_RANGE = (108, 118)       # target 1
MAIN_SHOULDER_MAX_UTIL = 75             # target 2 (before 09:00, from 16:00)
MAIN_FRIDAY_MAX_UTIL = 90               # target 3
REGIONAL_PEAK_UTIL_RANGE = (75, 90)     # target 4
REGIONAL_AFTERNOON_HOURS = [13, 14, 15, 16]   # 13:00-17:00
REGIONAL_AFTERNOON_MAX_UTIL = 65        # target 4
MAIN_CHAIR_PEAK_RANGE = (70, 85)        # target 5 (% of chairs)
MOVABLE_START_SHARE_RANGE = (40, 55)    # target 6
MOVABLE_NURSE_SHARE_RANGE = (20, 30)    # target 6
MOVE_FRACTION = 2 / 3                   # target 6: move about two-thirds ...
AFTER_MOVE_UTIL_RANGE = (92, 108)       # ... and land at "roughly 100%"
TOTAL_VISITS_RANGE = (6000, 6500)
VOLUME_TOLERANCE_SE = 3                 # site x weekday averages within 3
                                        # standard errors of Poisson noise
MAX_VISITS_FILE_BYTES = 1_000_000

# What was changed during calibration (copied into README_data.md).
CALIBRATION_NOTES = """\
Only staffing levels and chair counts were changed. Demand assumptions
(volumes, visit mix, durations, start windows, busiest times) stayed as
specified. Target 6 passed on the first run, so the busiest start times were
not touched.

| parameter | first run (guess) | final |
|---|---|---|
| Main campus nurses, 07:00-19:00 | 6,16,22,23,23,23,23,23,22,15,9,6,4 | 6,14,22,26,30,30,26,22,18,12,8,5,4 |
| Regional A nurses, 08:00-17:00 | 4,6,8,8,8,8,8,7,5,3 | 4,7,12,15,15,14,10,7,5,3 |
| Regional B nurses, 08:00-17:00 | 3,4,5,5,5,5,5,4,3,2 | 3,5,7,8,8,8,5,4,3,2 |
| Chairs (Main / A / B) | 85 / 30 / 20 | 120 / 35 / 20 |

First-run results: Main Mon-Thu 10-14 average 135% (T1a fail), Main Friday
peak 109% (T3 fail), regional peaks 152% and 127% with afternoons near 100%
(T4 fail), Main chairs at 110% of 85 (T5 fail), and 117% after moving 2/3
of movable visits (T6c fail). Main campus demand is sharply peaked at
11:00-13:00, so the final pattern adds mid-day nurses (staggered shifts
overlapping at 11:00-13:00) rather than raising a flat level. A flat level
high enough for Mon-Thu would leave Friday right at the 90% limit.

The volume check was also changed from "within 8% of target" to "within 3
standard errors of Poisson noise". With only 4 days per weekday, the noise
alone is about 6% at the regional sites. This check is a sanity check on
the generator, not one of the calibration targets.

Thin margins for seed 2027: T1b (Wed 110.8% vs Thu 110.6%; Thursday got
a surge day) and T6b (20.9% vs a 20% floor). Staffing was tuned to seed 2027.
In a spot check, seed 1 also passed every check, but seeds 2, 3, 42 and 99
each missed 1-3 targets by small amounts (regional peaks, regional afternoons,
Main chair peak), because 4 weeks of data are noisy.
"""

# =============================================================================
# SMALL HELPERS
# =============================================================================


def to_minutes(hhmm):
    """'08:30' -> 510 (minutes after midnight)."""
    hours, minutes = hhmm.split(":")
    return int(hours) * 60 + int(minutes)


def to_hhmm(minutes):
    """510 -> '08:30'."""
    return "%02d:%02d" % (minutes // 60, minutes % 60)


def operating_dates():
    """All weekdays from START_DATE to END_DATE."""
    dates = []
    day = START_DATE
    while day <= END_DATE:
        if day.weekday() < 5:          # Monday=0 ... Friday=4
            dates.append(day)
        day += datetime.timedelta(days=1)
    return dates


def poisson(rng, mean):
    """Random whole number with a Poisson distribution (Knuth's method)."""
    limit = math.exp(-mean)
    count, product = 0, rng.random()
    while product > limit:
        count += 1
        product *= rng.random()
    return count


def truncated_normal(rng, mean, sd, low, high):
    """Normal random number, redrawn until it lies inside [low, high]."""
    while True:
        value = rng.gauss(mean, sd)
        if low <= value <= high:
            return value


def site_open_close(site):
    open_time, close_time = SITE_HOURS[site]
    return to_minutes(open_time), to_minutes(close_time)


def site_hours_list(site):
    """Start-of-hour list for the hours a site is open, e.g. [7, 8, ..., 19]."""
    open_m, close_m = site_open_close(site)
    return list(range(open_m // 60, close_m // 60))


def nurses_on_shift(site, hour):
    return STAFFING[site][hour - site_hours_list(site)[0]]


def nurse_capacity_minutes(site, hour):
    """Nurse capacity in an hour = nurses x 60 x 0.85."""
    return nurses_on_shift(site, hour) * 60 * PRODUCTIVE_SHARE


def start_slots(visit_type, site):
    """Allowed start times (minutes) and their relative likelihood.

    The type's start window is clipped to the site's hours, and to the latest
    time at which the booked visit still ends by closing time.
    """
    open_m, close_m = site_open_close(site)
    first = max(to_minutes(START_WINDOW[visit_type][0]), open_m)
    last = min(to_minutes(START_WINDOW[visit_type][1]),
               close_m - BOOKED_MINUTES[visit_type])
    busy_from = to_minutes(BUSIEST_WINDOW[visit_type][0])
    busy_to = to_minutes(BUSIEST_WINDOW[visit_type][1])
    slots, weights = [], []
    t = first
    while t <= last:
        slots.append(t)
        weights.append(BUSY_SLOT_WEIGHT if busy_from <= t < busy_to else 1)
        t += SLOT_MINUTES
    return slots, weights


# =============================================================================
# STEP 1: GENERATE VISITS
# =============================================================================


def make_visit(rng, date, site):
    """Create one visit (a dict) at a site on a date."""
    share_group = "Main campus" if site == "Main campus" else "Regional"
    open_m, close_m = site_open_close(site)

    # Visit type
    shares = TYPE_SHARE[share_group]
    visit_type = rng.choices(VISIT_TYPES,
                             weights=[shares[t] for t in VISIT_TYPES])[0]

    # Start time (15-minute slot, more likely inside the busiest window)
    slots, weights = start_slots(visit_type, site)
    start = rng.choices(slots, weights=weights)[0]

    # Chair time: booked is fixed by type; actual varies around its mean
    booked = BOOKED_MINUTES[visit_type]
    mean, sd, low, high = ACTUAL_MINUTES[visit_type]
    actual = round(truncated_normal(rng, mean, sd, low, high))
    actual = min(actual, close_m + MAX_OVERRUN_MINUTES - start)

    # Active nursing minutes (never more than the chair time)
    n_mean, n_sd = NURSE_MINUTES[visit_type]
    nurse = round(rng.gauss(n_mean, n_sd))
    nurse = max(MIN_NURSE_MINUTES, min(nurse, actual))

    # Payer and the site-of-care rule
    payer = rng.choices(list(PAYER_SHARE), weights=list(PAYER_SHARE.values()))[0]
    rule_draw = rng.random()
    rule = "Y" if (payer == SITE_OF_CARE_RULE_PAYER
                   and visit_type == SITE_OF_CARE_RULE_TYPE
                   and rule_draw < SITE_OF_CARE_RULE_SHARE) else "N"

    # Movable candidate flag
    movable = "Y" if rng.random() < MOVABLE_SHARE.get(visit_type, 0) else "N"

    # Revenue = base x payer multiplier x small random variation
    noise = rng.uniform(-REVENUE_NOISE_SHARE, REVENUE_NOISE_SHARE)
    revenue = BASE_REVENUE_USD[visit_type] * REVENUE_MULTIPLIER[payer] * (1 + noise)
    revenue = int(REVENUE_ROUND_TO * round(revenue / REVENUE_ROUND_TO))

    return {
        "date": date, "site": site, "start": start, "visit_type": visit_type,
        "booked_minutes": booked, "actual_minutes": actual,
        "nurse_minutes": nurse, "payer_group": payer,
        "site_of_care_rule_applies": rule, "movable_candidate": movable,
        "revenue_usd": revenue,
    }


def generate_visits(rng):
    dates = operating_dates()
    surge_dates = sorted(rng.sample(dates, SURGE_DAY_COUNT))
    visits = []
    for date in dates:
        weekday = WEEKDAYS[date.weekday()]
        for site in SITES:
            mean = DAILY_VISIT_TARGET[site][weekday]
            if site == SURGE_SITE and date in surge_dates:
                mean *= 1 + SURGE_EXTRA_SHARE
            for _ in range(poisson(rng, mean)):
                visits.append(make_visit(rng, date, site))

    # Order rows by date, site, start time, then number them V00001, ...
    visits.sort(key=lambda v: (v["date"], SITES.index(v["site"]), v["start"]))
    for number, visit in enumerate(visits, start=1):
        visit["visit_id"] = "V%05d" % number
        visit["weekday"] = WEEKDAYS[visit["date"].weekday()]
        visit["week"] = (visit["date"] - START_DATE).days // 7 + 1
    return visits, surge_dates


# =============================================================================
# STEP 2: WAITLIST
# =============================================================================


def generate_waitlist(rng):
    """A bounded random walk per site: changes a little each day."""
    rows = []
    level = {site: rng.randint(*WAITLIST_RANGE[site]) for site in SITES}
    for date in operating_dates():
        for site in SITES:
            low, high = WAITLIST_RANGE[site]
            step = WAITLIST_MAX_DAILY_CHANGE[site]
            level[site] = max(low, min(high, level[site] + rng.randint(-step, step)))
            rows.append({"date": date.isoformat(), "site": site,
                         "new_patients_waiting": level[site]})
    return rows


# =============================================================================
# STEP 3: WORKLOAD RULES (the app will reuse these)
# =============================================================================


def minutes_in_hour(start, length, hour):
    """How many minutes of [start, start+length) fall inside the given hour."""
    hour_start, hour_end = hour * 60, hour * 60 + 60
    return max(0, min(start + length, hour_end) - max(start, hour_start))


def visit_hourly_load(visit):
    """For one visit: {hour: (chair minutes, nurse minutes)}.

    Chair minutes = the visit's minutes in that hour.
    Nurse minutes = nurse_minutes spread evenly over actual_minutes.
    """
    load = {}
    start, length = visit["start"], visit["actual_minutes"]
    nurse_per_minute = visit["nurse_minutes"] / length
    for hour in range(start // 60, (start + length - 1) // 60 + 1):
        chair_min = minutes_in_hour(start, length, hour)
        load[hour] = (chair_min, chair_min * nurse_per_minute)
    return load


def hourly_averages(visits):
    """Average over the 4 weeks for each site x weekday x hour.

    Returns (summary dict, nurse minutes that fell after closing time).
    """
    days_per_weekday = {wd: 0 for wd in WEEKDAYS}
    for date in operating_dates():
        days_per_weekday[WEEKDAYS[date.weekday()]] += 1

    totals = {}   # (site, weekday, hour) -> running sums
    for site in SITES:
        for wd in WEEKDAYS:
            for hour in site_hours_list(site):
                totals[(site, wd, hour)] = {
                    "starts": {t: 0 for t in VISIT_TYPES},
                    "chair_minutes": 0.0, "nurse_minutes": 0.0}

    after_close_nurse_minutes = 0.0
    for v in visits:
        site, wd = v["site"], v["weekday"]
        totals[(site, wd, v["start"] // 60)]["starts"][v["visit_type"]] += 1
        for hour, (chair_min, nurse_min) in visit_hourly_load(v).items():
            key = (site, wd, hour)
            if key in totals:
                totals[key]["chair_minutes"] += chair_min
                totals[key]["nurse_minutes"] += nurse_min
            else:
                after_close_nurse_minutes += nurse_min

    summary = {}
    for (site, wd, hour), t in totals.items():
        n_days = days_per_weekday[wd]
        demand = t["nurse_minutes"] / n_days
        capacity = nurse_capacity_minutes(site, hour)
        summary[(site, wd, hour)] = {
            "starts": {vt: t["starts"][vt] / n_days for vt in VISIT_TYPES},
            "chairs_occupied": t["chair_minutes"] / 60 / n_days,
            "nurse_demand": demand,
            "nurse_capacity": capacity,
            "utilization": 100 * demand / capacity,
        }
    return summary, after_close_nurse_minutes


# =============================================================================
# STEP 4: WRITE FILES
# =============================================================================

VISIT_FIELDS = ["visit_id", "date", "week", "weekday", "site", "start_time",
                "visit_type", "booked_minutes", "actual_minutes",
                "nurse_minutes", "payer_group", "site_of_care_rule_applies",
                "movable_candidate", "revenue_usd"]


def write_csv(path, fieldnames, rows):
    # newline="" + lineterminator keep files identical on every platform
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def write_all_files(outdir, visits, waitlist, summary):
    os.makedirs(outdir, exist_ok=True)

    visit_rows = []
    for v in visits:
        row = dict(v)
        row["date"] = v["date"].isoformat()
        row["start_time"] = to_hhmm(v["start"])
        visit_rows.append({k: row[k] for k in VISIT_FIELDS})
    write_csv(os.path.join(outdir, "sample_visits_SYNTHETIC.csv"),
              VISIT_FIELDS, visit_rows)

    staffing_rows = [{"site": s, "weekday": wd, "hour": "%02d:00" % h,
                      "nurses_on_shift": nurses_on_shift(s, h)}
                     for s in SITES for wd in WEEKDAYS for h in site_hours_list(s)]
    write_csv(os.path.join(outdir, "sample_staffing_SYNTHETIC.csv"),
              ["site", "weekday", "hour", "nurses_on_shift"], staffing_rows)

    site_rows = [{"site": s, "chairs": CHAIRS[s], "open_time": SITE_HOURS[s][0],
                  "close_time": SITE_HOURS[s][1]} for s in SITES]
    write_csv(os.path.join(outdir, "sample_sites_SYNTHETIC.csv"),
              ["site", "chairs", "open_time", "close_time"], site_rows)

    write_csv(os.path.join(outdir, "sample_waitlist_SYNTHETIC.csv"),
              ["date", "site", "new_patients_waiting"], waitlist)

    summary_fields = (["site", "weekday", "hour"]
                      + ["avg_starts_" + t for t in VISIT_TYPES]
                      + ["avg_starts_total", "avg_chairs_occupied",
                         "avg_nurse_demand_minutes", "nurse_capacity_minutes",
                         "nurse_utilization_pct"])
    summary_rows = []
    for s in SITES:
        for wd in WEEKDAYS:
            for h in site_hours_list(s):
                r = summary[(s, wd, h)]
                row = {"site": s, "weekday": wd, "hour": "%02d:00" % h}
                for t in VISIT_TYPES:
                    row["avg_starts_" + t] = "%.2f" % r["starts"][t]
                row["avg_starts_total"] = "%.2f" % sum(r["starts"].values())
                row["avg_chairs_occupied"] = "%.1f" % r["chairs_occupied"]
                row["avg_nurse_demand_minutes"] = "%.1f" % r["nurse_demand"]
                row["nurse_capacity_minutes"] = "%.1f" % r["nurse_capacity"]
                row["nurse_utilization_pct"] = "%.1f" % r["utilization"]
                summary_rows.append(row)
    write_csv(os.path.join(outdir, "sample_hourly_summary_SYNTHETIC.csv"),
              summary_fields, summary_rows)


# =============================================================================
# STEP 5: CHECKS AND REPORT
# =============================================================================


def in_range(value, bounds):
    return bounds[0] <= value <= bounds[1]


def run_checks(visits, surge_dates, waitlist, summary, seed, outdir):
    """Returns a list of (name, passed, detail) tuples."""
    checks = []
    util = {k: r["utilization"] for k, r in summary.items()}
    main = "Main campus"
    mon_thu = ["Mon", "Tue", "Wed", "Thu"]

    # ---- Volume and file size ----
    total = len(visits)
    checks.append(("Total visits 6,000-6,500", in_range(total, TOTAL_VISITS_RANGE),
                   "%d visits" % total))
    # Each site x weekday average should sit within 3 standard errors of its
    # target (Poisson noise over 4 days; surge days raise the expected value).
    surge_set = set(surge_dates)
    worst = 0.0
    n_days = {wd: sum(1 for d in operating_dates() if WEEKDAYS[d.weekday()] == wd)
              for wd in WEEKDAYS}
    for s in SITES:
        for wd in WEEKDAYS:
            dates = [d for d in operating_dates() if WEEKDAYS[d.weekday()] == wd]
            expected = sum(DAILY_VISIT_TARGET[s][wd] * (1 + SURGE_EXTRA_SHARE
                           if s == SURGE_SITE and d in surge_set else 1)
                           for d in dates)
            count = sum(1 for v in visits if v["site"] == s and v["weekday"] == wd)
            worst = max(worst, abs(count - expected) / math.sqrt(expected))
    checks.append(("Site x weekday volumes within 3 standard errors of target",
                   worst <= VOLUME_TOLERANCE_SE,
                   "largest gap %.1f standard errors" % worst))
    size = os.path.getsize(os.path.join(outdir, "sample_visits_SYNTHETIC.csv"))
    checks.append(("Visits file under 1 MB", size < MAX_VISITS_FILE_BYTES,
                   "%d bytes" % size))

    # ---- Scheduling rules ----
    bad = 0
    for v in visits:
        open_m, close_m = site_open_close(v["site"])
        if (v["start"] % SLOT_MINUTES or v["start"] < open_m
                or v["start"] + v["booked_minutes"] > close_m
                or v["start"] + v["actual_minutes"] > close_m + MAX_OVERRUN_MINUTES
                or v["nurse_minutes"] > v["actual_minutes"]):
            bad += 1
    checks.append(("Hours rules (15-min starts, booked end <= close, "
                   "actual <= close+60, nurse <= chair time)", bad == 0,
                   "%d violations" % bad))

    # ---- Target 1: Main campus Mon-Thu 10:00-14:00 ----
    peak_avg = {wd: sum(util[(main, wd, h)] for h in PEAK_HOURS) / len(PEAK_HOURS)
                for wd in mon_thu}
    overall = sum(peak_avg.values()) / len(peak_avg)
    checks.append(("T1a Main Mon-Thu 10-14 avg utilization 108-118%",
                   in_range(overall, MAIN_PEAK_UTIL_RANGE),
                   "%.1f%% (" % overall + ", ".join(
                       "%s %.1f" % (wd, peak_avg[wd]) for wd in mon_thu) + ")"))
    checks.append(("T1b Tue and Wed highest",
                   min(peak_avg["Tue"], peak_avg["Wed"])
                   > max(peak_avg["Mon"], peak_avg["Thu"]),
                   "Tue/Wed min %.1f vs Mon/Thu max %.1f" % (
                       min(peak_avg["Tue"], peak_avg["Wed"]),
                       max(peak_avg["Mon"], peak_avg["Thu"]))))
    core_min = min(util[(main, wd, h)] for wd in mon_thu for h in CORE_PEAK_HOURS)
    checks.append(("T1c Every Mon-Thu above 100% at 11:00 and 12:00",
                   core_min > 100, "lowest %.1f%%" % core_min))

    # ---- Target 2: Main shoulders ----
    shoulder = [h for h in site_hours_list(main) if h < 9 or h >= 16]
    shoulder_max = max(util[(main, wd, h)] for wd in WEEKDAYS for h in shoulder)
    checks.append(("T2 Main before 09:00 and from 16:00 under 75%",
                   shoulder_max < MAIN_SHOULDER_MAX_UTIL,
                   "highest %.1f%%" % shoulder_max))

    # ---- Target 3: Main Fridays ----
    fri_max = max(util[(main, "Fri", h)] for h in site_hours_list(main))
    checks.append(("T3 Main Friday never above 90%",
                   fri_max <= MAIN_FRIDAY_MAX_UTIL, "highest %.1f%%" % fri_max))

    # ---- Target 4: Regional sites ----
    for s in REGIONAL_SITES:
        peak = max(util[(s, wd, h)] for wd in WEEKDAYS for h in site_hours_list(s))
        aft = max(util[(s, wd, h)] for wd in WEEKDAYS for h in REGIONAL_AFTERNOON_HOURS)
        checks.append(("T4 %s peak 75-90%%" % s,
                       in_range(peak, REGIONAL_PEAK_UTIL_RANGE), "%.1f%%" % peak))
        checks.append(("T4 %s 13:00-17:00 under 65%%" % s,
                       aft < REGIONAL_AFTERNOON_MAX_UTIL, "highest %.1f%%" % aft))

    # ---- Target 5: chairs ----
    chair_peak = max(summary[(main, wd, h)]["chairs_occupied"]
                     for wd in WEEKDAYS for h in site_hours_list(main))
    chair_pct = 100 * chair_peak / CHAIRS[main]
    checks.append(("T5 Main peak chair occupancy 70-85% of chairs",
                   in_range(chair_pct, MAIN_CHAIR_PEAK_RANGE),
                   "%.1f of %d chairs = %.1f%%" % (chair_peak, CHAIRS[main], chair_pct)))
    for s in REGIONAL_SITES:
        peak = max(summary[(s, wd, h)]["chairs_occupied"]
                   for wd in WEEKDAYS for h in site_hours_list(s))
        checks.append(("T5 %s chairs not the constraint (peak <= 85%%)" % s,
                       100 * peak / CHAIRS[s] <= 85,
                       "%.1f of %d chairs = %.0f%%" % (peak, CHAIRS[s],
                                                       100 * peak / CHAIRS[s])))

    # ---- Target 6: movable candidates at Main 10:00-14:00 ----
    window_from, window_to = PEAK_HOURS[0] * 60, (PEAK_HOURS[-1] + 1) * 60
    main_visits = [v for v in visits if v["site"] == main]
    in_window = [v for v in main_visits if window_from <= v["start"] < window_to]
    movable = [v for v in in_window if v["movable_candidate"] == "Y"]
    start_share = 100 * len(movable) / len(in_window)

    def window_nurse_minutes(vs):
        return sum(load[1] for v in vs
                   for h, load in visit_hourly_load(v).items() if h in PEAK_HOURS)

    nurse_total = window_nurse_minutes(main_visits)
    nurse_movable = window_nurse_minutes(
        [v for v in main_visits if v["movable_candidate"] == "Y"
         and window_from <= v["start"] < window_to])
    nurse_share = 100 * nurse_movable / nurse_total
    checks.append(("T6a Movable = 40-55% of Main starts 10-14",
                   in_range(start_share, MOVABLE_START_SHARE_RANGE),
                   "%.1f%% (%d of %d)" % (start_share, len(movable), len(in_window))))
    checks.append(("T6b Movable = 20-30% of Main nurse demand 10-14",
                   in_range(nurse_share, MOVABLE_NURSE_SHARE_RANGE),
                   "%.1f%%" % nurse_share))

    # Simulate moving about two-thirds of them out of the window (separate
    # random stream, so the check never changes the data).
    move_rng = random.Random(seed + 1)
    moved_ids = {v["visit_id"] for v in movable if move_rng.random() < MOVE_FRACTION}
    remaining = [v for v in main_visits
                 if v["visit_id"] not in moved_ids and v["weekday"] in mon_thu]
    days_mon_thu = sum(n_days[wd] for wd in mon_thu)
    after = 0.0
    for h in PEAK_HOURS:
        demand = sum(load[1] for v in remaining
                     for hh, load in visit_hourly_load(v).items() if hh == h)
        after += 100 * demand / days_mon_thu / nurse_capacity_minutes(main, h)
    after /= len(PEAK_HOURS)
    checks.append(("T6c Moving ~2/3 of them brings Mon-Thu 10-14 to ~100% (92-108%)",
                   in_range(after, AFTER_MOVE_UTIL_RANGE),
                   "moved %d visits; %.1f%% -> %.1f%%" % (len(moved_ids), overall, after)))

    # ---- Target 7: staffing pattern and chair rounding ----
    shape_ok = all(STAFFING[s][0] < max(STAFFING[s]) and
                   STAFFING[s][-1] < max(STAFFING[s]) and
                   len(STAFFING[s]) == len(site_hours_list(s)) for s in SITES)
    checks.append(("T7 Same staffing every weekday; first/last hours lower",
                   shape_ok, "; ".join("%s %s" % (s.split()[-1], STAFFING[s])
                                       for s in SITES)))
    checks.append(("T7 Chairs rounded to nearest 5",
                   all(CHAIRS[s] % 5 == 0 for s in SITES),
                   ", ".join("%s %d" % (s, CHAIRS[s]) for s in SITES)))

    # ---- Target 8: waitlist ----
    for s in SITES:
        values = [r["new_patients_waiting"] for r in waitlist if r["site"] == s]
        checks.append(("T8 %s waitlist %d-%d" % ((s,) + WAITLIST_RANGE[s]),
                       in_range(min(values), WAITLIST_RANGE[s])
                       and in_range(max(values), WAITLIST_RANGE[s]),
                       "min %d, max %d" % (min(values), max(values))))
    return checks


def build_report(visits, surge_dates, summary, after_close, checks):
    """All the printed results as a list of text lines (also used in README)."""
    out = []
    n_days = {wd: sum(1 for d in operating_dates() if WEEKDAYS[d.weekday()] == wd)
              for wd in WEEKDAYS}

    out.append("VISITS BY SITE AND WEEKDAY (total over 4 weeks / average per day "
               "/ target)")
    out.append("%-16s" % "site" + "".join("%18s" % wd for wd in WEEKDAYS) + "%8s" % "total")
    for s in SITES:
        line = "%-16s" % s
        for wd in WEEKDAYS:
            c = sum(1 for v in visits if v["site"] == s and v["weekday"] == wd)
            line += "%18s" % ("%d / %.1f / %d" % (c, c / n_days[wd],
                                                    DAILY_VISIT_TARGET[s][wd]))
        line += "%8d" % sum(1 for v in visits if v["site"] == s)
        out.append(line)
    out.append("Total visits: %d.  Surge days at %s: %s" % (
        len(visits), SURGE_SITE, ", ".join(d.isoformat() for d in surge_dates)))
    out.append("")

    out.append("VISIT-TYPE SHARES (actual %, target % in brackets)")
    for group, sites in (("Main campus", ["Main campus"]), ("Regional", REGIONAL_SITES)):
        vs = [v for v in visits if v["site"] in sites]
        parts = ["%s %.1f [%d]" % (t, 100 * sum(1 for v in vs if v["visit_type"] == t)
                                   / len(vs), TYPE_SHARE[group][t]) for t in VISIT_TYPES]
        out.append("  %-12s %s" % (group, "; ".join(parts)))
    out.append("PAYER SHARES (all visits)")
    out.append("  " + "; ".join("%s %.1f [%d]" % (
        p, 100 * sum(1 for v in visits if v["payer_group"] == p) / len(visits),
        PAYER_SHARE[p]) for p in PAYER_SHARE))
    sdm_a = [v for v in visits if v["payer_group"] == SITE_OF_CARE_RULE_PAYER
             and v["visit_type"] == SITE_OF_CARE_RULE_TYPE]
    out.append("  Site-of-care rule = Y: %d visits (%.1f%% of Commercial_A "
               "single_drug_maintenance)" % (
                   sum(1 for v in visits if v["site_of_care_rule_applies"] == "Y"),
                   100 * sum(1 for v in sdm_a if v["site_of_care_rule_applies"] == "Y")
                   / len(sdm_a)))
    out.append("  Movable candidates: %d visits (%.1f%% of all)" % (
        sum(1 for v in visits if v["movable_candidate"] == "Y"),
        100 * sum(1 for v in visits if v["movable_candidate"] == "Y") / len(visits)))
    out.append("  Revenue over 4 weeks: $%s" % format(
        sum(v["revenue_usd"] for v in visits), ","))
    out.append("")

    def detail_table(site, wd):
        out.append("HOURLY WORKLOAD: %s, average %s" % (site, wd))
        out.append("  hour  starts  chairs  nurses  demand  capacity   util")
        for h in site_hours_list(site):
            r = summary[(site, wd, h)]
            out.append("  %02d:00 %6.1f  %6.1f  %6d  %6.0f  %8.0f  %5.1f%% %s" % (
                h, sum(r["starts"].values()), r["chairs_occupied"],
                nurses_on_shift(site, h), r["nurse_demand"], r["nurse_capacity"],
                r["utilization"], "#" * int(r["utilization"] / 5)))
        out.append("")

    detail_table("Main campus", "Tue")
    detail_table("Main campus", "Fri")
    for s in REGIONAL_SITES:
        out.append("NURSE UTILIZATION %% BY WEEKDAY: %s" % s)
        out.append("  hour  nurses" + "".join("%7s" % wd for wd in WEEKDAYS))
        for h in site_hours_list(s):
            out.append("  %02d:00 %6d" % (h, nurses_on_shift(s, h)) + "".join(
                "%7.1f" % summary[(s, wd, h)]["utilization"] for wd in WEEKDAYS))
        out.append("")
    out.append("Main campus utilization % by weekday (for reference)")
    out.append("  hour  nurses" + "".join("%7s" % wd for wd in WEEKDAYS))
    for h in site_hours_list("Main campus"):
        out.append("  %02d:00 %6d" % (h, nurses_on_shift("Main campus", h)) + "".join(
            "%7.1f" % summary[("Main campus", wd, h)]["utilization"] for wd in WEEKDAYS))
    out.append("Nurse minutes falling after closing time (not in hourly tables): "
               "%.0f over 4 weeks" % after_close)
    out.append("")

    out.append("CALIBRATION CHECKS")
    for name, passed, detail in checks:
        out.append("  [%s] %s: %s" % ("PASS" if passed else "FAIL", name, detail))
    n_fail = sum(1 for c in checks if not c[1])
    out.append("  %d of %d checks passed." % (len(checks) - n_fail, len(checks)))
    return out


# =============================================================================
# STEP 6: README
# =============================================================================

DATA_DICTIONARY = """\
### sample_visits_SYNTHETIC.csv (one row per visit)

| field | type | description |
|---|---|---|
| visit_id | text | V00001, V00002, ... in date, site, start-time order |
| date | YYYY-MM-DD | Operating day (weekdays 2027-03-01 to 2027-03-26) |
| week | 1-4 | Week of the 4-week sample |
| weekday | Mon-Fri | Day of week |
| site | text | Main campus, Regional site A or Regional site B |
| start_time | HH:MM | Chair start time, 15-minute increments |
| visit_type | text | combination_chemo, single_drug_maintenance, short_injection, supportive_hydration, transfusion |
| booked_minutes | integer | Scheduled chair time (fixed per visit type) |
| actual_minutes | integer | Actual chair time |
| nurse_minutes | integer | Active nursing minutes during the visit (never more than actual_minutes) |
| payer_group | text | Commercial_A (has a site-of-care rule), Commercial_other, Medicare, Medicaid |
| site_of_care_rule_applies | Y/N | Y only for Commercial_A single_drug_maintenance patients past their introductory doses |
| movable_candidate | Y/N | Default flag: the visit could clinically move (time, site or home) |
| revenue_usd | integer | Illustrative net revenue per visit, US dollars |

### sample_staffing_SYNTHETIC.csv

| field | type | description |
|---|---|---|
| site | text | Site name |
| weekday | Mon-Fri | Day of week (same pattern every weekday) |
| hour | HH:00 | Start of the hour |
| nurses_on_shift | integer | Infusion nurses working that hour |

### sample_sites_SYNTHETIC.csv

| field | type | description |
|---|---|---|
| site | text | Site name |
| chairs | integer | Infusion chairs (rounded to the nearest 5) |
| open_time | HH:MM | Opening time; first possible start |
| close_time | HH:MM | Closing time; booked visits must end by then |

### sample_waitlist_SYNTHETIC.csv

| field | type | description |
|---|---|---|
| date | YYYY-MM-DD | Operating day |
| site | text | Site name |
| new_patients_waiting | integer | Patients cleared to start treatment but not yet scheduled |

### sample_hourly_summary_SYNTHETIC.csv (derived from the files above)

| field | type | description |
|---|---|---|
| site | text | Site name |
| weekday | Mon-Fri | Day of week |
| hour | HH:00 | Start of the hour (opening hours only) |
| avg_starts_<visit_type> | decimal | Average visits of that type starting in the hour (one column per type) |
| avg_starts_total | decimal | Average visits starting in the hour |
| avg_chairs_occupied | decimal | Average chairs in use: visit minutes in the hour / 60 |
| avg_nurse_demand_minutes | decimal | Average nurse minutes needed in the hour |
| nurse_capacity_minutes | decimal | nurses_on_shift x 60 x 0.85 |
| nurse_utilization_pct | decimal | 100 x demand / capacity |
"""


def parameters_markdown():
    """Render the parameter constants as Markdown tables."""
    lines = ["| visit type | share Main / Regional | actual min (mean, sd, range) "
             "| booked | nurse min (mean, sd) | start window | busiest | "
             "revenue (commercial) |", "|---|---|---|---|---|---|---|---|"]
    for t in VISIT_TYPES:
        m, sd, lo, hi = ACTUAL_MINUTES[t]
        lines.append("| %s | %d%% / %d%% | %d, %d, %d-%d | %d | %d, %d | %s-%s | %s-%s | $%s |" % (
            t, TYPE_SHARE["Main campus"][t], TYPE_SHARE["Regional"][t], m, sd, lo, hi,
            BOOKED_MINUTES[t], NURSE_MINUTES[t][0], NURSE_MINUTES[t][1],
            START_WINDOW[t][0], START_WINDOW[t][1], BUSIEST_WINDOW[t][0],
            BUSIEST_WINDOW[t][1], format(BASE_REVENUE_USD[t], ",")))
    lines.append("")
    lines.append("| site | hours | chairs | target visits/day Mon-Fri | nurses by hour (from opening) |")
    lines.append("|---|---|---|---|---|")
    for s in SITES:
        lines.append("| %s | %s-%s | %d | %s | %s |" % (
            s, SITE_HOURS[s][0], SITE_HOURS[s][1], CHAIRS[s],
            ", ".join(str(DAILY_VISIT_TARGET[s][wd]) for wd in WEEKDAYS),
            ", ".join(str(n) for n in STAFFING[s])))
    lines.append("")
    lines.append("Other parameters:")
    lines.append("")
    for text in [
        "Seed: %d (change with `--seed`)" % DEFAULT_SEED,
        "Surge days: %d random days at %s with +%d%% volume" % (
            SURGE_DAY_COUNT, SURGE_SITE, round(100 * SURGE_EXTRA_SHARE)),
        "Start times: %d-minute slots; a slot inside the busiest window is %dx as likely"
        % (SLOT_MINUTES, BUSY_SLOT_WEIGHT),
        "Payer mix (every type): " + ", ".join("%s %d%%" % kv for kv in PAYER_SHARE.items()),
        "Revenue multipliers: " + ", ".join("%s %.1f" % kv for kv in REVENUE_MULTIPLIER.items())
        + "; each visit varies +/-%d%%, rounded to $%d" % (
            round(100 * REVENUE_NOISE_SHARE), REVENUE_ROUND_TO),
        "Site-of-care rule: %d%% of %s %s visits" % (
            round(100 * SITE_OF_CARE_RULE_SHARE), SITE_OF_CARE_RULE_PAYER,
            SITE_OF_CARE_RULE_TYPE),
        "Movable candidates: " + ", ".join("%d%% of %s" % (round(100 * v), k)
                                           for k, v in MOVABLE_SHARE.items())
        + "; all other types N",
        "Actual time may run past closing by at most %d minutes" % MAX_OVERRUN_MINUTES,
        "Nurse productive share: %d%%" % round(100 * PRODUCTIVE_SHARE),
        "Waitlist: " + ", ".join("%s %d-%d" % ((s,) + WAITLIST_RANGE[s]) for s in SITES)
        + "; bounded random walk, daily change at most " + ", ".join(
            "%d" % WAITLIST_MAX_DAILY_CHANGE[s] for s in SITES),
    ]:
        lines.append("- " + text)
    return "\n".join(lines)


def write_readme(outdir, seed, report_lines):
    text = """Synthetic data for a class demonstration. Not real patient or hospital data.

# Sample data for the infusion peak-shift simulator

Everything here is invented: a fictional cancer center with three infusion
sites ("Main campus", "Regional site A", "Regional site B"). No real
organization's data was used, looked up or imitated.

The files were produced by `generate_sample_data.py` (Python 3 standard
library only) with seed **%d**. Running the script again with the same seed
gives identical files:

```bash
python3 generate_sample_data.py --seed %d
```

## Files

| file | rows | contents |
|---|---|---|
| sample_visits_SYNTHETIC.csv | one per visit | visit-level data |
| sample_staffing_SYNTHETIC.csv | site x weekday x hour | nurses on shift |
| sample_sites_SYNTHETIC.csv | one per site | chairs and opening hours |
| sample_waitlist_SYNTHETIC.csv | site x day | patients waiting to start |
| sample_hourly_summary_SYNTHETIC.csv | site x weekday x hour | derived workload (4-week averages) |

## Data dictionary

%s
## How the data were generated

1. **Calendar.** 20 operating days: Monday 2027-03-01 to Friday 2027-03-26.
2. **Daily volume.** For each site and day, the number of visits is drawn from
   a Poisson distribution around the target for that site and weekday. Two
   random Main campus days are surge days with 12%% extra expected volume.
3. **Each visit.** Visit type is drawn using the site's type mix. The start
   time is a 15-minute slot inside the type's start window, clipped to the
   site's hours and to the latest time the booked visit can still end by
   closing; slots in the type's busiest window are %d times as likely as other
   slots. Actual chair time is a normal draw (redrawn until inside the type's
   range), capped so a visit never runs more than %d minutes past closing.
   Nurse minutes are a normal draw, at least %d and never more than the chair
   time. Payer is drawn from the payer mix. The site-of-care rule and the
   movable flag are applied with the shares below. Revenue is the commercial
   base for the type x payer multiplier x a random +/-%d%%, rounded to $%d.
4. **Waitlist.** A bounded random walk per site.
5. **Staffing and chairs.** Fixed parameters, calibrated (see below) so the
   workload shows the intended peaks. Demand assumptions were not changed to
   hit the targets.

## Workload rules (the simulator reuses these)

- Chairs occupied in an hour = sum of each visit's minutes in that hour / 60.
- Nurse demand in an hour = each visit's nurse_minutes spread evenly over its
  actual_minutes, summed for the minutes in that hour.
- Nurse capacity in an hour = nurses_on_shift x 60 x 0.85.
- Nurse utilization = nurse demand / nurse capacity.
- The hourly summary covers opening hours only. A small amount of nursing
  falls in the overrun after closing; its total is reported below.

## Parameters

%s

## Calibration

Targets are checked on 4-week averages for each site x weekday x hour.
How each target is read:

- T1: Main campus, hours starting 10:00-13:00, averaged over Mon-Thu, must be
  108-118%%; each of Tue and Wed must be above each of Mon and Thu; hours
  11:00 and 12:00 must be above 100%% on every Mon-Thu.
- T2: Main campus hours starting before 09:00 or at/after 16:00, every weekday.
- T4: regional peak is the highest weekday-hour; afternoon = hours starting
  13:00-16:00.
- T5: highest average chairs occupied in any weekday-hour / chairs.
- T6: Main campus starts 10:00-13:59 across all 20 days. Nurse-demand share
  counts the demand falling in 10:00-14:00 that comes from movable visits
  starting in that window. The "about two-thirds" test removes a random 2/3
  of those visits from the window and recomputes the Mon-Thu 10-14 average;
  "roughly 100%%" is read as 92-108%%.

### What was changed during calibration

%s
### Results (seed %d)

```text
%s
```
""" % (seed, seed, DATA_DICTIONARY, BUSY_SLOT_WEIGHT, MAX_OVERRUN_MINUTES,
       MIN_NURSE_MINUTES, round(100 * REVENUE_NOISE_SHARE), REVENUE_ROUND_TO,
       parameters_markdown(), CALIBRATION_NOTES, seed, "\n".join(report_lines))
    with open(os.path.join(outdir, "README_data.md"), "w", encoding="utf-8",
              newline="\n") as f:
        f.write(text)


# =============================================================================
# MAIN
# =============================================================================


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED,
                        help="random seed (default %d)" % DEFAULT_SEED)
    parser.add_argument("--outdir", default=DEFAULT_OUTDIR,
                        help="output folder (default '%s')" % DEFAULT_OUTDIR)
    args = parser.parse_args()

    assert START_DATE.weekday() == 0 and END_DATE.weekday() == 4
    assert len(operating_dates()) == 20

    rng = random.Random(args.seed)          # one random stream for all data
    visits, surge_dates = generate_visits(rng)
    waitlist = generate_waitlist(rng)
    summary, after_close = hourly_averages(visits)

    write_all_files(args.outdir, visits, waitlist, summary)
    checks = run_checks(visits, surge_dates, waitlist, summary, args.seed,
                        args.outdir)
    report = build_report(visits, surge_dates, summary, after_close, checks)
    write_readme(args.outdir, args.seed, report)

    print("\n".join(report))
    print("\nFiles written to %s/" % args.outdir)


if __name__ == "__main__":
    main()
