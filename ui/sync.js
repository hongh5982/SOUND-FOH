// ---- Lining a recording up with the speakers' clock ----
// The mic records on its own clock: a phone starts at an unknown moment and may run at another sample rate,
// and any mic that is not the speakers' own device (a phone, a USB mic) has a crystal that is off from the
// speakers' by up to a few hundred ppm. Over a whole measurement that would move R against L by a few tenths
// of a millisecond. So every take plays a short chirp from the left speaker at the start, before each sweep
// and at the end (see sync_chirp in audio.rs). The first and the last chirp give how fast the mic's clock runs;
// the chirp before each sweep places that sweep, so a moment of lost audio between sweeps can't shift one
// speaker against the other. The recording is then resampled onto the speakers' clock, so the rest of the
// analysis can treat it like a take with offset 0 and the same sample rate.
const SYNC = (() => {
  const SECS = 0.25, F1 = 500, F2 = 10000;

  // same chirp as sync_chirp() in audio.rs
  function chirp(fs, amp = 1) {
    const n = Math.round(SECS * fs), L = SECS / Math.log(F2 / F1), x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / fs, w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
      x[i] = amp * w * Math.sin(2 * Math.PI * F1 * L * (Math.exp(t / L) - 1));
    }
    return x;
  }

  // matched filter of x[a..b) against m; returns where m starts (fractional) and how clearly it stands out.
  // first: take the earliest clear match instead of the strongest (the window may hold several chirps)
  function locate(x, a, b, m, first = false) {
    a = Math.max(0, Math.floor(a)); b = Math.min(x.length, Math.ceil(b));
    if (b - a < m.length * 2) return null;
    const n = b - a, N = DSP_pow2(n + m.length);
    const xr = new Float64Array(N), xi = new Float64Array(N), mr = new Float64Array(N), mi = new Float64Array(N);
    for (let i = 0; i < n; i++) xr[i] = x[a + i];
    mr.set(m);
    DSP.fft(xr, xi); DSP.fft(mr, mi);
    for (let k = 0; k < N; k++) {
      const r = xr[k] * mr[k] + xi[k] * mi[k], i = xi[k] * mr[k] - xr[k] * mi[k];
      xr[k] = r; xi[k] = i;
    }
    DSP.fft(xr, xi, true);
    const last = n - m.length; // only lags where the whole chirp fits
    let p = 0, best = 0, sum = 0;
    for (let i = 0; i <= last; i++) { const v = Math.abs(xr[i]); sum += v * v; if (v > best) { best = v; p = i; } }
    const rms = Math.sqrt(sum / (last + 1));
    if (first) {
      let i0 = 0; while (i0 < last && Math.abs(xr[i0]) < 0.5 * best) i0++;
      const top = Math.min(last, i0 + Math.round(m.length / 20));
      best = 0; for (let i = i0; i <= top; i++) { const v = Math.abs(xr[i]); if (v > best) { best = v; p = i; } }
    }
    // parabola through the peak and its neighbours for a fraction of a sample
    let frac = 0;
    if (p > 0 && p < last) {
      const s = Math.sign(xr[p]), y0 = s * xr[p - 1], y1 = s * xr[p], y2 = s * xr[p + 1], d = y0 - 2 * y1 + y2;
      if (d < 0) frac = Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / d));
    }
    return { pos: a + p + frac, clear: best / (rms + 1e-20) };
  }
  const DSP_pow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };

  // value of x at a fractional position: Blackman-windowed sinc, low-passed by fc (1 = no filtering).
  // The kernel is read from a table (256 steps per sample) because it is used for every output sample.
  const HALF = 16, STEPS = 256, tables = {};
  function kernel(fc) {
    const key = fc.toFixed(6);
    if (tables[key]) return tables[key];
    const t = new Float64Array(HALF * STEPS + 2);
    for (let j = 0; j < t.length; j++) {
      const d = j / STEPS;
      if (d >= HALF) { t[j] = 0; continue; }
      const w = 0.42 + 0.5 * Math.cos(Math.PI * d / HALF) + 0.08 * Math.cos(2 * Math.PI * d / HALF), a = Math.PI * fc * d;
      t[j] = (d === 0 ? fc : fc * Math.sin(a) / a) * w;
    }
    return (tables[key] = t);
  }
  function interp(x, pos, fc) {
    const t = kernel(fc), c = Math.floor(pos);
    let s = 0;
    for (let k = Math.max(0, c - HALF + 1), e = Math.min(x.length - 1, c + HALF); k <= e; k++) {
      const q = Math.abs(pos - k) * STEPS, j = Math.floor(q), f = q - j;
      s += x[k] * (t[j] + (t[j + 1] - t[j]) * f);
    }
    return s;
  }

  /**
   * rec: the phone's recording (Float32Array), rate: its sample rate, L: the take's layout from measure_start.
   * Returns { rec, offset: 0, ppm, start, clear, jumpMs } with rec on the PC's clock, or throws with a
   * message for the person when the chirps can't be found. jumpMs: the largest shift a chirp before a sweep
   * needed against the clock model (audio the phone lost or added between sweeps).
   */
  function align(rec, rate, L, maxPpm = 3000) {
    const syncs = L.segs.filter(s => s.kind === 'sync');
    const s0 = syncs.find(s => s.phase === 'start'), s1 = syncs.find(s => s.phase === 'end');
    if (!s0 || !s1) throw new Error('기준음이 없는 측정이에요.');
    const fs = L.out_rate, D = s1.start - s0.start, nominal = rate / fs, m = chirp(rate);
    // the mic stays at the listening seat (never tell people to move it closer); only the level may change
    const quiet = '마이크가 기준음을 잘 듣지 못했어요. 출력 레벨을 조금 올린 뒤 다시 측정해 주세요.';
    // the first chirp: within the first seconds of the recording
    const a = locate(rec, 0, Math.min(rec.length, (s0.start / fs + 10) * rate), m, true);
    if (!a || a.clear < 8) throw new Error(quiet);
    // the last one: where it should be, give or take a second
    const expect = a.pos + D * nominal, slack = rate;
    const b = locate(rec, expect - slack, expect + slack + m.length, m);
    if (!b || b.clear < 8) throw new Error(quiet);
    const ratio = (b.pos - a.pos) / D;            // phone samples per PC sample
    const ppm = (ratio / nominal - 1) * 1e6;
    if (!(Math.abs(ppm) < maxPpm)) throw new Error('녹음의 시간이 맞지 않아요. 다시 측정해 주세요.');
    // every chirp starts its own stretch of the program: the stretch is placed from where that chirp was heard
    let jump = 0;
    const marks = syncs.map(s => {
      const guess = a.pos + (s.start - s0.start) * ratio;
      if (s === s0) return { s, pos: a.pos };
      if (s === s1) { jump = Math.max(jump, Math.abs(b.pos - guess)); return { s, pos: b.pos }; }
      const c = locate(rec, guess - 0.3 * rate, guess + 0.3 * rate + m.length, m);
      if (!c || c.clear < 8) return { s, pos: guess };
      jump = Math.max(jump, Math.abs(c.pos - guess));
      return { s, pos: c.pos };
    });
    const n = L.total + Math.round(0.6 * fs), out = new Float32Array(n), fc = Math.min(1, 1 / ratio) * 0.98;
    marks.forEach((k, i) => {
      const from = i === 0 ? 0 : k.s.start, to = i + 1 < marks.length ? marks[i + 1].s.start : n;
      for (let t = from; t < to; t++) {
        const p = k.pos + (t - k.s.start) * ratio;
        out[t] = p < -HALF || p > rec.length + HALF ? 0 : interp(rec, p, fc);
      }
    });
    return { rec: out, offset: 0, ppm, start: a.pos / rate, clear: Math.min(a.clear, b.clear), jumpMs: jump / rate * 1000 };
  }

  return { chirp, locate, interp, align, SECS };
})();
if (typeof module !== 'undefined') module.exports = SYNC;
