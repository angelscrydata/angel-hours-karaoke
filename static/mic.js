// Microphone passthrough: mic -> autotune -> volume -> (dry + reverb + echo) -> soft clipper -> speakers.
// Runs in the control panel window. Uses the Web Audio API with low-latency settings.
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = 'karaoke-mic-v1';
  const prefs = { input: '', output: '', vol: 100, reverb: 30, echo: 10, autotune: false };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
  const savePrefs = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch {} };

  let ctx = null, stream = null, nodes = null, meterRaf = 0;

  // The output chosen here is also where the songs play (app.js forwards it to the TV window).
  window.karaokeAudio = { get output() { return prefs.output; } };
  const announceOutput = () => window.dispatchEvent(new CustomEvent('karaoke-output', { detail: prefs.output }));

  // Synthetic room reverb: decaying stereo noise.
  function impulse(ctx, seconds = 2.2, decay = 3) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
    return buf;
  }

  function applyLevels() {
    if (!nodes) return;
    const t = ctx.currentTime;
    nodes.input.gain.setTargetAtTime(prefs.vol / 100, t, 0.02);
    nodes.wet.gain.setTargetAtTime((prefs.reverb / 100) * 0.9, t, 0.05);
    nodes.echo.gain.setTargetAtTime((prefs.echo / 100) * 0.6, t, 0.05);
    nodes.feedback.gain.setTargetAtTime((prefs.echo / 100) * 0.45, t, 0.05);
  }

  // Soft clipper used as the limiter: untouched below 0.7, rounds off peaks above it, never past 1.0.
  // Unlike DynamicsCompressorNode (which looks ~6 ms ahead), it adds no delay.
  function softClipCurve(n = 2048, knee = 0.7) {
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x);
      curve[i] = a <= knee ? x : Math.sign(x) * (knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee)));
    }
    return curve;
  }

  async function start() {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: prefs.input ? { exact: prefs.input } : undefined,
        // These "phone call" filters add latency and make singing sound bad.
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        latency: 0, channelCount: 1,
      },
    });
    ctx = new AudioContext({ latencyHint: 0 });
    const src = ctx.createMediaStreamSource(stream);
    // Autotune sits first so the effects work on the tuned voice. Always in the chain; "off" = passthrough.
    let tune = null;
    try {
      await ctx.audioWorklet.addModule('autotune-worklet.js');
      tune = new AudioWorkletNode(ctx, 'autotune', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1] });
      tune.port.onmessage = (e) => showNote(e.data.note);
    } catch (e) { console.warn('autotune unavailable', e); }
    const input = ctx.createGain();
    const master = ctx.createGain();
    const convolver = ctx.createConvolver();
    convolver.buffer = impulse(ctx);
    const wet = ctx.createGain();
    const delay = ctx.createDelay(1);
    delay.delayTime.value = 0.28;
    const feedback = ctx.createGain();
    const echo = ctx.createGain();
    const limiter = ctx.createWaveShaper();
    limiter.curve = softClipCurve();
    limiter.oversample = 'none';
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;

    if (tune) src.connect(tune).connect(input); else src.connect(input);
    input.connect(analyser);
    input.connect(master);                                   // dry
    input.connect(convolver).connect(wet).connect(master);   // reverb
    input.connect(delay); delay.connect(feedback).connect(delay); delay.connect(echo).connect(master); // echo
    master.connect(limiter).connect(ctx.destination);

    nodes = { input, wet, echo, feedback, analyser, tune };
    applyLevels();
    applyAutotune();
    await setOutput(prefs.output);
    await ctx.resume();
    meter();
    await listDevices();
    const ms = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
    const track = stream.getAudioTracks()[0];
    const label = track?.label || 'microphone';
    // A mic and speaker running at different sample rates make the browser convert between them,
    // which adds delay. macOS Audio MIDI Setup can set both to the same rate (48 kHz is typical).
    const micRate = track?.getSettings?.().sampleRate;
    const rateNote = micRate && micRate !== ctx.sampleRate
      ? ` Your mic runs at ${micRate / 1000} kHz but the speaker at ${ctx.sampleRate / 1000} kHz: set both to the same rate in Audio MIDI Setup to cut a bit more delay.`
      : '';
    $('micInfo').textContent = `Using ${label}${ms ? ` · ~${ms} ms output latency` : ''}. Use a wired speaker; Bluetooth, AirPlay and TV speakers add delay.${rateNote}`;
    $('micToggle').textContent = 'turn mic OFF';
  }

  // ---- autotune toggle ----
  const NOTES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  function showNote(n) {
    $('autotuneNote').textContent = !prefs.autotune || !ctx ? ''
      : n >= 0 ? `♪ ${NOTES[n % 12]}${Math.floor(n / 12) - 1}` : '♪ …';
  }
  function applyAutotune() {
    const btn = $('autotuneToggle');
    btn.textContent = prefs.autotune ? '✧ autotune ON ✧' : 'autotune OFF';
    btn.classList.toggle('lit', prefs.autotune);
    btn.setAttribute('aria-pressed', String(prefs.autotune));
    nodes?.tune?.port.postMessage({ on: prefs.autotune });
    showNote(-1);
  }
  $('autotuneToggle').addEventListener('click', () => { prefs.autotune = !prefs.autotune; savePrefs(); applyAutotune(); });
  applyAutotune();

  function stop() {
    cancelAnimationFrame(meterRaf);
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
    ctx = stream = nodes = null;
    setMeter(0);
    showNote(-1);
    $('micToggle').textContent = 'turn mic ON';
    $('micInfo').textContent = '';
  }

  async function setOutput(id) {
    if (!ctx || typeof ctx.setSinkId !== 'function') return;
    try { await ctx.setSinkId(id || ''); } catch (e) { console.warn('setSinkId failed', e); }
  }

  // ASCII level meter: ||||||| lit bars, then dim ones.
  const METER = 24;
  function setMeter(peak) {
    const k = Math.round(Math.min(1, peak) * METER);
    $('micMeterOn').textContent = '|'.repeat(k);
    $('micMeterOn').classList.toggle('hot', peak > 0.9);
    $('micMeterOff').textContent = '|'.repeat(METER - k);
  }

  function meter() {
    const data = new Float32Array(nodes.analyser.fftSize);
    const tick = () => {
      if (!nodes) return;
      nodes.analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      setMeter(peak);
      meterRaf = requestAnimationFrame(tick);
    };
    tick();
  }

  async function listDevices() {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, chosen, def) => {
      const list = devs.filter((d) => d.kind === kind && d.deviceId !== 'default' && d.deviceId !== 'communications');
      sel.innerHTML = `<option value="">${def}</option>` +
        list.map((d) => `<option value="${d.deviceId}">${d.label || kind}</option>`).join('');
      sel.value = list.some((d) => d.deviceId === chosen) ? chosen : '';
    };
    fill($('micInput'), 'audioinput', prefs.input, 'Default microphone');
    // Saved mic not connected: keep it listed (and selected) so the menu matches what "mic ON" will try.
    if (prefs.input && $('micInput').value !== prefs.input) {
      const opt = document.createElement('option');
      opt.value = prefs.input;
      opt.textContent = `${prefs.inputLabel || 'saved mic'} (not connected)`;
      $('micInput').appendChild(opt);
      $('micInput').value = prefs.input;
    }
    fill($('micOutput'), 'audiooutput', prefs.output, 'Default output');
    if (prefs.output && !$('micOutput').value) { // the saved speaker was unplugged
      prefs.output = ''; savePrefs(); announceOutput();
    }
  }

  if (typeof AudioContext === 'undefined' || !('setSinkId' in AudioContext.prototype)) {
    $('outputField').style.display = 'none'; // browser can't pick an output; system default is used
  }

  // Turn a getUserMedia failure into something a person at a party can act on.
  function micError(e) {
    const saved = prefs.inputLabel ? `“${prefs.inputLabel}”` : 'the mic you picked last time';
    switch (e.name) {
      case 'OverconstrainedError': // the saved mic's ID isn't connected (browsers give no message for this)
        return `Can't find ${saved}. Is it plugged in? Some ports don't power mics well, so try another USB port, or pick a different mic under input and turn the mic ON again.`;
      case 'NotFoundError':
        return "No microphone found. Plug one in, then turn the mic ON again.";
      case 'NotAllowedError':
      case 'SecurityError':
        return "The browser isn't allowed to use the mic. Allow it in the address bar's site settings, and check System Settings → Privacy & Security → Microphone.";
      case 'NotReadableError':
      case 'AbortError':
        return "The mic is busy or stopped responding. Close other apps using it (Zoom, FaceTime…), or unplug it and plug it back in.";
      default:
        return `Couldn't open the microphone (${[e.name, e.message].filter(Boolean).join(': ') || 'unknown error'}).`;
    }
  }

  $('micToggle').addEventListener('click', async () => {
    if (ctx) return stop();
    try { await start(); }
    catch (e) {
      stop();
      $('micInfo').textContent = micError(e);
      // Fill the input/output menus so another mic can be picked (works once permission was granted before).
      try { await listDevices(); } catch {}
    }
  });
  $('micInput').addEventListener('change', async (e) => {
    prefs.input = e.target.value;
    prefs.inputLabel = e.target.value ? e.target.selectedOptions[0]?.textContent || '' : '';
    savePrefs();
    if (ctx) { stop(); await start(); }
  });
  $('micOutput').addEventListener('change', (e) => {
    prefs.output = e.target.value; savePrefs(); setOutput(prefs.output);
    announceOutput();
  });
  for (const [id, key] of [['micVol', 'vol'], ['micReverb', 'reverb'], ['micEcho', 'echo']]) {
    $(id).value = prefs[key];
    $(id).addEventListener('input', (e) => { prefs[key] = +e.target.value; savePrefs(); applyLevels(); });
  }
  // Mic plugged in or out: refresh the menus (also after a failed start, so a replugged mic shows up).
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (ctx || $('micInput').options.length > 1) listDevices().catch(() => {});
  });
})();
