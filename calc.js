/*
 * calc.js — every calculation for the infusion peak-shift simulator.
 *
 * Synthetic data for a class demonstration. Not real patient or hospital data.
 *
 * This file contains only "pure" functions: each takes numbers or tables in
 * and gives numbers or tables back. It never touches the web page, so the
 * same file runs in the browser (as window.Calc) and in Node (via require),
 * which is how tests/check_calculations.js checks it.
 *
 * Workload rules (identical to data/README_data.md and generate_sample_data.py):
 *   - A visit occupies a chair from start_time for actual_minutes.
 *   - Chair minutes in hour h = the visit's minutes inside [h, h+60).
 *   - Nurse minutes in hour h = nurse_minutes x (chair minutes in h / actual_minutes).
 *   - Nurse capacity in hour h = nurses_on_shift x 60 x productive share.
 *   - Utilization = nurse demand / nurse capacity.
 *   - Overload = max(0, demand - capacity), reported in nurse-hours.
 * Hourly figures cover each site's opening hours only. The few nurse minutes
 * that run past closing count toward totals but not toward any hour's figures.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;   // Node
  else root.Calc = api;                                                       // browser
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ===========================================================================
  // 1. FIXED LISTS AND LABELS
  // ===========================================================================

  const VISIT_TYPES = ["combination_chemo", "single_drug_maintenance",
    "short_injection", "supportive_hydration", "transfusion"];

  const VISIT_TYPE_LABELS = {
    combination_chemo: "Combination chemotherapy",
    single_drug_maintenance: "Single-drug maintenance",
    short_injection: "Short injection",
    supportive_hydration: "Supportive hydration",
    transfusion: "Transfusion"
  };

  const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
  const WEEKDAY_NAMES = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday",
    Thu: "Thursday", Fri: "Friday" };

  // Columns each input file must have (same as the sample files).
  const FILE_COLUMNS = {
    visits: ["visit_id", "date", "week", "weekday", "site", "start_time",
      "visit_type", "booked_minutes", "actual_minutes", "nurse_minutes",
      "payer_group", "site_of_care_rule_applies", "movable_candidate", "revenue_usd"],
    staffing: ["site", "weekday", "hour", "nurses_on_shift"],
    sites: ["site", "chairs", "open_time", "close_time"],
    waitlist: ["date", "site", "new_patients_waiting"]
  };
  const FILE_LABELS = { visits: "Visits", staffing: "Staffing", sites: "Sites",
    waitlist: "Waitlist" };

  // Where moved visits can go, in display order.
  const DESTINATIONS = ["later", "regional", "home", "ruleKept", "ruleLost"];
  const DESTINATION_LABELS = {
    later: "Later the same day",
    regional: "Regional site",
    home: "Home",
    ruleKept: "Rule: kept in our non-hospital channel",
    ruleLost: "Rule: lost to payer's vendor"
  };

  const MAX_ERRORS_SHOWN = 15;   // per file, so a bad file does not flood the screen

  // ===========================================================================
  // 2. SMALL HELPERS
  // ===========================================================================

  /** "08:30" -> 510 minutes after midnight; null if not a valid time. */
  function toMinutes(text) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
    return h * 60 + min;
  }

  /** 510 -> "08:30". */
  function toHHMM(minutes) {
    const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
    return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
  }

  /** Hour 10 -> "10:00–11:00". */
  function hourLabel(h) {
    return toHHMM(h * 60) + "–" + toHHMM(h * 60 + 60);
  }

  function sum(list) {
    let total = 0;
    for (let i = 0; i < list.length; i++) total += list[i];
    return total;
  }

  /** Minutes of [start, start+length) that fall inside hour h. */
  function minutesInHour(start, length, h) {
    const from = Math.max(start, h * 60);
    const to = Math.min(start + length, h * 60 + 60);
    return Math.max(0, to - from);
  }

  /** Weekday code ("Mon" ... "Sun") for a YYYY-MM-DD date. */
  function weekdayOf(dateText) {
    const p = dateText.split("-").map(Number);
    const day = new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day];
  }

  function isValidDate(text) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    const p = text.split("-").map(Number);
    const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return d.getUTCFullYear() === p[0] && d.getUTCMonth() === p[1] - 1 &&
      d.getUTCDate() === p[2];
  }

  // ===========================================================================
  // 3. NUMBER FORMATTING (rounded the same way everywhere)
  // ===========================================================================

  /** 1.134 -> "113%". Utilization and shares are stored as fractions. */
  function fmtPct(fraction) {
    if (fraction === null || fraction === undefined || !isFinite(fraction)) return "–";
    return Math.round(fraction * 100) + "%";
  }

  /** 12.345 -> "12.3 nurse-hours" (to 0.1). */
  function fmtNurseHours(hours, withUnit) {
    if (hours === null || hours === undefined || !isFinite(hours)) return "–";
    const text = (Math.round(hours * 10) / 10).toLocaleString("en-US",
      { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    return withUnit === false ? text : text + " nurse-hours";
  }

  /** 1234567 -> "$1,235,000" (to the nearest $1,000). */
  function fmtUSD(dollars, signed) {
    if (dollars === null || dollars === undefined || !isFinite(dollars)) return "–";
    const rounded = Math.round(dollars / 1000) * 1000;
    const text = "$" + Math.abs(rounded).toLocaleString("en-US");
    if (rounded < 0) return "−" + text;
    if (signed && rounded > 0) return "+" + text;
    return text;
  }

  /** 12.4 -> "12" (visits, whole numbers). */
  function fmtCount(n) {
    if (n === null || n === undefined || !isFinite(n)) return "–";
    return Math.round(n).toLocaleString("en-US");
  }

  /** Nurse minutes to 0.1, e.g. "1,234.5". */
  function fmtMinutes(n) {
    if (n === null || n === undefined || !isFinite(n)) return "–";
    return (Math.round(n * 10) / 10).toLocaleString("en-US",
      { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }

  // ===========================================================================
  // 4. READING AND CHECKING CSV FILES
  // ===========================================================================

  /** Split CSV text into a header and rows (handles quotes and Windows line ends). */
  function parseCSV(text) {
    text = String(text || "");
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);    // byte-order mark
    const rows = [];
    let row = [], field = "", inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') inQuotes = false;
        else field += c;
      } else if (c === '"') inQuotes = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (c !== "\r") field += c;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    const nonBlank = rows.filter(r => !(r.length === 1 && r[0].trim() === ""));
    if (!nonBlank.length) return { header: [], rows: [] };
    return { header: nonBlank[0].map(h => h.trim()), rows: nonBlank.slice(1) };
  }

  /** Which of the four files is this, judging by its column names? */
  function detectFileKind(header) {
    for (const kind of ["visits", "staffing", "sites", "waitlist"]) {
      if (FILE_COLUMNS[kind].every(c => header.indexOf(c) >= 0)) return kind;
    }
    return null;
  }

  /**
   * Check every row of one file. Returns { rows, errors, errorCount } where
   * rows holds only valid rows as objects with numbers already converted.
   */
  function validateFile(kind, parsed) {
    const columns = FILE_COLUMNS[kind];
    const errors = [];
    const missing = columns.filter(c => parsed.header.indexOf(c) < 0);
    if (missing.length) {
      return { rows: [], errors: ["Missing column(s): " + missing.join(", ") +
        ". Expected: " + columns.join(", ") + "."], errorCount: 1 };
    }
    if (!parsed.rows.length) {
      return { rows: [], errors: ["The file has a header but no data rows."], errorCount: 1 };
    }
    const at = {};
    columns.forEach(c => { at[c] = parsed.header.indexOf(c); });
    const rows = [];
    const seen = {};
    let errorCount = 0;

    parsed.rows.forEach((raw, n) => {
      const problems = [];
      const get = c => (raw[at[c]] === undefined ? "" : String(raw[at[c]]).trim());
      const text = (c) => { const v = get(c); if (!v) problems.push(c + " is empty"); return v; };
      const number = (c, opts) => {
        const v = get(c);
        const x = Number(v);
        if (v === "" || !isFinite(x)) { problems.push(c + ' "' + v + '" is not a number'); return 0; }
        if (opts && opts.positive && !(x > 0)) problems.push(c + " must be greater than 0");
        else if (x < 0) problems.push(c + " must not be negative");
        if (opts && opts.integer && Math.round(x) !== x) problems.push(c + " must be a whole number");
        return x;
      };
      const date = (c) => {
        const v = get(c);
        if (!isValidDate(v)) problems.push(c + ' "' + v + '" is not a date like 2027-03-01');
        return v;
      };
      const time = (c) => {
        const v = get(c);
        const m = toMinutes(v);
        if (m === null || !/^\d{2}:\d{2}$/.test(v)) { problems.push(c + ' "' + v + '" is not a time like 08:30'); return 0; }
        return m;
      };
      const weekday = (c) => {
        const v = get(c);
        if (WEEKDAYS.indexOf(v) < 0) problems.push(c + ' "' + v + '" must be Mon, Tue, Wed, Thu or Fri');
        return v;
      };
      const yesNo = (c) => {
        const v = get(c);
        if (v !== "Y" && v !== "N") problems.push(c + ' "' + v + '" must be Y or N');
        return v === "Y";
      };
      let obj = null;

      if (kind === "visits") {
        obj = {
          id: text("visit_id"), date: date("date"), week: number("week", { integer: true }),
          weekday: weekday("weekday"), site: text("site"), start: time("start_time"),
          type: get("visit_type"), booked: number("booked_minutes"),
          actual: number("actual_minutes", { positive: true }), nurse: number("nurse_minutes"),
          payer: text("payer_group"), rule: yesNo("site_of_care_rule_applies"),
          movable: yesNo("movable_candidate"), revenue: number("revenue_usd")
        };
        if (VISIT_TYPES.indexOf(obj.type) < 0) {
          problems.push('visit_type "' + obj.type + '" is not one of ' + VISIT_TYPES.join(", "));
        }
        if (isValidDate(obj.date) && WEEKDAYS.indexOf(obj.weekday) >= 0 &&
            weekdayOf(obj.date) !== obj.weekday) {
          problems.push("weekday " + obj.weekday + " does not match date " + obj.date +
            " (a " + weekdayOf(obj.date) + ")");
        }
        if (obj.actual > 0 && obj.nurse > obj.actual) problems.push("nurse_minutes is more than actual_minutes");
        if (obj.start + obj.actual > 24 * 60) problems.push("visit runs past midnight");
        if (obj.id && seen[obj.id]) problems.push("visit_id " + obj.id + " appears twice");
        seen[obj.id] = true;
      } else if (kind === "staffing") {
        obj = { site: text("site"), weekday: weekday("weekday"), hourMin: time("hour"),
          nurses: number("nurses_on_shift") };
        if (obj.hourMin % 60 !== 0) problems.push('hour "' + get("hour") + '" must be on the hour, like 08:00');
        obj.hour = Math.floor(obj.hourMin / 60);
        const key = obj.site + "|" + obj.weekday + "|" + obj.hour;
        if (seen[key]) problems.push("this site, weekday and hour appear twice");
        seen[key] = true;
      } else if (kind === "sites") {
        obj = { site: text("site"), chairs: number("chairs", { integer: true }),
          open: time("open_time"), close: time("close_time") };
        if (obj.close <= obj.open) problems.push("close_time must be after open_time");
        if (seen[obj.site]) problems.push("site " + obj.site + " appears twice");
        seen[obj.site] = true;
      } else if (kind === "waitlist") {
        obj = { date: date("date"), site: text("site"),
          waiting: number("new_patients_waiting") };
      }

      if (problems.length) {
        errorCount++;
        if (errors.length < MAX_ERRORS_SHOWN) errors.push("Row " + (n + 2) + ": " + problems.join("; ") + ".");
      } else {
        rows.push(obj);
      }
    });
    if (errorCount > errors.length) {
      errors.push("…and " + (errorCount - errors.length) + " more row(s) with problems.");
    }
    return { rows, errors, errorCount };
  }

  /**
   * Combine checked tables into the dataset the engine uses, after checking
   * that the files agree with each other. tables = { visits, staffing, sites,
   * waitlist (or null) }, each a list of row objects from validateFile.
   * Returns { dataset, errors }; dataset is null when there are errors.
   */
  function buildDataset(tables, sourceLabel) {
    const errors = [];
    const sites = {};
    const siteNames = [];
    tables.sites.forEach(s => {
      const firstHour = Math.floor(s.open / 60);
      const endHour = Math.ceil(s.close / 60);
      const hours = [];
      for (let h = firstHour; h < endHour; h++) hours.push(h);
      sites[s.site] = { name: s.site, chairs: s.chairs, open: s.open, close: s.close, hours };
      siteNames.push(s.site);
    });

    // Staffing lookup: staffing[site][weekday][hour] = nurses
    const staffing = {};
    tables.staffing.forEach(r => {
      staffing[r.site] = staffing[r.site] || {};
      staffing[r.site][r.weekday] = staffing[r.site][r.weekday] || {};
      staffing[r.site][r.weekday][r.hour] = r.nurses;
    });

    // Visits must be at a known site and start during opening hours.
    const unknownSites = {};
    let outsideHours = 0;
    const outsideExamples = [];
    tables.visits.forEach(v => {
      if (!sites[v.site]) { unknownSites[v.site] = (unknownSites[v.site] || 0) + 1; return; }
      const s = sites[v.site];
      if (v.start < s.open || v.start >= s.close) {
        outsideHours++;
        if (outsideExamples.length < 3) outsideExamples.push(v.id + " (" + toHHMM(v.start) + ")");
      }
    });
    Object.keys(unknownSites).forEach(name => errors.push("Visits file: " +
      unknownSites[name] + ' visit(s) at site "' + name + '", which is not in the sites file.'));
    if (outsideHours) errors.push("Visits file: " + outsideHours +
      " visit(s) start outside their site's opening hours, e.g. " + outsideExamples.join(", ") + ".");

    // Every site needs nurses for every opening hour of every weekday in the data.
    const weekdaysPresent = WEEKDAYS.filter(wd => tables.visits.some(v => v.weekday === wd));
    const missingStaff = [];
    siteNames.forEach(name => {
      weekdaysPresent.forEach(wd => {
        sites[name].hours.forEach(h => {
          const n = staffing[name] && staffing[name][wd] && staffing[name][wd][h];
          if (n === undefined) missingStaff.push(name + " " + wd + " " + toHHMM(h * 60));
        });
      });
    });
    if (missingStaff.length) errors.push("Staffing file: no nurses_on_shift row for " +
      missingStaff.length + " opening hour(s), e.g. " + missingStaff.slice(0, 4).join("; ") + ".");

    let waitlistAvg = null;
    if (tables.waitlist) {
      waitlistAvg = {};
      const totals = {};
      tables.waitlist.forEach(r => {
        if (!sites[r.site]) return;
        totals[r.site] = totals[r.site] || { sum: 0, n: 0 };
        totals[r.site].sum += r.waiting;
        totals[r.site].n += 1;
      });
      const unknown = tables.waitlist.filter(r => !sites[r.site]).map(r => r.site);
      if (unknown.length) errors.push('Waitlist file: site "' + unknown[0] +
        '" is not in the sites file.');
      siteNames.forEach(name => {
        waitlistAvg[name] = totals[name] ? totals[name].sum / totals[name].n : null;
      });
    }
    if (!tables.visits.length) errors.push("Visits file: no valid visits.");
    if (errors.length) return { dataset: null, errors };

    // Dates in order, and number of weeks (distinct values of the week column).
    const dateList = Array.from(new Set(tables.visits.map(v => v.date))).sort();
    const dateIndex = {};
    const dates = dateList.map((d, i) => { dateIndex[d] = i; return { date: d, weekday: weekdayOf(d), index: i }; });
    const weeks = new Set(tables.visits.map(v => v.week)).size;

    // Each visit's chair minutes per hour, worked out once.
    const visits = tables.visits.map(v => {
      const loads = [];
      const lastHour = Math.floor((v.start + v.actual - 1e-9) / 60);
      for (let h = Math.floor(v.start / 60); h <= lastHour && h < 24; h++) {
        const cm = minutesInHour(v.start, v.actual, h);
        if (cm > 0) loads.push([h, cm]);
      }
      return Object.assign({}, v, { dateIndex: dateIndex[v.date], loads });
    });

    return {
      errors: [],
      dataset: { siteNames, sites, staffing, dates, weeks, visits,
        hasWaitlist: !!waitlistAvg, waitlistAvg, sourceLabel: sourceLabel || "" }
    };
  }

  /**
   * Convenience: CSV texts in, dataset (or errors) out. texts = { visits,
   * staffing, sites, waitlist (optional) }. Used for the embedded sample data.
   */
  function datasetFromTexts(texts, sourceLabel) {
    const tables = {};
    const errors = [];
    ["visits", "staffing", "sites", "waitlist"].forEach(kind => {
      if (!texts[kind]) { tables[kind] = null; return; }
      const checked = validateFile(kind, parseCSV(texts[kind]));
      checked.errors.forEach(e => errors.push(FILE_LABELS[kind] + ": " + e));
      tables[kind] = checked.rows;
    });
    if (!tables.visits || !tables.staffing || !tables.sites) {
      errors.push("Visits, staffing and sites files are all required.");
    }
    if (errors.length) return { dataset: null, errors };
    return buildDataset(tables, sourceLabel);
  }

  // ===========================================================================
  // 5. INPUTS: DEFAULTS, PRESETS AND THE LINKED DESTINATION SLIDERS
  // ===========================================================================

  function preferredSite(ds) {
    return ds.siteNames.indexOf("Main campus") >= 0 ? "Main campus" : ds.siteNames[0];
  }

  /** Default inputs. Shares are fractions (0.6 = 60%); times are minutes after midnight. */
  function defaultInputs(ds) {
    const site = preferredSite(ds);
    const types = {};
    VISIT_TYPES.forEach(t => { types[t] = (t === "single_drug_maintenance" || t === "short_injection"); });
    return {
      viewSite: site,              // View: site shown in the charts
      dayType: ds.dates.some(d => d.weekday !== "Fri") ? "avg-MonThu" : "avg-Fri",   // View: which day to show
      sourceSite: site,            // Which visits move: from this site
      peakStart: 600,              // 10:00
      peakEnd: 840,                // 14:00
      visitTypes: types,
      useFlag: true,               // only visits with movable_candidate = Y
      acceptance: 0.60,            // share of eligible patients who accept a move
      mix: { later: 50, regional: 30, home: 20 },   // percent, always totals 100
      recvStart: 780,              // regional receiving window 13:00 ...
      recvEnd: 1020,               // ... to 17:00
      ruleOn: false,               // payer site-of-care rule enforced?
      keptShare: 0.50,             // share of rule visits kept in our non-hospital channel
      regionalRate: 0.90,          // payment at a regional site, vs. hospital rate
      nonHospRate: 0.80,           // payment at home / in our non-hospital channel
      productiveShare: 0.85,       // share of each nurse-hour available for patients
      homeMultiplier: 2.0,         // home visit nurse time vs. chair-side time
      refillShare: 1.0,            // share of new room actually used for new patients
      nursePerAdded: null,         // null = automatic (average of peak-window visits)
      revenuePerAdded: null,       // null = automatic (average of peak-window visits)
      refillOnChart: false,        // add refilled visits to the "after" line
      weeksPerYear: 50
    };
  }

  const PRESETS = {
    base: { label: "Base case", changes: {} },
    ruleNoResponse: { label: "Rule enforced, no response",
      changes: { ruleOn: true, keptShare: 0, acceptance: 0 } },
    ruleKeepHalf: { label: "Rule enforced, keep half",
      changes: { ruleOn: true, keptShare: 0.5 } },
    aggressive: { label: "Aggressive shift",
      changes: { ruleOn: false, acceptance: 0.9, mix: { later: 40, regional: 40, home: 20 } } }
  };

  /** Defaults with the preset's changes applied; keeps the current view. */
  function presetInputs(name, ds, current) {
    const inp = defaultInputs(ds);
    if (current) { inp.viewSite = current.viewSite; inp.dayType = current.dayType; }
    const changes = PRESETS[name].changes;
    Object.keys(changes).forEach(key => {
      inp[key] = typeof changes[key] === "object" ? Object.assign({}, changes[key]) : changes[key];
    });
    return inp;
  }

  /**
   * Linked sliders: set one destination share and rescale the other two so
   * the three always total exactly 100 (whole percents).
   */
  function rebalanceMix(mix, changedKey, newValue) {
    const keys = ["later", "regional", "home"];
    const value = Math.max(0, Math.min(100, Math.round(Number(newValue) || 0)));
    const others = keys.filter(k => k !== changedKey);
    const remaining = 100 - value;
    const oldOthers = mix[others[0]] + mix[others[1]];
    const first = oldOthers > 0
      ? Math.round(remaining * mix[others[0]] / oldOthers)
      : Math.round(remaining / 2);
    const result = {};
    result[changedKey] = value;
    result[others[0]] = first;
    result[others[1]] = remaining - first;
    return result;
  }

  /** Peak-window averages at a site, used as automatic refill defaults. */
  function peakWindowAverages(ds, site, peakStart, peakEnd) {
    let n = 0, nurse = 0, revenue = 0, chair = 0;
    ds.visits.forEach(v => {
      if (v.site === site && v.start >= peakStart && v.start < peakEnd) {
        n++; nurse += v.nurse; revenue += v.revenue; chair += v.actual;
      }
    });
    return { count: n, nursePerVisit: n ? nurse / n : 0,
      revenuePerVisit: n ? revenue / n : 0, chairPerVisit: n ? chair / n : 0 };
  }

  /** Hours of a site that lie fully inside [from, to) minutes. */
  function hoursInWindow(ds, site, from, to) {
    return ds.sites[site].hours.filter(h => h * 60 >= from && h * 60 + 60 <= to);
  }

  /** Nurse capacity in minutes for a site, weekday and hour. */
  function capacityMinutes(ds, site, weekday, h, productiveShare) {
    const n = ((ds.staffing[site] || {})[weekday] || {})[h];
    return (n || 0) * 60 * productiveShare;
  }

  function nursesOnShift(ds, site, weekday, h) {
    const n = ((ds.staffing[site] || {})[weekday] || {})[h];
    return n || 0;
  }

  // ===========================================================================
  // 6. THE SCENARIO ENGINE
  // ===========================================================================

  /** Empty 24-hour workload record for one site on one date. */
  function newCell(ds, site, weekday, productiveShare) {
    const z = () => new Array(24).fill(0);
    const cell = {
      base: z(),      // nurse minutes before any change
      rule: z(),      // removed by the payer rule (step 1)
      out: z(),       // removed because the visit moves (step 3)
      back: z(),      // moves that had nowhere to go, put back in place
      later: z(),     // added: moved later the same day (step 4)
      regional: z(),  // added: received from the source site (step 4)
      refill: z(),    // added: new patients, if shown on the chart (step 6)
      room: z(),      // new room below 100% created in each peak hour (step 6)
      cap: z(), nurses: z(),
      chairBase: z(), chairRule: z(), chairOut: z(), chairBack: z(),
      chairLater: z(), chairRegional: z(), chairRefill: z()
    };
    ds.sites[site].hours.forEach(h => {
      cell.nurses[h] = nursesOnShift(ds, site, weekday, h);
      cell.cap[h] = capacityMinutes(ds, site, weekday, h, productiveShare);
    });
    return cell;
  }

  /** Nurse demand in hour h after the scenario (optionally including refill). */
  function afterDemand(cell, h, withRefill) {
    return cell.base[h] - cell.rule[h] - cell.out[h] + cell.back[h] +
      cell.later[h] + cell.regional[h] + (withRefill ? cell.refill[h] : 0);
  }
  function afterChairs(cell, h, withRefill) {
    return cell.chairBase[h] - cell.chairRule[h] - cell.chairOut[h] + cell.chairBack[h] +
      cell.chairLater[h] + cell.chairRegional[h] + (withRefill ? cell.chairRefill[h] : 0);
  }

  /** Empty totals record: visits, nurse minutes and revenue. */
  function tally() { return { visits: 0, nurse: 0, revenue: 0, paid: 0 }; }
  function addTo(t, share, v) { t.visits += share; t.nurse += share * v.nurse; t.revenue += share * v.revenue; }

  /**
   * Run the scenario for every date, then summarize.
   * Returns the per-date grid plus totals; see summarize() for headline figures.
   */
  function runScenario(ds, inp) {
    const src = inp.sourceSite;
    const receivers = ds.siteNames.filter(s => s !== src);
    const a = inp.acceptance;
    const k = inp.keptShare;
    const mix = { later: inp.mix.later / 100, regional: inp.mix.regional / 100, home: inp.mix.home / 100 };
    const peakHours = hoursInWindow(ds, src, inp.peakStart, inp.peakEnd);
    const laterHours = ds.sites[src].hours.filter(h => h * 60 >= inp.peakEnd);
    const recvHours = {};
    receivers.forEach(r => { recvHours[r] = hoursInWindow(ds, r, inp.recvStart, inp.recvEnd); });
    const laterPlaceable = laterHours.length > 0;
    const regionalPlaceable = receivers.some(r => recvHours[r].length > 0);
    const warnings = [];

    // grid[dateIndex][site] = workload record
    const grid = ds.dates.map(d => {
      const row = {};
      ds.siteNames.forEach(s => { row[s] = newCell(ds, s, d.weekday, inp.productiveShare); });
      return row;
    });

    // Totals by where each visit ends up (whole 4 weeks).
    const t = { baseline: tally(), stayed: tally(), eligible: tally(), moved: tally(),
      later: tally(), regional: tally(), home: tally(), ruleKept: tally(), ruleLost: tally() };
    const movedByDate = ds.dates.map(() => ({ visits: 0, nurse: 0, chair: 0 }));

    // ---- Steps 1-3: take visits out (rule, then moves) ----------------------
    const eligibleType = inp.visitTypes;
    ds.visits.forEach(v => {
      const cell = grid[v.dateIndex][v.site];
      const ruleOut = inp.ruleOn && v.rule;
      const eligible = !ruleOut && v.site === src && v.start >= inp.peakStart &&
        v.start < inp.peakEnd && eligibleType[v.type] && (!inp.useFlag || v.movable);
      for (const [h, cm] of v.loads) {
        const nm = v.nurse * cm / v.actual;
        cell.base[h] += nm; cell.chairBase[h] += cm;
        if (ruleOut) { cell.rule[h] += nm; cell.chairRule[h] += cm; }
        else if (eligible) { cell.out[h] += a * nm; cell.chairOut[h] += a * cm; }
      }
      addTo(t.baseline, 1, v);
      if (ruleOut) {
        addTo(t.ruleKept, k, v);
        addTo(t.ruleLost, 1 - k, v);
      } else if (eligible) {
        addTo(t.eligible, 1, v);
        addTo(t.moved, a, v);
        addTo(t.stayed, 1 - a, v);
        const m = movedByDate[v.dateIndex];
        m.visits += a; m.nurse += a * v.nurse; m.chair += a * v.actual;
      } else {
        addTo(t.stayed, 1, v);
      }
    });

    // ---- Step 4: place moved visits --------------------------------------
    let laterNoSpareDays = 0, regionalNoSpareDays = 0;
    ds.dates.forEach((d, di) => {
      const cs = grid[di][src];
      const m = movedByDate[di];
      if (m.nurse <= 0 && m.chair <= 0) return;

      // Later the same day, at the source site, in proportion to spare capacity.
      if (mix.later > 0) {
        if (laterPlaceable) {
          const spare = laterHours.map(h => Math.max(0, cs.cap[h] -
            (cs.base[h] - cs.rule[h] - cs.out[h])));
          const total = sum(spare);
          let w;
          if (total > 1e-9) w = spare.map(x => x / total);
          else { w = laterHours.map(() => 1 / laterHours.length); laterNoSpareDays++; }
          laterHours.forEach((h, i) => {
            cs.later[h] += m.nurse * mix.later * w[i];
            cs.chairLater[h] += m.chair * mix.later * w[i];
          });
        } else {
          for (let h = 0; h < 24; h++) { cs.back[h] += cs.out[h] * mix.later; cs.chairBack[h] += cs.chairOut[h] * mix.later; }
        }
      }

      // Regional sites: in proportion to each receiving hour's spare capacity.
      if (mix.regional > 0) {
        if (regionalPlaceable) {
          const slots = [];
          receivers.forEach(r => {
            const c = grid[di][r];
            recvHours[r].forEach(h => slots.push({ c, h,
              spare: Math.max(0, c.cap[h] - (c.base[h] - c.rule[h])) }));
          });
          const total = sum(slots.map(s => s.spare));
          slots.forEach(s => {
            const w = total > 1e-9 ? s.spare / total : 1 / slots.length;
            s.c.regional[s.h] += m.nurse * mix.regional * w;
            s.c.chairRegional[s.h] += m.chair * mix.regional * w;
          });
          if (total <= 1e-9) regionalNoSpareDays++;
        } else {
          for (let h = 0; h < 24; h++) { cs.back[h] += cs.out[h] * mix.regional; cs.chairBack[h] += cs.chairOut[h] * mix.regional; }
        }
      }
      // Home: nothing is added to any site.
    });

    // Split moved totals by destination (unplaceable shares stay where they were).
    ["later", "regional", "home"].forEach(dest => {
      const placed = dest === "home" || (dest === "later" ? laterPlaceable : regionalPlaceable);
      const target = placed ? t[dest] : t.stayed;
      target.visits += t.moved.visits * mix[dest];
      target.nurse += t.moved.nurse * mix[dest];
      target.revenue += t.moved.revenue * mix[dest];
    });

    // ---- Step 5: revenue paid ---------------------------------------------
    t.stayed.paid = t.stayed.revenue;
    t.later.paid = t.later.revenue;
    t.regional.paid = t.regional.revenue * inp.regionalRate;
    t.home.paid = t.home.revenue * inp.nonHospRate;
    t.ruleKept.paid = t.ruleKept.revenue * inp.nonHospRate;
    t.ruleLost.paid = 0;
    t.baseline.paid = t.baseline.revenue;

    // ---- Step 6: refill new room below 100% in the peak window -------------
    const auto = peakWindowAverages(ds, src, inp.peakStart, inp.peakEnd);
    const nursePerAdded = Math.max(0.1, inp.nursePerAdded != null ? inp.nursePerAdded : auto.nursePerVisit || 1);
    const revenuePerAdded = inp.revenuePerAdded != null ? inp.revenuePerAdded : auto.revenuePerVisit;
    const chairPerAdded = auto.chairPerVisit || nursePerAdded;
    let roomTotal = 0;
    ds.dates.forEach((d, di) => {
      const cs = grid[di][src];
      peakHours.forEach(h => {
        const before = Math.max(0, cs.cap[h] - cs.base[h]);
        const after = Math.max(0, cs.cap[h] - afterDemand(cs, h, false));
        cs.room[h] = Math.max(0, after - before);
        roomTotal += cs.room[h];
      });
    });
    const weeks = ds.weeks;
    const uncappedWeekly = roomTotal * inp.refillShare / nursePerAdded / weeks;
    const capWeekly = (ds.hasWaitlist && ds.waitlistAvg[src] != null) ? ds.waitlistAvg[src] : null;
    const addedWeekly = capWeekly === null ? uncappedWeekly : Math.min(uncappedWeekly, capWeekly);
    const fillFactor = uncappedWeekly > 0 ? addedWeekly / uncappedWeekly : 0;
    if (inp.refillOnChart) {
      ds.dates.forEach((d, di) => {
        const cs = grid[di][src];
        peakHours.forEach(h => {
          cs.refill[h] = cs.room[h] * inp.refillShare * fillFactor;
          cs.chairRefill[h] = cs.refill[h] * chairPerAdded / nursePerAdded;
        });
      });
    }

    if (laterNoSpareDays) warnings.push("On " + laterNoSpareDays + " day(s) the source site had no spare nurse capacity after the peak window, so visits moved later were spread evenly across those hours.");
    if (regionalNoSpareDays) warnings.push("On " + regionalNoSpareDays + " day(s) the regional sites had no spare nurse capacity in the receiving window, so moved visits were spread evenly.");
    if (!laterPlaceable && mix.later > 0 && t.moved.visits > 0) warnings.push("The source site has no opening hours after the peak window, so visits set to move later the same day stay where they were.");
    if (!regionalPlaceable && mix.regional > 0 && t.moved.visits > 0) warnings.push(receivers.length
      ? "No regional site is open during the receiving window, so visits set to move to a regional site stay where they were."
      : "The data has no other sites, so visits set to move to a regional site stay where they were.");

    return {
      inputs: inp, grid, totals: t, src, receivers, peakHours, laterHours, recvHours,
      weeks, warnings,
      refill: { roomTotal, nursePerAdded, revenuePerAdded, chairPerAdded, uncappedWeekly,
        capWeekly, addedWeekly, capped: capWeekly !== null && uncappedWeekly > capWeekly,
        capOff: capWeekly === null, auto }
    };
  }

  // ===========================================================================
  // 7. DAY TYPES, HOURLY PROFILES AND HEADLINE FIGURES
  // ===========================================================================

  function dayTypeOptions(ds) {
    const list = [];
    WEEKDAYS.forEach(wd => {
      if (ds.dates.some(d => d.weekday === wd)) list.push({ value: "avg-" + wd, label: "Average " + WEEKDAY_NAMES[wd] });
    });
    if (ds.dates.some(d => ["Mon", "Tue", "Wed", "Thu"].indexOf(d.weekday) >= 0)) {
      list.push({ value: "avg-MonThu", label: "Average Mon–Thu" });
    }
    list.push({ value: "busiest", label: "Busiest day" });
    return list;
  }

  /**
   * Which dates a day type covers. "Busiest day" = the single date with the
   * highest baseline nurse demand in the peak window at the given site.
   */
  function dayTypeDates(ds, res, dayType, site) {
    if (dayType === "busiest") {
      const hours = hoursInWindow(ds, site, res.inputs.peakStart, res.inputs.peakEnd);
      let best = 0, bestValue = -1;
      ds.dates.forEach((d, di) => {
        const value = sum(hours.map(h => res.grid[di][site].base[h]));
        if (value > bestValue) { bestValue = value; best = di; }
      });
      return { dates: [best], label: "Busiest day (" + WEEKDAY_NAMES[ds.dates[best].weekday] + " " + ds.dates[best].date + ")" };
    }
    const wanted = dayType === "avg-MonThu" ? ["Mon", "Tue", "Wed", "Thu"] : [dayType.slice(4)];
    const dates = ds.dates.filter(d => wanted.indexOf(d.weekday) >= 0).map(d => d.index);
    const label = dayType === "avg-MonThu" ? "Average Mon–Thu" : "Average " + WEEKDAY_NAMES[wanted[0]];
    return { dates, label };
  }

  /**
   * Hour-by-hour averages for one site over a set of dates.
   * Each row: hour, nurses, capacity, before, after, the parts that make up
   * "after", chairs before/after, utilization before/after, overload.
   */
  function hourlyProfile(ds, res, site, dateIdx) {
    const withRefill = res.inputs.refillOnChart;
    const n = dateIdx.length || 1;
    return ds.sites[site].hours.map(h => {
      const row = { hour: h, nurses: 0, cap: 0, before: 0, after: 0, rule: 0, out: 0,
        back: 0, later: 0, regional: 0, refill: 0, room: 0, chairsBefore: 0, chairsAfter: 0 };
      dateIdx.forEach(di => {
        const c = res.grid[di][site];
        row.nurses += c.nurses[h]; row.cap += c.cap[h];
        row.before += c.base[h]; row.after += afterDemand(c, h, withRefill);
        row.rule += c.rule[h]; row.out += c.out[h]; row.back += c.back[h];
        row.later += c.later[h]; row.regional += c.regional[h];
        row.refill += withRefill ? c.refill[h] : 0;
        row.room += c.room[h];
        row.chairsBefore += c.chairBase[h] / 60; row.chairsAfter += afterChairs(c, h, withRefill) / 60;
      });
      Object.keys(row).forEach(key => { if (key !== "hour") row[key] /= n; });
      row.utilBefore = row.cap > 0 ? row.before / row.cap : null;
      row.utilAfter = row.cap > 0 ? row.after / row.cap : null;
      row.overloadBefore = Math.max(0, row.before - row.cap) / 60;
      row.overloadAfter = Math.max(0, row.after - row.cap) / 60;
      return row;
    });
  }

  /** Average utilization by weekday x hour for a site (for the heat maps). */
  function weekdayHourGrid(ds, res, site) {
    const out = {};
    WEEKDAYS.forEach(wd => {
      const idx = ds.dates.filter(d => d.weekday === wd).map(d => d.index);
      out[wd] = idx.length ? hourlyProfile(ds, res, site, idx) : null;
    });
    return out;
  }

  /** The headline figures shown on the summary cards (before and after). */
  function summarize(ds, res, dayType, viewSite) {
    const inp = res.inputs;
    const weeks = res.weeks;
    const withRefill = inp.refillOnChart;
    const day = dayTypeDates(ds, res, dayType, viewSite);

    // 1. Highest hourly utilization in the peak window at the source site.
    const srcProfile = hourlyProfile(ds, res, res.src, day.dates)
      .filter(r => res.peakHours.indexOf(r.hour) >= 0);
    const maxBy = (rows, key) => rows.reduce((best, r) =>
      (r[key] !== null && (best === null || r[key] > best[key])) ? r : best, null);
    const pb = maxBy(srcProfile, "utilBefore"), pa = maxBy(srcProfile, "utilAfter");

    // 2. Overload nurse-hours per week, all sites, all dates (opening hours only).
    let overBefore = 0, overAfter = 0;
    // 3. Peak nurse-hours freed per week at the source site.
    let freed = 0;
    ds.dates.forEach((d, di) => {
      ds.siteNames.forEach(s => {
        const c = res.grid[di][s];
        ds.sites[s].hours.forEach(h => {
          overBefore += Math.max(0, c.base[h] - c.cap[h]);
          overAfter += Math.max(0, afterDemand(c, h, withRefill) - c.cap[h]);
        });
      });
      const cs = res.grid[di][res.src];
      res.peakHours.forEach(h => { freed += cs.base[h] - afterDemand(cs, h, false); });
    });

    // 4. Highest utilization at any regional (receiving) site, selected day type.
    let regBefore = null, regAfter = null;
    res.receivers.forEach(r => {
      hourlyProfile(ds, res, r, day.dates).forEach(row => {
        if (row.utilBefore !== null && (!regBefore || row.utilBefore > regBefore.value)) regBefore = { value: row.utilBefore, site: r, hour: row.hour };
        if (row.utilAfter !== null && (!regAfter || row.utilAfter > regAfter.value)) regAfter = { value: row.utilAfter, site: r, hour: row.hour };
      });
    });

    // 5-7. Home nurse-hours, new starts, revenue.
    const t = res.totals;
    const homeHoursWeekly = t.home.nurse * inp.homeMultiplier / 60 / weeks;
    const annual = x => x / weeks * inp.weeksPerYear;
    const refillAnnual = res.refill.addedWeekly * res.refill.revenuePerAdded * inp.weeksPerYear;
    const discounts = (t.regional.revenue - t.regional.paid) + (t.home.revenue - t.home.paid) +
      (t.ruleKept.revenue - t.ruleKept.paid);
    const bridge = {
      baseline: annual(t.baseline.revenue),
      discounts: -annual(discounts),
      lost: -annual(t.ruleLost.revenue),
      refill: refillAnnual
    };
    bridge.scenario = bridge.baseline + bridge.discounts + bridge.lost + bridge.refill;

    const destinations = {};
    DESTINATIONS.forEach(dest => {
      const x = t[dest];
      destinations[dest] = {
        visitsWeekly: x.visits / weeks,
        nurseHoursWeekly: x.nurse / 60 / weeks * (dest === "home" ? inp.homeMultiplier : 1),
        revenueAnnual: annual(x.paid)
      };
    });

    return {
      day,
      peakUtil: { before: pb ? pb.utilBefore : null, after: pa ? pa.utilAfter : null,
        hourBefore: pb ? pb.hour : null, hourAfter: pa ? pa.hour : null },
      overloadWeekly: { before: overBefore / 60 / weeks, after: overAfter / 60 / weeks },
      freedWeekly: freed / 60 / weeks,
      regionalPeak: { before: regBefore, after: regAfter },
      homeHoursWeekly,
      newStarts: { weekly: res.refill.addedWeekly, uncapped: res.refill.uncappedWeekly,
        cap: res.refill.capWeekly, capped: res.refill.capped, capOff: res.refill.capOff },
      revenue: { baselineAnnual: bridge.baseline, scenarioAnnual: bridge.scenario,
        changeAnnual: bridge.scenario - bridge.baseline, bridge },
      destinations,
      eligibleWeekly: t.eligible.visits / weeks,
      movedWeekly: t.moved.visits / weeks
    };
  }

  /**
   * One plain-English sentence summing up the scenario, for the top of the
   * page. Built from the same figures as the summary cards, rounded the same
   * way, so the sentence and the cards always agree. Example:
   * "Moving 60% of eligible visits cuts peak nurse utilization at Main campus
   *  from 117% to 101% on an average Mon–Thu, frees 62.5 peak nurse-hours a week
   *  and raises annual revenue by $305,000."
   */
  function headlineSentence(sum, inp) {
    const site = inp.sourceSite;
    // "Average Mon–Thu" -> "on an average Mon–Thu"; "Busiest day (...)" -> "on the busiest day (...)"
    const label = sum.day.label;
    const day = /^Average /.test(label) ? "on an average " + label.slice(8)
      : "on the " + label.charAt(0).toLowerCase() + label.slice(1);
    const moving = sum.movedWeekly > 1e-9;
    const before = sum.peakUtil.before, after = sum.peakUtil.after;
    const hasPeak = before !== null && after !== null;
    const pb = hasPeak ? Math.round(before * 100) : null;
    const pa = hasPeak ? Math.round(after * 100) : null;

    // Nothing moves and no rule: say so plainly.
    if (!moving && !inp.ruleOn) {
      return "No visits move in this scenario" +
        (sum.eligibleWeekly > 1e-9 ? "" : " (no visits match the settings under \"Which visits move\")") +
        (hasPeak ? ", so peak nurse utilization at " + site + " stays at " + pb + "% " + day : "") + ".";
    }

    // Who does what
    let lead;
    const kept = fmtPct(inp.keptShare) + " kept in our non-hospital channel";
    if (inp.ruleOn && moving) lead = "With the payer's site-of-care rule enforced (" + kept + "), moving " + fmtPct(inp.acceptance) + " of eligible visits";
    else if (inp.ruleOn) lead = "Enforcing the payer's site-of-care rule (" + kept + ")";
    else lead = "Moving " + fmtPct(inp.acceptance) + " of eligible visits";

    // What changes
    const parts = [];
    if (hasPeak) {
      if (pa < pb) parts.push("cuts peak nurse utilization at " + site + " from " + pb + "% to " + pa + "% " + day);
      else if (pa > pb) parts.push("raises peak nurse utilization at " + site + " from " + pb + "% to " + pa + "% " + day);
      else parts.push("leaves peak nurse utilization at " + site + " at " + pb + "% " + day);
    }
    const freed = Math.round(sum.freedWeekly * 10) / 10;
    if (freed > 0) parts.push("frees " + fmtNurseHours(freed, false) + " peak nurse-hours a week");
    const change = Math.round(sum.revenue.changeAnnual / 1000) * 1000;
    if (change > 0) parts.push("raises annual revenue by " + fmtUSD(change));
    else if (change < 0) parts.push("lowers annual revenue by " + fmtUSD(-change));
    else parts.push("leaves annual revenue unchanged");

    const joined = parts.length === 1 ? parts[0]
      : parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
    return lead + " " + joined + ".";
  }

  /** The summary figures as a flat list, used by the compare table and the download. */
  function summaryRows(sum) {
    const reg = x => x ? fmtPct(x.value) + " (" + x.site + " " + toHHMM(x.hour * 60) + ")" : "–";
    return [
      { key: "peakUtil", label: "Highest hourly utilization in the peak window, source site",
        before: fmtPct(sum.peakUtil.before), after: fmtPct(sum.peakUtil.after),
        beforeValue: sum.peakUtil.before, afterValue: sum.peakUtil.after, unit: "%" },
      { key: "overload", label: "Overload nurse-hours per week (all sites)",
        before: fmtNurseHours(sum.overloadWeekly.before), after: fmtNurseHours(sum.overloadWeekly.after),
        beforeValue: sum.overloadWeekly.before, afterValue: sum.overloadWeekly.after, unit: "nurse-hours per week" },
      { key: "freed", label: "Peak nurse-hours freed per week",
        before: fmtNurseHours(0), after: fmtNurseHours(sum.freedWeekly),
        beforeValue: 0, afterValue: sum.freedWeekly, unit: "nurse-hours per week" },
      { key: "regional", label: "Highest regional site utilization",
        before: reg(sum.regionalPeak.before), after: reg(sum.regionalPeak.after),
        beforeValue: sum.regionalPeak.before ? sum.regionalPeak.before.value : null,
        afterValue: sum.regionalPeak.after ? sum.regionalPeak.after.value : null, unit: "%" },
      { key: "home", label: "Home nurse-hours needed per week",
        before: fmtNurseHours(0), after: fmtNurseHours(sum.homeHoursWeekly),
        beforeValue: 0, afterValue: sum.homeHoursWeekly, unit: "nurse-hours per week" },
      { key: "newStarts", label: "New patient starts possible per week",
        before: "0 visits", after: fmtCount(sum.newStarts.weekly) + " visits" +
          (sum.newStarts.capped ? " (capped at waitlist)" : ""),
        beforeValue: 0, afterValue: sum.newStarts.weekly, unit: "visits per week" },
      { key: "revenue", label: "Annual net revenue change",
        before: fmtUSD(0), after: fmtUSD(sum.revenue.changeAnnual, true),
        beforeValue: 0, afterValue: sum.revenue.changeAnnual, unit: "US dollars per year" }
    ];
  }

  // ===========================================================================
  // 8. WORKED EXAMPLE AND DOWNLOAD
  // ===========================================================================

  /**
   * Everything needed to explain one hour at one site for the selected day
   * type, including one real visit from the data worked through by hand.
   */
  function workedExample(ds, res, site, dateIdx, hour) {
    const row = hourlyProfile(ds, res, site, dateIdx).find(r => r.hour === hour);
    if (!row) return null;
    let example = null;
    for (const di of dateIdx) {
      const candidates = ds.visits.filter(v => v.dateIndex === di && v.site === site &&
        v.loads.some(l => l[0] === hour));
      const pick = candidates.find(v => Math.floor(v.start / 60) === hour && v.actual > 60) ||
        candidates.find(v => Math.floor(v.start / 60) === hour) || candidates[0];
      if (pick) {
        const cm = pick.loads.find(l => l[0] === hour)[1];
        example = { visit: pick, date: ds.dates[di].date, chairMinutes: cm,
          nurseMinutesInHour: pick.nurse * cm / pick.actual };
        break;
      }
    }
    return { row, example, days: dateIdx.length, productiveShare: res.inputs.productiveShare };
  }

  function csvField(value) {
    const text = String(value === null || value === undefined ? "" : value);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  /** CSV text: summary figures, then the hourly before/after values for the view. */
  function resultsCSV(sum, profile, meta) {
    const lines = [];
    const add = cells => lines.push(cells.map(csvField).join(","));
    add(["Infusion peak-shift simulator results"]);
    add(["Data", meta.dataLabel]);
    add(["View", meta.viewSite + ", " + sum.day.label]);
    add(["Note", "Illustrative scenario. Defaults are assumptions, not measured values."]);
    add([]);
    add(["Summary figure", "Before", "After", "Unit"]);
    // Same rounding as the screen: percentages whole, dollars to $1,000, others to 0.1
    const round = (x, unit) => x === null ? "" : unit === "%" ? Math.round(x * 100) :
      unit === "US dollars per year" ? Math.round(x / 1000) * 1000 : Math.round(x * 10) / 10;
    summaryRows(sum).forEach(r => add([r.label, round(r.beforeValue, r.unit), round(r.afterValue, r.unit), r.unit]));
    add([]);
    add(["Hour", "Nurses on shift", "Nurse capacity (minutes)", "Nurse demand before (minutes)",
      "Nurse demand after (minutes)", "Utilization before (%)", "Utilization after (%)",
      "Chairs in use before", "Chairs in use after"]);
    profile.forEach(r => add([hourLabel(r.hour), Math.round(r.nurses * 10) / 10,
      Math.round(r.cap * 10) / 10, Math.round(r.before * 10) / 10, Math.round(r.after * 10) / 10,
      r.utilBefore === null ? "" : Math.round(r.utilBefore * 100),
      r.utilAfter === null ? "" : Math.round(r.utilAfter * 100),
      Math.round(r.chairsBefore * 10) / 10, Math.round(r.chairsAfter * 10) / 10]));
    return lines.join("\n") + "\n";
  }

  return {
    VISIT_TYPES, VISIT_TYPE_LABELS, WEEKDAYS, WEEKDAY_NAMES, FILE_COLUMNS, FILE_LABELS,
    DESTINATIONS, DESTINATION_LABELS, PRESETS,
    toMinutes, toHHMM, hourLabel, minutesInHour, weekdayOf, sum,
    fmtPct, fmtNurseHours, fmtUSD, fmtCount, fmtMinutes,
    parseCSV, detectFileKind, validateFile, buildDataset, datasetFromTexts,
    defaultInputs, presetInputs, rebalanceMix, peakWindowAverages, hoursInWindow,
    capacityMinutes, runScenario, afterDemand, dayTypeOptions, dayTypeDates,
    hourlyProfile, weekdayHourGrid, summarize, summaryRows, headlineSentence, workedExample, resultsCSV
  };
}));
