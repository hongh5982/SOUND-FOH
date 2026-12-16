// Turns an auto-tune plan (tune.js) into settings for a Behringer X32 / Midas M32 console.
//  - what both speakers share   -> the main LR EQ (6 parametric bands, one EQ for L and R)
//  - what is left on each side  -> a dual graphic EQ (GEQ2) in one FX slot, A = left, B = right, inserted on main LR
//  - each speaker's level       -> GEQ2 level A / level B
//  - each speaker's delay       -> the delay of the console output that feeds it
// It also gives the OSC messages (X32 takes 0..1 floats for these) and how close the result comes to the plan.
// Nothing here talks to the console.
const CONSOLE = (() => {
  const FS = 48000;
  // X32 value grids (from the X32 OSC parameter tables): main EQ freq 20 Hz..20 kHz in 201 log steps,
  // gain +-15 dB in 0.25 dB steps, Q 10..0.3 in 72 log steps; GEQ2 bands +-15 dB in 0.5 dB steps
  const X = { fMin: 20, fMax: 20000, fSteps: 200, gMax: 15, gStep: 0.25, qHi: 10, qLo: 0.3, qSteps: 71, geqStep: 0.5, peqBands: 6, delayMin: 0.3, delayMax: 500, delayStep: 0.1 };
  // effect lists differ between FX slots 1-4 and 5-8; GEQ2 is number 27 in the first and 0 in the second
  const GEQ2_TYPE = (slot) => slot <= 4 ? 27 : 0;
  // the user picks the slot: 4 to 8 (slots 1-3 usually hold the reverbs and delays)
  const SLOTS = [4, 5, 6, 7, 8];
  // the 31 third-octave bands of the graphic EQ
  const GEQ_F = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
  // ASSUMED shape of one graphic EQ band: a peaking filter one third of an octave wide (Q 4.32). The real shape
  // of the X32 GEQ2 bands has to be measured on a console; change GEQ_Q (or bandDb) once it is known.
  let GEQ_Q = 4.32;
  // X32 main EQ band types; PEQ is index 2
  const PEQ_TYPE = 2;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const peakDb = (f0, g, q, f) => {
    if (!g) return 0;
    const A = Math.pow(10, g / 40), w0 = 2 * Math.PI * f0 / FS, al = Math.sin(w0) / (2 * q), c = Math.cos(w0);
    const b0 = 1 + al * A, b1 = -2 * c, b2 = 1 - al * A, a0 = 1 + al / A, a1 = -2 * c, a2 = 1 - al / A;
    const w = 2 * Math.PI * f / FS, cw = Math.cos(w), c2 = Math.cos(2 * w), sw = Math.sin(w), s2 = Math.sin(2 * w);
    const nr = b0 + b1 * cw + b2 * c2, ni = -(b1 * sw + b2 * s2), dr = a0 + a1 * cw + a2 * c2, di = -(a1 * sw + a2 * s2);
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  };
  const sum = (filters, freqs) => freqs.map(f => filters.reduce((s, fl) => s + peakDb(fl.f, fl.g, fl.q, f), 0));
  const geqDb = (gains, freqs) => freqs.map(f => gains.reduce((s, g, k) => s + peakDb(GEQ_F[k], g, GEQ_Q, f), 0));
  // log grid used for fitting and for the error figures
  const GRID = Array.from({ length: 241 }, (_, i) => 20 * Math.pow(1000, i / 240));

  // ---- snapping to what the console can hold ----
  const fNorm = (f) => Math.round(Math.log(clamp(f, X.fMin, X.fMax) / X.fMin) / Math.log(X.fMax / X.fMin) * X.fSteps) / X.fSteps;
  const fOf = (n) => X.fMin * Math.pow(X.fMax / X.fMin, n);
  const gNorm = (g) => (Math.round(clamp(g, -X.gMax, X.gMax) / X.gStep) * X.gStep + X.gMax) / (2 * X.gMax);
  const gOf = (n) => n * 2 * X.gMax - X.gMax;
  const qNorm = (q) => Math.round(Math.log(clamp(q, X.qLo, X.qHi) / X.qHi) / Math.log(X.qLo / X.qHi) * X.qSteps) / X.qSteps;
  const qOf = (n) => X.qHi * Math.pow(X.qLo / X.qHi, n);
  const snapPeq = (fl) => ({ f: fOf(fNorm(fl.f)), g: gOf(gNorm(fl.g)), q: qOf(qNorm(fl.q)) });
  const snapGeq = (g) => Math.round(clamp(g, -X.gMax, X.gMax) / X.geqStep) * X.geqStep;
  const geqNorm = (g) => (snapGeq(g) + X.gMax) / (2 * X.gMax);

  // ---- 1. what both speakers share ----
  // Two filters, one per side, within a sixth of an octave and cutting (or lifting) the same way share the
  // smaller of the two gains. The rest of each filter stays with its own side.
  function shared(L, R) {
    const left = L.map(fl => ({ ...fl })), right = R.map(fl => ({ ...fl })), common = [];
    left.slice().sort((a, b) => Math.abs(b.g) - Math.abs(a.g)).forEach(a => {
      let best = null, bd = 1 / 6;
      right.forEach(b => { const d = Math.abs(Math.log2(a.f / b.f)); if (d <= bd && Math.sign(a.g) === Math.sign(b.g) && b.g) { bd = d; best = b; } });
      if (!best) return;
      const g = Math.sign(a.g) * Math.min(Math.abs(a.g), Math.abs(best.g));
      common.push({ f: Math.sqrt(a.f * best.f), g, q: Math.sqrt(a.q * best.q) });
      a.g -= g; best.g -= g;
    });
    return { common, L: left.filter(fl => Math.abs(fl.g) >= 0.05), R: right.filter(fl => Math.abs(fl.g) >= 0.05) };
  }

  // ---- 2. the graphic EQ: 31 gains that follow a wanted curve (least squares, solved a few times over
  // because band responses in dB do not add up exactly linearly) ----
  function fitGeq(want, freqs) {
    const n = GEQ_F.length, w = freqs.map(f => f >= 25 && f <= 18000 ? 1 : 0.2);
    // response of each band at 1 dB, used as the slope
    const B = GEQ_F.map(fc => freqs.map(f => peakDb(fc, 1, GEQ_Q, f)));
    let g = new Array(n).fill(0);
    for (let it = 0; it < 6; it++) {
      const now = geqDb(g, freqs), e = want.map((v, i) => v - now[i]);
      // normal equations (B W B^T + ridge) d = B W e
      const A = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => freqs.reduce((s, _, i) => s + B[a][i] * B[b][i] * w[i], 0) + (a === b ? 0.02 : 0)));
      const y = B.map(row => row.reduce((s, v, i) => s + v * w[i] * e[i], 0));
      const d = solve(A, y);
      g = g.map((v, k) => clamp(v + d[k], -X.gMax, X.gMax));
    }
    return g.map(snapGeq);
  }
  // Gaussian elimination with partial pivoting
  function solve(A, y) {
    const n = y.length, M = A.map((r, i) => [...r, y[i]]);
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = c + 1; r < n; r++) { const k = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j]; }
    }
    const x = new Array(n).fill(0);
    for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let j = r + 1; j < n; j++) s -= M[r][j] * x[j]; x[r] = s / M[r][r]; }
    return x;
  }

  /**
   * plan: from TUNER (plan.ch.L / plan.ch.R = { filters: [{ f, g, q }], gain, delay }, plan.preamp)
   * opts: { slot: FX slot 4..8 (default 5), outL / outR: console output numbers feeding the speakers (default 15 / 16) }
   * returns { peq, geq: { A, B, levelA, levelB }, delay: { L, R }, osc: [...], predict: { L, R }, want: { L, R }, err: { L, R } }
   */
  function map(plan, opts = {}) {
    const slot = SLOTS.includes(opts.slot) ? opts.slot : 5, outL = opts.outL || 15, outR = opts.outR || 16;
    const chL = plan.ch.L || { filters: [], gain: 0, delay: 0 }, chR = plan.ch.R || { filters: [], gain: 0, delay: 0 };
    const sh = shared(chL.filters, chR.filters);
    // the 6 main EQ bands: the biggest shared filters; any shared filter that does not fit goes back to both sides
    const byG = sh.common.slice().sort((a, b) => Math.abs(b.g) - Math.abs(a.g));
    const peq = byG.slice(0, X.peqBands).map(snapPeq);
    const over = byG.slice(X.peqBands);
    const freqs = GRID;
    const wantL = sum(chL.filters, freqs), wantR = sum(chR.filters, freqs);
    const main = sum(peq, freqs);
    // each side's graphic EQ follows what is left once the main EQ is in
    const geqA = fitGeq(wantL.map((v, i) => v - main[i]), freqs), geqB = fitGeq(wantR.map((v, i) => v - main[i]), freqs);
    const pre = Math.min(0, plan.preamp || 0);
    const levelA = snapGeq((chL.gain || 0) + pre), levelB = snapGeq((chR.gain || 0) + pre);
    const predL = main.map((v, i) => v + geqDb(geqA, [freqs[i]])[0]), predR = main.map((v, i) => v + geqDb(geqB, [freqs[i]])[0]);
    const errOf = (p, w) => { const d = freqs.map((f, i) => f >= 100 && f <= 12000 ? p[i] - w[i] : null).filter(v => v != null); return { rms: Math.sqrt(d.reduce((s, v) => s + v * v, 0) / d.length), max: Math.max(...d.map(Math.abs)) }; };
    // output delay: 0.3..500 ms in 0.1 ms steps; anything shorter than 0.3 ms is left off
    const dsnap = (ms) => ms >= X.delayMin ? +(Math.round(clamp(ms, X.delayMin, X.delayMax) / X.delayStep) * X.delayStep).toFixed(1) : 0;
    const delay = { L: dsnap(chL.delay || 0), R: dsnap(chR.delay || 0) };

    // OSC messages, in the order they should be sent: the effect first, then its values, then the insert
    const two = (n) => String(n).padStart(2, '0');
    const osc = [];
    osc.push({ a: `/fx/${slot}/type`, t: 'i', v: GEQ2_TYPE(slot) });
    geqA.forEach((g, k) => osc.push({ a: `/fx/${slot}/par/${two(k + 1)}`, t: 'f', v: geqNorm(g) }));
    osc.push({ a: `/fx/${slot}/par/32`, t: 'f', v: geqNorm(levelA) });
    geqB.forEach((g, k) => osc.push({ a: `/fx/${slot}/par/${two(k + 33)}`, t: 'f', v: geqNorm(g) }));
    osc.push({ a: `/fx/${slot}/par/64`, t: 'f', v: geqNorm(levelB) });
    for (let b = 1; b <= X.peqBands; b++) {
      const fl = peq[b - 1];
      osc.push({ a: `/main/st/eq/${b}/type`, t: 'i', v: PEQ_TYPE });
      osc.push({ a: `/main/st/eq/${b}/f`, t: 'f', v: fNorm(fl ? fl.f : 1000) });
      osc.push({ a: `/main/st/eq/${b}/g`, t: 'f', v: gNorm(fl ? fl.g : 0) });
      osc.push({ a: `/main/st/eq/${b}/q`, t: 'f', v: qNorm(fl ? fl.q : 2) });
    }
    osc.push({ a: '/main/st/eq/on', t: 'i', v: 1 });
    [[outL, delay.L], [outR, delay.R]].forEach(([o, ms]) => {
      osc.push({ a: `/outputs/main/${two(o)}/delay/time`, t: 'f', v: ms ? (ms - X.delayMin) / (X.delayMax - X.delayMin) : 0 });
      osc.push({ a: `/outputs/main/${two(o)}/delay/on`, t: 'i', v: ms ? 1 : 0 });
    });
    // insert list: OFF, FX1L, FX1R, FX2L, ...; a stereo bus takes the slot's L entry (to be checked on the console)
    osc.push({ a: '/main/st/insert/sel', t: 'i', v: 2 * slot - 1 });
    osc.push({ a: '/main/st/insert/pos', t: 'i', v: 1 });   // POST
    osc.push({ a: '/main/st/insert/on', t: 'i', v: 1 });

    return {
      peq, over, geq: { A: geqA, B: geqB, levelA, levelB }, delay, osc,
      freqs, want: { L: wantL, R: wantR }, predict: { L: predL, R: predR },
      err: { L: errOf(predL, wantL), R: errOf(predR, wantR) },
    };
  }

  return { map, shared, fitGeq, GEQ_F, X, SLOTS, peakDb, setGeqQ: (q) => { GEQ_Q = q; } };
})();
if (typeof module !== 'undefined') module.exports = CONSOLE;
