// Microphone passthrough: mic -> volume -> [old timey filter] -> (dry + reverb + echo) -> soft clipper -> speakers.
// Runs in the control panel window. Uses the Web Audio API with low-latency settings.
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = 'karaoke-mic-v1';
  const prefs = { input: '', output: '', vol: 100, reverb: 30, echo: 10, oldTimey: 0 };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
  if (typeof prefs.oldTimey === 'boolean') prefs.oldTimey = prefs.oldTimey ? 100 : 0; // was an on/off button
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

  // Old timey mic: a 1930s radio voice. Narrow band (no lows, no highs), a nasal bump around 1.7 kHz,
  // valve-ish saturation and a faint record crackle. Both paths always run; the slider crossfades them.
  function gritCurve(n = 2048, k = 2) {
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; curve[i] = Math.tanh(k * x) / Math.tanh(k); }
    return curve;
  }
  function crackleBuffer(ctx, seconds = 6) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * 0.12;          // hiss
    for (let i = 0; i < len; i++) {                                                // pops
      if (Math.random() < 0.0006) {
        const amp = (0.3 + Math.random() * 0.7) * (Math.random() < 0.5 ? -1 : 1);
        for (let j = 0; j < 40 && i + j < len; j++) d[i + j] += amp * Math.exp(-j / 6);
      }
    }
    return buf;
  }
  function applyOldTimey() {
    if (!nodes) return;
    const t = ctx.currentTime, a = prefs.oldTimey / 100;
    // A straight blend: the two paths are the same voice, so an equal-power fade would add up too loud
    // halfway. The old path sits after its saturator at 0.7, about as loud as the clean voice.
    nodes.clean.gain.setTargetAtTime(1 - a, t, 0.03);
    nodes.old.gain.setTargetAtTime(a * 0.7, t, 0.03);
    nodes.crackle.gain.setTargetAtTime(a * 0.005, t, 0.03); // barely there: a hint of record, not a fire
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

    // voice = the mic, clean or old timey (crossfaded), feeding the effects
    const voice = ctx.createGain();
    const clean = ctx.createGain();
    const old = ctx.createGain();
    old.gain.value = 0;
    const biquad = (type, frequency, Q, gain = 0) => {
      const f = ctx.createBiquadFilter();
      f.type = type; f.frequency.value = frequency; f.Q.value = Q; f.gain.value = gain;
      return f;
    };
    const grit = ctx.createWaveShaper();
    grit.curve = gritCurve();
    // Make up the narrow band's lost level BEFORE the saturator: loud notes then round off at its
    // ceiling instead of overshooting into the limiter and crunching.
    const drive = ctx.createGain();
    drive.gain.value = 1.6;
    grit.oversample = '2x';
    const crackleSrc = ctx.createBufferSource();
    crackleSrc.buffer = crackleBuffer(ctx);
    crackleSrc.loop = true;
    const crackle = ctx.createGain();
    crackle.gain.value = 0;

    src.connect(input);
    input.connect(analyser);
    input.connect(clean).connect(voice);
    input.connect(biquad('highpass', 450, 0.7)).connect(biquad('lowpass', 3200, 0.7))
      .connect(biquad('peaking', 1700, 1, 5)).connect(drive).connect(grit).connect(old).connect(voice);
    crackleSrc.connect(biquad('highpass', 800, 0.7)).connect(crackle).connect(master);
    crackleSrc.start();
    voice.connect(master);                                   // dry
    voice.connect(convolver).connect(wet).connect(master);   // reverb
    voice.connect(delay); delay.connect(feedback).connect(delay); delay.connect(echo).connect(master); // echo
    master.connect(limiter).connect(ctx.destination);
    // Practice recordings: the voice as heard plus (while recording) the song, through their own
    // soft limiter so the two together can't clip.
    const recDest = ctx.createMediaStreamDestination();
    const recMix = ctx.createGain();
    const recClip = ctx.createWaveShaper();
    recClip.curve = softClipCurve();
    limiter.connect(recMix);
    recMix.connect(recClip).connect(recDest);

    nodes = { input, wet, echo, feedback, analyser, recDest, recMix, clean, old, crackle };
    applyLevels();
    applyOldTimey();
    await setOutput(prefs.output);
    await ctx.resume();
    meter();
    await listDevices();
    const ms = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
    const track = stream.getAudioTracks()[0];
    const label = (track?.label || 'microphone').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)/i, ''); // drop USB ids
    $('micInfo').textContent = `${label}${ms ? ` · ~${ms} ms delay` : ''}`;
    $('micToggle').textContent = 'turn mic OFF';
    $('recToggle').hidden = typeof MediaRecorder === 'undefined';
  }

  function stop() {
    stopRecording();
    $('recToggle').hidden = true;
    cancelAnimationFrame(meterRaf);
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
    ctx = stream = nodes = null;
    setMeter(0);
    $('micToggle').textContent = 'turn mic ON';
    $('micInfo').textContent = '';
  }

  // ---------- practice recording: the mic after volume/reverb/echo (not the song) ----------
  let recorder = null, recTimer = 0, takeCount = 0;
  const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  // Saved takes must open in QuickTime/Music, so record AAC (.m4a) when the browser can; otherwise
  // (Firefox, older browsers) record whatever it does and convert to .wav when the take ends.
  const recMime = () => ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm']
    .find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
  const isAac = (type) => /mp4/.test(type) && !/opus/.test(type);

  async function toWav(blob) {
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await blob.arrayBuffer());
    const n = buf.length, rate = buf.sampleRate;
    const mono = new Float32Array(n);
    for (let c = 0; c < buf.numberOfChannels; c++) buf.getChannelData(c).forEach((v, i) => { mono[i] += v / buf.numberOfChannels; });
    const out = new DataView(new ArrayBuffer(44 + n * 2));
    const str = (o, t) => [...t].forEach((ch, i) => out.setUint8(o + i, ch.charCodeAt(0)));
    str(0, 'RIFF'); out.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
    out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
    str(36, 'data'); out.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, mono[i])) * 0x7fff, true);
    return new Blob([out], { type: 'audio/wav' });
  }

  async function finishTake(blob, seconds, song, started, withSong) {
    if (!blob.size) return;
    if (!isAac(blob.type)) {
      try { blob = await toWav(blob); } catch (e) { console.warn('could not convert take to wav', e); }
    }
    addTake(blob, seconds, song, started, withSong);
  }

  function startRecording() {
    if (!nodes || recorder) return;
    const mimeType = recMime();
    const chunks = [];
    const song = $('nowTitle').classList.contains('muted') ? '' : $('nowTitle').textContent.trim();
    const started = Date.now();
    recorder = new MediaRecorder(nodes.recDest.stream, mimeType ? { mimeType } : undefined);
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => finishTake(new Blob(chunks, { type: recorder?.mimeType || mimeType || 'audio/webm' }), (Date.now() - started) / 1000, song, started, backing.joined);
    recorder.start(1000);
    startBacking();
    const btn = $('recToggle');
    btn.classList.add('rec-on');
    const tick = () => { btn.textContent = `■ stop ${fmtTime((Date.now() - started) / 1000)}`; };
    tick(); recTimer = setInterval(tick, 500);
  }

  // ---------- the song in recordings ----------
  // The TV's audio can't be captured (YouTube's player is off-limits to pages), so while recording,
  // a silent copy of the song plays here from the downloaded file, kept in step with the TV, and is
  // mixed into the recording only. A song that was streaming from YouTube is downloaded first; it
  // joins the take once the download is done.
  const backing = { el: null, src: null, gain: null, id: null, ready: false, checking: false, joined: false, timer: 0 };

  function startBacking() {
    backing.joined = false;
    if (!window.karaokeNow || !nodes) return;
    backing.el = new Audio();
    backing.el.preload = 'auto';
    backing.src = ctx.createMediaElementSource(backing.el); // from now on it only plays into the graph
    backing.gain = ctx.createGain();
    backing.src.connect(backing.gain).connect(nodes.recMix);
    backing.id = null; backing.ready = false;
    backing.timer = setInterval(syncBacking, 250);
    syncBacking();
  }

  async function checkSong(id) {
    if (backing.checking) return;
    backing.checking = true;
    try {
      const p = await (await fetch(`/api/prepare?id=${encodeURIComponent(id)}&force=file`)).json();
      if (backing.id === id && p.status === 'ready') {
        backing.ready = true;
        backing.el.src = `/media/${id}.mp4`;
      }
    } catch {}
    setTimeout(() => { backing.checking = false; }, 2000); // ask again in 2 s while it downloads
  }

  function syncBacking() {
    const el = backing.el;
    if (!el) return;
    const now = window.karaokeNow();
    if (now.id !== backing.id) {           // new song (or none): start over
      el.pause(); el.removeAttribute('src'); el.load();
      backing.id = now.id; backing.ready = false; backing.checking = false;
    }
    if (!now.id) return;
    if (!backing.ready) return void checkSong(now.id);
    backing.gain.gain.value = (now.musicVol ?? 80) / 100; // same as the TV: the take keeps the mix u hear
    const target = now.time + (now.playing ? (Date.now() - now.lastSeen) / 1000 : 0);
    if (!now.playing) { if (!el.paused) el.pause(); return; }
    if (el.readyState < 1) return;
    if (Math.abs(el.currentTime - target) > 0.25) el.currentTime = target;
    if (el.paused) el.play().then(() => { backing.joined = true; }).catch(() => {});
  }

  function stopBacking() {
    clearInterval(backing.timer);
    if (backing.el) { backing.el.pause(); backing.el.removeAttribute('src'); backing.el.load(); }
    try { backing.src?.disconnect(); backing.gain?.disconnect(); } catch {}
    backing.el = backing.src = backing.gain = null;
  }

  function stopRecording() {
    if (!recorder) return;
    stopBacking();
    clearInterval(recTimer);
    const r = recorder;
    r.onstop = ((done) => () => { done(); recorder = null; })(r.onstop);
    r.stop();
    const btn = $('recToggle');
    btn.classList.remove('rec-on');
    btn.textContent = '● rec';
  }

  function addTake(blob, seconds, song, started, withSong) {
    if (!blob.size) return;
    const n = ++takeCount;
    const url = URL.createObjectURL(blob);
    const d = new Date(started), pad = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
    const ext = isAac(blob.type) ? 'm4a' : blob.type === 'audio/wav' ? 'wav' : 'webm';
    const safe = (s) => s.replace(/[\\/:*?"<>|]+/g, '').slice(0, 60).trim();
    const short = song.replace(/\s*[([][^)\]]*karaoke[^)\]]*[)\]]/gi, '').trim(); // drop "(Karaoke Version)"
    const li = document.createElement('li');
    li.className = 'take';
    // a tiny ▶/■ toggle instead of the browser's big audio player; plays on the speaker picked above
    const audio = new Audio(url);
    if (prefs.output && audio.setSinkId) audio.setSinkId(prefs.output).catch(() => {});
    const play = document.createElement('button');
    play.type = 'button'; play.className = 'bevel small take-play'; play.textContent = '▶';
    play.setAttribute('aria-label', `play take ${n}`);
    const showState = () => { play.textContent = audio.paused ? '▶' : '■'; };
    play.addEventListener('click', () => {
      if (audio.paused) {
        $('takes').querySelectorAll('.take').forEach((t) => t !== li && t._audio && !t._audio.paused && t._audio.pause());
        audio.currentTime = audio.ended ? 0 : audio.currentTime;
        audio.play();
      } else { audio.pause(); audio.currentTime = 0; }
    });
    audio.addEventListener('play', showState); audio.addEventListener('pause', showState); audio.addEventListener('ended', showState);
    li._audio = audio;
    const label = document.createElement('span');
    label.className = 'take-label';
    label.textContent = `take ${n} · ${fmtTime(seconds)}${short ? ` · ${short}` : ''}${withSong ? '' : ' (voice only)'}`;
    label.title = label.textContent;
    const save = document.createElement('a');
    save.href = url; save.className = 'linkbtn'; save.textContent = 'save';
    save.download = `take ${n}${short ? ` - ${safe(short)}` : ''} - ${stamp}.${ext}`;
    const del = document.createElement('button');
    del.className = 'linkbtn'; del.textContent = '×'; del.type = 'button';
    del.setAttribute('aria-label', `delete take ${n}`);
    del.addEventListener('click', () => { audio.pause(); URL.revokeObjectURL(url); li.remove(); $('takesBox').hidden = !$('takes').children.length; });
    li.append(play, label, save, del);
    $('takes').prepend(li);
    $('takesBox').hidden = false;
  }

  $('oldTimey').value = prefs.oldTimey;
  $('oldTimey').addEventListener('input', (e) => { prefs.oldTimey = +e.target.value; savePrefs(); applyOldTimey(); });

  $('recToggle').addEventListener('click', () => (recorder ? stopRecording() : startRecording()));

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
