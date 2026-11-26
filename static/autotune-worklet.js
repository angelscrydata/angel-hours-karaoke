// Hard autotune ("T-Pain mode") as an AudioWorklet. Loaded by mic.js.
//
// 1. Pitch detection: YIN on a 2x-downsampled copy of the voice, about every 5 ms.
// 2. Target: the nearest note of the chromatic scale (A = 440 Hz). The snap is instant, with no glide,
//    so slides and vibrato turn into staircases: that's the robot sound.
// 3. Pitch shift: two read heads move through a short delay line at the correction ratio, crossfading
//    (sin² windows) so each jump back happens while it's silent. The grain length is kept to an even
//    number of voice periods so the two heads stay in phase. Adds about 10 ms of delay.
//
// When off it passes the voice straight through, so toggling never clicks or reconnects the graph.

const LOG2_440 = Math.log2(440);

class Autotune extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.port.onmessage = (e) => { if ('on' in e.data) this.on = !!e.data.on; };

    const sr = sampleRate;
    this.dec = sr > 64000 ? 4 : 2;                 // detect pitch at ~22-24 kHz
    const dsr = sr / this.dec;
    this.dsr = dsr;
    this.tauMin = Math.floor(dsr / 1000);          // up to 1000 Hz
    this.tauMax = Math.ceil(dsr / 70);             // down to 70 Hz
    this.win = Math.ceil(dsr * 0.02);              // 20 ms integration window
    this.dlen = this.win + this.tauMax + 2;
    this.dbuf = new Float32Array(this.dlen);       // downsampled history (ring)
    this.dpos = 0; this.dacc = 0; this.dcount = 0;
    this.diff = new Float32Array(this.tauMax + 2);
    this.frame = new Float32Array(this.dlen);
    this.hop = Math.round(sr * 0.005);             // run detection every ~5 ms
    this.sinceDetect = 0;

    // delay line for the shifter
    this.size = 8192;                              // power of two, > max grain + margin
    this.buf = new Float32Array(this.size);
    this.w = 0;                                    // write index
    this.dmin = 24;                                // read heads stay at least this far behind
    this.grain = Math.round(sr * 0.02);            // current grain length W (samples)
    this.grainTarget = this.grain;
    this.phase = 0;                                // head A phase in [0,1); head B = phase + 0.5
    this.ratio = 1;                                // output pitch / input pitch
    this.note = -1;                                // MIDI note we're snapped to (-1 = none)
    this.reportIn = 0;
  }

  // YIN on the downsampled ring buffer. Returns frequency in Hz, or 0 if unvoiced.
  detect() {
    const { dlen, win, tauMin, tauMax, diff, frame, dbuf } = this;
    // unroll the ring into a linear frame (oldest first)
    let p = this.dpos;
    let energy = 0;
    for (let i = 0; i < dlen; i++) { const v = dbuf[p]; frame[i] = v; energy += v * v; p = p + 1 === dlen ? 0 : p + 1; }
    if (energy / dlen < 1e-5) return 0;            // too quiet to bother (about -50 dBFS)

    diff[0] = 1;
    let running = 0, best = -1;
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < win; j++) { const d = frame[j] - frame[j + tau]; s += d * d; }
      running += s;
      diff[tau] = running > 0 ? (s * tau) / running : 1; // cumulative mean normalized difference
    }
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (diff[tau] < 0.15) {                      // first dip under the threshold, then its bottom
        while (tau + 1 <= tauMax && diff[tau + 1] < diff[tau]) tau++;
        best = tau; break;
      }
    }
    if (best < 0) return 0;
    // parabolic interpolation around the minimum
    const a = diff[best - 1], b = diff[best], c = best + 1 <= tauMax ? diff[best + 1] : b;
    const den = a + c - 2 * b;
    const t = den !== 0 ? best + (a - c) / (2 * den) : best;
    return this.dsr / t;
  }

  retarget() {
    const f0 = this.detect();
    if (!f0) { this.ratio = 1; this.note = -1; return; }
    const midi = 69 + 12 * (Math.log2(f0) - LOG2_440);
    // tiny hysteresis so a note sung right between two keys doesn't buzz
    let n = Math.round(midi);
    if (this.note >= 0 && Math.abs(midi - this.note) < 0.6) n = this.note;
    this.note = n;
    this.ratio = Math.pow(2, (n - midi) / 12);
    // grain = smallest even number of periods that's at least ~8 ms
    const period = sampleRate / f0;
    const k = Math.max(1, Math.ceil((sampleRate * 0.008) / (2 * period)));
    this.grainTarget = Math.min(this.size / 2 - this.dmin - 4, 2 * k * period);
  }

  read(delay) {                                    // linear-interpolated read `delay` samples back
    const pos = this.w - delay;
    const i = Math.floor(pos), f = pos - i, m = this.size - 1;
    const a = this.buf[i & m], b = this.buf[(i + 1) & m];
    return a + (b - a) * f;
  }

  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const out = outputs[0];
    if (!inp) { for (const ch of out) ch.fill(0); return true; }
    const o = out[0];
    const m = this.size - 1;

    for (let i = 0; i < inp.length; i++) {
      const x = inp[i];
      this.buf[this.w & m] = x;

      // feed the detector (simple averaging = crude low-pass before decimation)
      this.dacc += x;
      if (++this.dcount === this.dec) {
        this.dbuf[this.dpos] = this.dacc / this.dec;
        this.dpos = this.dpos + 1 === this.dlen ? 0 : this.dpos + 1;
        this.dacc = 0; this.dcount = 0;
      }
      if (++this.sinceDetect >= this.hop) { this.sinceDetect = 0; if (this.on) this.retarget(); }

      if (!this.on) {
        o[i] = x;
      } else {
        this.grain += (this.grainTarget - this.grain) * 0.003;   // ease grain changes (~7 ms)
        const W = this.grain;
        this.phase += (this.ratio - 1) / W;
        this.phase -= Math.floor(this.phase);                    // wrap into [0,1)
        const pa = this.phase, pb = pa + 0.5 >= 1 ? pa - 0.5 : pa + 0.5;
        const ga = Math.sin(Math.PI * pa), gb = Math.sin(Math.PI * pb);
        o[i] = this.read(this.dmin + (1 - pa) * W) * ga * ga + this.read(this.dmin + (1 - pb) * W) * gb * gb;
      }
      this.w++;
    }
    for (let c = 1; c < out.length; c++) out[c].set(o);

    // tell the control panel which note we're on, ~10 times a second
    if (this.on && (this.reportIn -= inp.length) <= 0) {
      this.reportIn = sampleRate / 10;
      this.port.postMessage({ note: this.note });
    }
    return true;
  }
}

registerProcessor('autotune', Autotune);
