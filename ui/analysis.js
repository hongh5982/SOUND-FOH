// ---- Sound FOH analysis: turns the three measured impulse responses into graphs and a list of problems ----
// Pure functions on top of DSP (dsp.js). The thresholds below are starting values to be tuned with real rooms.
const ANALYSIS = (() => {
  const LIMITS = {
    peakDb: 4,          // a band this much above its surroundings can be cut with EQ
    dipDb: 6,           // a bass dip this deep is a room cancellation EQ can't fill
    dipMaxHz: 300,
    balanceDb: 1,       // left/right level difference
    arrivalMs: 0.2,     // left/right arrival difference (about 7 cm)
    arrivalMaxMs: 5,    // more than this (about 1.7 m) can't be the room: the take is bad, measure again
    bassDecayS: 0.6,    // bass ringing longer than this, and
    bassDecayRatio: 1.5, // this many times the mid-band decay
    maxPeaks: 3, maxDips: 2,
  };
  const C = 343; // speed of sound, m/s
  const PAIR_HZ = 250; // same as TUNER.LIM.xoHz

  const logFreqs = (n, f1, f2) => Array.from({ length: n }, (_, i) => f1 * Math.pow(f2 / f1, i / (n - 1)));
  const FREQS = logFreqs(240, 20, 20000);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };
  const between = (freqs, vals, f1, f2) => vals.filter((_, i) => freqs[i] >= f1 && freqs[i] <= f2);

  // complex spectrum of a windowed piece of the impulse response, read at the given frequencies with 1/n-octave averaging
  function spectrum(ir, fs, start, len, freqs, smooth) {
    const N = DSP_pow2(Math.max(len, fs)), re = new Float64Array(N), im = new Float64Array(N);
    const fadeIn = Math.min(len, Math.round(0.001 * fs)), fadeOut = Math.round(len * 0.3);
    for (let i = 0; i < len; i++) {
      let w = 1;
      if (i < fadeIn) w = 0.5 - 0.5 * Math.cos(Math.PI * i / Math.max(1, fadeIn));
      if (i > len - fadeOut) w = 0.5 - 0.5 * Math.cos(Math.PI * (len - i) / fadeOut);
      re[i] = (ir[start + i] || 0) * w;
    }
    DSP.fft(re, im);
    return freqs.map(f => {
      const k0 = Math.max(1, Math.floor(f * Math.pow(2, -0.5 / smooth) * N / fs)), k1 = Math.max(k0, Math.ceil(f * Math.pow(2, 0.5 / smooth) * N / fs));
      let r = 0, m = 0;
      for (let k = k0; k <= k1; k++) { r += re[k]; m += im[k]; }
      return [r / (k1 - k0 + 1), m / (k1 - k0 + 1)];
    });
  }
  function DSP_pow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

  // level of each point compared with the band around it (half an octave to an octave and a half away);
  // points below lo (what the mic can't hear well) are left out of the comparison
  function deviation(freqs, db, lo = 0) {
    return freqs.map((f, i) => {
      const near = [];
      freqs.forEach((g, j) => { const o = Math.abs(Math.log2(g / f)); if (o >= 0.5 && o <= 1.5 && g >= lo) near.push(db[j]); });
      return db[i] - mean(near);
    });
  }
  // local extremes of a deviation curve, strongest first, at least 1/3 octave apart
  function extremes(freqs, dev, sign, limit, f1, f2) {
    const out = [];
    for (let i = 1; i < freqs.length - 1; i++) {
      const f = freqs[i], v = dev[i] * sign;
      if (f < f1 || f > f2 || v < limit) continue;
      if (v >= dev[i - 1] * sign && v >= dev[i + 1] * sign) out.push({ f, dev: dev[i] });
    }
    out.sort((a, b) => Math.abs(b.dev) - Math.abs(a.dev));
    const kept = [];
    out.forEach(p => { if (kept.every(k => Math.abs(Math.log2(k.f / p.f)) > 1 / 3)) kept.push(p); });
    return kept;
  }

  // decay time per octave from the Schroeder backward integral (T20 fit, scaled to 60 dB), with the noise floor taken out
  const OCTAVES = [63, 125, 250, 500, 1000, 2000, 4000, 8000];
  function decayTimes(ir, fs, peak) {
    const start = Math.max(0, peak - Math.round(0.001 * fs)), len = Math.min(ir.length - start, Math.round(1.0 * fs));
    const N = DSP_pow2(len);
    return OCTAVES.map(fc => {
      const re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < len; i++) re[i] = ir[start + i] || 0;
      DSP.fft(re, im);
      const lo = fc / Math.SQRT2, hi = fc * Math.SQRT2;
      for (let k = 0; k < N; k++) { const f = Math.min(k, N - k) * fs / N; if (f < lo || f > hi) { re[k] = 0; im[k] = 0; } }
      DSP.fft(re, im, true);
      // noise-aware Schroeder integral: estimate the noise floor at the end, stop integrating where the decay reaches it
      const h2 = Float64Array.from(re.subarray(0, len), v => v * v);
      const tail = Math.round(len * 0.2); let noise = 0;
      for (let i = len - tail; i < len; i++) noise += h2[i];
      noise /= tail;
      const win = Math.max(1, Math.round(0.01 * fs)); let run = 0, envMax = 0, tc = len;
      for (let i = 0; i < len; i++) {
        run += h2[i] - (i >= win ? h2[i - win] : 0);
        const env = run / Math.min(i + 1, win);
        if (env > envMax) envMax = env;
        if (i > win && tc === len && env <= noise * 2 && envMax > 0) tc = i;
      }
      // not enough clean decay above the noise to read 25 dB of it
      if (!(envMax > noise * 1000)) return { f: fc, t: null };
      const e = new Float64Array(tc); let acc = 0;
      for (let i = tc - 1; i >= 0; i--) { acc += Math.max(0, h2[i] - noise); e[i] = acc; }
      const e0 = e[0] || 1e-30, dB = (i) => 10 * Math.log10(e[i] / e0 + 1e-30);
      let i5 = -1, i25 = -1;
      for (let i = 0; i < tc; i++) { const d = dB(i); if (i5 < 0 && d <= -5) i5 = i; if (d <= -25) { i25 = i; break; } }
      if (i5 < 0 || i25 < 0) return { f: fc, t: null };
      return { f: fc, t: +(3 * (i25 - i5) / fs).toFixed(2) };
    });
  }

  const fmtF = (f) => f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 0 : 1)} kHz` : `${f < 200 ? Math.round(f) : Math.round(f / 10) * 10} Hz`;
  const r1 = (v) => Math.abs(v).toFixed(1);
  function peakText(f) {
    if (f < 250) return [`${fmtF(f)} 근처 저음이 부풀어요`, '방 크기나 스피커 위치 때문에 생기는 저음 울림이 이 대역을 키워요.'];
    if (f < 2000) return [`${fmtF(f)} 근처 소리가 튀어요`, '스피커 특성이나 가까운 벽·책상에서 돌아온 소리가 이 대역을 키워요.'];
    if (f < 6000) return [`${fmtF(f)} 근처 소리가 날카로워요`, '스피커의 고음 특성 때문일 수 있어요.'];
    return [`${fmtF(f)} 근처 고음이 강해요`, '스피커의 고음 특성이나 마이크 방향 때문일 수 있어요.'];
  }

  // ---- lowest note the speaker plays: below it the response falls away by design (a small speaker has no deep bass).
  // That fall is not a room problem, so nothing below it is called a peak or a dip (same rule as the tuner's lowEnd).
  function speakerLow(freqs, db) {
    const per = (freqs.length - 1) / Math.log2(freqs[freqs.length - 1] / freqs[0]), h = Math.max(1, Math.round(per / 6));
    const s = db.map((_, i) => mean(db.slice(Math.max(0, i - h), i + h + 1)));
    const ref = mean(between(freqs, db, 200, 2000));
    // the fall-off runs up from the bottom without a break; a room dip higher up is not the speaker's limit
    let i = 0;
    while (i < freqs.length && freqs[i] <= 200 && s[i] < ref - 8) i++;
    return i ? freqs[i] : 0;
  }

  // ---- speaker wires swapped (+ and -) on one side ----
  // First sign: the direct sound of L and R starts in opposite directions. Read on the impulse low-passed to about
  // 1 kHz (the woofer), over the first 1.5 ms after it arrives, before any reflection. Only a hint: a second
  // measurement with both speakers (L+R) confirms it (polarityConfirmed).
  function directSign(t, fs) {
    const w = Math.max(1, Math.round(0.0005 * fs)), a = Math.max(0, t.peak - Math.round(0.0005 * fs)), b = t.peak + Math.round(0.0015 * fs);
    let best = 0;
    for (let i = a; i < b; i++) {
      let s = 0; for (let k = i - w; k <= i + w; k++) s += t.ir[k] || 0;
      if (Math.abs(s) > Math.abs(best)) best = s;
    }
    return Math.sign(best);
  }
  function polaritySuspect(takes, fs) {
    if (!takes.L || !takes.R) return false;
    const a = directSign(takes.L, fs), b = directSign(takes.R, fs);
    return a !== 0 && b !== 0 && a !== b;
  }
  // With both speakers playing, in-phase bass adds up; with one speaker's wires swapped it cancels.
  // ana: the result of run() with L, R and LR. true when L+R bass (50-200 Hz) is clearly below the two speakers' average.
  const POLARITY_DB = -2;
  function polarityConfirmed(ana) {
    const fr = ana.fr; if (!fr.L || !fr.R || !fr.LR) return false;
    const d = [];
    FREQS.forEach((f, i) => {
      if (f < 50 || f > 200) return;
      const both = 10 * Math.log10((Math.pow(10, fr.L[i] / 10) + Math.pow(10, fr.R[i] / 10)) / 2);
      d.push(fr.LR[i] - both);
    });
    return d.length > 0 && mean(d) < POLARITY_DB;
  }

  // ---- microphone correction: the mic's own response (from its maker's graph) is taken off the measurement ----
  const MIC_MAX_DB = 10;      // one frequency is never corrected by more than this
  const MIC_TAPER_HZ = 8000;  // above this the correction fades to half by 20 kHz when the graph is jagged up there (> 6 dB)
  /** mic = { curve: [firstIndex, values], name }: values on a 20 Hz * 2^(i/12) grid. Returns per-frequency dB to subtract, or null. */
  function micCorrection(mic) {
    if (!mic || !mic.curve) return null;
    const i0 = mic.curve[0], v = mic.curve[1], n = v.length;
    if (n < 2) return null;
    const at = (f) => {
      const x = 12 * Math.log2(f / 20) - i0;
      if (x < -1e-6 || x > n - 1 + 1e-6) return null;
      const j = Math.min(n - 2, Math.max(0, Math.floor(x))), t = Math.min(1, Math.max(0, x - j));
      return v[j] * (1 - t) + v[j + 1] * t;
    };
    const hiVals = v.filter((_, i) => 20 * Math.pow(2, (i0 + i) / 12) >= MIC_TAPER_HZ);
    const jagged = hiVals.length > 3 && Math.max(...hiVals) - Math.min(...hiVals) > 6;
    const corr = FREQS.map(f => {
      const c = at(f); if (c == null) return 0;
      const w = jagged && f > MIC_TAPER_HZ ? 1 - 0.5 * Math.log2(f / MIC_TAPER_HZ) / Math.log2(20000 / MIC_TAPER_HZ) : 1;
      return Math.max(-MIC_MAX_DB, Math.min(MIC_MAX_DB, c * w));
    });
    return { corr, lo: 20 * Math.pow(2, i0 / 12), hi: 20 * Math.pow(2, (i0 + n - 1) / 12), name: mic.name || '' };
  }

  /**
   * takes: { L: { ir, peak, arrivalMs }, R: {...}, LR: {...} } (any may be missing), fs
   * opts.lowHz: lowest frequency the mic hears reliably (a phone's mic falls away below about 60 Hz);
   * nothing below it is called a problem.
   * opts.mic: { curve, name } the microphone's response, taken off the result (see micCorrection); frequencies the
   * graph does not cover are left alone and, at the ends, not tuned.
   * returns everything the result and detail screens draw.
   */
  function run(takes, fs, opts = {}) {
    const mc = micCorrection(opts.mic);
    const lowMic = Math.max(30, opts.lowHz || 30, mc ? mc.lo : 0);
    const hiHz = mc && mc.hi < 19000 ? mc.hi : 0;   // the graph stops here: no correction above it
    const chs = ['L', 'R', 'LR'].filter(k => takes[k]);
    const fr = {}, ph = {}, irv = {};
    chs.forEach(k => {
      const t = takes[k];
      fr[k] = DSP.response(t.ir, fs, t.peak, FREQS, { smooth: 6 });
      if (mc) fr[k] = fr[k].map((v, i) => v - mc.corr[i]);   // the mic's own response is not the room's
    });

    // the speaker's own lowest note (the higher of the two speakers): below it nothing is judged
    const spkLow = Math.max(0, ...['L', 'R'].filter(k => fr[k]).map(k => speakerLow(FREQS, fr[k])), chs.length && !fr.L && !fr.R ? speakerLow(FREQS, fr[chs[0]]) : 0);
    const lowHz = Math.max(lowMic, Math.min(200, spkLow));

    // put the two single speakers around 0 dB (200 Hz–2 kHz)
    const refs = ['L', 'R'].filter(k => fr[k]).map(k => mean(between(FREQS, fr[k], 200, 2000)));
    const ref = refs.length ? mean(refs) : mean(between(FREQS, fr[chs[0]], 200, 2000));
    chs.forEach(k => { fr[k] = fr[k].map(v => v - ref); });

    // phase and impulse are drawn against the first sound to arrive
    const first = Math.min(...chs.map(k => takes[k].arrivalMs));
    chs.forEach(k => {
      const t = takes[k], lagMs = t.arrivalMs - first, pre = Math.round(0.001 * fs);
      const start = Math.max(0, t.peak - pre - Math.round(lagMs / 1000 * fs));
      const sp = spectrum(t.ir, fs, start, Math.round(0.05 * fs), FREQS, 6);
      ph[k] = sp.map(([r, m]) => Math.atan2(m, r) * 180 / Math.PI);
      // 10 ms of impulse from 2 ms before the first arrival
      const s0 = t.peak - Math.round((lagMs + 2) / 1000 * fs), n = Math.round(0.010 * fs);
      irv[k] = Array.from({ length: n }, (_, i) => t.ir[s0 + i] || 0);
    });
    const irMax = Math.max(1e-12, ...chs.flatMap(k => irv[k].map(Math.abs)));
    chs.forEach(k => { irv[k] = irv[k].map(v => v / irMax); });

    const decay = decayTimes((takes.LR || takes.L || takes.R).ir, fs, (takes.LR || takes.L || takes.R).peak);
    const arrival = {}; chs.forEach(k => { arrival[k] = +(takes[k].arrivalMs - first).toFixed(3); });

    // ---------- problems ----------
    const issues = [];
    // peaks and dips on what both speakers do (power average of L and R, or L+R when singles are missing)
    const both = fr.L && fr.R ? FREQS.map((_, i) => 10 * Math.log10((Math.pow(10, fr.L[i] / 10) + Math.pow(10, fr.R[i] / 10)) / 2)) : fr.LR;
    const dev = deviation(FREQS, both, lowHz);
    // below PAIR_HZ the two speakers add up as one, so bass bulges are read on L+R when it was measured
    // (the tuner corrects the bass there too, with the same filters on both speakers)
    const pair = !!(fr.LR && fr.L && fr.R), top = hiHz ? Math.min(12000, hiHz) : 12000;
    const peaks = pair
      ? [...extremes(FREQS, deviation(FREQS, fr.LR, lowHz), 1, LIMITS.peakDb, lowHz, PAIR_HZ).map(p => ({ ...p, src: 'L+R' })),
        ...extremes(FREQS, dev, 1, LIMITS.peakDb, PAIR_HZ, top).map(p => ({ ...p, src: 'L, R' }))]
        .sort((a, b) => Math.abs(b.dev) - Math.abs(a.dev))
        .filter((p, i, all) => all.slice(0, i).every(k => Math.abs(Math.log2(k.f / p.f)) > 1 / 3))
      : extremes(FREQS, dev, 1, LIMITS.peakDb, lowHz, top).map(p => ({ ...p, src: 'L, R' }));
    peaks.slice(0, LIMITS.maxPeaks).forEach(p => {
      const [t, why] = peakText(p.f);
      issues.push({ kind: 'tune', t, target: ['L', 'R'], why,
        ev: `${p.src} 측정에서 ${fmtF(p.f)} 부근이 주변보다 약 ${r1(p.dev)} dB 높아요.`, fix: '자동 튜닝이 이 대역을 낮춰서 맞춰요.',
        mark: { tab: 'fr', f: p.f, band: [p.f / Math.pow(2, 1 / 6), p.f * Math.pow(2, 1 / 6)] }, f: p.f, db: p.dev });
    });
    if (fr.L && fr.R) {
      const d = mean(between(FREQS, fr.L, 200, 2000)) - mean(between(FREQS, fr.R, 200, 2000));
      if (Math.abs(d) > LIMITS.balanceDb) {
        const loud = d > 0 ? 'L' : 'R';
        issues.push({ kind: 'tune', t: d > 0 ? '왼쪽이 오른쪽보다 커요' : '오른쪽이 왼쪽보다 커요', target: [loud],
          why: '스피커 볼륨이나 거리 차이 때문일 수 있어요.', ev: `${loud}이 ${loud === 'L' ? 'R' : 'L'}보다 평균 ${r1(d)} dB 커요.`,
          fix: `자동 튜닝이 ${loud}을 ${r1(d)} dB 낮춰 맞춰요.`, mark: { tab: 'fr', f: 700, ch: loud }, db: d, type: 'balance' });
      }
    }
    let arrivalBad = false;
    if (takes.L && takes.R) {
      const dt = takes.R.arrivalMs - takes.L.arrivalMs;
      arrivalBad = Math.abs(dt) > LIMITS.arrivalMaxMs;
      if (!arrivalBad && Math.abs(dt) > LIMITS.arrivalMs) {
        const late = dt > 0 ? 'R' : 'L', early = late === 'R' ? 'L' : 'R', cm = Math.round(Math.abs(dt) / 1000 * C * 100);
        issues.push({ kind: 'tune', t: `${early === 'L' ? '왼쪽' : '오른쪽'} 소리가 먼저 도착해요`, target: [early],
          why: '듣는 자리가 한쪽 스피커에 더 가까워요.', ev: `${late} 소리가 ${early}보다 ${Math.abs(dt).toFixed(2)} ms(약 ${cm} cm) 늦게 도착해요.`,
          fix: `자동 튜닝이 ${early}을 ${Math.abs(dt).toFixed(2)} ms 늦춰 맞춰요. 의자를 가운데로 옮겨도 좋아요.`,
          mark: { tab: 'ir', ch: late }, ms: dt, type: 'arrival' });
      }
    }
    // bass dips: in the single speakers (room) or only when both play (the two speakers cancel each other there)
    const dips = extremes(FREQS, dev, -1, LIMITS.dipDb, lowHz, LIMITS.dipMaxHz).map(p => ({ ...p, src: 'L, R' }));
    if (fr.LR && fr.L && fr.R) extremes(FREQS, deviation(FREQS, fr.LR, lowHz), -1, LIMITS.dipDb, lowHz, LIMITS.dipMaxHz)
      .forEach(p => { if (dips.every(d => Math.abs(Math.log2(d.f / p.f)) > 1 / 3)) dips.push({ ...p, src: 'L+R' }); });
    dips.sort((a, b) => a.dev - b.dev);
    dips.slice(0, LIMITS.maxDips).forEach(p => {
      issues.push({ kind: 'phys', t: `${fmtF(p.f)} 근처 소리가 비어요`, target: ['seat'],
        why: p.src === 'L+R' ? '두 스피커 소리가 듣는 자리에서 겹쳐 서로 지워질 때 생겨요.' : '보통 벽이나 바닥에서 돌아온 소리와 겹쳐 서로 지워질 때 생겨요.',
        ev: `${p.src} 측정에서 ${fmtF(p.f)} 부근이 주변보다 약 ${r1(p.dev)} dB 낮아요.`,
        fix: 'EQ로 올려도 잘 채워지지 않아요. 스피커를 벽에서 20~30 cm 옮기거나 앉는 자리를 조금 바꿔 보세요.',
        mark: { tab: 'fr', f: p.f, band: [p.f / Math.pow(2, 1 / 6), p.f * Math.pow(2, 1 / 6)] }, f: p.f, db: p.dev });
    });
    const mid = median(decay.filter(d => d.f >= 500 && d.f <= 2000 && d.t != null).map(d => d.t));
    const bass = decay.filter(d => d.f <= 125 && d.t != null).sort((a, b) => b.t - a.t)[0];
    if (bass && bass.t > LIMITS.bassDecayS && (!(mid > 0) || bass.t > mid * LIMITS.bassDecayRatio)) {
      issues.push({ kind: 'phys', t: '저음 울림이 길게 남아요', target: ['seat'],
        why: '방이 저음을 오래 붙잡고 있어요. 물건이 적거나 벽이 딱딱한 방에서 흔해요.',
        ev: `${fmtF(bass.f)} 대역 소리가 사라지는 데 약 ${bass.t.toFixed(2)}초 걸려요${mid > 0 ? `. 중음은 ${mid.toFixed(2)}초예요` : ''}.`,
        fix: 'EQ로는 줄어들지 않아요. 러그, 커튼, 소파 같은 부드러운 물건을 두거나 스피커를 방 모서리에서 떼어 보세요.',
        mark: { tab: 'dc', f: bass.f }, t60: bass.t });
    }
    // tune problems first, then physical ones (numbers on the graphs follow this order)
    issues.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'tune' ? -1 : 1));
    return { freqs: FREQS, fr, ph, irv, irMs: 10, decay, arrival, arrivalBad, issues, ref, lowHz, lowMic, spkLow: Math.round(spkLow), hiHz, mic: mc ? mc.name : '' };
  }

    // the problem shown when the swap is confirmed (put first among the things to change by hand)
  function polarityIssue() {
    return { kind: 'phys', t: '한쪽 스피커 선의 +와 −가 바뀐 것 같아요', target: ['L', 'R'], polarity: true,
      why: '두 스피커가 서로 반대로 움직여서, 같이 틀면 저음이 지워져요.',
      ev: '두 스피커를 같이 틀었을 때 50~200 Hz 저음이 한 대씩 틀 때보다 작아요.',
      fix: '한쪽 스피커(또는 앰프)의 빨간 선(+)과 검은 선(−)을 바꿔 꽂은 뒤 다시 측정해 주세요.' };
  }

  return { run, LIMITS, FREQS, deviation, extremes, decayTimes, micCorrection, speakerLow, polaritySuspect, polarityConfirmed, polarityIssue };
})();
if (typeof module !== 'undefined') module.exports = ANALYSIS;
