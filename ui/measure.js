// ---- One recorded take -> impulse responses and level readings (pure; runs in the analysis worker, worker.js) ----
// Uses DSP (dsp.js) and SYNC (sync.js). No screen, no Tauri: the same code runs on the page if the worker can't start.
const MEASURE = (() => {
  // linear resampling when the mic runs at another sample rate than the speakers
  function resample(x, from, to) {
    const n = Math.floor(x.length * to / from), y = new Float32Array(n), k = from / to;
    for (let i = 0; i < n; i++) { const p = i * k, j = Math.floor(p), f = p - j; y[i] = (x[j] || 0) * (1 - f) + (x[j + 1] || 0) * f; }
    return y;
  }

  // turns one recorded take into an impulse response and level readings per sweep
  function readTake(rec, offset, L, noiseFallback) {
    const fs = L.out_rate;
    if (L.in_rate !== fs) { rec = resample(rec, L.in_rate, fs); offset = Math.round(offset * fs / L.in_rate); }
    const at = (s) => offset + s;   // program sample -> recording sample (same clock offset for the whole take)
    const sw = sweepOf(fs, L.sweep_amp);
    const freqs = DSP.logFreqs(240, 20, 20000), margin = Math.round(0.05 * fs);
    const nz = L.segs.find(s => s.kind === 'noise');
    let noiseDb = null;
    if (nz) {
      const a = Math.max(0, at(nz.start + Math.round(0.25 * fs))), b = Math.min(rec.length, at(nz.start + nz.len));
      noiseDb = DSP.dbfs(DSP.rms(rec, a, b));
    }
    const nDb = noiseDb ?? noiseFallback ?? -90, runs = {};
    L.segs.filter(s => s.kind === 'sweep').forEach(s => {
      const dst = runs;
      const tail = L.segs.find(t => t.kind === 'tail' && t.phase === s.phase && t.start >= s.start);
      const a = Math.max(0, at(s.start) - margin), b = Math.min(rec.length, at(s.start + s.len + (tail ? tail.len : 0)));
      const chunk = rec.subarray(a, b);
      let pk = 0, hard = 0;
      for (let i = 0; i < chunk.length; i++) { const v = Math.abs(chunk[i]); if (v > pk) pk = v; if (v >= 0.99) hard++; }
      const sigDb = DSP.dbfs(DSP.rms(rec, Math.max(0, at(s.start)), Math.min(rec.length, at(s.start + s.len))));
      const ir = DSP.deconvolve(chunk, sw, fs), p = arrivalIndex(ir, DSP.peakIndex(ir, chunk.length), fs);
      // a sound in the room (door, cough) while the speaker had stopped: the end of the quiet tail is well above the room noise
      let tailDb = null;
      if (tail) {
        const t1 = Math.min(rec.length, at(tail.start + tail.len)), t0 = Math.max(0, t1 - Math.round(TAIL_CHECK_S * fs));
        if (t1 - t0 > fs * 0.2) tailDb = DSP.dbfs(DSP.rms(rec, t0, t1));
      }
      const distDb = distortion(ir, p, fs);
      dst[s.phase] = {
        ir, peak: p, peakDb: DSP.dbfs(pk), clip: hard >= 3, snr: sigDb - nDb,
        event: tailDb != null && noiseDb == null && noiseFallback == null ? false : tailDb != null && tailDb > nDb + EVENT_DB,
        tailDb, distDb, dist: distDb > DIST_DB,
        delayMs: (p - (at(s.start) - a)) / fs * 1000, db: DSP.response(ir, fs, p, freqs, { smooth: 6 }),
      };
    });
    return { fs, freqs, noiseDb, runs };
  }
  // Where the direct sound arrives. The strongest point of the impulse can be a wall reflection (a speaker close to
  // a wall, or after bass was cut), which would read as a later arrival. So: the first point, up to 8 ms before the
  // strongest one, that reaches ARRIVAL_FRAC of it, taken at the top of that first rise.
  const ARRIVAL_FRAC = 0.35;
  function arrivalIndex(ir, p0, fs) {
    const m = Math.abs(ir[p0]), a = Math.max(0, p0 - Math.round(0.008 * fs));
    let i = a; while (i < p0 && Math.abs(ir[i]) < ARRIVAL_FRAC * m) i++;
    let p = i;
    for (let k = i, e = Math.min(p0, i + Math.round(0.00025 * fs)); k <= e; k++) if (Math.abs(ir[k]) > Math.abs(ir[p])) p = k;
    return p;
  }
  // the same sweep for every speaker: one array, so DSP.deconvolve keeps its spectrum between speakers
  let swMemo = null;
  function sweepOf(fs, amp) {
    if (!swMemo || swMemo.fs !== fs || swMemo.amp !== amp) swMemo = { fs, amp, sw: DSP.sweep(fs, 5, 20, 20000, amp) };
    return swMemo.sw;
  }
  // quality limits for one sweep (starting values, to be tuned on real PCs)
  const TAIL_CHECK_S = 0.7;  // the last part of the quiet tail, where the room has long gone quiet
  const EVENT_DB = 10;       // ... this much above the room noise is a sound that came in
  const DIST_DB = -20;       // the speaker's 2nd + 3rd harmonics this close to the main answer (10 %) = played too loud
  // The exponential sweep puts the speaker's k-th harmonic L*ln(k) ahead of the main impulse (Farina): 0.50 s for
  // the 2nd, 0.80 s for the 3rd. In the deconvolved result they sit at the far end. Their energy against the
  // main one, in dB (2nd: a driver pushed hard; 3rd: clipping).
  function distortion(ir, p, fs) {
    const N = ir.length, Lsw = 5 / Math.log(1000), a = Math.round(0.002 * fs), b = Math.round(0.02 * fs);
    const energy = (c) => { let e = 0; for (let i = -a; i < b; i++) { const v = ir[((c + i) % N + N) % N]; e += v * v; } return e; };
    const e1 = energy(p), eh = energy(p - Math.round(Lsw * Math.LN2 * fs)) + energy(p - Math.round(Lsw * Math.log(3) * fs));
    return e1 > 0 ? 10 * Math.log10(eh / e1 + 1e-12) : -120;
  }


  // a mic take as recorded: line it up on the speakers' clock (SYNC.align), then read each sweep.
  // Returns the readings and the clock facts kept with the saved measurement.
  function take(data, rate, L, noiseFallback) {
    const al = SYNC.align(data, rate, L);
    const t = readTake(al.rec, 0, Object.assign({}, L, { in_rate: L.out_rate }), noiseFallback);
    return { t, sync: { rate, ppm: +al.ppm.toFixed(1), startS: +al.start.toFixed(3), clear: Math.round(al.clear), jumpMs: +al.jumpMs.toFixed(2) } };
  }
  return { take, readTake, resample, distortion, arrivalIndex, TAIL_CHECK_S, EVENT_DB, DIST_DB };
})();
