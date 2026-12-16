// Verification harness: loads the app's pure modules and simulates a room with image sources.
const fs = require('fs');
const UI = process.env.UIROOT || require('path').join(__dirname, '..', 'ui');
const src = ['dsp.js', 'sync.js', 'measure.js', 'analysis.js', 'tune.js', 'console-map.js'].map(f => fs.readFileSync(UI + '/' + f, 'utf8')).join('\n');
const M = new Function(src + '\nreturn { DSP, SYNC, MEASURE, ANALYSIS, TUNER, CONSOLE };')();
const { DSP, SYNC } = M;
const FS = 48000;
let seed = 1;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const gauss = () => { let u = 0; while (!u) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
// ---- room: shoebox image sources (frequency-independent wall absorption) + diffuse exponential tail ----
function roomIR({ room = [5, 4, 2.7], src, mic, beta = 0.8, order = 8, rt60 = 0.45, len = 0.6, diffuse = 0.02, fs = FS }) {
  const n = Math.round(len * fs), h = new Float64Array(n), c = 343;
  const [Lx, Ly, Lz] = room;
  const img = (q, s, L) => q % 2 === 0 ? q * L + s : (q + 1) * L - s;
  for (let a = -order; a <= order; a++) for (let b = -order; b <= order; b++) for (let d = -order; d <= order; d++) {
    const k = Math.abs(a) + Math.abs(b) + Math.abs(d); if (k > order) continue;
    const x = img(a, src[0], Lx), y = img(b, src[1], Ly), z = img(d, src[2], Lz);
    const r = Math.hypot(x - mic[0], y - mic[1], z - mic[2]), t = r / c * fs;
    if (t >= n - 20) continue;
    const g = Math.pow(beta, k) / r;
    // fractional delay with a short windowed sinc
    const i0 = Math.floor(t), fr = t - i0;
    for (let j = -8; j <= 8; j++) { const idx = i0 + j; if (idx < 0 || idx >= n) continue; const x0 = j - fr, s = x0 === 0 ? 1 : Math.sin(Math.PI * x0) / (Math.PI * x0), w = 0.5 + 0.5 * Math.cos(Math.PI * x0 / 9); h[idx] += g * s * w; }
  }
  // diffuse tail after the early part
  const r0 = Math.hypot(src[0] - mic[0], src[1] - mic[1], src[2] - mic[2]), t0 = Math.round((r0 / c + 0.02) * fs), A = diffuse / r0;
  for (let i = t0; i < n; i++) h[i] += A * gauss() * Math.exp(-6.91 * (i - t0) / fs / rt60);
  return h;
}
function hp2(fc, q = 0.707) { const w = 2 * Math.PI * fc / FS, al = Math.sin(w) / (2 * q), c = Math.cos(w), a0 = 1 + al; return { b: [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0], a: [1, -2 * c / a0, (1 - al) / a0] }; }
function lp2(fc, q = 0.707) { const w = 2 * Math.PI * fc / FS, al = Math.sin(w) / (2 * q), c = Math.cos(w), a0 = 1 + al; return { b: [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0], a: [1, -2 * c / a0, (1 - al) / a0] }; }
// speaker: band limits + its own bumps
function speakerIR({ hp = 55, lp = 20000, bumps = [[150, 2, 1.5], [2500, 3, 2], [8000, -3, 1.2]], len = 0.05 }) {
  let x = new Float64Array(Math.round(len * FS)); x[0] = 1;
  const fl = [hp2(hp), hp2(hp)].concat(lp < 20000 ? [lp2(lp)] : []).concat(bumps.map(([f, g, q]) => DSP.peaking(FS, f, g, q)));
  fl.forEach(f => { x = DSP.filt(x, f); });
  return x;
}
function conv(a, b) {
  let N = 1; while (N < a.length + b.length) N <<= 1;
  const ar = new Float64Array(N), ai = new Float64Array(N), br = new Float64Array(N), bi = new Float64Array(N);
  ar.set(a); br.set(b); DSP.fft(ar, ai); DSP.fft(br, bi);
  for (let k = 0; k < N; k++) { const r = ar[k] * br[k] - ai[k] * bi[k], i = ar[k] * bi[k] + ai[k] * br[k]; ar[k] = r; ai[k] = i; }
  DSP.fft(ar, ai, true); return ar.subarray(0, a.length + b.length - 1);
}
// EQ plan applied to a channel (what Equalizer APO would do)
function eqIR(ch, preamp = 0) {
  if (!ch) return null;
  const d = Math.round((ch.delay || 0) / 1000 * FS);
  let x = new Float64Array(Math.round(0.08 * FS) + d); x[d] = Math.pow(10, ((ch.gain || 0) + preamp) / 20);
  ch.filters.forEach(f => { x = DSP.filt(x, DSP.peaking(FS, f.f, f.g, f.q)); });
  return x;
}
// program, the same layout as build_program in audio.rs (sync chirps from the left speaker only)
const HW = 32;
const SWEEP_SECS = 5, LEAD = 0.5, NOISE = 2, TAIL = 1.5, GAP = 0.7, PRE = 0.5, EXTRA = 0.6;
function program(phases, amp = 0.25, sync = true) {
  const secs = (s) => Math.round(s * FS), sw = DSP.sweep(FS, SWEEP_SECS, 20, 20000, amp), ch = sync ? SYNC.chirp(FS, amp) : [];
  const segs = [{ kind: 'lead', phase: '', start: 0, len: secs(LEAD) }]; let pos = secs(LEAD);
  const push = (kind, phase, len) => { segs.push({ kind, phase, start: pos, len }); pos += len; };
  if (sync) { push('sync', 'start', ch.length); push('gap', 'start', secs(GAP)); }
  phases.forEach(p => { if (p === 'noise') push('noise', p, secs(NOISE)); });
  phases.filter(p => p !== 'noise').forEach(p => { if (sync) { push('sync', p, ch.length); push('gap', p, secs(PRE)); } push('sweep', p, sw.length); push('tail', p, secs(TAIL)); });
  if (sync) { push('sync', 'end', ch.length); push('gap', 'end', secs(GAP)); }
  const L = new Float64Array(pos), R = new Float64Array(pos);
  segs.filter(s => s.kind === 'sync').forEach(s => L.set(ch, s.start));
  segs.filter(s => s.kind === 'sweep').forEach(s => { if (s.phase !== 'R') L.set(sw, s.start); if (s.phase !== 'L') R.set(sw, s.start); });
  return { L, R, layout: { out_rate: FS, in_rate: FS, total: pos, segs, sweep_amp: amp } };
}
// record: acoustic sum, then the mic's own clock/rate/noise; optional burst, drive (speaker overload), dropout
function record(prog, irL, irR, { ppm = 0, inRate = FS, lead = 3000, noiseDb = -70, drive = 0, burst = null, dropMs = 0, dropSeg, dropPh, dropOff } = {}) {
  const sat = (x) => drive ? x.map(v => Math.tanh(v * drive) / drive) : x;
  const a = conv(sat(prog.L), irL), b = conv(sat(prog.R), irR);
  const n = prog.layout.total + Math.round(EXTRA * FS), ac = new Float64Array(n);
  for (let i = 0; i < n; i++) ac[i] = (a[i] || 0) + (b[i] || 0);
  if (burst) { const t = prog.layout.segs.find(s => s.kind === 'tail' && s.phase === burst); for (let i = 0; i < 4000; i++) ac[t.start + t.len - 12000 + i] += 0.05 * Math.sin(i * 0.3); }
  const ratio = inRate / FS * (1 + ppm * 1e-6), m = Math.floor(n * ratio) + lead, rec = new Float32Array(m), nA = Math.pow(10, noiseDb / 20);
  const fc0 = Math.min(1, 1 / ratio) * 0.97, sincw = (x) => { const a = Math.PI * x * fc0; const w = 0.42 + 0.5 * Math.cos(Math.PI * x / HW) + 0.08 * Math.cos(2 * Math.PI * x / HW); return (x === 0 ? 1 : Math.sin(a) / a) * w; };
  let dropAt = -1, drop = 0;
  if (dropMs) { const s = prog.layout.segs.find(s => s.kind === (dropSeg || 'tail') && s.phase === (dropPh || 'L')); dropAt = Math.round((s.start + (dropOff || 0.5) * s.len) * ratio) + lead; drop = Math.round(dropMs / 1000 * inRate); }
  for (let j = 0, o = 0; j < m; j++, o++) {
    if (dropAt >= 0 && j === dropAt) o += drop;      // samples the mic lost
    const t = (o - lead) / ratio, i = Math.floor(t), f = t - i;
    let v = 0;
    if (i >= 0 && i + 1 < n) { if (ratio === 1 && f === 0) v = ac[i]; else for (let k = -HW + 1; k <= HW; k++) { const x = k - f, ii = i + k; if (ii < 0 || ii >= n) continue; v += ac[ii] * sincw(x) * fc0; } }
    rec[j] = v + nA * gauss();
  }
  return rec;
}
const FREQS = M.ANALYSIS.FREQS;
// the true response the app should read, from the true IR, read exactly as the app reads it
function truthFR(ir) { const p = DSP.peakIndex(ir, ir.length); return { db: DSP.response(ir, FS, p, FREQS, { smooth: 6 }), peak: p }; }
module.exports = { M, FS, roomIR, speakerIR, conv, eqIR, program, record, truthFR, FREQS, setSeed: (s) => { seed = s; }, hp2 };
