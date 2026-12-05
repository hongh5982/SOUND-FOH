// Checks of the measurement and tuning code on simulated rooms (no screen, no sound card).
// Run: node tests/check.js     (also runs in the Windows build, see .github/workflows/build-windows.yml)
// A simulated room (wall reflections, a speaker's bass roll-off, bumps) is "recorded" the way the app records
// (own clock, own sample rate, noise), then read by the app's own code and compared with what is true.
const V = require('./lib.js');
const { M, FS, roomIR, speakerIR, conv, eqIR, program, record, truthFR, FREQS } = V;
const { MEASURE, ANALYSIS, TUNER, DSP } = M;
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
let bad = 0;
const ok = (c, msg, extra = '') => { console.log((c ? 'ok   ' : 'FAIL ') + msg + (extra ? '  ' + extra : '')); if (!c) bad++; };

function room(sc, seat) {
  const sp = speakerIR(sc.spk || {});
  const mk = (src) => conv(sp, roomIR({ room: sc.room, src, mic: seat, beta: sc.beta, rt60: sc.rt60 }));
  return { L: mk(sc.spL), R: mk(sc.spR) };
}
const MID = { room: [5.2, 4.1, 2.7], spL: [1.4, 0.5, 1.1], spR: [3.6, 0.5, 1.1], seat: [2.32, 2.6, 1.1], beta: 0.8, rt60: 0.5, spk: { hp: 55 } };
const WALL = { room: [4.0, 3.5, 2.5], spL: [0.35, 0.2, 1.0], spR: [2.4, 0.2, 1.0], seat: [1.4, 2.2, 1.1], beta: 0.85, rt60: 0.55, spk: { hp: 45 } };

// ---- 1. one take: response and arrival time against the truth ----
function take(ch, o = {}, phases = ['noise', 'L', 'R']) {
  const prog = program(phases, 0.25);
  const rec = record(prog, ch.L, ch.R, o);
  return MEASURE.take(rec, o.inRate || FS, Object.assign({}, prog.layout, { in_rate: o.inRate || FS }), -75);
}
function err(meas, truth) {
  const off = mean(FREQS.map((f, i) => f >= 200 && f <= 2000 ? meas[i] - truth[i] : null).filter(v => v != null));
  const e = FREQS.map((f, i) => f >= 40 && f <= 16000 ? Math.abs(meas[i] - truth[i] - off) : null).filter(v => v != null);
  return Math.max(...e);
}
{
  const ch = room(MID, MID.seat), tL = truthFR(ch.L), tR = truthFR(ch.R), dt = (tR.peak - tL.peak) / FS * 1000;
  for (const [name, o] of [['same device', {}], ['USB mic, clock +80 ppm', { ppm: 80 }], ['phone, 44.1 kHz, -300 ppm', { ppm: -300, inRate: 44100 }], ['noisy room, -45 dBFS', { noiseDb: -45 }]]) {
    V.setSeed(7);
    const r = take(ch, o), e = Math.max(err(r.t.runs.L.db, tL.db), err(r.t.runs.R.db, tR.db)), d = r.t.runs.R.delayMs - r.t.runs.L.delayMs;
    ok(e < 0.3, `response error, ${name}`, `max ${e.toFixed(2)} dB`);
    ok(Math.abs(d - dt) < 0.05, `left/right arrival, ${name}`, `${d.toFixed(3)} ms (true ${dt.toFixed(3)})`);
    if (o.ppm) ok(Math.abs(r.sync.ppm - o.ppm) < 3, `clock difference found, ${name}`, `${r.sync.ppm} ppm`);
  }
  // audio that went missing during the take must be refused, not measured
  for (const [name, o] of [['between the speakers', { dropSeg: 'tail', dropPh: 'L' }], ['inside a sweep', { dropSeg: 'sweep', dropPh: 'L', dropOff: 0.5 }]]) {
    V.setSeed(7);
    let msg = '';
    try { take(ch, Object.assign({ ppm: 50, dropMs: 20 }, o)); } catch (e) { msg = e.message; }
    ok(/끊겼/.test(msg), `20 ms dropout ${name} is refused`, msg);
  }
}

// ---- 2. a speaker against a wall: the direct sound, not the wall's echo, sets the arrival ----
{
  V.setSeed(7);
  const ch = room(WALL, WALL.seat), tL = truthFR(ch.L), tR = truthFR(ch.R), dt = (tR.peak - tL.peak) / FS * 1000;
  // after bass is cut (what tuning does) the strongest point of the impulse moves; the arrival must not
  const eq = { filters: [{ f: 135, g: -10, q: 2 }, { f: 190, g: -8, q: 2 }] };
  const cut = { L: conv(ch.L, eqIR(eq)), R: conv(ch.R, eqIR(eq)) };
  const r = take(cut, {}, ['L', 'R']), d = r.t.runs.R.delayMs - r.t.runs.L.delayMs;
  ok(Math.abs(d - dt) < 0.15, 'arrival with bass cut, speakers at a wall', `${d.toFixed(3)} ms (true ${dt.toFixed(3)})`);
}

// ---- 3. the whole tuning loop (measure, tune, check, up to 3 rounds), judged on the true response ----
function measureAna(ch, phases) {
  const r = take(ch, { ppm: 60, noiseDb: -65 }, phases), takes = {};
  Object.entries(r.t.runs).forEach(([ph, x]) => { takes[ph] = { ir: x.ir, peak: x.peak, arrivalMs: x.delayMs }; });
  return ANALYSIS.run(takes, FS, {});
}
function apply(ch, plan) {
  const o = {};
  ['L', 'R'].forEach(c => { const e = eqIR(plan.ch[c], plan.preamp); o[c] = e ? conv(ch[c], e) : ch[c]; });
  return o;
}
function deviation(ir, lo) {
  const db = DSP.response(ir, FS, DSP.peakIndex(ir, ir.length), FREQS, { smooth: 3 });
  const ref = mean(db.filter((_, i) => FREQS[i] >= 200 && FREQS[i] <= 2000)), e = db.map((v, i) => FREQS[i] >= lo && FREQS[i] <= 12000 ? v - ref : null).filter(v => v != null);
  return { rms: Math.sqrt(mean(e.map(v => v * v))), level: ref, at: DSP.peakIndex(ir, ir.length) / FS * 1000 };
}
function tune(sc, label) {
  V.setSeed(11);
  const base = measureAna(room(sc, sc.seat), ['noise', 'L', 'R']);
  let plan = null, last = base;
  for (let round = 1; round <= 3; round++) {
    plan = round === 1 ? TUNER.first(base) : TUNER.refine(plan, last);
    last = measureAna(apply(room(sc, sc.seat), plan), ['L', 'R']);
    if (TUNER.good(last, plan)) break;
  }
  const lo = Math.max(plan.ch.L.lo, plan.ch.R.lo);
  let worse = 0, b0 = 0, a0 = 0;
  [[0, 0, 0], [-0.3, 0, 0], [0.3, 0, 0], [0, -0.4, 0], [0, 0.4, 0], [0, 0, 0.1]].forEach((d, i) => {
    const seat = sc.seat.map((v, k) => v + d[k]), c0 = room(sc, seat), c1 = apply(c0, plan);
    const b = (deviation(c0.L, lo).rms + deviation(c0.R, lo).rms) / 2, a = (deviation(c1.L, lo).rms + deviation(c1.R, lo).rms) / 2;
    if (i === 0) { b0 = b; a0 = a; }
    if (a > b + 0.05) worse++;
  });
  ok(a0 < b0 * 0.9, `${label}: response at the seat is flatter`, `${b0.toFixed(2)} -> ${a0.toFixed(2)} dB`);
  ok(worse === 0, `${label}: no nearby position gets worse`);
  const boost = Math.max(0, ...['L', 'R'].flatMap(c => plan.ch[c].filters.map(f => f.g)));
  ok(boost <= TUNER.LIM.boostMax + 1e-9 && plan.preamp <= 0, `${label}: lifts within limits, headroom taken`, `boost ${boost.toFixed(1)} dB, preamp ${plan.preamp.toFixed(1)} dB`);
  const dl = Math.max(plan.ch.L.delay, plan.ch.R.delay);
  ok(dl <= TUNER.LIM.delayMaxMs, `${label}: delay within limit`, `${dl.toFixed(2)} ms`);
  return { plan, c0: room(sc, sc.seat) };
}
tune(MID, 'middle room');
{
  // the speakers have different level and the seat is off to one side: both are matched
  const sc = Object.assign({}, MID, { seat: [2.1, 2.6, 1.1] });
  const t = tune(sc, 'off-centre seat');
  const c1 = apply(t.c0, t.plan), lo = 100;
  const gap = Math.abs(deviation(c1.L, lo).level - deviation(c1.R, lo).level), at = Math.abs(deviation(c1.R, lo).at - deviation(c1.L, lo).at);
  ok(gap < 1, 'off-centre seat: left/right level gap after tuning', `${gap.toFixed(2)} dB`);
  ok(at < 0.2, 'off-centre seat: left/right arrival gap after tuning', `${at.toFixed(2)} ms`);
}
tune(WALL, 'speakers at a wall');

// ---- 3b. bass tuned on the pair (L+R take): judged on what both speakers make together at the seat ----
// what the pair makes below xoHz against two flat speakers (+pairDb over one), the level read on the take before tuning.
// bulge: RMS of what sticks out above that (what cuts are for); dip: the deepest hole (cuts must not dig it deeper)
function pairBass(c, plan, ref0) {
  const x = plan ? apply(c, plan) : c, n = Math.max(x.L.length, x.R.length), p = new Float64Array(n);
  for (let i = 0; i < n; i++) p[i] = (x.L[i] || 0) + (x.R[i] || 0);
  const lv = (ir) => deviation(ir, 20).level, ref = ref0 != null ? ref0 : (lv(c.L) + lv(c.R)) / 2 + TUNER.LIM.pairDb;
  const g = plan ? (plan.ch.L.gain + plan.ch.R.gain) / 2 + plan.preamp : 0;
  const db = DSP.response(p, FS, DSP.peakIndex(p, p.length), FREQS, { smooth: 3 });
  const e = db.map((v, i) => FREQS[i] >= 60 && FREQS[i] <= TUNER.LIM.xoHz ? v - ref - g : null).filter(v => v != null);
  return { bulge: Math.sqrt(mean(e.map(v => Math.max(0, v) ** 2))), dip: Math.min(...e), ref, avg: 10 * Math.log10(mean(e.map(v => Math.pow(10, v / 10)))) };
}
function tunePair(sc, label) {
  V.setSeed(11);
  const base = measureAna(room(sc, sc.seat), ['noise', 'L', 'R', 'LR']);
  let plan = null, last = base;
  for (let round = 1; round <= 3; round++) {
    plan = round === 1 ? TUNER.first(base) : TUNER.refine(plan, last);
    last = measureAna(apply(room(sc, sc.seat), plan), ['L', 'R', 'LR']);
    if (TUNER.good(last, plan)) break;
  }
  const sh = (c) => plan.ch[c].filters.filter(f => f.sh).map(f => [f.f, f.g, f.q].join());
  ok(plan.pair && sh('L').join() === sh('R').join(), `${label} (L+R): the same bass filters on both speakers`, `${sh('L').length} shared`);
  ok(['L', 'R'].every(c => plan.ch[c].filters.length <= TUNER.LIM.maxFilters && plan.ch[c].filters.filter(f => !f.sh).every(f => f.f >= TUNER.LIM.xoHz * 0.9)),
    `${label} (L+R): each speaker's own filters stay above the shared bass`);
  // and the per-speaker way, for comparison
  V.setSeed(11);
  const old = TUNER.first(measureAna(room(sc, sc.seat), ['noise', 'L', 'R']));
  let worse = 0, b0 = 0, a0 = 0, o0 = 0, deeper = 0, deeperOld = 0, lost = '';
  [[0, 0, 0], [-0.3, 0, 0], [0.3, 0, 0], [0, -0.4, 0], [0, 0.4, 0], [0, 0, 0.1]].forEach((d, i) => {
    const c0 = room(sc, sc.seat.map((v, k) => v + d[k])), b = pairBass(c0), a = pairBass(c0, plan, b.ref), o = pairBass(c0, old, b.ref);
    if (i === 0) { b0 = b.bulge; a0 = a.bulge; o0 = o.bulge; lost = `bass level ${(o.avg - b.avg).toFixed(1)} dB per-speaker, ${(a.avg - b.avg).toFixed(1)} dB pair`; }
    if (a.bulge > b.bulge + 0.2) { worse++; console.log(`     seat ${d}: bulges ${b.bulge.toFixed(2)} -> ${a.bulge.toFixed(2)} dB (per-speaker tuning ${o.bulge.toFixed(2)})`); }
    deeper = Math.max(deeper, b.dip - a.dip); deeperOld = Math.max(deeperOld, b.dip - o.dip);
  });
  ok(a0 <= b0 * 0.7 || b0 < 0.5, `${label} (L+R): bass bulges of both speakers together are smaller`, `${b0.toFixed(2)} -> ${a0.toFixed(2)} dB`);
  ok(worse === 0, `${label} (L+R): no nearby position gets worse`);
  // (the delay that lines up L and R moves the holes a little at the nearby positions, with either way of tuning)
  ok(deeper < Math.max(1.5, deeperOld + 0.5), `${label} (L+R): bass holes are not dug deeper than before`, `${deeper.toFixed(2)} dB (per-speaker tuning ${deeperOld.toFixed(2)} dB)`);
  console.log(`     ${label}: L+R bass bulges at the seat ${b0.toFixed(2)} dB; per-speaker tuning ${o0.toFixed(2)} dB, pair tuning ${a0.toFixed(2)} dB; ${lost}`);
  return plan;
}
tunePair(MID, 'middle room');
tunePair(WALL, 'speakers at a wall');
tunePair(Object.assign({}, MID, { seat: [2.1, 2.6, 1.1] }), 'off-centre seat');

// ---- 4. impossible arrival difference is never turned into a delay ----
{
  const ana = Object.assign({}, ANALYSIS.run({ L: { ir: new Float32Array(48000), peak: 100, arrivalMs: 3 }, R: { ir: new Float32Array(48000), peak: 100, arrivalMs: 23 } }, FS, {}));
  ok(ana.arrivalBad === true && !ana.issues.some(i => i.type === 'arrival'), '20 ms arrival difference is flagged, not turned into a problem');
}
console.log(bad ? `\n${bad} check(s) failed` : '\nall checks passed');
process.exit(bad ? 1 : 0);
