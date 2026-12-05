// ---- Sound FOH auto tuning: turns a measurement into an Equalizer APO correction, then refines it ----
// Pure functions on top of DSP (dsp.js) and the result of ANALYSIS.run (analysis.js).
// Each speaker (L, R) gets its own filters. Bulges are cut; only wide, shallow gaps are lifted,
// and never the room's cancellation dips. Level and arrival time between L and R are matched too.
const TUNER = (() => {
  const LIM = {
    cutMax: 12,         // deepest cut, dB
    hiFrom: 2000,       // above this the response changes a lot with the mic position, and EQ can't fix
                        // how the speaker spreads its sound (Toole 2003); measured gain here was nil
    cutMaxHigh: 3,      // deepest cut above hiFrom
    startDbHigh: 3,     // a bulge above hiFrom smaller than this is left alone
    dipDb: 3,           // a cut may not dig more than this below the level next to it
    boostMax: 3,        // highest lift, dB
    maxFilters: 6,      // per speaker
    startDb: 1.5,       // a bulge smaller than this is left alone
    doneDb: 2,          // finished when no bulge is bigger than this,
    balanceDb: 0.5,     // the speakers are this close in level,
    arrivalMs: 0.1,     // and this close in time
    delayMaxMs: 5,      // never hold a speaker back more than this (about 1.7 m)
    fHi: 12000, boostLo: 250, boostHi: 8000,   // below 250 Hz a gap is almost always the room, so it is never lifted
    // Below xoHz the two speakers' sound adds up at the seat as one, so the bass is tuned on the take with both
    // playing (L+R), with the same filters on both speakers (sharedMax of the maxFilters). Two speakers that are
    // each flat make +6 dB together there, so that is the goal for L+R: the balance of bass to mids stays as it
    // was, and only what the pair adds on top (or the room with both playing) is cut.
    xoHz: 250, sharedMax: 4, pairDb: 6.02,
  };
  // highest frequency the tuner may correct; a mic whose graph ends earlier lowers it (set per measurement)
  let fHiNow = LIM.fHi;
  const FS = 48000;
  const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const oct = (a, b) => Math.abs(Math.log2(a / b));

  const filterDb = (fl, f) => DSP.biquadDb(DSP.peaking(FS, fl.f, fl.g, fl.q), f, FS);
  const sumDb = (filters, freqs) => freqs.map(f => filters.reduce((s, fl) => s + filterDb(fl, f), 0));
  const level = (freqs, db) => mean(db.filter((_, i) => freqs[i] >= 200 && freqs[i] <= 2000));
  // moving average over about +-width octaves on the log grid
  function smooth(freqs, db, width) {
    const per = (freqs.length - 1) / Math.log2(freqs[freqs.length - 1] / freqs[0]), h = Math.max(1, Math.round(width * per));
    return db.map((_, i) => mean(db.slice(Math.max(0, i - h), i + h + 1)));
  }
  // lowest frequency the speaker still plays: below it the response falls away, and lifting it would only strain the speaker
  function lowEnd(freqs, db) {
    const s = smooth(freqs, db, 1 / 6), ref = level(freqs, db);
    // the fall-off runs up from the bottom without a break; a deep room dip higher up is not the speaker's limit
    let i = 0;
    while (i < freqs.length && freqs[i] <= 200 && s[i] < ref - 8) i++;
    return Math.max(30, i ? freqs[i] : 30);
  }

  // the problem dips (room cancellations) from the analysis: never lift these
  const dipsOf = (ana) => (ana.issues || []).filter(it => it.kind === 'phys' && it.f).map(it => it.f);

  const cutLimit = (f) => f > LIM.hiFrom ? LIM.cutMaxHigh : LIM.cutMax;
  const qMax = (f) => f > LIM.hiFrom ? 3 : 6;

  // A cut that is wider than its bulge digs a new dip next to it. Finds such a cut: where the corrected
  // response (res, with the filters on) is more than dipDb below the level, and one cut's skirt is a big
  // part of why. Returns [filter, how much too deep] for the worst one, or null.
  function digger(freqs, res, filters, lo, hi = fHiNow) {
    const rs = smooth(freqs, res, 1 / 12);
    let worst = null;
    filters.forEach(fl => {
      if (fl.kind === 'lift') return;
      freqs.forEach((f, i) => {
        if (f < lo || f > hi) return;
        const o = oct(f, fl.f);
        if (o < 1 / 12 || o > 1) return;                       // the skirt, not the middle of the cut
        const skirt = filterDb(fl, f), over = -LIM.dipDb - rs[i];
        if (over <= 0 || skirt > -1.5) return;
        const blame = Math.min(over, -skirt);
        if (!worst || blame > worst[1]) worst = [fl, blame];
      });
    });
    return worst;
  }
  // Final shaping of the cuts against res (the response with the filters on): small steps in frequency,
  // depth and width while they make the curve flatter. A dip deeper than dipDb counts four times as much,
  // so a cut that is too wide for its bulge gets narrower, moves off the dip, or gets shallower.
  // hi: top of the range judged (default: all the tuner works on); pick: which cuts may move (default: all)
  function polish(freqs, res, filters, lo, hi = fHiNow, pick = () => true) {
    // judged over the whole range the tuner works on; only the cuts at or below hiFrom are moved
    const ix = freqs.map((f, i) => f >= lo && f <= hi ? i : -1).filter(i => i >= 0), fx = ix.map(i => freqs[i]);
    const cuts = filters.filter(fl => fl.kind !== 'lift' && fl.f <= LIM.hiFrom && pick(fl));
    if (!cuts.length) return filters;
    const start = cuts.map(fl => ({ ...fl })), base = sumDb(cuts, fx), r0 = ix.map((i, k) => res[i] - base[k]);
    const per = (fx.length - 1) / Math.log2(fx[fx.length - 1] / fx[0]), h = Math.max(1, Math.round(per / 12));
    const cost = () => {
      const s = sumDb(cuts, fx), r = r0.map((v, k) => v + s[k]);
      let j = 0;
      for (let k = 0; k < r.length; k++) {
        const v = mean(r.slice(Math.max(0, k - h), k + h + 1));          // about 1/6 octave wide
        j += v * v + (v < -LIM.dipDb ? 4 * (v + LIM.dipDb) ** 2 : 0);
      }
      return j;
    };
    let best = cost();
    for (let pass = 0; pass < 40; pass++) {
      let moved = false;
      cuts.forEach((fl, n) => {
        const o = start[n], tries = [
          ['f', fl.f * Math.pow(2, 1 / 24)], ['f', fl.f / Math.pow(2, 1 / 24)],
          ['g', fl.g - 0.5], ['g', fl.g + 0.5], ['q', fl.q * 1.15], ['q', fl.q / 1.15]];
        tries.forEach(([k, v]) => {
          if (k === 'f' && (oct(v, o.f) > 0.5 || v < lo || v > hi || cuts.some(c => c !== fl && oct(v, c.f) < 1 / 6))) return;   // not onto another cut
          if (k === 'g' && (v > 0 || v < -cutLimit(fl.f))) return;
          if (k === 'q' && (v < 0.7 || v > qMax(fl.f))) return;
          const keep = fl[k]; fl[k] = v;
          const c = cost();
          if (c < best - 1e-6) { best = c; moved = true; } else fl[k] = keep;
        });
      });
      if (!moved) break;
    }
    // keep res in step with the new filters, for the caller
    const now = sumDb(cuts, freqs), was = sumDb(start, freqs);
    for (let i = 0; i < res.length; i++) res[i] += now[i] - was[i];
    return filters.filter(fl => Math.abs(fl.g) >= 0.3);
  }

  // ---- the bass of the pair (L+R) ----
  const pairOn = (ana) => !!(ana.fr.LR && ana.fr.L && ana.fr.R);
  // what is off in the L+R take: against the single speakers' level + pairDb (see LIM.xoHz)
  function pairErr(freqs, ana) {
    const ref = (level(freqs, ana.fr.L) + level(freqs, ana.fr.R)) / 2 + LIM.pairDb;
    return ana.fr.LR.map(v => v - ref);
  }
  const pairLo = (plan) => Math.max(plan.ch.L.lo, plan.ch.R.lo);
  const sharedOf = (plan) => plan.ch.L.filters.filter(fl => fl.sh);
  const ownOf = (ch) => ch.filters.filter(fl => !fl.sh);
  // the shared filters go on both speakers, as copies
  function putShared(plan, shared) {
    ['L', 'R'].forEach(c => { plan.ch[c].filters = [...shared.map(fl => ({ ...fl, sh: true })), ...ownOf(plan.ch[c])]; });
  }

  // adds cuts on the biggest bulges of err (+ the filters already there) until nothing big is left
  function addCuts(freqs, err, filters, lo, hi, slots) {
    const added = [];
    for (let guard = 0; guard < 20 && added.length < slots; guard++) {
      const tot = sumDb([...filters, ...added], freqs).map((v, i) => err[i] + v);
      let bi = -1;
      for (let i = 0; i < freqs.length; i++) if (freqs[i] >= lo && freqs[i] <= hi && (bi < 0 || tot[i] > tot[bi])) bi = i;
      if (bi < 0 || tot[bi] < LIM.startDb) break;
      const f0 = freqs[bi], v = tot[bi];
      if (f0 > LIM.hiFrom && v < LIM.startDbHigh) {        // small treble bulge: leave it, look below it
        const below = addCuts(freqs, err, [...filters, ...added], lo, Math.min(hi, LIM.hiFrom), slots - added.length);
        added.push(...below); break;
      }
      let a = bi, b = bi;
      while (a > 0 && tot[a - 1] > v / 2) a--;
      while (b < freqs.length - 1 && tot[b + 1] > v / 2) b++;
      const bw = clamp(Math.log2(freqs[b] / freqs[a]), 1 / 8, 2), r = Math.pow(2, bw);
      const q = clamp(Math.sqrt(r) / (r - 1), 0.7, f0 > 2000 ? 3 : 6);
      const deep = cutLimit(f0);
      const near = [...filters, ...added].find(fl => !fl.sh && fl.g <= 0 && oct(fl.f, f0) < 1 / 6);
      if (near) {
        if (near.g <= -deep + 0.05) break;                 // already as deep as allowed
        near.g = clamp(near.g - v, -deep, 0);
      } else added.push({ f: f0, g: -Math.min(v, deep), q, kind: 'cut' });
    }
    return added;
  }
  // a few passes that settle each filter's depth against what is left at its own frequency
  function settle(freqs, err, filters, passes = 3) {
    for (let p = 0; p < passes; p++) filters.forEach(fl => {
      const tot = sumDb(filters, [fl.f])[0] + interp(freqs, err, fl.f);
      fl.g = fl.kind === 'lift' ? clamp(fl.g - 0.7 * tot, 0, LIM.boostMax) : clamp(fl.g - 0.7 * tot, -cutLimit(fl.f), 0);
    });
    return filters.filter(fl => Math.abs(fl.g) >= 0.3);
  }
  function interp(freqs, arr, f) {
    const n = freqs.length, x = Math.log(f / freqs[0]) / Math.log(freqs[n - 1] / freqs[0]) * (n - 1);
    const i = clamp(Math.floor(x), 0, n - 2), t = clamp(x - i, 0, 1);
    return arr[i] * (1 - t) + arr[i + 1] * t;
  }
  // one wide, shallow lift where the speaker is broadly quiet (not a narrow room dip)
  function addLift(freqs, err, filters, lo, dips) {
    if (filters.length >= LIM.maxFilters) return null;
    const tot = smooth(freqs, sumDb(filters, freqs).map((v, i) => err[i] + v), 0.5);
    let bi = -1;
    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i];
      if (f < Math.max(LIM.boostLo, lo * 1.5) || f > LIM.boostHi || dips.some(d => oct(d, f) < 0.5)) continue;
      if (bi < 0 || tot[i] < tot[bi]) bi = i;
    }
    if (bi < 0 || tot[bi] > -2.5) return null;
    // only a broad gap: the raw curve stays low for at least two thirds of an octave around it
    const raw = sumDb(filters, freqs).map((v, i) => err[i] + v);
    const wide = freqs.filter((f, i) => oct(f, freqs[bi]) <= 1 / 3).every((f, i, arr) => raw[freqs.indexOf(f)] < -1.5);
    if (!wide) return null;
    return { f: freqs[bi], g: Math.min(LIM.boostMax, -tot[bi]), q: 0.9, kind: 'lift' };
  }

  function errOf(freqs, db) { const ref = level(freqs, db); return db.map(v => v - ref); }

  /** First correction from the measurement before tuning. */
  function first(ana) {
    fHiNow = Math.min(LIM.fHi, ana.hiHz || 1e9);
    const freqs = ana.freqs, dips = dipsOf(ana), plan = { ch: {}, preamp: 0 };
    // below the mic's own limit (ana.lowHz, e.g. a phone) nothing is corrected
    const loOf = (c) => Math.max(lowEnd(freqs, ana.fr[c]), ana.lowHz || 30);
    // the bass first, on the pair: the same filters for both speakers
    let shared = [];
    const pair = pairOn(ana);
    if (pair) {
      const err = pairErr(freqs, ana), lo = Math.max(loOf('L'), loOf('R'));
      shared = settle(freqs, err, addCuts(freqs, err, [], lo, LIM.xoHz, LIM.sharedMax));
      const res = sumDb(shared, freqs).map((v, i) => err[i] + v);
      shared = polish(freqs, res, shared, lo, LIM.xoHz * 1.25).map(fl => ({ ...fl, sh: true }));
    }
    ['L', 'R'].forEach(c => {
      if (!ana.fr[c]) return;
      const lo = loOf(c), from = pair ? LIM.xoHz : lo;
      // each speaker's own filters are made for what is left with the shared ones on
      const sh = sumDb(shared, freqs), err = errOf(freqs, ana.fr[c]).map((v, i) => v + sh[i]);
      let filters = addCuts(freqs, err, [], from, fHiNow, LIM.maxFilters - shared.length);
      filters = settle(freqs, err, filters);
      const lift = shared.length + filters.length < LIM.maxFilters ? addLift(freqs, err, filters, lo, dips) : null;
      if (lift) { filters.push(lift); filters = settle(freqs, err, filters); }
      const res = sumDb(filters, freqs).map((v, i) => err[i] + v);
      filters = polish(freqs, res, filters, from);
      plan.ch[c] = { filters: [...shared.map(fl => ({ ...fl })), ...filters], gain: 0, delay: 0, lo };
    });
    if (pair && plan.ch.L && plan.ch.R) plan.pair = true;
    match(plan, ana, null);
    return finish(plan, freqs);
  }

  /** Next correction from a check measurement made with the current one switched on. */
  function refine(prev, ana) {
    fHiNow = Math.min(LIM.fHi, ana.hiHz || 1e9);
    const freqs = ana.freqs, dips = dipsOf(ana), plan = JSON.parse(JSON.stringify(prev));
    // a plan made on the pair keeps its bass on the pair (the check takes L+R too)
    const pair = plan.ch.L && plan.ch.R && (sharedOf(plan).length > 0 || plan.pair) && pairOn(ana);
    // each filter moves by most of what is left at its frequency
    const move = (filters, rs) => filters.forEach(fl => {
      const r = interp(freqs, rs, fl.f);
      fl.g = fl.kind === 'lift' ? clamp(fl.g - 0.8 * r, 0, LIM.boostMax) : clamp(fl.g - 0.8 * r, -cutLimit(fl.f), 0);
    });
    if (pair) {
      const res = pairErr(freqs, ana), lo = pairLo(plan), was = sharedOf(prev);
      let shared = sharedOf(plan);
      move(shared, smooth(freqs, res, 1 / 6));
      shared = shared.filter(fl => Math.abs(fl.g) >= 0.3);
      const free = Math.min(LIM.sharedMax - shared.length, ...['L', 'R'].map(c => LIM.maxFilters - ownOf(plan.ch[c]).length - shared.length));
      if (free > 0) {
        const extra = addCuts(freqs, res, [], lo, LIM.xoHz, free).filter(n => shared.every(fl => oct(fl.f, n.f) >= 1 / 6));
        shared.push(...settle(freqs, res, extra).map(fl => ({ ...fl, sh: true })));
      }
      const delta = sumDb(shared, freqs).map((v, i) => v - sumDb(was, [freqs[i]])[0]);
      shared = polish(freqs, res.map((v, i) => v + delta[i]), shared, lo, LIM.xoHz * 1.25);
      putShared(plan, shared);
    }
    ['L', 'R'].forEach(c => {
      const ch = plan.ch[c]; if (!ch || !ana.fr[c]) return;
      const res = errOf(freqs, ana.fr[c]);                  // what is still off, with the correction on
      const from = pair ? LIM.xoHz : ch.lo, own = (fl) => !pair || !fl.sh;
      move(ch.filters.filter(own), smooth(freqs, res, 1 / 6));
      ch.filters = ch.filters.filter(fl => Math.abs(fl.g) >= 0.3);
      // bulges that are still there get a filter of their own, while there is room
      const free = LIM.maxFilters - ch.filters.length;
      if (free > 0) {
        const extra = addCuts(freqs, res, [], from, fHiNow, free).filter(n => ch.filters.every(fl => oct(fl.f, n.f) >= 1 / 6));
        ch.filters.push(...settle(freqs, res, extra));
      }
      // what the next check should show: the measured response moved by every change made just now
      const delta = sumDb(ch.filters, freqs).map((v, i) => v - sumDb(prev.ch[c].filters, [freqs[i]])[0]);
      const next = res.map((v, i) => v + delta[i]);
      ch.filters = polish(freqs, next, ch.filters, from, fHiNow, own);
      void dips;
    });
    match(plan, ana, prev);
    return finish(plan, freqs);
  }

  // level and arrival time between the speakers, from what was just measured.
  // The filters change each speaker's own level too (a cut at 200-500 Hz lowers its 200 Hz-2 kHz level); that
  // change is counted, so the two speakers still match once the new filters are on.
  // prev: the plan that was on during the measurement (null: no correction was on).
  function match(plan, ana, prev) {
    const L = plan.ch.L, R = plan.ch.R;
    if (!L || !R) return;
    const grid = ana.freqs, chLevel = (ch) => level(grid, sumDb(ch.filters, grid));
    const was = (c) => prev && prev.ch[c] ? level(grid, sumDb(prev.ch[c].filters, grid)) : 0;
    const d = level(grid, ana.fr.L) - level(grid, ana.fr.R) + (chLevel(L) - was('L')) - (chLevel(R) - was('R'));
    L.gain -= d / 2; R.gain += d / 2;
    const top = Math.max(L.gain, R.gain); L.gain -= top; R.gain -= top;   // only ever turn down
    const a = ana.arrival || {};
    if (a.L != null && a.R != null && !ana.arrivalBad) {
      const dt = a.R - a.L;                                                 // > 0: R arrives later, so hold L back
      if (Math.abs(dt) >= 0.05) { L.delay += dt; }
      const low = Math.min(L.delay, R.delay); L.delay = Math.max(0, L.delay - low); R.delay = Math.max(0, R.delay - low);
      L.delay = Math.min(L.delay, LIM.delayMaxMs); R.delay = Math.min(R.delay, LIM.delayMaxMs);
    }
  }

  // headroom: lifts must not push the signal into clipping
  function finish(plan, freqs) {
    let top = 0;
    Object.values(plan.ch).forEach(ch => {
      const s = sumDb(ch.filters, freqs);
      top = Math.max(top, Math.max(...s) + ch.gain);
    });
    plan.preamp = -Math.max(0, top);
    return plan;
  }

  /** Is this check measurement good enough to stop? */
  function good(ana, plan) {
    const freqs = ana.freqs;
    // the bass of a plan made on the pair is judged on the pair
    const pair = !!(plan && plan.pair && pairOn(ana));
    const worstOf = (res, lo, hi) => Math.max(...smooth(freqs, res, 1 / 6).filter((_, i) => freqs[i] >= lo && freqs[i] <= hi));
    if (pair) {
      const res = pairErr(freqs, ana), lo = pairLo(plan);
      if (worstOf(res, lo, LIM.xoHz) > LIM.doneDb) return false;
      if (digger(freqs, res, sharedOf(plan), lo, LIM.xoHz * 1.25)) return false;
    }
    for (const c of ['L', 'R']) {
      if (!ana.fr[c]) continue;
      const res = errOf(freqs, ana.fr[c]), lo = pair ? LIM.xoHz : plan && plan.ch[c] ? plan.ch[c].lo : 30;
      // above hiFrom the tuner only trims a little, so the stop rule looks below it. A bulge narrower than a
      // third of an octave is below what EQ can follow with 6 filters (and moves with the seat), so it doesn't count.
      if (worstOf(res, lo, LIM.hiFrom) > LIM.doneDb) return false;
      if (plan && plan.ch[c] && digger(freqs, res, plan.ch[c].filters.filter(fl => !pair || !fl.sh), lo)) return false;
    }
    if (ana.fr.L && ana.fr.R && Math.abs(level(freqs, ana.fr.L) - level(freqs, ana.fr.R)) > LIM.balanceDb) return false;
    const a = ana.arrival || {};
    if (a.L != null && a.R != null && Math.abs(a.R - a.L) > LIM.arrivalMs) return false;
    return true;
  }

  /** Equalizer APO text for a plan. */
  function text(plan, name) {
    const n1 = (v) => v.toFixed(1), n2 = (v) => v.toFixed(2);
    const out = [`# Sound FOH auto tune${name ? ' - ' + String(name).replace(/[^\x20-\x7e]/g, '').trim() : ''}`, '# Written by Sound FOH. Changes here are replaced on the next tuning.'];
    ['L', 'R'].forEach(c => {
      const ch = plan.ch[c]; if (!ch) return;
      out.push(`Channel: ${c}`);
      if (Math.abs(ch.gain) >= 0.05) out.push(`Preamp: ${n1(ch.gain)} dB`);
      if (ch.delay >= 0.01) out.push(`Delay: ${n2(ch.delay)} ms`);
      ch.filters.slice().sort((a, b) => a.f - b.f).forEach(fl => out.push(`Filter: ON PK Fc ${Math.round(fl.f)} Hz Gain ${n1(fl.g)} dB Q ${n2(fl.q)}`));
    });
    out.push('Channel: all');
    if (plan.preamp <= -0.05) out.push(`Preamp: ${n1(plan.preamp)} dB`);
    return out.join('\r\n') + '\r\n';
  }

  /** Predicted response of each speaker with the plan on (for drawing). */
  function predict(ana, plan) {
    const out = {};
    ['L', 'R'].forEach(c => { if (ana.fr[c] && plan.ch[c]) { const s = sumDb(plan.ch[c].filters, ana.freqs); out[c] = ana.fr[c].map((v, i) => v + s[i] + plan.ch[c].gain); } });
    return out;
  }

  /** Which of the tuning problems from before are gone in the check measurement. */
  function fixed(before, after) {
    const freqs = after.freqs, fr = after.fr || {}, ar = after.arrival || {};
    const typeOf = (it) => it.type || (it.ms != null ? 'arrival' : !it.f && it.db != null && it.mark && it.mark.ch ? 'balance' : '');
    const still = (it) => {
      // level and timing: fixed only when the two speakers now match within the tuner's own goal
      // (a gap that flipped to the other side is not fixed)
      const ty = typeOf(it);
      if (ty === 'balance') return !(fr.L && fr.R) || Math.abs(level(freqs, fr.L) - level(freqs, fr.R)) > LIM.balanceDb;
      if (ty === 'arrival') return ar.L == null || ar.R == null || Math.abs(ar.R - ar.L) > LIM.arrivalMs;
      return stillTune(it);
    };
    const stillTune = (it) => (after.issues || []).some(a => a.kind === 'tune' && (
      (it.f && a.f && oct(it.f, a.f) < 1 / 3) || (!it.f && a.t.slice(0, 4) === it.t.slice(0, 4))));
    return before.map((it, i) => [it, i]).filter(([it]) => it.kind === 'tune' && !still(it)).map(([, i]) => i);
  }

  // Did the correction reach the speaker? Compares the measured change with the change the filters should
  // make, where they should make one. true / false, or null when the plan changes too little to tell.
  function applied(before, after, plan) {
    const freqs = before.freqs;
    let num = 0, den = 0, n = 0;
    ['L', 'R'].forEach(c => {
      const ch = plan.ch[c]; if (!ch || !before.fr[c] || !after.fr[c]) return;
      const p = sumDb(ch.filters, freqs), pl = level(freqs, p);
      const m = after.fr[c].map((v, i) => v - before.fr[c][i]), ml = level(freqs, m);
      freqs.forEach((f, i) => {
        const pv = p[i] - pl; if (Math.abs(pv) <= 1.5) return;
        num += (m[i] - ml) * pv; den += pv * pv; n++;
      });
    });
    if (n < 4 || den === 0) return null;
    return num / den > 0.35;
  }

  return { first, refine, good, text, predict, fixed, applied, filterDb, sumDb, LIM };
})();
if (typeof module !== 'undefined') module.exports = TUNER;
