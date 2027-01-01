// Riyaz tuner: listens to the microphone and finds the pitch of a steady
// sung or played note (YIN). Everything stays on this device: the sound is
// analysed in the browser and never recorded or sent anywhere.

// Every Riyaz file carries the same build number; app.js checks they match.
export const BUILD = 9;

const MIN_HZ = 70;
const MAX_HZ = 1400;

// YIN pitch detection on one frame. Returns { hz, clarity } or null.
export function detectPitch(buf, sr) {
  const n = buf.length;
  let rms = 0;
  for (let i = 0; i < n; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / n);
  if (rms < 0.008) return null; // too quiet to trust
  const maxLag = Math.min(Math.floor(sr / MIN_HZ), Math.floor(n / 2));
  const minLag = Math.max(2, Math.floor(sr / MAX_HZ));
  const w = n - maxLag;
  const d = new Float32Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let s = 0;
    for (let i = 0; i < w; i++) { const x = buf[i] - buf[i + tau]; s += x * x; }
    d[tau] = s;
  }
  // Cumulative mean normalised difference.
  const c = new Float32Array(maxLag + 1);
  c[0] = 1;
  let run = 0;
  for (let tau = 1; tau <= maxLag; tau++) { run += d[tau]; c[tau] = run ? d[tau] * tau / run : 1; }
  let tau = -1;
  for (let t = minLag; t <= maxLag; t++) {
    if (c[t] < 0.15) {
      while (t + 1 <= maxLag && c[t + 1] < c[t]) t++;
      tau = t; break;
    }
  }
  if (tau < 0) return null;
  // Parabolic interpolation around the dip.
  const a = c[tau - 1] ?? c[tau], b = c[tau], e = c[tau + 1] ?? c[tau];
  const den = a + e - 2 * b;
  const shift = den ? (a - e) / (2 * den) : 0;
  const hz = sr / (tau + shift);
  if (!(hz >= MIN_HZ && hz <= MAX_HZ)) return null;
  return { hz, clarity: 1 - b };
}

const SWARS = ['Sa', 'komal Re', 'Re', 'komal Ga', 'Ga', 'Ma', 'tivra Ma', 'Pa', 'komal Dha', 'Dha', 'komal Ni', 'Ni'];

// Where `hz` sits against the Sa at `saHz`: the nearest swar and how many
// cents sharp (+) or flat (-) of it.
export function swarFor(hz, saHz) {
  const semis = 12 * Math.log2(hz / saHz);
  const r = Math.round(semis);
  const idx = ((r % 12) + 12) % 12;
  const octave = Math.floor(r / 12);
  return { swar: SWARS[idx], octave, cents: (semis - r) * 100 };
}

// The Sa setting (semitone in the Riyaz range, plus fine cents) that matches
// a measured pitch, for the given A4 reference.
export function saFromHz(hz, a4, min = 45, max = 64) {
  let m = 69 + 12 * Math.log2(hz / a4);
  while (m < min - 0.5) m += 12;
  while (m > max + 0.5) m -= 12;
  let saMidi = Math.round(m);
  let cents = Math.round((m - saMidi) * 1000) / 10;
  if (saMidi < min) { saMidi = min; cents = 0; }
  if (saMidi > max) { saMidi = max; cents = 0; }
  return { saMidi, cents: Math.max(-50, Math.min(50, cents)) };
}

export class Tuner {
  constructor(onReading) {
    this.onReading = onReading;
    this.running = false;
    this.history = [];
  }

  async start(ctx) {
    if (this.running) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser cannot use the microphone.');
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    this.ctx = ctx;
    if (ctx.state !== 'running') await ctx.resume();
    this.src = ctx.createMediaStreamSource(this.stream);
    this.an = ctx.createAnalyser();
    this.an.fftSize = 2048;
    this.src.connect(this.an); // not connected to the speakers
    this.buf = new Float32Array(this.an.fftSize);
    this.running = true;
    this.history = [];
    const tick = () => {
      if (!this.running) return;
      this.an.getFloatTimeDomainData(this.buf);
      const r = detectPitch(this.buf, ctx.sampleRate);
      if (r && r.clarity > 0.8) {
        this.history.push(r.hz);
        if (this.history.length > 7) this.history.shift();
        const sorted = [...this.history].sort((a, b) => a - b);
        const med = sorted[Math.floor(sorted.length / 2)];
        // Steady when the last readings sit within about 15 cents.
        const spread = 1200 * Math.log2(sorted[sorted.length - 1] / sorted[0]);
        this.onReading({ hz: med, steady: this.history.length >= 5 && spread < 30 });
      } else {
        this.onReading(null);
      }
      this.timer = setTimeout(tick, 60);
    };
    tick();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    try { this.src && this.src.disconnect(); } catch (e) {}
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
  }
}
