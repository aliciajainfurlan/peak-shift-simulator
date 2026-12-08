/*
 * check_calculations.js — run with:  node tests/check_calculations.js
 *
 * Synthetic data for a class demonstration. Not real patient or hospital data.
 *
 * Checks calc.js against the sample data and a hand-worked example:
 *   (a) no shift + rule off = baseline, and matches data/sample_hourly_summary_SYNTHETIC.csv
 *   (b) conservation: visits and nurse minutes always add back up to the baseline
 *   (c) destination shares always total 100%
 *   (d) a hand-calculated example matches calc.js
 *   (e) prints the default scenario's summary figures
 *   (f) bad input files give clear errors instead of crashing
 */
"use strict";
const fs = require("fs");
const path = require("path");
const C = require("../calc.js");

const ROOT = path.join(__dirname, "..");
const read = name => fs.readFileSync(path.join(ROOT, "data", name), "utf8");

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) passed++; else failed++;
  console.log("  [" + (ok ? "PASS" : "FAIL") + "] " + name + (detail ? " — " + detail : ""));
}
const close = (x, y, tol) => Math.abs(x - y) <= (tol === undefined ? 1e-6 : tol);

// ---- Load the sample data straight from the CSV files ---------------------
const built = C.datasetFromTexts({
  visits: read("sample_visits_SYNTHETIC.csv"),
  staffing: read("sample_staffing_SYNTHETIC.csv"),
  sites: read("sample_sites_SYNTHETIC.csv"),
  waitlist: read("sample_waitlist_SYNTHETIC.csv")
}, "sample");
if (built.errors.length) { console.log(built.errors); process.exit(1); }
const ds = built.dataset;
console.log("Sample data: " + ds.visits.length + " visits, " + ds.dates.length +
  " dates, " + ds.weeks + " weeks, sites: " + ds.siteNames.join(", "));

// ===========================================================================
console.log("\n(a) No shift and rule off equals the baseline");
{
  const inp = C.defaultInputs(ds);
  inp.acceptance = 0; inp.ruleOn = false;
  const res = C.runScenario(ds, inp);
  let worst = 0;
  ds.dates.forEach((d, di) => ds.siteNames.forEach(s => {
    for (let h = 0; h < 24; h++) {
      const c = res.grid[di][s];
      worst = Math.max(worst, Math.abs(C.afterDemand(c, h, true) - c.base[h]));
    }
  }));
  check("after = before in every date, site and hour", worst < 1e-9, "largest gap " + worst.toExponential(1) + " nurse minutes");
  const sum = C.summarize(ds, res, "avg-MonThu", "Main campus");
  check("summary figures unchanged", close(sum.overloadWeekly.before, sum.overloadWeekly.after) &&
    close(sum.freedWeekly, 0) && close(sum.revenue.changeAnnual, 0) && close(sum.newStarts.weekly, 0) &&
    close(sum.peakUtil.before, sum.peakUtil.after) && close(sum.homeHoursWeekly, 0),
    "overload " + C.fmtNurseHours(sum.overloadWeekly.before) + " both ways, revenue change " + C.fmtUSD(sum.revenue.changeAnnual));

  // Compare with the hourly summary written by the Python generator.
  const ref = C.parseCSV(read("sample_hourly_summary_SYNTHETIC.csv"));
  const col = name => ref.header.indexOf(name);
  let maxUtil = 0, maxDemand = 0, maxChairs = 0, maxCap = 0, rows = 0;
  ref.rows.forEach(r => {
    const site = r[col("site")], wd = r[col("weekday")], hour = Number(r[col("hour")].slice(0, 2));
    const grid = C.weekdayHourGrid(ds, res, site)[wd];
    const row = grid.find(x => x.hour === hour);
    maxUtil = Math.max(maxUtil, Math.abs(row.utilAfter * 100 - Number(r[col("nurse_utilization_pct")])));
    maxDemand = Math.max(maxDemand, Math.abs(row.after - Number(r[col("avg_nurse_demand_minutes")])));
    maxChairs = Math.max(maxChairs, Math.abs(row.chairsAfter - Number(r[col("avg_chairs_occupied")])));
    maxCap = Math.max(maxCap, Math.abs(row.cap - Number(r[col("nurse_capacity_minutes")])));
    rows++;
  });
  check("utilization matches hourly summary CSV within 0.5 points (" + rows + " rows)", maxUtil <= 0.5,
    "largest gap " + maxUtil.toFixed(3) + " percentage points");
  check("nurse demand, chairs and capacity match the CSV (rounding only)",
    maxDemand <= 0.05 + 1e-9 && maxChairs <= 0.05 + 1e-9 && maxCap < 1e-9,
    "gaps: demand " + maxDemand.toFixed(3) + " min, chairs " + maxChairs.toFixed(3) + ", capacity " + maxCap.toFixed(3));
}

// ===========================================================================
console.log("\n(b) Conservation: on site + home + kept + lost = baseline");
{
  const base = C.defaultInputs(ds);
  const allTypes = {}; C.VISIT_TYPES.forEach(t => { allTypes[t] = true; });
  const scenarios = [
    ["Default", {}],
    ["Preset: rule enforced, no response", C.presetInputs("ruleNoResponse", ds)],
    ["Preset: rule enforced, keep half", C.presetInputs("ruleKeepHalf", ds)],
    ["Preset: aggressive shift", C.presetInputs("aggressive", ds)],
    ["All to home, rule on, k = 30%", { ruleOn: true, keptShare: 0.3, acceptance: 0.75, mix: { later: 0, regional: 0, home: 100 } }],
    ["All later the same day", { acceptance: 1, mix: { later: 100, regional: 0, home: 0 } }],
    ["All types, flag off, whole day", { visitTypes: allTypes, useFlag: false, peakStart: 420, peakEnd: 1200, acceptance: 1 }],
    ["Peak window to closing (no later hours)", { peakStart: 840, peakEnd: 1200 }],
    ["Receiving window when regionals are closed", { recvStart: 1080, recvEnd: 1200, mix: { later: 0, regional: 100, home: 0 } }],
    ["Source = Regional site A", { sourceSite: "Regional site A", acceptance: 0.8 }],
    ["Refill shown on chart", { refillOnChart: true, ruleOn: true }]
  ];
  scenarios.forEach(([name, changes]) => {
    const inp = Object.assign({}, base, changes);
    const res = C.runScenario(ds, inp);
    const t = res.totals;
    const parts = ["stayed", "later", "regional", "home", "ruleKept", "ruleLost"];
    const visits = C.sum(parts.map(p => t[p].visits));
    const nurse = C.sum(parts.map(p => t[p].nurse));
    const revenue = C.sum(parts.map(p => t[p].revenue));
    // Nurse minutes actually on the site grids (refill excluded: those are new patients)
    let onGrid = 0;
    ds.dates.forEach((d, di) => ds.siteNames.forEach(s => {
      for (let h = 0; h < 24; h++) onGrid += C.afterDemand(res.grid[di][s], h, false);
    }));
    const onSite = t.stayed.nurse + t.later.nurse + t.regional.nurse;
    const ok = close(visits, t.baseline.visits) && close(nurse, t.baseline.nurse, 1e-4) &&
      close(revenue, t.baseline.revenue, 1e-4) && close(onGrid, onSite, 1e-4) &&
      close(onGrid + t.home.nurse + t.ruleKept.nurse + t.ruleLost.nurse, t.baseline.nurse, 1e-4);
    check(name, ok, "visits " + visits.toFixed(2) + "/" + t.baseline.visits +
      ", nurse min " + Math.round(onGrid) + " on site + " + Math.round(t.home.nurse + t.ruleKept.nurse + t.ruleLost.nurse) +
      " elsewhere = " + Math.round(t.baseline.nurse));
  });

  // 200 random combinations of every input (fixed seed, so the same each run)
  let seed = 7, problems = 0;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = list => list[Math.floor(rnd() * list.length)];
  for (let n = 0; n < 200; n++) {
    const i = C.defaultInputs(ds);
    Object.assign(i, { viewSite: pick(ds.siteNames), sourceSite: pick(ds.siteNames),
      dayType: pick(C.dayTypeOptions(ds)).value, useFlag: rnd() < 0.5, acceptance: rnd(),
      ruleOn: rnd() < 0.5, keptShare: rnd(), regionalRate: rnd(), nonHospRate: rnd(),
      productiveShare: 0.5 + rnd() / 2, homeMultiplier: 0.5 + rnd() * 4.5, refillShare: rnd(),
      nursePerAdded: rnd() < 0.5 ? null : 1 + rnd() * 200, refillOnChart: rnd() < 0.5 });
    i.peakStart = 60 * (7 + Math.floor(rnd() * 12)); i.peakEnd = Math.min(1200, i.peakStart + 60 * (1 + Math.floor(rnd() * 6)));
    i.recvStart = 60 * (7 + Math.floor(rnd() * 12)); i.recvEnd = Math.min(1200, i.recvStart + 60 * (1 + Math.floor(rnd() * 6)));
    C.VISIT_TYPES.forEach(t => { i.visitTypes[t] = rnd() < 0.5; });
    i.mix = C.rebalanceMix(i.mix, pick(["later", "regional", "home"]), Math.floor(rnd() * 101));
    const res = C.runScenario(ds, i);
    const s = C.summarize(ds, res, i.dayType, i.viewSite);
    const t = res.totals;
    const parts = ["stayed", "later", "regional", "home", "ruleKept", "ruleLost"];
    let onGrid = 0, negative = false;
    ds.dates.forEach((d, di) => ds.siteNames.forEach(site => {
      for (let h = 0; h < 24; h++) {
        onGrid += C.afterDemand(res.grid[di][site], h, false);
        if (C.afterDemand(res.grid[di][site], h, true) < -1e-6) negative = true;
      }
    }));
    const ok = close(C.sum(parts.map(p => t[p].visits)), t.baseline.visits) &&
      close(onGrid + t.home.nurse + t.ruleKept.nurse + t.ruleLost.nurse, t.baseline.nurse, 1e-3) &&
      !negative && C.summaryRows(s).every(r => r.afterValue === null || isFinite(r.afterValue));
    if (!ok) problems++;
  }
  check("200 random input combinations: totals add up, no negative demand, all figures finite",
    problems === 0, problems + " problem scenario(s)");
}

// ===========================================================================
console.log("\n(c) Destination shares always total 100%");
{
  let mix = { later: 50, regional: 30, home: 20 };
  let seed = 12345, bad = 0;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const keys = ["later", "regional", "home"];
  for (let i = 0; i < 5000; i++) {
    const key = keys[Math.floor(next() * 3)];
    mix = C.rebalanceMix(mix, key, Math.floor(next() * 101));
    const values = keys.map(k => mix[k]);
    if (C.sum(values) !== 100 || values.some(v => v < 0 || v > 100 || Math.round(v) !== v)) bad++;
  }
  check("5,000 random slider moves keep whole-number shares totalling 100", bad === 0, bad + " bad results");
  const edge = C.rebalanceMix({ later: 100, regional: 0, home: 0 }, "later", 40);
  check("moving one slider when the other two are 0 splits the rest evenly",
    edge.regional === 30 && edge.home === 30, JSON.stringify(edge));
  const res = C.runScenario(ds, C.defaultInputs(ds));
  const t = res.totals;
  check("engine: later + regional + home = visits moved",
    close(t.later.visits + t.regional.visits + t.home.visits, t.moved.visits),
    C.fmtCount(t.moved.visits / ds.weeks) + " moved visits per week");
}

// ===========================================================================
console.log("\n(d) Hand-calculated example matches calc.js");
{
  /*
   * A tiny made-up network, one Monday (week 1):
   *   Main: open 08:00-12:00, 2 nurses every hour -> capacity 2 x 60 x 0.85 = 102 min/hour
   *   Reg:  open 08:00-12:00, 1 nurse every hour  -> capacity 1 x 60 x 0.85 =  51 min/hour
   *   V1 Main 08:00 combination chemo, 120 chair min, 60 nurse min, $2,000
   *       -> 08:00 hour: 60 chair min, 60 x 60/120 = 30 nurse min; 09:00 hour: 30 nurse min
   *   V2 Main 09:30 single-drug maintenance, 60 chair min, 30 nurse min, movable, $1,200
   *       -> 09:00 hour: 30 chair min, 30 x 30/60 = 15 nurse min; 10:00 hour: 15 nurse min
   *   V3 Reg 08:00 short injection, 30 chair min, 12 nurse min, $250 -> 08:00 hour: 12
   * Baseline Main 09:00 hour: 30 + 15 = 45 nurse min; utilization 45 / 102 = 44.1%.
   *
   * Scenario: peak window 09:00-10:00, single-drug only, acceptance 50%,
   * destinations 50% later / 50% regional, receiving window 08:00-12:00.
   *   Moved: 0.5 x V2 = 15 nurse min (7.5 out of 09:00, 7.5 out of 10:00).
   *   Later half = 7.5 nurse min over Main 10:00 and 11:00 by spare capacity:
   *     spare 10:00 = 102 - (15 - 7.5) = 94.5; spare 11:00 = 102; total 196.5
   *     10:00 gets 7.5 x 94.5/196.5 = 3.6069; 11:00 gets 7.5 x 102/196.5 = 3.8931
   *   Regional half = 7.5 nurse min over Reg 08:00-11:00 by spare capacity:
   *     spare 08:00 = 51 - 12 = 39; 09:00-11:00 = 51 each; total 192
   *     08:00 gets 7.5 x 39/192 = 1.5234; each other hour 7.5 x 51/192 = 1.9922
   *   Main 09:00 after = 45 - 7.5 = 37.5 (36.8%); Main 10:00 after = 15 - 7.5 + 3.6069 = 11.1069
   *   New room at 09:00 = (102 - 37.5) - (102 - 45) = 7.5 nurse min
   *   Added visits/week = 7.5 x 100% / 30 (average nurse min of peak visits = V2) = 0.25
   *   Revenue per week: baseline 3,450; discount = 300 x (1 - 0.9) = 30;
   *     refill = 0.25 x $1,200 = 300. Annual (50 weeks): 172,500 - 1,500 + 15,000 = 186,000.
   */
  const texts = {
    sites: "site,chairs,open_time,close_time\nMain,10,08:00,12:00\nReg,5,08:00,12:00\n",
    staffing: "site,weekday,hour,nurses_on_shift\n" +
      [8, 9, 10, 11].map(h => "Main,Mon," + String(h).padStart(2, "0") + ":00,2\nReg,Mon," +
        String(h).padStart(2, "0") + ":00,1").join("\n") + "\n",
    visits: C.FILE_COLUMNS.visits.join(",") + "\n" +
      "V1,2027-03-01,1,Mon,Main,08:00,combination_chemo,120,120,60,Medicare,N,N,2000\n" +
      "V2,2027-03-01,1,Mon,Main,09:30,single_drug_maintenance,60,60,30,Commercial_other,N,Y,1200\n" +
      "V3,2027-03-01,1,Mon,Reg,08:00,short_injection,15,30,12,Medicaid,N,Y,250\n"
  };
  const tiny = C.datasetFromTexts(texts, "hand example");
  check("tiny dataset loads", !tiny.errors.length, tiny.errors.join(" "));
  const t = tiny.dataset;
  const inp = C.defaultInputs(t);
  Object.assign(inp, { sourceSite: "Main", viewSite: "Main", dayType: "avg-Mon",
    peakStart: 540, peakEnd: 600, acceptance: 0.5, mix: { later: 50, regional: 50, home: 0 },
    recvStart: 480, recvEnd: 720 });
  const res = C.runScenario(t, inp);
  const main = res.grid[0].Main, reg = res.grid[0].Reg;
  check("baseline Main 09:00 demand = 45.0 nurse min, capacity 102, utilization 44.1%",
    close(main.base[9], 45) && close(main.cap[9], 102) && close(main.base[9] / main.cap[9], 0.441176, 1e-5));
  check("Main 09:00 after = 37.5 nurse min", close(C.afterDemand(main, 9, false), 37.5));
  check("later-same-day split: 10:00 gets 3.6069, 11:00 gets 3.8931",
    close(main.later[10], 3.6069, 1e-4) && close(main.later[11], 3.8931, 1e-4),
    main.later[10].toFixed(4) + " / " + main.later[11].toFixed(4));
  check("Main 10:00 after = 11.1069", close(C.afterDemand(main, 10, false), 11.1069, 1e-4));
  check("regional split: 08:00 gets 1.5234, 09:00-11:00 get 1.9922",
    close(reg.regional[8], 1.5234, 1e-4) && [9, 10, 11].every(h => close(reg.regional[h], 1.9922, 1e-4)),
    [8, 9, 10, 11].map(h => reg.regional[h].toFixed(4)).join(" / "));
  const s = C.summarize(t, res, "avg-Mon", "Main");
  check("new room 7.5 nurse min -> 0.25 added visits per week (no waitlist, so no cap)",
    close(res.refill.roomTotal, 7.5) && close(s.newStarts.weekly, 0.25) && s.newStarts.capOff);
  check("revenue bridge: 172,500 - 1,500 + 15,000 = 186,000 per year",
    close(s.revenue.bridge.baseline, 172500) && close(s.revenue.bridge.discounts, -1500) &&
    close(s.revenue.bridge.refill, 15000) && close(s.revenue.bridge.scenario, 186000),
    JSON.stringify(s.revenue.bridge));
  check("peak nurse-hours freed = 7.5 / 60 = 0.125 per week", close(s.freedWeekly, 0.125));
}

// ===========================================================================
console.log("\n(e) Default scenario summary figures (sample data)");
{
  const inp = C.defaultInputs(ds);
  const res = C.runScenario(ds, inp);
  const s = C.summarize(ds, res, inp.dayType, inp.viewSite);
  console.log("  View: " + inp.viewSite + ", " + s.day.label + "; source " + inp.sourceSite +
    ", peak 10:00–14:00, acceptance 60%, mix 50/30/20, rule off");
  C.summaryRows(s).forEach(r => console.log("    " + r.label + ": " + r.before + " → " + r.after));
  console.log("    Eligible visits per week: " + C.fmtCount(s.eligibleWeekly) + "; moved: " + C.fmtCount(s.movedWeekly));
  console.log("    New starts before the waitlist cap: " + C.fmtCount(s.newStarts.uncapped) +
    " per week; cap " + C.fmtCount(s.newStarts.cap));
  console.log("  Where moved visits went (per week):");
  C.DESTINATIONS.forEach(d => {
    const x = s.destinations[d];
    console.log("    " + C.DESTINATION_LABELS[d] + ": " + C.fmtCount(x.visitsWeekly) + " visits, " +
      C.fmtNurseHours(x.nurseHoursWeekly) + ", " + C.fmtUSD(x.revenueAnnual) + " per year");
  });
  const b = s.revenue.bridge;
  console.log("  Revenue bridge (per year): baseline " + C.fmtUSD(b.baseline) + ", payment discounts " +
    C.fmtUSD(b.discounts) + ", lost to vendor " + C.fmtUSD(b.lost) + ", refill " + C.fmtUSD(b.refill, true) +
    ", scenario " + C.fmtUSD(b.scenario));
  ["ruleNoResponse", "ruleKeepHalf", "aggressive"].forEach(p => {
    const pi = C.presetInputs(p, ds);
    const ps = C.summarize(ds, C.runScenario(ds, pi), pi.dayType, pi.viewSite);
    console.log("  Preset \"" + C.PRESETS[p].label + "\": peak " + C.fmtPct(ps.peakUtil.after) +
      ", overload " + C.fmtNurseHours(ps.overloadWeekly.after) + ", revenue change " +
      C.fmtUSD(ps.revenue.changeAnnual, true) + " per year");
  });
  check("default scenario lowers the peak and keeps all figures finite",
    s.peakUtil.after < s.peakUtil.before && C.summaryRows(s).every(r => r.afterValue === null || isFinite(r.afterValue)));
}

// ===========================================================================
console.log("\n(f) Bad files give clear errors, not crashes");
{
  const badVisits = C.FILE_COLUMNS.visits.join(",") + "\n" +
    "V1,2027-02-30,1,Mon,Main campus,8:5,chemo,60,abc,10,Medicare,Maybe,N,100\n";
  const r1 = C.validateFile("visits", C.parseCSV(badVisits));
  check("invalid date, time, number, visit type and Y/N are each reported",
    r1.errorCount === 1 && /date/.test(r1.errors[0]) && /start_time/.test(r1.errors[0]) &&
    /actual_minutes/.test(r1.errors[0]) && /visit_type/.test(r1.errors[0]) && /Y or N/.test(r1.errors[0]),
    r1.errors[0]);
  const r2 = C.validateFile("staffing", C.parseCSV("site,weekday\nMain,Mon\n"));
  check("missing columns are named", /nurses_on_shift/.test(r2.errors[0]), r2.errors[0]);
  check("file type is recognized from its columns",
    C.detectFileKind(C.parseCSV(read("sample_waitlist_SYNTHETIC.csv")).header) === "waitlist" &&
    C.detectFileKind(["a", "b"]) === null);
  const r3 = C.buildDataset({ sites: [{ site: "X", chairs: 5, open: 480, close: 600 }],
    staffing: [], visits: C.validateFile("visits", C.parseCSV(read("sample_visits_SYNTHETIC.csv").split("\n").slice(0, 3).join("\n"))).rows,
    waitlist: null });
  check("visits at an unknown site and missing staffing are reported",
    r3.dataset === null && r3.errors.some(e => /not in the sites file/.test(e)) &&
    r3.errors.some(e => /Staffing file/.test(e)), r3.errors.join(" | "));
}

// ===========================================================================
console.log("\n(g) Plain-English summary sentence uses the live figures");
{
  const sentenceFor = changes => {
    const inp = Object.assign(C.defaultInputs(ds), changes);
    const s = C.summarize(ds, C.runScenario(ds, inp), inp.dayType, inp.viewSite);
    return { text: C.headlineSentence(s, inp), s, inp };
  };
  const d = sentenceFor({});
  console.log("  Default: " + d.text);
  check("default sentence matches the cards exactly",
    d.text === "Moving 60% of eligible visits cuts peak nurse utilization at Main campus from " +
      C.fmtPct(d.s.peakUtil.before) + " to " + C.fmtPct(d.s.peakUtil.after) + " on an average Mon–Thu, frees " +
      C.fmtNurseHours(d.s.freedWeekly, false) + " peak nurse-hours a week and raises annual revenue by " +
      C.fmtUSD(d.s.revenue.changeAnnual) + ".");
  const none = sentenceFor({ acceptance: 0 });
  console.log("  No move: " + none.text);
  check("no-move sentence says nothing moves", /^No visits move in this scenario, so peak nurse utilization at Main campus stays at 117% on an average Mon–Thu\.$/.test(none.text));
  const ruleOnly = sentenceFor(C.presetInputs("ruleNoResponse", ds));
  console.log("  Rule, no response: " + ruleOnly.text);
  check("rule-only sentence names the rule and the revenue loss",
    /^Enforcing the payer's site-of-care rule \(0% kept/.test(ruleOnly.text) &&
    ruleOnly.text.indexOf("lowers annual revenue by " + C.fmtUSD(-ruleOnly.s.revenue.changeAnnual)) >= 0);
  const both = sentenceFor(C.presetInputs("ruleKeepHalf", ds));
  console.log("  Rule, keep half: " + both.text);
  check("rule + shift sentence mentions both", /^With the payer's site-of-care rule enforced \(50% kept.*moving 60% of eligible visits/.test(both.text));
  const busy = sentenceFor({ dayType: "busiest", acceptance: 0.9 });
  console.log("  Busiest day: " + busy.text);
  check("day type and acceptance follow the inputs", /moving|Moving 90%/.test(busy.text) && / on the busiest day \(Thursday 2027-03-04\), /.test(busy.text));
  const empty = sentenceFor({ visitTypes: {} });
  check("no eligible visits is explained", /no visits match the settings/.test(empty.text), empty.text);
}

console.log("\n" + passed + " passed, " + failed + " failed.");
process.exit(failed ? 1 : 0);
