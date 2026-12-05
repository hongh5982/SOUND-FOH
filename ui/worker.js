// ---- The analysis worker: the heavy sums of a measurement, away from the screen ----
// bridge.js builds it from dsp.js, analysis.js, sync.js, measure.js and this file (newest copies, see index.html).
// Messages: { id, op, args } -> { id, r } or { id, err }. Typed arrays in the answer are moved, not copied.
self.onmessage = (e) => {
  const { id, op, args } = e.data;
  try {
    let r;
    if (op === 'take') r = MEASURE.take(...args);
    else if (op === 'run') r = ANALYSIS.run(...args);
    else throw new Error('unknown op ' + op);
    const moved = [];
    const walk = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 4) return;
      if (ArrayBuffer.isView(o)) { if (!moved.includes(o.buffer)) moved.push(o.buffer); return; }
      Object.values(o).forEach(v => walk(v, depth + 1));
    };
    if (op === 'take') walk(r, 0);
    self.postMessage({ id, r }, moved);
  } catch (err) {
    self.postMessage({ id, err: String(err && err.message || err) });
  }
};
