// Connects the screens (app.html) to the audio engine, Equalizer APO and the app's files.
// Runs only inside the Sound FOH app (window.__TAURI__); the screens alone do not measure anything.
(() => {
  const T = window.__TAURI__;
  if (!T || !T.core) return;
  const invoke = T.core.invoke;
  const devId = {};          // screen id -> engine id
  let tone = null;           // running test signal: 'alt' | 'both' | null
  let meterOn = null, polling = false;
  let noiseDb = null, quietSince = 0;   // room noise the mic hears, see meters
  const TAKE = { on: false, layout: null, played: 0, done: false, err: null, meter: -120, t0: 0, busy: false, finishing: false };

  const LOOPBACK = /stereo ?mix|스테레오 ?믹스|what ?u ?hear|loopback|wave ?out|루프백/i;
  const phoneMic = () => S.type === 'phone';  // the phone records in its browser (src-tauri/phone, ui/sync.js)
  const chIndex = () => S.ch === 'Mono' ? 0 : S.ch ? Math.max(0, parseInt(S.ch.replace(/\D/g, ''), 10) - 1) : -1;

  function note(msg) {
    const body = document.querySelector('#main .body') || document.querySelector('#main');
    if (!body) return;
    let p = body.querySelector('.engine-err');
    if (!p) { p = document.createElement('p'); p.className = 'engine-err'; p.style.cssText = 'color:#ff5a52;font-size:14px;margin:12px 0 0;line-height:1.5'; body.appendChild(p); }
    p.textContent = msg;
  }

  // ---------- devices ----------
  async function loadDevices() {
    try {
      const list = await invoke('list_devices');
      OUTPUTS.length = 0; INPUTS.length = 0;
      list.outputs.forEach((d, i) => {
        const id = 'o' + i; devId[id] = d.id;
        OUTPUTS.push({ id, name: d.name, def: !!d.is_default, sub: `${d.channels}채널 · ${d.sample_rate / 1000} kHz${d.is_default ? ' · 기본' : ''}` });
      });
      // loopback inputs ("스테레오 믹스") hear the speakers directly, not the room, so they can't measure anything
      list.inputs.filter(d => !LOOPBACK.test(d.name)).forEach((d, i) => {
        const id = 'i' + i; devId[id] = d.id;
        const ch = d.channels > 1 ? Array.from({ length: d.channels }, (_, k) => 'Input ' + (k + 1)) : ['Mono'];
        INPUTS.push({ id, name: d.name, sub: `입력 ${d.channels}개 · ${d.sample_rate / 1000} kHz${d.is_default ? ' · 기본' : ''}`, ch });
      });
      // a device that vanished since the last pick is cleared so the screen asks again
      if (S.out && !devId[S.out]) S.out = null;
      if (S.inp && !devId[S.inp]) { S.inp = null; S.ch = null; }
      render();
    } catch (e) { note('장치 목록을 불러오지 못했어요: ' + e); }
  }

  // ---------- keep test signal and meter in step with the screen ----------
  const toneVol = () => Math.max(0, Math.min(1, ((tone === 'both' ? S.outLvl : S.outVol) || 0) / 100));

  async function sync() {
    const k = key();
    const want = !devId[S.out] ? null : k === 'output' && S.tone ? 'alt' : k === 'level' && S.lvlOn ? 'both' : null;
    if (want !== tone) {
      tone = want;
      if (!want) invoke('tone_stop');
      else {
        try { await invoke('tone_start', { device: devId[S.out], volume: toneVol(), both: want === 'both' }); }
        catch (e) { tone = null; S.tone = false; S.lvlOn = false; render(); note('소리를 낼 수 없어요: ' + e); }
      }
    }

    const ch = chIndex();
    const wantMeter = !['input', 'level'].includes(k) ? null
      : phoneMic() ? (S.phoneLinked ? 'phone' : null)
      : devId[S.inp] && ch >= 0 ? `${S.inp}:${ch}` : null;
    if (wantMeter !== meterOn) {
      const was = meterOn;
      if (wantMeter) noiseDb = null;   // another mic hears another room noise
      meterOn = wantMeter;
      if (!wantMeter) { if (was !== 'phone') invoke('meter_stop'); }
      else if (wantMeter === 'phone') { if (was) invoke('meter_stop'); }
      else {
        try { await invoke('meter_start', { device: devId[S.inp], channel: ch }); }
        catch (e) { meterOn = null; note('마이크를 열 수 없어요: ' + e); }
      }
    }

    // leaving the run screen or pressing stop ends the take
    if (TAKE.on && !active() && RUN.sub !== 'done') { TAKE.on = false; invoke('measure_stop'); if (TAKE.phone) invoke('phone_cancel'); }
    if (CHECK.on && !tuneAlive()) { CHECK.on = false; invoke('measure_stop'); if (CHECK.rid) invoke('phone_cancel'); }
    keepProfiles();
  }

  // the screen re-renders often; check the audio after each render
  const baseRender = render;
  render = function () { baseRender.apply(this, arguments); sync(); phoneLowNote(); macEqNote(); kick(); };
  // main menu on Mac: the correction rests while the Mac plays through another output (headphones, AirPods...)
  let macEqAt = 0;
  function macEqNote() {
    if (!MAC || key() !== 'menu') return;
    const dev = devId[S.out]; if (!dev) return;
    if (Date.now() - macEqAt > 5000) { macEqAt = Date.now(); eapoStatus(dev).then(() => { if (key() === 'menu') showMacEq(dev); }).catch(() => {}); }
    showMacEq(dev);
  }
  function showMacEq(dev) {
    const st = EAPO.st[dev];
    if (st && st.mac && st.enabled && !st.active && !st.error)
      note('Mac의 소리 출력이 다른 장치로 바뀌어서 보정이 쉬고 있어요. 메뉴 막대의 소리 아이콘에서 측정한 스피커를 고르면 다시 걸려요.');
  }
  // result screen: say why the lowest bass isn't judged with a phone
  function phoneLowNote() {
    if (key() !== 'result' || !phoneMic() || !ANA || !((ANA.lowMic || ANA.lowHz) > 30)) return;
    const body = document.querySelector('#main .body') || document.querySelector('#main');
    if (!body || body.querySelector('.phone-low')) return;
    const p = document.createElement('p');
    p.className = 'phone-low';
    p.style.cssText = 'color:#8a8a8a;font-size:14px;line-height:1.5;margin:12px 0 0';
    p.textContent = `휴대폰 마이크는 ${ANA.lowMic || ANA.lowHz} Hz 아래의 아주 낮은 저음을 정확히 듣지 못해서, 그 아래는 문제 찾기와 튜닝에서 뺐어요.`;
    body.appendChild(p);
  }

  // ---------- meters ----------
  // Room noise is learned while no test sound plays (input screen, or the level screen before
  // "테스트 신호 재생"). The level screen then judges the mic by how far the sound rises above it.
  const ENOUGH_DB = 25, LOW_DB = 12;   // the measurement itself passes at 12 dB above the noise (QUIET_SNR)
  function learnNoise(peak) {
    if (tone) { quietSince = 0; return; }
    const now = Date.now();
    if (!quietSince) quietSince = now;
    if (now - quietSince < 500 || peak <= -119) return;   // let the speaker's tail die out first
    noiseDb = noiseDb == null ? peak : noiseDb * 0.9 + peak * 0.1;
  }
  // a phone's mic comes in much quieter than a wired one and its gain can't be changed,
  // so its bar is lifted until the room noise shows near the bottom (display only)
  const showBoost = (id) => meterOn === 'phone' ? (noiseDb == null ? 0 : Math.max(0, Math.min(30, -50 - noiseDb)))
    : id === 'inLvl' ? S.gain || 0 : 0;
  const MAC_MIC = '마이크에서 소리가 전혀 오지 않아요. 시스템 설정 → 개인정보 보호 및 보안 → 마이크에서 Sound FOH를 켜 주세요. 이미 켜져 있으면 껐다 켠 뒤 Sound FOH를 다시 열어 주세요.';
  function meterLoop(id, label) {
    let shown = -120, zeroSince = 0;
    loop(async () => {
      if (polling || !meterOn) return;
      polling = true;
      try {
        const peak = await invoke(meterOn === 'phone' ? 'phone_level' : 'meter_level');   // dBFS since the last poll
        const live = meterOn !== 'phone' || PH.connected;
        if (live) learnNoise(peak);
        // exact silence from a wired mic on Mac: macOS is holding the mic back from Sound FOH
        if (MAC && meterOn !== 'phone' && peak <= -119) {
          if (!zeroSince) zeroSince = Date.now();
          else if (Date.now() - zeroSince > 3000) note(MAC_MIC);
        } else zeroSince = 0;
        const db = Math.min(0, peak + showBoost(id));
        shown = Math.max(db, shown - 2.5);          // fast up, slow down
        if (!live) setLvl(id, -120, '', '휴대폰 연결이 끊겼어요');
        else setLvl(id, shown, ...label(shown, peak));
      } catch (e) { note(String(e)); }
      polling = false;
    });
  }
  startInMeter = function () {
    if (phoneMic() ? !S.phoneLinked : !S.ch) return;
    sync();
    meterLoop('inLvl', (db, peak) => peak >= -1 ? ['clip', '너무 커요']
      : phoneMic() ? ['', '방 소음']
      : db < -60 ? ['', '소리가 거의 없어요'] : ['', `${Math.round(db)} dB`]);
  };
  startLvMeter = function () {
    sync();
    meterLoop('lvLvl', (db, peak) => {
      if (peak >= -1) return ['clip', '너무 커요, 줄여 주세요'];
      if (!tone || S.outLvl <= 0) return ['', '천천히 올려 보세요'];
      if (noiseDb == null) return !phoneMic() && db < -60 ? ['', '출력 레벨을 조금 올려 주세요'] : ['', `${Math.round(db)} dB`];
      const rise = peak - noiseDb;
      return rise >= ENOUGH_DB ? ['ok', '충분해요, 더 올리지 않아도 돼요']
        : rise >= LOW_DB ? ['', '측정할 수 있어요'] : ['', '출력 레벨을 조금 올려 주세요'];
    });
  };

  // sliders change the running signal right away
  document.addEventListener('input', (e) => {
    const id = e.target && e.target.id;
    if ((id === 'outVol' && tone === 'alt') || (id === 'outLvl' && tone === 'both')) invoke('tone_volume', { volume: toneVol() });
  });

  // ---------- phone as the mic: link by QR code, then record on the phone ----------
  const PH = { link: null, err: '', connected: false, state: '', perr: '', seen: 0, busy: false, starting: null, net: null, waitSince: 0 };
  // a phone's mic hears little below about 60 Hz, so that range is left out of the problems and the tuning
  const PHONE_LOW_HZ = 60;
  // the chosen mic's own response (ui/mic-curves.js), taken off the measurement; none for 'other' or a model without a graph
  const micCurve = () => {
    const M = typeof MIC_CURVES !== "undefined" ? MIC_CURVES : null;   // a top-level const is not a window property
    if (!M || S.type === 'other' || !S.model) return null;
    const id = M.map[`${S.modelBrand}|${S.model}`];
    return id && M.curves[id] ? { curve: M.curves[id], name: `${S.modelBrand} ${S.model}` } : null;
  };
  const micOpts = () => Object.assign(phoneMic() ? { lowHz: PHONE_LOW_HZ } : {}, { mic: micCurve() });
  const PHONE_GONE = '휴대폰과 연결이 끊겼어요. 휴대폰의 Sound FOH 화면이 켜져 있는지, PC와 같은 Wi‑Fi인지 확인해 주세요.';
  // opens the phone page on the PC (once) and gets the address for the QR code
  function phoneOpen(fresh) {
    if (PH.starting && !fresh) return PH.starting;
    PH.waitSince = performance.now();
    setTimeout(() => { if (key() === 'input' && phoneMic() && !S.phoneLinked) render(); }, 20500);  // shows the help after 20 s
    invoke('phone_network').then(n => { PH.net = n; if (key() === 'input' && phoneMic()) render(); }).catch(() => {});
    PH.starting = invoke('phone_start', { fresh: !!fresh }).then(l => { PH.link = l; PH.err = ''; }).catch(e => { PH.err = String(e); PH.starting = null; });
    return PH.starting.then(() => { if (key() === 'input' && phoneMic() && !S.phoneLinked) render(); });
  }
  // the QR code on the input screen is the real one (the screen shows a sample one without the app)
  qrSVG = function () {
    if (!PH.link || !PH.link.qr) return '<div class="qr"></div>';
    return PH.link.qr.replace(/<\?xml[^>]*>/, '').replace('<svg', '<svg class="qr" role="img" aria-label="휴대폰 연결용 QR 코드"');
  };
  // the PC's Wi‑Fi name, next to the QR code, so the phone can join the same network
  window.phoneNet = function () {
    if (!PH.net) return '';
    if (PH.net.kind === 'wifi' && PH.net.name) return `<p class="phnet">PC Wi‑Fi: <b>${esc(PH.net.name)}</b><br>휴대폰도 이 Wi‑Fi에 연결해 주세요.</p>`;
    if (PH.net.kind === 'wired') return '<p class="phnet">PC는 랜선으로 연결돼 있어요. 휴대폰은 같은 공유기의 Wi‑Fi에 연결해 주세요.</p>';
    return '';
  };
  // the line under the steps: what the PC is waiting for, and the address to type when the camera can't read the code
  window.phoneWait = function () {
    if (PH.err) return `<p class="engine-err" style="color:#ff5a52;font-size:14px;line-height:1.5">${esc(PH.err)}</p>`;
    if (!PH.link) return '<p class="phwait">연결을 준비하는 중…</p>';
    const msg = PH.connected && PH.state === 'error' ? `휴대폰: ${esc(PH.perr)}`
      : PH.connected ? '휴대폰이 연결됐어요. 휴대폰에서 ‘마이크 켜기’를 눌러 주세요.'
      : '휴대폰을 기다리는 중…';
    // after 20 seconds without the phone, a short list of what usually goes wrong
    const stuck = !PH.connected && PH.waitSince && performance.now() - PH.waitSince > 20000
      ? `<div class="phhelp"><p>휴대폰이 안 붙으면 이것부터 확인해 주세요.</p><ul>
          <li>휴대폰 Wi‑Fi 이름이 ${PH.net && PH.net.name ? `‘<b>${esc(PH.net.name)}</b>’` : 'PC와 같은 것'}인지 (끝의 _5G, _2.4G도 같아야 해요)</li>
          <li>휴대폰의 모바일 데이터를 잠깐 끄고 QR을 다시 찍어 주세요</li>
          <li>카페·회사 Wi‑Fi는 기기끼리 연결을 막은 경우가 많아요</li></ul></div>` : '';
    return `<p class="phwait">${msg}</p>${stuck}<p class="phurl">카메라로 안 되면 휴대폰 브라우저에 직접 입력: <b>${esc(PH.link.url)}</b></p>`;
  };
  async function phonePoll() {
    if (!phoneMic() || PH.busy) return;
    if (!PH.link && !PH.err) phoneOpen();
    PH.busy = true;
    try {
      const st = await invoke('phone_status');
      const before = `${PH.connected}|${PH.state}|${PH.perr}`;
      PH.connected = st.connected; PH.state = st.state; PH.perr = st.error;
      if (st.connected) PH.seen = performance.now();
      const ready = st.connected && st.state !== 'idle' && st.state !== 'error';
      if (key() === 'input' && !S.phoneLinked) {
        if (ready) { S.phoneLinked = true; render(); startInMeter(); }
        else if (before !== `${PH.connected}|${PH.state}|${PH.perr}`) render();
      }
    } catch (e) { /* the app is closing */ }
    PH.busy = false;
  }
  setInterval(phonePoll, 400);
  // "연결 끊기": a new key, so the phone has to scan the new QR code
  window.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-act="unlink"]');
    if (!b || !phoneMic()) return;
    PH.link = null; PH.connected = false; PH.state = ''; PH.net = null;
    phoneOpen(true);
  }, true);

  // tells the phone to record and waits until it does
  async function phoneBegin(live) {
    const id = await invoke('phone_record');
    const t0 = performance.now();
    for (;;) {
      await wait(100);
      if (!live()) { invoke('phone_cancel'); return 0; }
      const st = await invoke('phone_status');
      if (st.rec_id === id && st.state === 'rec') return id;
      if (performance.now() - t0 > 5000) {
        invoke('phone_cancel');
        throw new Error('휴대폰이 녹음을 시작하지 못했어요. 휴대폰의 Sound FOH 화면이 켜져 있는지 확인해 주세요.');
      }
    }
  }
  // the sound is over: the phone stops and sends its recording
  async function phoneCollect(id, live) {
    await invoke('phone_end', { id });
    const t0 = performance.now();
    for (;;) {
      await wait(150);
      if (!live()) { invoke('phone_cancel'); return null; }
      const st = await invoke('phone_status');
      if (st.take_id === id) {
        const buf = await invoke('phone_take');
        return { data: new Float32Array(buf), rate: st.take_rate };
      }
      if (!st.connected && performance.now() - PH.seen > 6000) throw new Error(PHONE_GONE);
      if (performance.now() - t0 > 60000) throw new Error('휴대폰에서 녹음 파일이 오지 않아요. 다시 측정해 주세요.');
    }
  }

  // ---------- measurement ----------
  // One take plays room noise, then each sweep with a quiet tail, while recording the mic.

  function fail(msg) {
    TAKE.on = false; invoke('measure_stop');
    if (TAKE.phone) invoke('phone_cancel');
    RUN.sub = 'stopped'; stopLoop(); render(); note(msg);
  }

  // the take's settings: the phone records by itself, so the PC only plays. Every take carries the short sync
  // chirps (start, before each sweep, end): they line the recording up with the speakers' clock, also for a USB
  // mic whose clock runs a little off the speakers' (ui/sync.js)
  const takeArgs = (phases) => phoneMic()
    ? { output: devId[S.out], input: '', channel: 0, phases, level: Math.max(0, Math.min(1, S.outLvl / 100)), sync: true }
    : { output: devId[S.out], input: devId[S.inp], channel: chIndex(), phases, level: Math.max(0, Math.min(1, S.outLvl / 100)), sync: true };
  const micReady = () => phoneMic() ? PH.connected && PH.state !== 'idle' && PH.state !== 'error' : devId[S.inp] && chIndex() >= 0;

  async function startTake(list, quick) {
    if (!devId[S.out] || !micReady()) return fail(phoneMic() ? PHONE_GONE : '출력 장치와 마이크를 먼저 골라 주세요.');
    Object.assign(TAKE, { on: true, layout: null, played: 0, done: false, err: null, meter: -120, t0: performance.now(), busy: false, finishing: false, noisePeak: -120, phone: phoneMic(), rid: 0 });
    try {
      await clearCorrection();      // measure the speakers as they are, without Sound FOH's correction
      if (!quick) await countdown('측정 시작까지');
      if (!TAKE.on) return;
      if (TAKE.phone) TAKE.rid = await phoneBegin(() => TAKE.on);
      if (!TAKE.on) return;
      TAKE.layout = await invoke('measure_start', takeArgs(list));
      TAKE.t0 = performance.now();
      if (key() === 'run' && active()) loop(runTick);
    } catch (e) { fail('측정을 시작할 수 없어요: ' + e); }
  }

  // a full run: room noise, L, R (one pass each; the movement check is done by the tuning's check measurement).
  // quick: the extra L+R take when the analysis suspects swapped speaker wires (no countdown)
  startRun = function (list, retry, quick) {
    if (retry) RUN.round++; else { resetRun(); resetTune(); Object.keys(TAKES).forEach(k => delete TAKES[k]); }
    RUN.queue = list; RUN.qi = 0; RUN.accepted = false;
    list.forEach(k => Object.assign(RUN.res[k], { state: 'wait', peak: -99, clip: false, event: false, db: null, snr: null, fr: null, shake: false }));
    S.step = STEPS.indexOf('run'); S.reached = Math.max(S.reached, S.step);
    RUN.sub = 'gap'; RUN.prog = 0;
    TAKE.layout = null;
    render();
    startTake(list, quick);
  };
  // "이어서 측정" starts a new take from the step that was stopped (room noise is checked again)
  beginPhase = function () {
    // a stopped take is never analysed, so every sweep without a result is measured again
    const rest = SWEEPS.filter(k => RUN.queue.includes(k) && !RUN.res[k].fr);
    startRun(['noise', ...rest], true);
  };

  function poll() {
    if (TAKE.busy) return;
    TAKE.busy = true;
    Promise.all([invoke('measure_status'), invoke(TAKE.phone ? 'phone_level' : 'meter_level')]).then(([st, m]) => {
      TAKE.played = st.played; TAKE.done = st.done; TAKE.err = st.error; TAKE.offset = st.offset;
      TAKE.meter = m;
    }).catch(e => { TAKE.err = String(e); }).finally(() => { TAKE.busy = false; });
  }

  runTick = function () {
    if (!active() || !TAKE.on || !TAKE.layout || TAKE.finishing) return;
    poll();
    const L = TAKE.layout, el = performance.now() - TAKE.t0;
    if (TAKE.err) return fail(TAKE.err);
    if (TAKE.phone && !PH.connected && performance.now() - PH.seen > 4000) return fail(PHONE_GONE);
    if (TAKE.played === 0 && el > 4000) return fail('스피커로 소리를 보낼 수 없어요. 출력 장치를 확인해 주세요.');
    if (TAKE.played >= L.total && !TAKE.done && el > L.total / L.out_rate * 1000 + 4000) return fail('마이크 소리가 들어오지 않아요. 입력 장치를 확인해 주세요.');
    if (TAKE.done) return TAKE.phone ? finishPhone() : finish();

    // where in the program are we?
    const pos = TAKE.played, seg = shownSeg(L, pos);
    const qi = seg.kind === 'lead' ? 0 : passIndex(L, seg);
    const sub = seg.kind === 'noise' ? 'noise' : seg.kind === 'sweep' ? 'sweep' : 'gap';
    const prog = Math.min(1, Math.max(0, (pos - seg.start) / seg.len));
    const changed = qi !== RUN.qi || sub !== RUN.sub;
    RUN.qi = qi; RUN.sub = sub; RUN.prog = sub === 'gap' ? 0 : prog;
    // a speaker can be in the queue twice: its row is 'done' once an earlier pass has finished
    const curKey = RUN.queue[qi];
    const doneKeys = new Set(RUN.queue.slice(0, qi).concat(seg.kind === 'tail' ? [curKey] : []));
    [...new Set(RUN.queue)].forEach(k => {
      RUN.res[k].state = k === curKey && seg.kind !== 'tail' && sub !== 'gap' ? 'run' : doneKeys.has(k) ? 'done' : 'wait';
    });
    if (sub === 'sweep') RUN.f = 20 * Math.pow(1000, prog);
    if (changed) return render();

    // live readouts
    const pg = $('#pg'); if (pg) pg.style.width = RUN.prog * 100 + '%';
    if (sub === 'sweep') {
      const fq = $('#fq'); if (fq) fq.innerHTML = fmtHz(RUN.f);
      const mk = $('#bdMk'); if (mk) mk.style.left = prog * 100 + '%';
      const bf = $('#bdFill'); if (bf) bf.style.width = prog * 100 + '%';
    }
    const db = Math.min(0, TAKE.meter);
    if (sub === 'noise') TAKE.noisePeak = Math.max(TAKE.noisePeak, db);
    // "잘 들어와요" when the sweep stands above the room noise heard a moment ago, however quiet the mic is
    const floor = TAKE.noisePeak > -120 ? TAKE.noisePeak : -60;
    const txt = db >= -1 ? '찌그러졌어요' : sub === 'noise' ? (db > -45 ? '조금 시끄러워요' : '조용해요')
      : sub === 'sweep' ? (db < floor + 10 ? '소리가 작아요' : '잘 들어와요') : '쉬는 중';
    setLvl('lvl', db, db >= -1 ? 'clip' : sub === 'noise' && db > -45 ? 'high' : '', txt);
  };

  // which queue entry a segment belongs to: the n-th pass of its speaker
  // (sweep and tail belong to the sweep they follow; sync and gap belong to the sweep that comes next)
  function passIndex(L, seg) {
    const occ = [];
    RUN.queue.forEach((k, i) => { if (k === seg.phase) occ.push(i); });
    if (!occ.length) return 0;
    const sw = L.segs.filter(s => s.kind === 'sweep' && s.phase === seg.phase);
    let n;
    if (seg.kind === 'sweep' || seg.kind === 'tail') { n = 0; sw.forEach((s, j) => { if (s.start <= seg.start) n = j; }); }
    else { n = sw.findIndex(s => s.start >= seg.start); if (n < 0) n = Math.max(0, sw.length - 1); }
    return occ[Math.min(n, occ.length - 1)];
  }

  // a phone take's sync chirps: the first counts as the start (lead), the last as the end (last tail);
  // the one before a sweep is the pause before that sweep
  function shownSeg(L, pos) {
    const seg = L.segs.find(s => pos < s.start + s.len) || L.segs[L.segs.length - 1];
    if (seg.phase === 'start') return L.segs[0];
    if (seg.phase === 'end') return L.segs.filter(s => s.kind === 'tail').pop() || seg;
    return seg;
  }

  async function finishPhone() {
    TAKE.finishing = true;
    RUN.queue.forEach(k => { RUN.res[k].state = 'done'; });
    RUN.sub = 'xfer'; RUN.prog = 0; stopLoop(); render();
    const L = TAKE.layout;
    let got;
    try {
      got = await phoneCollect(TAKE.rid, () => TAKE.on && RUN.sub === 'xfer');
      if (!got) return;
    } catch (e) {
      return fail(errText(e));
    } finally {
      invoke('measure_stop');
    }
    TAKE.on = false;
    await afterTake(got.data, got.rate, L);
  }

  async function finish() {
    TAKE.finishing = true;
    RUN.queue.forEach(k => { RUN.res[k].state = 'done'; });
    RUN.sub = 'done'; stopLoop(); render();
    const L = TAKE.layout;
    let data;
    try {
      data = new Float32Array(await invoke('measure_take'));
    } catch (e) {
      return fail(errText(e));
    } finally {
      TAKE.on = false; invoke('measure_stop');
    }
    await afterTake(data, L.in_rate, L);
  }

  // a recorded take: line it up on the speakers' clock and analyse it (in the worker), then go on
  // (window.measured in app.html decides where)
  async function afterTake(data, rate, L) {
    RUN.sub = 'done'; render();
    await wait(30);                // let "결과를 확인하는 중…" show first (matters when the sums run on the page)
    try {
      const { t, sync } = await work('take', data, rate, L, RUN.res.noise.db);
      await analyse(t, L, sync);
    } catch (e) {
      // the clock line-up says in words what went wrong (e.g. the chirps weren't heard)
      return fail(/[가-힣]/.test(String(e && e.message)) ? errText(e) : '측정 결과를 계산하지 못했어요: ' + e);
    }
    if (key() !== 'run' || RUN.sub !== 'done') return;
    const lr = RUN.queue.includes('LR');
    // swapped wires? only a hint from L and R; one more short take with both speakers settles it
    if (!lr && !evaluate().problems.length && ANALYSIS.polaritySuspect(TAKES, ANA_FS)) return startRun(['LR'], true, true);
    if (lr && ANALYSIS.polarityConfirmed(ANA)) {
      // the bass hole when both play is the swapped wire itself: show that one cause instead
      const keep = ANA.issues.filter(it => !(it.kind === 'phys' && /^L\+R /.test(it.ev)));
      keep.push(ANALYSIS.polarityIssue());
      ANA.issues = keep; ISSUES.length = 0; keep.forEach(it => ISSUES.push(it));
    }
    measured();
  }

  // the shake check: how far two responses of the same speaker differ, in dB, 200 Hz to 5 kHz.
  // A steady level change is left out (it is not a movement), so only the shape of the difference counts.
  // The tuning's check measurement is compared with the first one after taking the correction's own change off.
  const SHAKE_DB = 1.5; // starting value; tune on a real PC (still hold ~0.2 dB, moved ~2.5 dB)
  function shakeDiff(a, b, freqs) {
    const d = [];
    freqs.forEach((f, i) => { if (f >= 200 && f <= 5000 && isFinite(a[i]) && isFinite(b[i])) d.push(a[i] - b[i]); });
    if (!d.length) return 0;
    const m = d.reduce((x, y) => x + y, 0) / d.length;
    return d.reduce((x, y) => x + Math.abs(y - m), 0) / d.length;
  }

  // the sums of one take and of the analysis live in measure.js / analysis.js and run in a worker (worker.js),
  // so the screen keeps moving; if the worker can't start, they run here instead
  const WORKER_FILES = ['dsp.js', 'analysis.js', 'sync.js', 'measure.js', 'worker.js'];
  const WK = { w: null, start: null, n: 0, wait: new Map(), off: false };
  function workerStart() {
    if (WK.start) return WK.start;
    WK.start = (async () => {
      const text = (n) => (window.sfohAsset ? window.sfohAsset(n) : Promise.resolve(n)).then(u => fetch(u)).then(r => { if (!r.ok) throw new Error(n); return r.text(); });
      const parts = await Promise.all(WORKER_FILES.map(text));
      const w = new Worker(URL.createObjectURL(new Blob([parts.join('\n;\n')], { type: 'text/javascript' })));
      w.onmessage = (e) => { const j = WK.wait.get(e.data.id); if (!j) return; WK.wait.delete(e.data.id); if (e.data.err != null) j.no(new Error(e.data.err)); else j.ok(e.data.r); };
      // the worker itself broke (not an error in a sum): finish what waits here, and stop using it
      w.onerror = (e) => { console.warn('analysis worker', e.message); WK.off = true; w.terminate(); WK.wait.forEach(j => j.local()); WK.wait.clear(); };
      WK.w = w; return w;
    })().catch(e => { console.warn('analysis worker unavailable', e); WK.off = true; return null; });
    return WK.start;
  }
  const LOCAL = { take: (...a) => MEASURE.take(...a), run: (...a) => ANALYSIS.run(...a) };
  async function work(op, ...args) {
    const w = WK.off ? null : await workerStart();
    if (!w || WK.off) return LOCAL[op](...args);
    return new Promise((ok, no) => {
      const id = ++WK.n;
      WK.wait.set(id, { ok, no, local: () => { try { ok(LOCAL[op](...args)); } catch (e) { no(e); } } });
      w.postMessage({ id, op, args });
    });
  }

  async function analyse(t, L, phone = null) {
    const fs = t.fs, freqs = t.freqs, offset = 0;
    // timing: how long after the recording started the speaker sound started (ms), kept with the saved run
    const out = { when: new Date().toISOString(), outRate: L.out_rate, inRate: L.in_rate, level: S.outLvl, offset, startMs: +(offset / L.in_rate * 1000).toFixed(1), runs: {} };
    // the mic's sample rate, how far its clock was off (ppm) and when the first sync chirp arrived
    if (phone) { out.sync = phone; if (phoneMic()) out.phone = phone; }
    if (t.noiseDb != null) {
      RUN.res.noise.db = t.noiseDb; RUN.res.noise.state = 'done';
      out.noiseDb = +t.noiseDb.toFixed(1);
    }
    const takes = {};
    Object.entries(t.runs).forEach(([ph, x]) => {
      const r = RUN.res[ph];
      // played too loud counts as distorted, the same as clipping: the level has to come down
      Object.assign(r, { state: 'done', peak: x.peakDb, clip: x.clip || x.dist, event: x.event, snr: x.snr, delayMs: x.delayMs, fr: { freqs, db: x.db }, shake: false });
      takes[ph] = { ir: x.ir, peak: x.peak, arrivalMs: x.delayMs };
      out.runs[ph] = { peakDb: +x.peakDb.toFixed(1), clip: x.clip, snr: +x.snr.toFixed(1), delayMs: +x.delayMs.toFixed(2),
        tailDb: x.tailDb == null ? null : +x.tailDb.toFixed(1), distDb: +x.distDb.toFixed(1), db: x.db.map(v => +v.toFixed(2)) };
    });
    out.freqs = freqs.map(f => +f.toFixed(1));
    // the two speakers can't arrive this far apart in a room: the take is bad (mic moved, audio broke off)
    const both = Object.assign({}, TAKES, takes);
    if (both.L && both.R && Math.abs(both.R.arrivalMs - both.L.arrivalMs) > ANALYSIS.LIMITS.arrivalMaxMs)
      throw new Error('왼쪽과 오른쪽 소리가 도착하는 시간이 너무 많이 달라요. 마이크가 움직였거나 녹음이 끊겼을 수 있어요. 마이크를 고정하고 다시 측정해 주세요.');
    // a re-measure only redoes some speakers: keep the last good take of the others
    Object.keys(takes).forEach(k => { TAKES[k] = takes[k]; });
    await showAnalysis(fs);
    out.mic = ANA.mic || ''; out.spkLow = ANA.spkLow;
    out.issues = ISSUES.map(it => ({ kind: it.kind, t: it.t, ev: it.ev }));
    out.decay = ANA.decay; out.arrival = ANA.arrival;
    invoke('save_measurement', { json: JSON.stringify(out) }).catch(() => {});
    console.log('measurement', out);
  }

  // ---------- results: problems and graphs from the real takes ----------
  const TAKES = {};
  let ANA_FS = 48000;
  async function showAnalysis(fs) {
    ANA_FS = fs;
    ANA = await work('run', TAKES, fs, micOpts());
    ISSUES.length = 0;
    ANA.issues.forEach(it => ISSUES.push(it));
    S.openIssue = null; S.dIssue = null;
    anaText();
  }
  // the impulse tab says which speaker arrives first, for the measurement on screen
  window.anaText = anaText;
  function anaText() {
    const a = (ANA && ANA.arrival) || {}, tab = TABS.find(t => t[0] === 'ir');
    if (tab && a.L != null && a.R != null) {
      const d = a.R - a.L;
      tab[2] = Math.abs(d) < 0.05 ? '소리가 마이크에 도착한 순간이에요. L과 R이 거의 동시에 도착해요.'
        : `소리가 마이크에 도착한 순간이에요. ${d > 0 ? 'L이 R' : 'R이 L'}보다 ${Math.abs(d).toFixed(2)} ms 먼저 도착해요.`;
    }
  }

  // ---------- Equalizer APO: switching it on for the speaker, writing the correction ----------
  const EAPO = { st: {}, applied: undefined, seen: false, asked: new Set() };
  // macOS: Sound FOH's own correction engine does Equalizer APO's job (no admin rights, no restart)
  const MAC = /Mac/i.test(navigator.platform || navigator.userAgent);
  const MAC_PERM = '시스템 설정 → 개인정보 보호 및 보안 → 화면 및 시스템 오디오 녹음에서 Sound FOH를 켜 주세요.';
  const realTune = () => ANA && devId[S.out] && (phoneMic() ? PH.connected : devId[S.inp] && chIndex() >= 0);
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const errText = (e) => String(e && e.message || e).replace(/^denied: /, '');
  const EAPO_MODES = ['sfxefx', 'sfxmfx', 'lfxgfx'];   // the ways Equalizer APO can be attached, in try order
  // small per-PC notes; the app works the same when storage is unavailable
  function store(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); }
    catch (_) { return null; }
  }

  async function eapoStatus(dev) {
    try { const st = await invoke('eapo_status', { device: dev }); EAPO.st[dev] = st; if (st.enabled) EAPO.seen = true; return st; }
    catch (e) { return { installed: false, found: false, enabled: false }; }
  }
  // switches Equalizer APO on for the speaker; Windows asks for permission once.
  // mode 'auto' keeps a working connection as it is; a named mode attaches Equalizer APO that way instead.
  async function ensureEapo(dev, mode = 'auto') {
    let st = await eapoStatus(dev);
    if (st.enabled && !st.enh_off && (mode === 'auto' || st.mode === mode)) return st;
    if (!st.installed) throw new Error('Equalizer APO가 설치돼 있지 않아요. Sound FOH를 다시 설치해 주세요.');
    if (!st.found) {
      const want = OUTPUTS.find(o => o.id === S.out)?.name || '';
      const seen = (st.names || []).join(' / ') || '없음';
      throw new Error(MAC ? `이 스피커를 Mac 오디오 장치 목록에서 찾지 못했어요. 찾는 이름: ${want}`
        : `이 스피커를 Windows 오디오 장치 목록에서 찾지 못했어요. 찾는 이름: ${want}. Windows에 있는 장치: ${seen}`);
    }
    const name = OUTPUTS.find(o => o.id === S.out)?.name;
    try { st = await invoke('eapo_enable', { device: dev, mode }); }
    catch (e) { throw new Error(String(e) === 'cancelled' ? 'Windows에서 허락하지 않아서 보정을 켜지 못했어요.' : '보정을 켜지 못했어요: ' + e); }
    EAPO.st[dev] = st;
    if (!st.enabled) throw new Error(st.mac ? '보정 엔진이 켜지지 않았어요. ' + MAC_PERM : '보정을 켰지만 장치에 반영되지 않았어요. PC를 다시 시작한 뒤 해 보세요.');
    EAPO.seen = true;
    // the audio service restarted: read the devices again and keep the same speaker picked
    await loadDevices();
    const again = OUTPUTS.find(o => o.name === name); if (again) S.out = again.id;
    return st;
  }
  async function writeCorrection(text) {
    await invoke('eapo_write', { text });
    EAPO.applied = text;
  }
  // Equalizer APO reads one config for every speaker it is switched on for. "Device:" limits what follows
  // to the one speaker (its Windows id), and "Device: all" ends that, so other devices stay untouched.
  // A PC where the id doesn't match (seen on the first tuning) writes without it from then on.
  function scoped(text, guid) {
    if (!text || !guid || store('sfoh-nodevice')) return text;
    const pat = String(guid).replace(/[^\w{}.\-]/g, '');
    return pat ? `Device: ${pat}\r\n${text}Device: all\r\n` : text;
  }
  const outGuid = () => (EAPO.st[devId[S.out]] || {}).guid || '';
  async function clearCorrection() {
    const dev = devId[S.out]; if (!dev) return;
    const st = EAPO.st[dev] || await eapoStatus(dev);
    if (!st.enabled || EAPO.applied === '') return;
    try { await writeCorrection(''); await wait(800); } catch (e) { /* nothing to clear */ }
  }

  // picking the speaker: switch Equalizer APO on for it right away, so tuning later needs no questions
  let passNext = false;
  window.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('[data-act="next"]');
    if (!b || passNext || key() !== 'output') return;
    const dev = devId[S.out];
    if (!dev || EAPO.st[dev]?.enabled || EAPO.asked.has(dev)) return;
    e.stopPropagation(); e.preventDefault();
    b.disabled = true;
    invoke('tone_stop'); tone = null; S.tone = false;
    note(MAC ? '스피커 보정을 준비하고 있어요. Mac이 허락을 물어보면 ‘허용’을 눌러 주세요.' : '스피커 보정을 준비하고 있어요. Windows가 허락을 물어보면 ‘예’를 눌러 주세요.');
    let fresh = false;
    try { fresh = !(await eapoStatus(dev)).enabled; await ensureEapo(dev); } catch (err) { console.warn('eapo', err); }
    EAPO.asked.add(dev); if (devId[S.out]) EAPO.asked.add(devId[S.out]);
    b.disabled = false;
    // a speaker switched on for the first time needs a PC restart before the correction is heard
    if (fresh && EAPO.st[dev]?.enabled && !EAPO.st[dev]?.mac) { await invoke('restart_mark').catch(() => {}); return restartLock(); }
    passNext = true; try { (document.querySelector('[data-act="next"]') || b).click(); } finally { passNext = false; }
  }, true);

  // ---------- exclusive mode: a music app that takes the output alone skips the correction (settings screen) ----------
  const EXCL = {};   // engine id -> true (allowed) | false (off) | null (can't tell)
  const XS = { busy: false, err: '', asking: new Set() };
  async function exclCheck(dev) {
    if (!dev || XS.asking.has(dev)) return;
    XS.asking.add(dev);
    const v = await invoke('exclusive_allowed', { device: dev }).catch(() => null);
    XS.asking.delete(dev);
    const changed = EXCL[dev] !== v;
    EXCL[dev] = v;
    if (changed && devId[S.out] === dev && key() === 'settings') render();
  }
  function exclState() {
    const dev = devId[S.out];
    if (!dev) return undefined;
    if (!(dev in EXCL)) { exclCheck(dev); return undefined; }
    return EXCL[dev];
  }
  // when turning it off by itself fails: the same switch in Windows' Sound window
  function exclManual() {
    const name = esc(OUTPUTS.find(o => o.id === S.out)?.name || '이 장치');
    return `<p class="xerr">${esc(XS.err)} 아래 순서대로 직접 꺼 주세요.</p>
      <ol class="rules sm">
        <li>‘Windows 소리 설정 열기’를 눌러요</li>
        <li>재생 탭에서 ‘${name}’을 두 번 클릭해요</li>
        <li>고급 탭에서 ‘응용 프로그램이 이 장치를 단독 모드로 사용 가능’ 체크를 끄고 ‘확인’을 눌러요</li>
      </ol>
      <button class="btn inline" data-act="soundpanel">Windows 소리 설정 열기</button>`;
  }
  // settings only, kept quiet: common apps (YouTube, Melon...) never use exclusive mode
  window.exclRow = function () {
    if (MAC) return '';   // a Mac has no exclusive mode switch for apps
    const v = exclState();
    const val = XS.busy ? '끄는 중… Windows가 물어보면 ‘예’' : v === true ? '허용됨' : v === false ? '꺼짐' : '확인할 수 없음';
    const row = `<div class="srow"><span class="t">독점 모드</span><span class="v">${val}</span>${v === true && !XS.busy ? '<button class="tool" data-act="excloff">끄기</button>' : ''}</div>`;
    const more = XS.err ? `<div class="excl">${exclManual()}</div>` : '';
    return row + more + '<p class="snote">독점 모드나 ASIO로 소리를 내는 일부 음악 앱에는 EQ가 적용되지 않아요.</p>';
  };
  window.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('[data-act="excloff"],[data-act="soundpanel"]');
    if (!b) return;
    const dev = devId[S.out];
    if (!dev) return;
    if (b.dataset.act === 'soundpanel') { invoke('sound_panel').catch(err => { console.warn('sound panel', err); }); return; }
    if (XS.busy) return;
    XS.busy = true; XS.err = '';
    tone = null; S.tone = false;
    render();
    const name = OUTPUTS.find(o => o.id === S.out)?.name;
    let v = null;
    try { v = await invoke('exclusive_off', { device: dev }); }
    catch (err) { XS.err = String(err) === 'cancelled' ? 'Windows에서 허락하지 않아서 끄지 못했어요.' : '자동으로 끄지 못했어요.'; console.warn('exclusive', err); }
    XS.busy = false;
    // the audio service restarted: read the devices again and keep the same speaker picked
    await loadDevices();
    const again = OUTPUTS.find(o => o.name === name); if (again) S.out = again.id;
    const now = devId[S.out];
    if (now) {
      if (v === null) v = await invoke('exclusive_allowed', { device: now }).catch(() => null);
      EXCL[now] = v;
      if (v === false) XS.err = '';
      else if (!XS.err) XS.err = '설정이 바뀌지 않았어요.';
    }
    render();
  }, true);

  // ---------- restart lock: nothing moves on until the PC has restarted ----------
  function restartLock() {
    if (document.getElementById('restart-lock')) return;
    const d = document.createElement('div');
    d.id = 'restart-lock';
    d.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;padding:24px;';
    d.innerHTML = '<div style="max-width:420px;text-align:center;color:#fff;line-height:1.6">'
      + '<h2 style="font-size:22px;margin:0 0 12px">PC를 다시 시작해야 보정이 적용돼요</h2>'
      + '<p style="color:#bbb;margin:0 0 24px">다시 시작하기 전에는 다음 화면으로 넘어갈 수 없어요.</p>'
      + '<button class="btn primary" id="restart-go">지금 다시 시작</button>'
      + '<p id="restart-msg" style="color:#ff5a52;font-size:14px;margin:12px 0 0"></p></div>';
    document.body.appendChild(d);
    d.querySelector('#restart-go').addEventListener('click', async () => {
      const msg = d.querySelector('#restart-msg');
      try { await invoke('system_restart'); msg.style.color = '#bbb'; msg.textContent = '5초 뒤에 PC가 다시 시작돼요.'; }
      catch (e) { msg.textContent = 'PC를 다시 시작하지 못했어요. 직접 다시 시작해 주세요. ' + e; }
    });
  }
  // a short countdown before each recording, so the room and the speakers are ready
  async function countdown(label) {
    for (let i = 5; i > 0; i--) { countNote(`${label} ${i}`); await wait(1000); }
    countNote('');
  }
  function countNote(msg) {
    const body = document.querySelector('#main .body') || document.querySelector('#main');
    if (!body) return;
    let p = body.querySelector('.engine-count');
    if (!p) { p = document.createElement('p'); p.className = 'engine-count'; p.style.cssText = 'font-size:18px;margin:12px 0 0;'; body.appendChild(p); }
    p.textContent = msg;
  }

  // ---------- check measurements during tuning ----------
  const CHECK = { on: false };
  const tuneAlive = () => key() === 'tune' && TUNE.sub === 'run';
  async function recordCheck(id) {
    const live = () => TUNE.id === id && tuneAlive();
    CHECK.on = true;
    try {
      // no countdown: the check follows the measurement and the correction straight away
      const phone = phoneMic();
      if (phone) { if (!micReady()) throw new Error(PHONE_GONE); CHECK.rid = await phoneBegin(live); if (!live()) return null; }
      // L and R only: the room noise from the first measurement is used again
      const L = await invoke('measure_start', takeArgs(['L', 'R']));
      const t0 = performance.now(), limit = L.total / L.out_rate * 1000 + 6000;
      for (;;) {
        await wait(120);
        if (!live()) return null;
        const st = await invoke('measure_status');
        if (st.error) throw new Error(st.error);
        if (phone && !PH.connected && performance.now() - PH.seen > 4000) throw new Error(PHONE_GONE);
        TUNE.prog = Math.min(1, st.played / L.total);
        if (st.done && phone) {
          const got = await phoneCollect(CHECK.rid, live);
          if (!got) return null;
          return (await work('take', got.data, got.rate, L, RUN.res.noise.db)).t;
        }
        if (st.done) {
          const data = new Float32Array(await invoke('measure_take'));
          return (await work('take', data, L.in_rate, L, RUN.res.noise.db)).t;
        }
        if (st.played === 0 && performance.now() - t0 > 4000) throw new Error('스피커로 소리를 보낼 수 없어요.');
        if (performance.now() - t0 > limit) throw new Error('마이크 소리가 들어오지 않아요.');
      }
    } finally {
      CHECK.on = false; invoke('measure_stop');
      if (CHECK.rid) { invoke('phone_cancel'); CHECK.rid = 0; }
    }
  }

  // ---------- auto tuning: calculate, apply, check; up to three rounds ----------
  tuneTick = function () {
    if (TUNE.sub !== 'run') return stopLoop();
    if (TPH[TUNE.ph][0] !== 'verify') TUNE.prog = Math.min(0.95, (performance.now() - TUNE.t0) / TPH[TUNE.ph][2]);
    const bar = $('#tpg'); if (bar) bar.style.width = (TUNE.prog * 100) + '%';
  };
  startTune = function (retry) {
    stopLoop(); resetTune();
    if (!realTune()) {
      Object.assign(TUNE, { sub: 'fail', err: '스피커나 마이크를 찾지 못했어요. 장치 연결을 확인하고 다시 측정해 주세요.', reverted: true, retried: !!retry });
      return render();
    }
    const id = (TUNE.id || 0) + 1;
    Object.assign(TUNE, { id, real: true, retried: !!retry, base: ANA, plan: null, pred: null, after: null, err: '', applied: false, before: EAPO.applied });
    TUNE.t0 = performance.now(); render(); loop(tuneTick);
    runTune(id);
  };
  async function runTune(id) {
    const live = () => TUNE.id === id && tuneAlive();
    const phase = (ph) => { TUNE.ph = ph; TUNE.t0 = performance.now(); TUNE.prog = 0; render(); };
    const base = TUNE.base, issues = ISSUES.slice();
    let plan = null, last = base;
    // Did the mic or the person move between the first measurement and this check? With the correction's own
    // change taken off, each speaker should measure as it did before.
    const moved = (a) => ['L', 'R'].some(c => {
      if (!base.fr[c] || !a.fr[c] || !plan.ch[c]) return false;
      const s = TUNER.sumDb(plan.ch[c].filters, base.freqs), want = base.fr[c].map((v, i) => v + s[i]);
      return shakeDiff(a.fr[c], want, base.freqs) > SHAKE_DB;
    });
    const MOVED = '측정하는 동안 마이크나 몸이 움직였어요. 마이크를 고정하고 처음부터 다시 측정해 주세요.';
    const check = async () => {
      phase(2);
      const t = await recordCheck(id);
      if (!t || !live()) return null;
      const takes = {};
      Object.entries(t.runs).forEach(([ph, x]) => { takes[ph] = { ir: x.ir, peak: x.peak, arrivalMs: x.delayMs }; });
      return work('run', takes, t.fs, micOpts());
    };
    // The correction didn't change the sound: the driver needs Equalizer APO attached another way.
    // Try the other ways; then a PC restart; after that, say the device can't be used.
    const reattach = async () => {
      if (MAC) {
        // one engine, no other way to attach it: say what to check
        const st = await eapoStatus(devId[S.out]);
        try { await writeCorrection(TUNE.before || ''); } catch (_) { /* the message matters more */ }
        TUNE.applied = false; stopLoop();
        throw new Error(st.enabled && !st.active
          ? 'Mac의 소리 출력이 이 스피커가 아니라서 보정이 걸리지 않았어요. 메뉴 막대의 소리 아이콘에서 이 스피커를 고른 뒤 다시 해 주세요.'
          : '보정이 소리에 반영되지 않았어요. ' + MAC_PERM);
      }
      const st0 = EAPO.st[devId[S.out]] || {}, memo = 'sfoh-noapo-' + (st0.guid || devId[S.out]);
      const tried = [st0.mode];
      for (const m of EAPO_MODES) {
        if (tried.includes(m)) continue;
        tried.push(m);
        phase(1);
        countNote('연결 방식을 바꿔서 다시 확인해요. Windows가 허락을 물어보면 ‘예’를 눌러 주세요.');
        await ensureEapo(devId[S.out], m);
        countNote('');
        if (!live()) return null;
        await wait(1500);
        const a = await check();
        if (!a) return null;
        if (TUNER.applied(base, a, plan) !== false) { store(memo, null); return a; }
      }
      if (!store(memo)) {
        store(memo, '1');
        try { await writeCorrection(TUNE.before || ''); } catch (_) { /* restart comes first */ }
        TUNE.applied = false; stopLoop();
        await invoke('restart_mark').catch(() => {});
        restartLock();
        return null;
      }
      throw new Error('이 장치는 Windows 소리 효과를 막고 있어서 Sound FOH 보정을 쓸 수 없어요. 다른 출력 장치를 골라 주세요.');
    };
    try {
      for (let round = 1; round <= TMAX; round++) {
        TUNE.round = round; phase(0);
        plan = round === 1 ? TUNER.first(base) : TUNER.refine(plan, last);
        await wait(300);                       // long enough to see the step; the calculation itself takes a few ms
        if (!live()) return;
        phase(1);
        if (round === 1) await ensureEapo(devId[S.out]);
        if (!live()) return;
        await writeCorrection(scoped(TUNER.text(plan), outGuid()));
        Object.assign(TUNE, { plan, applied: true, amt: 1, pred: TUNER.predict(base, plan) });
        await wait(1500);                      // Equalizer APO picks the new file up by itself
        if (!live()) return;
        last = await check();
        if (!last) return;
        if (round === 1) {
          let ok = TUNER.applied(base, last, plan);
          // not heard with the speaker named: try once without the name before changing how Equalizer APO is attached
          if (ok === false && !store('sfoh-nodevice') && outGuid()) {
            store('sfoh-nodevice', '1');
            await writeCorrection(TUNER.text(plan));
            await wait(1500);
            if (!live()) return;
            const a = await check();
            if (!a) return;
            ok = TUNER.applied(base, a, plan);
            if (ok === false) store('sfoh-nodevice', null); else last = a;
          }
          if (ok === false) { last = await reattach(); if (!last) return; }
          else if (ok) store('sfoh-noapo-' + (EAPO.st[devId[S.out]]?.guid || devId[S.out]), null);
        }
        if (moved(last)) { TUNE.shake = true; throw new Error(MOVED); }
        TUNE.after = last;
        TUNE.done = TUNER.fixed(issues, last);
        console.log('tune round', round, TUNER.text(plan), last);
        if (TUNER.good(last, plan)) break;
      }
      stopLoop(); finishTune();
    } catch (e) {
      if (TUNE.id !== id) return;
      // put back what was there before, so a failed tuning changes nothing
      let back = true;
      if (TUNE.applied) { try { await writeCorrection(TUNE.before || ''); } catch (_) { back = false; } }
      Object.assign(TUNE, { sub: 'fail', err: errText(e), reverted: back, applied: false, amt: 0 });
      stopLoop(); render();
    }
  }

  // ---------- speaker profiles: kept in the app's data folder, the current one is applied ----------
  let saved = null, loaded = false;
  ensureProf = function () { profInit = true; };
  tuneSaved = function () {
    profInit = true;
    let name = S.profName || 'My Speaker Profile';
    if (PROF.some(p => p.name === name)) { let n = 2; while (PROF.some(p => p.name === `My Speaker Profile ${n}`)) n++; name = `My Speaker Profile ${n}`; }
    const out = OUTPUTS.find(o => o.id === S.out), r2 = (a) => a && a.map(v => +v.toFixed(2));
    const after = TUNE.after ? TUNE.after.fr : TUNE.pred || {};
    PROF.forEach(p => p.cur = false);
    PROF.unshift({
      name, date: new Date().toLocaleDateString('ko-KR'), dev: out ? out.name : '기본 출력 장치', guid: outGuid() || undefined, cur: true, target: S.target || 'pc',
      plan: TUNE.applied ? TUNE.plan : null,
      before: { L: r2(TUNE.base.fr.L), R: r2(TUNE.base.fr.R) }, after: { L: r2(after.L), R: r2(after.R) },
      meas: keepAna(TUNE.base),
      // for the measurement report: which problems the check measurement found fixed, and the timing after
      done: TUNE.applied && Array.isArray(TUNE.done) ? TUNE.done.slice() : undefined,
      afterArr: TUNE.after && TUNE.after.arrival ? { L: TUNE.after.arrival.L, R: TUNE.after.arrival.R } : undefined,
    });
    S.profName = name; EQ.corr = true;
  };
  // the measurement behind a profile, rounded so the profile file stays small
  function keepAna(a) {
    const rd = (v, n) => typeof v === 'number' ? +v.toFixed(n) : v;
    const per = (o, n) => { const r = {}; Object.entries(o || {}).forEach(([k, v]) => { r[k] = v && typeof v.length === 'number' && typeof v !== 'string' ? Array.from(v, x => rd(x, n)) : v; }); return r; };
    try {
      return JSON.parse(JSON.stringify({ freqs: Array.from(a.freqs, f => rd(f, 1)), fr: per(a.fr, 2), ph: per(a.ph, 1), irv: per(a.irv, 4), irMs: a.irMs, decay: a.decay, arrival: a.arrival, ref: a.ref, issues: a.issues || [] }));
    } catch (e) { return null; }
  }
  function keepProfiles() {
    if (!loaded) return;
    const j = JSON.stringify(PROF);
    if (j !== saved) { saved = j; invoke('profiles_save', { json: j }).catch(e => console.warn('profiles', e)); }
  }

  // ---------- what the speaker plays with outside measuring and tuning ----------
  // the current profile's correction (unless switched off), then the music EQ (unless "끄고 비교하기")
  function musicText() {
    if (EQ.bypass) return '';
    const bands = EQ.bands.filter(b => Math.abs(b.g) >= 0.05);
    if (!bands.length) return '';
    const out = ['# Music EQ'];
    bands.forEach(b => out.push(`Filter: ON PK Fc ${Math.round(b.f)} Hz Gain ${b.g.toFixed(1)} dB Q ${b.q.toFixed(2)}`));
    return out.join('\r\n') + '\r\n';
  }
  // both go to the current profile's speaker only (see scoped)
  function soundText() {
    const c = curProf(), corr = EQ.corr && c && c.plan ? TUNER.text(c.plan) : '';
    return scoped(corr + musicText(), c && c.guid);
  }
  // profiles from before v0.14 have no speaker id: look it up once by the speaker's name
  async function fillGuids() {
    for (const p of PROF) {
      if (p.guid || !p.dev) continue;
      const o = OUTPUTS.find(d => d.name === p.dev), dev = o && devId[o.id];
      if (!dev) continue;
      const st = EAPO.st[dev] || await eapoStatus(dev);
      if (st.guid) p.guid = st.guid;
    }
  }
  let failAt = 0;
  function keepSound() {
    if (!loaded || !['menu', 'profiles', 'settings', 'done', 'report'].includes(key())) return;
    const want = soundText();
    if (want === EAPO.applied) return;
    if (EAPO.writing) return;                                  // looked at again once that write ends
    const left = 5000 - (performance.now() - failAt);
    if (left > 0) { setTimeout(kick, left + 10); return; }     // a failed write is tried again after 5 s
    EAPO.writing = true;
    invoke('eapo_write', { text: want })
      .then(() => { EAPO.applied = want; EAPO.seen = true; })
      .catch(() => { failAt = performance.now(); })
      .finally(() => { EAPO.writing = false; kick(); });
  }
  // one save pass a short moment after something changed
  let kickT = 0;
  function kick() {
    if (kickT) return;
    kickT = setTimeout(() => { kickT = 0; keepEq(); keepSound(); keepSetup(); }, 40);
  }

  // ---------- music EQ and my presets: kept in the app's data folder ----------
  let eqSaved = null, eqLoaded = false;
  const eqJson = () => JSON.stringify({ bands: EQ.bands, preset: EQ.preset, dirty: EQ.dirty, user: EQ.user, corr: EQ.corr });
  function keepEq() {
    if (!eqLoaded) return;
    const j = eqJson();
    if (j !== eqSaved) { eqSaved = j; invoke('eq_save', { json: j }).catch(e => console.warn('eq', e)); }
  }
  async function loadEq() {
    try {
      const o = JSON.parse(await invoke('eq_load'));
      if (o && Array.isArray(o.bands) && o.bands.length) {
        EQ.bands = o.bands.slice(0, EQ_MAX).map(b => ({ f: clamp(+b.f || 1000, 20, 20000), g: clamp(+b.g || 0, -15, 15), q: clamp(+b.q || 1, 0.3, 10) }));
        if (typeof o.preset === 'string') EQ.preset = o.preset;
        EQ.dirty = !!o.dirty;
        if (o.user && typeof o.user === 'object') EQ.user = o.user;
        if (typeof o.corr === 'boolean') EQ.corr = o.corr;
      }
    } catch (e) { console.warn('eq', e); }
    eqLoaded = true; eqSaved = eqJson();
    if (key() === 'menu') render();
  }
  // ---------- setup choices: kept so the app can open on the main menu next time ----------
  // devices are kept by name: their place in the Windows list can change between starts
  let setupSaved = null, setupLoaded = false;
  const SETUP_KEYS = ['type', 'model', 'modelBrand', 'modelOther', 'noModel', 'ch', 'outLvl', 'setLvl', 'gain'];
  const nameOf = (list, id) => (list.find(d => d.id === id) || {}).name || null;
  function setupJson() {
    const o = {}; SETUP_KEYS.forEach(k => { o[k] = S[k]; });
    o.outName = nameOf(OUTPUTS, S.out); o.inpName = nameOf(INPUTS, S.inp);
    return JSON.stringify(o);
  }
  function keepSetup() {
    if (!setupLoaded || !S.out || (!S.inp && !phoneMic())) return;     // only a finished pick of both devices is worth keeping
    const j = setupJson();
    if (j !== setupSaved) { setupSaved = j; invoke('setup_save', { json: j }).catch(e => console.warn('setup', e)); }
  }
  async function loadSetup() {
    let o = null;
    try { o = JSON.parse(await invoke('setup_load')); } catch (e) { console.warn('setup', e); }
    return o && typeof o === 'object' ? o : null;
  }
  // puts the saved choices back (only when the app opens on the main menu)
  function applySetup(o) {
    SETUP_KEYS.forEach(k => { if (o[k] !== undefined) S[k] = o[k]; });
    const out = OUTPUTS.find(d => d.name === o.outName), inp = INPUTS.find(d => d.name === o.inpName);
    S.out = out ? out.id : null;
    S.inp = inp ? inp.id : null;
    if (!inp) S.ch = null;
    else if (S.ch && !inp.ch.includes(S.ch)) S.ch = inp.ch[0];
    setupSaved = setupJson();
  }
  // settings: is Equalizer APO switched on for the chosen speaker? (read once per visit of the screen)
  let eqAsk = null;
  window.eqStatus = () => {
    const dev = devId[S.out];
    if (!dev) return '<span class="stat warn"><i></i>출력 장치를 골라 주세요</span>';
    const st = EAPO.st[dev];
    if (!st && eqAsk !== dev) { eqAsk = dev; eapoStatus(dev).then(() => { if (key() === 'settings') render(); }); }
    if (!st) return '<span class="stat">확인 중…</span>';
    if (st.mac && st.enabled && !st.active) return st.error ? '<span class="stat warn"><i></i>보정 엔진이 소리를 받지 못해요 · 허락을 확인해 주세요</span>'
      : '<span class="stat warn"><i></i>대기 중 · Mac의 소리 출력이 이 스피커일 때 적용돼요</span>';
    return st.enabled ? '<span class="stat ok"><i></i>시스템에 적용 중</span>' : '<span class="stat warn"><i></i>꺼져 있어요 · 다시 측정하면 켜져요</span>';
  };
  // "모든 프로필과 설정 지우기" also takes the correction and the music EQ off the speaker
  window.addEventListener('click', (e) => {
    if (!(e.target.closest && e.target.closest('[data-act="resetok"]'))) return;
    invoke('eapo_write', { text: '' }).then(() => { EAPO.applied = ''; }).catch(() => {});
  }, true);
  // measuring again starts at the mic type (app.html); a phone that is no longer linked shows its QR again
  window.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-act="newprof"]');
    if (b && phoneMic() && !micReady()) S.phoneLinked = false;
  }, true);

  // saving follows changes: after each redraw and each input (dragging an EQ point changes it without a
  // full redraw), batched to one save per 40 ms. Nothing runs while the app sits still.
  ['input', 'change', 'keyup', 'pointerup'].forEach(t => window.addEventListener(t, kick, true));
  window.addEventListener('pointermove', (e) => { if (e.buttons) kick(); }, true);

  async function loadProfiles() {
    try {
      const list = JSON.parse(await invoke('profiles_load'));
      if (Array.isArray(list)) { PROF.length = 0; list.forEach(p => PROF.push(p)); }
    } catch (e) { console.warn('profiles', e); }
    profInit = true; loaded = true; saved = JSON.stringify(PROF);
    const c = curProf(); if (c) S.profName = c.name;
  }

  // ---------- small things ----------
  // pick up devices plugged in while the app is open
  window.addEventListener('focus', () => {
    if (['output', 'input'].includes(key())) loadDevices();
    // the main menu says when Windows now plays through another speaker than the profile's
    else if (key() === 'menu') loadDevices().then(() => { if (key() === 'menu') render(); });
    // the exclusive-mode switch may have been changed in Windows' Sound window meanwhile
    if (key() === 'settings' && devId[S.out] && !XS.busy) exclCheck(devId[S.out]).then(() => { if (EXCL[devId[S.out]] === false && XS.err) { XS.err = ''; render(); } });
  });

  // ---------- start: straight to the main menu once a profile exists ----------
  async function boot() {
    const t0 = performance.now(), ms = () => Math.round(performance.now() - t0);
    const T = {};
    const timed = (k, p) => p.finally(() => { T[k] = ms(); });
    const [, , , setup] = await Promise.all([timed('devices', loadDevices()), timed('profiles', loadProfiles()), timed('eq', loadEq()), timed('setup', loadSetup())]);
    setupLoaded = true;
    let to = 'start';
    if (curProf() && setup && key() === 'start') {
      // measured before: the logo fades out straight into the main menu ("시작하기" never shows)
      applySetup(setup);
      S.reached = STEPS.indexOf('menu');
      to = 'menu';
      const app = $('#app'), sp = $('#splash'), fast = matchMedia('(prefers-reduced-motion: reduce)').matches;
      await wait(Math.max(0, 700 - performance.now()));          // let the logo be seen for a moment
      sp.classList.add('out');
      setTimeout(() => {
        if (key() !== 'start') return;
        app.classList.remove('splashing'); app.classList.add('enter'); go(STEPS.indexOf('menu'));
        requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove('enter')));
      }, fast ? 0 : 800);
    } else {
      // first start: load the 3D room now; the start button fades in when it is ready
      if (window.sfohStartModels) window.sfohStartModels();
      SPLASH.boot = true; splashCheck();
    }
    window.SFOH_BOOTED = to;
    window.dispatchEvent(new Event('sfoh-booted'));
    kick();
    setTimeout(workerStart, 2000);   // ready before the first measurement, after the start is done
    fillGuids().then(kick).catch(() => {});
    // start-up timing for finding slow PCs later: startup.log in the app's data folder
    const log = (line) => invoke('log_startup', { line: `${new Date().toISOString()} ${line}` }).catch(() => {});
    log(`ready ${Math.round(performance.now())}ms after page start (boot ${ms()}ms: devices ${T.devices}, profiles ${T.profiles}, eq ${T.eq}, setup ${T.setup}) -> ${to}`);
    window.addEventListener('sfoh-models', (e) => log(`3D models ${Math.round(performance.now())}ms after page start (loading took ${e.detail}ms)`), { once: true });
    // still waiting for a restart from before (the mark is cleared once the PC has restarted)
    invoke('restart_pending').then(p => { if (p) restartLock(); }).catch(() => {});
  }
  boot();
})();
