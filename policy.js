// NYC 311 Contact Centre - Decision Policy, applied by CODE (not by the AI).
//
// Pure functions only: no network, no page. index.html loads this file, and
// scripts/11_test_policy.py runs the same file with fake inputs.
//
// Inputs to computePlan():
//   summary        tool_summary.json (big-data summary: model coefficients, thresholds, settings)
//   sheetRows      the Google Sheet as an array of objects (one per queue, all values strings)
//   sheetFetchedAt ISO time the Sheet was read
//   weather        { days:[{date, temp_max_c, precipitation_mm, snowfall_cm}], today, fetched_at, url }
//                  (Open-Meteo forecast, America/New_York, past_days=92)
//   now            Date of the calculation (for the 24-hour deferral limit)
//   hyp            optional what-if values: { temp_max_c, precipitation_mm, precip_yesterday_mm,
//                  snowfall_cm, cold_snap (true/false), holiday (true/false) }

(function (root) {
  "use strict";

  const POLICY = {
    DONOR_SHARE: 0.25,        // a Normal queue with spare hours may give up to this share of its spare (keeps a buffer)
    REALLOC_STEP_HOURS: 4,    // cross-skilled hours move in 4-hour blocks (half shifts), rounded down
    OT_POOL_HOURS: 350,
    OT_STEP_HOURS: 4,
    RAIN_TRIGGER_MM: 25,
    COLD_SNAP_TEMP_C: 12.8,   // 55 degF, NYC heat-season trigger
    COLD_SNAP_DAYS: 7,        // first cold day + the following 6 days
    MAX_DEFER_HOURS: 24,
    DECISION_BY: "07:30",
  };
  const Q = { HEAT: "1. Heat & Hot Water", WATER: "7. Water & Sewer", STREETS: "5. Streets, Sidewalks & Trees" };
  const LEVELS = ["Normal", "Elevated", "Surge"];
  const DOW = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
                  "September", "October", "November", "December"];

  const POLICY_TEXT = [
    "Decision Policy (applied by code; a person makes the final decision by 07:30):",
    "1. Forecast phone requests per queue = exp(model terms from the big-data summary at the 2025 year level: day of week, month, US federal holiday, today's temp_max, today's precipitation, yesterday's precipitation, snowfall, first cold snap) x the queue's recent_level_correction.",
    "2. Paid hours required = requests x calls_per_request (16.7) x handle_time_min (5)/60 / occupancy (0.75) / (1 - shrinkage 0.30).",
    "3. Level: Normal below the queue's p75 daily requests, Elevated at or above p75, Surge at or above p90. Weather overrides (raise to at least Elevated): first cold snap -> Heat & Hot Water; rain >= 25 mm today -> Water & Sewer; rain >= 25 mm yesterday -> Streets, Sidewalks & Trees. First cold snap = first day on/after 1 Oct with temp_max < 12.8 C, plus the following 6 days.",
    "4. Rostered hours from the Sheet, minus N for a note of the form 'reduce rostered hours by N'. Any other note is shown and flagged 'needs human review'. Rehearsal: override_rostered_hours sets the rostered hours for that row (the note deduction is then not applied); override_temp_c replaces today's temp_max for that row only (also used for that row's cold-snap check).",
    "5. Shortfall = required - rostered. Priority order for short queues (used in steps 6 and 7): Surge, then Elevated, then Normal; then lower priority_tier; then larger shortfall as % of rostered; then larger callback_backlog.",
    `6. Reallocate cross-skilled hours (before overtime). Donors: queues at level Normal with spare hours (rostered > required); each may give up to ${Math.round(POLICY.DONOR_SHARE * 100)}% of its spare hours, rounded down to whole ${POLICY.REALLOC_STEP_HOURS}-hour blocks, keeping the rest as a buffer. Elevated and Surge queues never give. Receivers: short queues in the priority order; each takes its remaining shortfall rounded down to whole ${POLICY.REALLOC_STEP_HOURS}-hour blocks, from the donor with the most spare hours first, then the next.`,
    "7. Overtime for the shortfall left after reallocation: pool 350 hours/day, given in 4-hour steps (rounded up to the next step), up to each row's max_ot_hours, in the priority order.",
    "8. Shortfall left after overtime: defer callbacks only where deferrable = yes, never by more than 24 hours; tier 1 is never deferred. Deferring frees the agent time those callbacks would take (each callback = 1 call x handle time / occupancy / (1 - shrinkage)). Anything still uncovered needs a human decision.",
  ].join("\n");

  // ---------------- dates (all calendar dates as 'YYYY-MM-DD', New York local) ----------------
  const pad = n => String(n).padStart(2, "0");
  const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const toUTC = s => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const fromUTC = dt => ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  const addDays = (s, n) => { const dt = toUTC(s); dt.setUTCDate(dt.getUTCDate() + n); return fromUTC(dt); };
  const daysBetween = (a, b) => Math.round((toUTC(b) - toUTC(a)) / 86400000);
  const dowName = s => DOW[(toUTC(s).getUTCDay() + 6) % 7];
  const monthName = s => MONTHS[toUTC(s).getUTCMonth()];

  // ---------------- US federal holidays (observed), same rules as pandas USFederalHolidayCalendar ----------------
  function nthWeekday(year, month, weekday, n) {          // weekday: 0=Sun..6=Sat; n>=1
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return ymd(year, month, 1 + ((weekday - first + 7) % 7) + 7 * (n - 1));
  }
  function lastWeekday(year, month, weekday) {
    const lastDay = new Date(Date.UTC(year, month, 0));
    const back = (lastDay.getUTCDay() - weekday + 7) % 7;
    return ymd(year, month, lastDay.getUTCDate() - back);
  }
  function nearestWorkday(s) {                            // Saturday -> Friday, Sunday -> Monday
    const wd = toUTC(s).getUTCDay();
    return wd === 6 ? addDays(s, -1) : wd === 0 ? addDays(s, 1) : s;
  }
  function holidaysForYear(y) {
    const list = [
      [nearestWorkday(ymd(y, 1, 1)), "New Year's Day"],
      [nthWeekday(y, 1, 1, 3), "Birthday of Martin Luther King, Jr."],
      [nthWeekday(y, 2, 1, 3), "Washington's Birthday"],
      [lastWeekday(y, 5, 1), "Memorial Day"],
      [nearestWorkday(ymd(y, 7, 4)), "Independence Day"],
      [nthWeekday(y, 9, 1, 1), "Labor Day"],
      [nthWeekday(y, 10, 1, 2), "Columbus Day"],
      [nearestWorkday(ymd(y, 11, 11)), "Veterans Day"],
      [nthWeekday(y, 11, 4, 4), "Thanksgiving Day"],
      [nearestWorkday(ymd(y, 12, 25)), "Christmas Day"],
    ];
    if (y >= 2021) list.push([nearestWorkday(ymd(y, 6, 19)), "Juneteenth National Independence Day"]);
    return list;
  }
  function federalHoliday(s) {                            // name, or null
    const y = Number(s.slice(0, 4));
    for (const yy of [y, y + 1]) for (const [d, name] of holidaysForYear(yy)) if (d === s) return name;
    return null;
  }

  // ---------------- first cold snap ----------------
  // tempToday: today's temp_max to use (live, rehearsal override or what-if)
  function coldSnapStatus(days, today, tempToday) {
    const [y, m, d] = today.split("-").map(Number);
    let season = null;
    if (m >= 10) season = y; else if (m === 1 && d <= POLICY.COLD_SNAP_DAYS - 1) season = y - 1;
    if (season === null) return { in_snap: false, start: null, coverage_ok: true,
      reason: "Today is outside the possible first-cold-snap window (1 Oct to 6 Jan)." };
    const seasonStart = ymd(season, 10, 1);
    const sorted = days.slice().sort((a, b) => a.date < b.date ? -1 : 1);
    const firstData = sorted.length ? sorted[0].date : null;
    const coverageOk = firstData !== null && firstData <= seasonStart;
    let start = null;
    for (const day of sorted) {
      if (day.date < seasonStart || day.date > today) continue;
      const t = day.date === today ? tempToday : day.temp_max_c;
      if (t != null && t < POLICY.COLD_SNAP_TEMP_C) { start = day.date; break; }
    }
    const cov = coverageOk ? "" : ` Weather history starts ${firstData}, after 1 Oct ${season}, so an earlier cold day could be missed.`;
    if (!start) return { in_snap: false, start: null, coverage_ok: coverageOk, first_data_date: firstData,
      reason: `No day with temp_max below ${POLICY.COLD_SNAP_TEMP_C} C since 1 Oct ${season} (up to today).${cov}` };
    const since = daysBetween(start, today);
    const inSnap = since <= POLICY.COLD_SNAP_DAYS - 1;
    return { in_snap: inSnap, start, days_since_start: since, coverage_ok: coverageOk, first_data_date: firstData,
      reason: `First cold snap began ${start} (first day since 1 Oct ${season} with temp_max below ${POLICY.COLD_SNAP_TEMP_C} C); ` +
              (inSnap ? `today is day ${since + 1} of ${POLICY.COLD_SNAP_DAYS}.` : `it ended ${addDays(start, POLICY.COLD_SNAP_DAYS - 1)}.`) + cov };
  }

  // ---------------- forecast formula (tool_summary.json) ----------------
  function forecastQueue(q, levelYear, x) {
    const c = q.coefficients, dow = dowName(x.date), mon = monthName(x.date);
    const terms = [
      ["intercept", c.intercept, 1],
      [`${levelYear} year level`, c.year_level[levelYear], 1],
      [`day of week (${dow})`, c.day_of_week[dow], 1],
      [`month (${mon})`, c.month[mon], 1],
      ["federal holiday", c.federal_holiday, x.holiday ? 1 : 0],
      ["temp_max_c", c.temp_max_c, x.temp_max_c],
      ["precipitation today (mm)", c.precipitation_mm, x.precipitation_mm],
      ["precipitation yesterday (mm)", c.precipitation_lag1_mm, x.precip_yesterday_mm],
      ["snowfall (cm)", c.snowfall_cm, x.snowfall_cm],
      ["first cold snap", c.first_cold_snap, x.in_snap ? 1 : 0],
    ].map(([name, coef, value]) => ({ name, coef, value, multiplier: value == null ? null : Math.exp(coef * value) }));
    if (terms.some(t => t.value == null || t.coef == null)) return { ok: false, terms };
    const eta = terms.reduce((s, t) => s + t.coef * t.value, 0);
    const model = Math.exp(eta);
    return { ok: true, terms, eta, model_requests: model, correction: q.recent_level_correction,
             requests: model * q.recent_level_correction };
  }

  const levelFor = (req, p75, p90) => req >= p90 ? 2 : req >= p75 ? 1 : 0;

  // ---------------- Sheet helpers ----------------
  function num(v) {
    const s = String(v == null ? "" : v).replace(/[,\s]/g, "");
    if (s === "") return { value: null, ok: true, blank: true };
    return /^-?\d+(\.\d+)?$/.test(s) ? { value: Number(s), ok: true, blank: false } : { value: null, ok: false, blank: false, raw: String(v) };
  }
  function parseNote(text) {
    const t = String(text || "").trim();
    if (!t) return { text: "", reduce: 0, understood: true };
    const m = t.match(/reduce\s+rostered\s+hours\s+by\s+(\d+(?:\.\d+)?)/i);
    if (m) return { text: t, reduce: Number(m[1]), understood: true };
    return { text: t, reduce: 0, understood: false };
  }

  // ---------------- what-if questions -> hypothetical values (code, not AI) ----------------
  function parseWhatIf(question) {
    const q = String(question || "");
    if (!/\b(what if|what happens if|suppose|imagine|if)\b/i.test(q)) return null;
    const hyp = {};
    const t = q.match(/(-?\d+(?:\.\d+)?)\s*(?:°\s*)?(c|celsius|f|fahrenheit)\b/i) || q.match(/(-?\d+(?:\.\d+)?)\s*degrees?\b/i);
    if (t) {
      const v = Number(t[1]), unit = (t[2] || "c").toLowerCase();
      hyp.temp_max_c = unit.startsWith("f") ? Math.round(((v - 32) * 5 / 9) * 10) / 10 : v;
      if (unit.startsWith("f")) hyp.temp_note = `${v} F converted to ${hyp.temp_max_c} C`;
    }
    const snow = q.match(/(\d+(?:\.\d+)?)\s*cm\b[^.?!]*snow|snow[^.?!]*?(\d+(?:\.\d+)?)\s*cm\b/i);
    if (snow) hyp.snowfall_cm = Number(snow[1] || snow[2]);
    const rain = q.match(/(\d+(?:\.\d+)?)\s*mm\b/i);
    if (rain) { if (/yesterday/i.test(q)) hyp.precip_yesterday_mm = Number(rain[1]); else hyp.precipitation_mm = Number(rain[1]); }
    if (/\b(no|not a|not in a|without a?)\s+(first\s+)?cold snap/i.test(q)) hyp.cold_snap = false;
    else if (/cold snap/i.test(q)) hyp.cold_snap = true;
    if (/\b(not a|no)\s+(federal\s+)?holiday/i.test(q)) hyp.holiday = false;
    else if (/holiday/i.test(q)) hyp.holiday = true;
    return Object.keys(hyp).length ? hyp : null;
  }

  // ---------------- the plan ----------------
  function computePlan(input) {
    const { summary, sheetRows, sheetFetchedAt, weather } = input;
    const now = input.now || new Date();
    const hyp = input.hyp || null;
    const flags = [];
    const wfm = summary.wfm_settings;
    const hoursPerRequest = wfm.calls_per_request * wfm.handle_time_min / 60 / wfm.occupancy / (1 - wfm.shrinkage);
    const hoursPerCallback = wfm.handle_time_min / 60 / wfm.occupancy / (1 - wfm.shrinkage);
    const levelYear = summary.model.level_year;

    const SRC = {
      sheet: { source: "Sheet", time: sheetFetchedAt },
      wx: { source: "Open-Meteo forecast", time: weather.fetched_at },
      summary: { source: "big-data summary (tool_summary.json)", time: summary.generated_at_utc },
      policy: { source: "Decision Policy setting", time: null },
      calc: { source: "calculated by code", time: null },
      cal: { source: "US federal holiday calendar (code)", time: null },
      rehearsal: { source: "Sheet REHEARSAL override", time: sheetFetchedAt },
      hyp: { source: "HYPOTHETICAL (what-if question)", time: null },
    };

    // Today's weather (live), then what-if values
    const today = weather.today;
    const yesterday = addDays(today, -1);
    const dayT = weather.days.find(d => d.date === today) || {};
    const dayY = weather.days.find(d => d.date === yesterday) || {};
    const live = { temp_max_c: dayT.temp_max_c ?? null, precipitation_mm: dayT.precipitation_mm ?? null,
                   snowfall_cm: dayT.snowfall_cm ?? null, precip_yesterday_mm: dayY.precipitation_mm ?? null };
    for (const [k, v] of Object.entries(live)) if (v == null) flags.push(`Open-Meteo did not return ${k} for ${k === "precip_yesterday_mm" ? yesterday : today}.`);
    const wx = {}, wxSrc = {};
    for (const k of Object.keys(live)) {
      if (hyp && hyp[k] != null) { wx[k] = hyp[k]; wxSrc[k] = SRC.hyp; }
      else { wx[k] = live[k]; wxSrc[k] = SRC.wx; }
    }
    let holidayName = federalHoliday(today);
    let holiday = !!holidayName, holidaySrc = SRC.cal;
    if (hyp && hyp.holiday != null) { holiday = hyp.holiday; holidaySrc = SRC.hyp; }

    // Sheet rows by exact queue name
    const sheet = {};
    for (const r of sheetRows || []) { const k = String(r.queue || "").trim(); if (k) sheet[k] = r; }
    const known = new Set(summary.queues.map(q => q.queue));
    const unknown = Object.keys(sheet).filter(k => !known.has(k));
    if (unknown.length) flags.push(`Sheet has queue names the model does not know (ignored): ${unknown.join("; ")}`);

    const rows = summary.queues.map(q => {
      const r = sheet[q.queue];
      const row = { queue: q.queue, working: [], flags: [], needs_human: false, rehearsal: [], hypothetical: [] };
      const W = (item, value, src, note) => row.working.push({ item, value, source: src.source, time: src.time, note: note || "" });
      const flag = (msg, human = true) => { row.flags.push(msg); if (human) row.needs_human = true; };
      if (!r) flag("Queue missing from the Sheet: rostered hours unknown.");

      // ---- step 1: forecast ----
      let temp = wx.temp_max_c, tempSrc = wxSrc.temp_max_c;
      const ovT = num(r && r.override_temp_c);
      if (!ovT.ok) flag(`override_temp_c "${ovT.raw}" is not a number; ignored.`);
      if (ovT.value != null && !(hyp && hyp.temp_max_c != null)) { temp = ovT.value; tempSrc = SRC.rehearsal; row.rehearsal.push(`override_temp_c = ${ovT.value}`); }
      if (hyp) for (const k of ["temp_max_c", "precipitation_mm", "precip_yesterday_mm", "snowfall_cm", "cold_snap", "holiday"])
        if (hyp[k] != null) row.hypothetical.push(`${k} = ${hyp[k]}`);

      const snap = coldSnapStatus(weather.days, today, temp);
      let inSnap = snap.in_snap, snapSrc = tempSrc === SRC.wx ? SRC.wx : tempSrc;
      if (hyp && hyp.cold_snap != null) { inSnap = hyp.cold_snap; snapSrc = SRC.hyp; }
      if (!snap.coverage_ok) flag("Cold-snap check: weather history does not reach back to 1 Oct.", false);

      W("Date (New York)", `${today} (${dowName(today)}, ${monthName(today)})`, SRC.wx);
      W("Federal holiday", holiday ? `yes${holidayName ? " - " + holidayName : ""}` : "no", holidaySrc);
      W("temp_max today (C)", temp, tempSrc);
      W("Rain today (mm)", wx.precipitation_mm, wxSrc.precipitation_mm);
      W("Rain yesterday (mm)", wx.precip_yesterday_mm, wxSrc.precip_yesterday_mm);
      W("Snowfall today (cm)", wx.snowfall_cm, wxSrc.snowfall_cm);
      W("First cold snap today", inSnap ? "yes" : "no", snapSrc, snapSrc === SRC.hyp ? "set by the what-if question" : snap.reason);

      const fc = forecastQueue(q, levelYear, { date: today, holiday, temp_max_c: temp, precipitation_mm: wx.precipitation_mm,
        precip_yesterday_mm: wx.precip_yesterday_mm, snowfall_cm: wx.snowfall_cm, in_snap: inSnap });
      row.forecast_terms = fc.terms.map(t => ({ term: t.name, value: t.value, coef: t.coef,
        multiplier: t.multiplier == null ? null : Math.round(t.multiplier * 1000) / 1000 }));
      if (!fc.ok) { flag("Forecast cannot be calculated: a weather value is missing."); row.level = null; row.levelName = "Unknown"; row.computable = false; return row; }
      row.model_requests = fc.model_requests; row.correction = fc.correction; row.requests = fc.requests;
      W("Model forecast (requests)", round1(fc.model_requests), SRC.calc, `exp(sum of ${fc.terms.length} terms at the ${levelYear} level); multipliers in forecast_terms`);
      W("recent_level_correction", fc.correction, SRC.summary);
      W("Forecast phone requests", round1(fc.requests), SRC.calc, "model forecast x recent_level_correction");

      // ---- step 2: paid hours ----
      row.required_hours = fc.requests * hoursPerRequest;
      W("Paid hours required", round1(row.required_hours), SRC.calc,
        `requests x ${wfm.calls_per_request} x ${wfm.handle_time_min}/60 / ${wfm.occupancy} / ${round2(1 - wfm.shrinkage)}`);

      // ---- step 3: level ----
      const th = q.thresholds_daily_requests;
      row.p75 = th.p75; row.p90 = th.p90;
      W("p75 / p90 daily requests", `${th.p75} / ${th.p90}`, SRC.summary);
      const base = levelFor(fc.requests, th.p75, th.p90);
      let level = base; const overrides = [];
      const raise = why => { if (level < 1) { level = 1; overrides.push(why); } else overrides.push(why + " (already at or above Elevated)"); };
      if (q.queue === Q.HEAT && inSnap) raise("first cold snap");
      if (q.queue === Q.WATER && wx.precipitation_mm != null && wx.precipitation_mm >= POLICY.RAIN_TRIGGER_MM) raise(`rain today ${wx.precipitation_mm} mm >= ${POLICY.RAIN_TRIGGER_MM} mm`);
      if (q.queue === Q.STREETS && wx.precip_yesterday_mm != null && wx.precip_yesterday_mm >= POLICY.RAIN_TRIGGER_MM) raise(`rain yesterday ${wx.precip_yesterday_mm} mm >= ${POLICY.RAIN_TRIGGER_MM} mm`);
      row.base_level = LEVELS[base]; row.level = level; row.levelName = LEVELS[level]; row.level_overrides = overrides;
      W("Level from thresholds", LEVELS[base], SRC.calc, `forecast ${round1(fc.requests)} vs p75 ${th.p75} / p90 ${th.p90}`);
      if (overrides.length) W("Weather override", overrides.join("; "), SRC.policy);
      W("Level", LEVELS[level], SRC.calc);

      // ---- step 4: rostered hours ----
      row.computable = !!r;
      const note = parseNote(r && r.notes);
      row.notes = note.text;
      if (note.text && !note.understood) flag(`Note needs human review: "${note.text}"`);
      if (r) {
        const ros = num(r.rostered_hours);
        if (!ros.ok || ros.value == null) { flag(`rostered_hours "${r.rostered_hours}" is not a number: shortfall cannot be calculated.`); row.computable = false; }
        const ovR = num(r.override_rostered_hours);
        if (!ovR.ok) flag(`override_rostered_hours "${ovR.raw}" is not a number; ignored.`);
        if (ros.value != null) W("Rostered hours (Sheet)", ros.value, SRC.sheet);
        if (ovR.value != null) {
          row.rostered_hours = ovR.value; row.rehearsal.push(`override_rostered_hours = ${ovR.value}`); row.computable = true;
          W("Rostered hours used", ovR.value, SRC.rehearsal, note.reduce ? `note deduction (${note.reduce} h) not applied: the override sets the rostered hours` : "");
        } else if (ros.value != null) {
          row.rostered_hours = ros.value - note.reduce;
          if (note.reduce) W("Note deduction", -note.reduce, SRC.sheet, `"${note.text}"`);
          W("Rostered hours used", row.rostered_hours, SRC.calc);
        }
        const tier = num(r.priority_tier), maxOt = num(r.max_ot_hours), backlog = num(r.callback_backlog);
        row.priority_tier = tier.ok && [1, 2, 3].includes(tier.value) ? tier.value : null;
        if (row.priority_tier === null) flag(`priority_tier "${r.priority_tier}" is not 1, 2 or 3: treated as last in the overtime order and never deferred.`);
        row.max_ot_hours = maxOt.ok && maxOt.value != null && maxOt.value >= 0 ? maxOt.value : 0;
        if (!(maxOt.ok && maxOt.value != null)) flag(`max_ot_hours "${r.max_ot_hours}" is not a number: no overtime given.`);
        row.callback_backlog = backlog.ok && backlog.value != null && backlog.value >= 0 ? backlog.value : 0;
        if (!(backlog.ok && backlog.value != null)) flag(`callback_backlog "${r.callback_backlog}" is not a number: treated as 0.`);
        const def = String(r.deferrable || "").trim().toLowerCase();
        row.deferrable = def === "yes";
        if (def !== "yes" && def !== "no") flag(`deferrable "${r.deferrable}" is not yes or no: treated as no.`);
        W("priority_tier / max_ot_hours / callback_backlog / deferrable",
          `${r.priority_tier} / ${r.max_ot_hours} / ${r.callback_backlog} / ${r.deferrable}`, SRC.sheet);
      }

      // ---- step 5 (part): shortfall ----
      if (row.computable) {
        row.shortfall_raw = row.required_hours - row.rostered_hours;
        row.shortfall = Math.max(0, row.shortfall_raw);
        row.shortfall_pct = row.rostered_hours > 0 ? 100 * row.shortfall / row.rostered_hours : (row.shortfall > 0 ? Infinity : 0);
        W("Shortfall (required - rostered)", round1(row.shortfall_raw), SRC.calc,
          row.shortfall_raw <= 0 ? `covered: ${round1(-row.shortfall_raw)} h spare` : `${round1(row.shortfall_pct)}% of rostered hours`);
      }
      return row;
    });

    // ---- step 5: priority order of short queues (used for reallocation and overtime) ----
    const tierKey = r => r.priority_tier == null ? 99 : r.priority_tier;
    const short = rows.filter(r => r.computable && r.shortfall > 0);
    short.sort((a, b) => (b.level - a.level) || (tierKey(a) - tierKey(b)) ||
      (b.shortfall_pct - a.shortfall_pct) || (b.callback_backlog - a.callback_backlog) || (a.queue < b.queue ? -1 : 1));
    short.forEach((r, i) => { r.priority_rank = i + 1; });

    // ---- step 6: reallocate cross-skilled hours ----
    const rstep = POLICY.REALLOC_STEP_HOURS;
    rows.forEach(r => { r.given_hours = 0; r.received_hours = 0; r.transfers_in = []; r.transfers_out = []; });
    const donors = rows.filter(r => r.computable && r.shortfall_raw < 0 && r.level === 0);
    donors.forEach(d => {
      d.spare_hours = -d.shortfall_raw;
      d.donor_capacity = Math.floor(d.spare_hours * POLICY.DONOR_SHARE / rstep) * rstep;
      d.donor_left = d.donor_capacity;
    });
    donors.sort((a, b) => (b.spare_hours - a.spare_hours) || (a.queue < b.queue ? -1 : 1));
    const transfers = [];
    for (const r of short) {
      for (const d of donors) {
        const need = Math.floor((r.shortfall - r.received_hours) / rstep) * rstep;
        if (need <= 0) break;
        const move = Math.min(need, d.donor_left);
        if (move <= 0) continue;
        d.donor_left -= move; d.given_hours += move; r.received_hours += move;
        d.transfers_out.push({ to: r.queue, hours: move }); r.transfers_in.push({ from: d.queue, hours: move });
        transfers.push({ from: d.queue, to: r.queue, hours: move });
      }
    }
    const pctTxt = `${Math.round(POLICY.DONOR_SHARE * 100)}%`;
    rows.filter(r => r.computable).forEach(r => {
      r.shortfall_after_realloc = Math.max(0, r.shortfall - r.received_hours);
      if (r.shortfall > 0) {
        const from = r.transfers_in.map(t => `${t.hours} h from ${t.from}`).join(", ");
        r.working.push({ item: "Cross-skilled hours received", value: r.received_hours ? `+${r.received_hours}` : 0, source: "calculated by code", time: null,
          note: `priority ${r.priority_rank} of ${short.length}; ` + (from || (r.shortfall < rstep ? `shortfall under ${rstep} h: nothing moved` : "no donor hours left")) });
        r.working.push({ item: "Shortfall after reallocation", value: round1(r.shortfall_after_realloc), source: "calculated by code", time: null, note: "" });
      } else if (r.donor_capacity != null) {
        const to = r.transfers_out.map(t => `${t.hours} h to ${t.to}`).join(", ");
        r.working.push({ item: "Cross-skilled hours given", value: r.given_hours ? `-${r.given_hours}` : 0, source: "calculated by code", time: null,
          note: `donor (Normal, ${round1(r.spare_hours)} h spare; may give up to ${pctTxt} = ${r.donor_capacity} h in ${rstep}-hour blocks)` + (to ? `: ${to}` : ": not needed") });
      } else {
        r.working.push({ item: "Cross-skilled hours given", value: 0, source: "calculated by code", time: null,
          note: `not a donor: level ${r.levelName} (only Normal queues with spare hours give)` });
      }
    });

    // ---- step 7: overtime pool, for what is still short ----
    const step = POLICY.OT_STEP_HOURS;
    let pool = POLICY.OT_POOL_HOURS;
    const otRows = short.filter(r => r.shortfall_after_realloc > 0);
    otRows.forEach((r, i) => {
      r.ot_rank = i + 1;
      const need = Math.ceil(r.shortfall_after_realloc / step) * step;
      const cap = Math.floor(r.max_ot_hours / step) * step;
      const avail = Math.floor(pool / step) * step;
      r.ot_hours = Math.min(need, cap, avail);
      pool -= r.ot_hours;
      r.ot_limited_by = r.ot_hours === need ? "need" : cap <= avail ? "cap" : "pool";
      const limitedBy = r.ot_limited_by === "need" ? "covers the shortfall (rounded up to whole 4-hour steps)"
        : r.ot_limited_by === "cap" ? `row's max_ot_hours cap (${r.max_ot_hours})` : "overtime pool ran out";
      r.working.push({ item: "Overtime given", value: r.ot_hours, source: "calculated by code", time: null,
        note: `order ${r.ot_rank} of ${otRows.length} (${r.levelName}, tier ${r.priority_tier}, ${round1(r.shortfall_pct)}% short before reallocation, backlog ${r.callback_backlog}); need ${need} h, limited by: ${limitedBy}; pool left ${pool} h` });
    });
    rows.filter(r => r.computable && !(r.shortfall_after_realloc > 0)).forEach(r => { r.ot_hours = 0; });

    // ---- step 8: defer callbacks ----
    const deferLimit = new Date(now.getTime() + POLICY.MAX_DEFER_HOURS * 3600000).toISOString();
    rows.forEach(r => {
      if (!r.computable) { r.action = "Cannot calculate: see flags"; r.needs_human = true; return; }
      r.remaining_after_ot = Math.max(0, r.shortfall_after_realloc - r.ot_hours);
      r.deferred_callbacks = 0; r.deferred_hours = 0;
      if (r.remaining_after_ot > 0) {
        if (r.priority_tier === 1 || r.priority_tier === null) r.defer_reason = r.priority_tier === 1 ? "tier 1: never deferred" : "priority tier unknown: not deferred";
        else if (!r.deferrable) r.defer_reason = "deferrable = no";
        else {
          r.deferred_hours = Math.min(r.remaining_after_ot, r.callback_backlog * hoursPerCallback);
          r.deferred_callbacks = Math.min(r.callback_backlog, Math.ceil(r.deferred_hours / hoursPerCallback - 1e-9));
          r.defer_reason = `defer ${r.deferred_callbacks} of ${r.callback_backlog} callbacks, by no more than ${POLICY.MAX_DEFER_HOURS} hours (until ${deferLimit} at the latest)`;
        }
        r.working.push({ item: "Callback deferral", value: r.deferred_callbacks ? `${r.deferred_callbacks} callbacks (${round1(r.deferred_hours)} h freed)` : "none",
          source: "calculated by code", time: null, note: `${r.defer_reason}; each callback frees ${round2(hoursPerCallback)} paid hours` });
      }
      r.uncovered_hours = Math.max(0, r.remaining_after_ot - r.deferred_hours);
      r.working.push({ item: "Still uncovered", value: round1(r.uncovered_hours), source: "calculated by code", time: null, note: "" });
      if (r.uncovered_hours > 0) { r.flags.push(`${round1(r.uncovered_hours)} h still uncovered after reallocation, overtime and deferral: needs a human decision.`); r.needs_human = true; }
      const parts = [];
      if (r.shortfall <= 0) {
        parts.push(`Covered (${round1(-r.shortfall_raw)} h spare)`);
        if (r.given_hours) parts.push(`gives ${r.transfers_out.map(t => `${t.hours} h to ${t.to}`).join(", ")}`);
      } else {
        parts.push(`Short ${round1(r.shortfall)} h`);
        if (r.received_hours) parts.push(`receives ${r.transfers_in.map(t => `${t.hours} h from ${t.from}`).join(", ")}`);
        if (r.shortfall_after_realloc > 0) parts.push(r.ot_hours ? `overtime ${r.ot_hours} h` : "no overtime");
        if (r.deferred_callbacks) parts.push(`defer ${r.deferred_callbacks} callbacks (max ${POLICY.MAX_DEFER_HOURS} h)`);
        else if (r.remaining_after_ot > 0) parts.push(`no deferral (${r.defer_reason})`);
        if (r.uncovered_hours > 0) parts.push(`${round1(r.uncovered_hours)} h uncovered`);
      }
      r.action = parts.join("; ");
    });

    // ---- plan summary: every count is made here by code, so the AI never has to count ----
    const names = list => list.map(r => r.queue);
    const covered = rows.filter(r => r.computable && r.shortfall <= 0);
    const resolved = rows.filter(r => r.computable && r.shortfall > 0 && r.uncovered_hours <= 0);
    const uncovered = rows.filter(r => r.computable && r.uncovered_hours > 0);
    const notCalc = rows.filter(r => !r.computable);
    const totalUncovered = round1(uncovered.reduce((s, r) => s + r.uncovered_hours, 0));
    const byLevel = Object.fromEntries(LEVELS.map(l => [l, names(rows.filter(r => r.levelName === l))]));
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const planSummary = {
      total_queues: rows.length,
      covered_by_rostered_hours: { count: covered.length, queues: names(covered) },
      short_but_resolved_by_reallocation_overtime_or_deferral: { count: resolved.length, queues: names(resolved) },
      with_uncovered_hours_needing_human_decision: { count: uncovered.length, queues: names(uncovered) },
      cannot_be_calculated: { count: notCalc.length, queues: names(notCalc) },
      total_uncovered_hours: totalUncovered,
      level_counts: Object.fromEntries(Object.entries(byLevel).map(([l, q]) => [l, q.length])),
      queues_by_level: byLevel,
      cross_skilled_hours_moved: transfers.reduce((t, x) => t + x.hours, 0),
      cross_skilled_transfers: transfers,
      overtime_hours_used: POLICY.OT_POOL_HOURS - pool,
      queues_needing_human_review: names(rows.filter(r => r.needs_human)),
    };
    // Decision for a person: pool hours left over while capped queues still have uncovered hours
    const andList = a => a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`;
    const capped = rows.filter(r => r.computable && r.uncovered_hours > 0 && r.ot_limited_by === "cap");
    const poolUsable = Math.floor(pool / step) * step;
    planSummary.overtime_pool_unused_hours = pool;
    planSummary.overtime_capped_queues_with_uncovered_hours = capped.map(r => ({ queue: r.queue, max_ot_hours: r.max_ot_hours,
      ot_hours: r.ot_hours, uncovered_hours: round1(r.uncovered_hours) }));
    planSummary.decisions_for_you = [];
    if (capped.length && poolUsable >= step) {
      const one = capped.length === 1;
      planSummary.decisions_for_you.push(`${pool} h of overtime pool unused because ${andList(names(capped))} ${one ? "is" : "are"} at ${one ? "its" : "their"} max_ot_hours cap: raise the cap or accept the gap?`);
    }
    planSummary.summary_line =
      `Of ${plural(rows.length, "queue", "queues")}: ${covered.length} covered by rostered hours; ` +
      `${resolved.length} short but resolved by reallocation, overtime or callback deferral; ` +
      `${uncovered.length} with uncovered hours needing a human decision (${totalUncovered} h uncovered in total)` +
      (notCalc.length ? `; ${notCalc.length} cannot be calculated` : "") +
      `. Levels: ${planSummary.level_counts.Surge} Surge, ${planSummary.level_counts.Elevated} Elevated, ${planSummary.level_counts.Normal} Normal` +
      `. Cross-skilled hours moved: ${planSummary.cross_skilled_hours_moved} h` +
      (transfers.length ? ` (${transfers.map(t => `${t.hours} h ${t.from} -> ${t.to}`).join("; ")})` : "") +
      `. Overtime used: ${planSummary.overtime_hours_used} of ${POLICY.OT_POOL_HOURS} h.` +
      planSummary.decisions_for_you.map(d => ` Decision for you: ${d}`).join("");

    return {
      computed_at: now.toISOString(), today, yesterday, level_year: levelYear,
      summary: planSummary,
      holiday: { is_holiday: holiday, name: holidayName, source: holidaySrc.source },
      weather_used: { ...wx, sources: Object.fromEntries(Object.entries(wxSrc).map(([k, s]) => [k, s.source])), fetched_at: weather.fetched_at },
      ot_pool: { total: POLICY.OT_POOL_HOURS, step_hours: step, used: POLICY.OT_POOL_HOURS - pool, left: pool,
                 usable_left: Math.floor(pool / step) * step },
      reallocation: { donor_share: POLICY.DONOR_SHARE, step_hours: rstep, transfers,
                      donors: donors.map(d => ({ queue: d.queue, spare_hours: d.spare_hours, capacity: d.donor_capacity, given: d.given_hours })) },
      hours_per_request: hoursPerRequest, hours_per_callback: hoursPerCallback, defer_limit: deferLimit,
      rows, flags,
      uses_rehearsal: rows.some(r => r.rehearsal.length), uses_hypothetical: !!hyp, hypothetical: hyp,
    };
  }

  function round1(x) { return x == null ? null : Math.round(x * 10) / 10; }
  function round2(x) { return x == null ? null : Math.round(x * 100) / 100; }

  const api = { POLICY, POLICY_TEXT, LEVELS, QUEUES: Q, computePlan, parseWhatIf, federalHoliday, holidaysForYear,
                coldSnapStatus, forecastQueue, parseNote, dowName, monthName, addDays };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.Policy = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
