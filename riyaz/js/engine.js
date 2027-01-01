// Riyaz audio engine: Web Audio only, every stroke scheduled ahead against
// AudioContext.currentTime by a lookahead scheduler (25 ms tick). Timing never
// comes from timer counts, so the cycle does not drift.

import { compileTaal, bandForTempo } from './theka.js?v=9';

// Every Riyaz file carries the same build number; app.js checks they match.
export const BUILD = 9;

const TICK_MS = 25;
const LOOKAHEAD_VISIBLE = 0.12;  // seconds scheduled ahead while on screen
const LOOKAHEAD_HIDDEN = 1.5;    // further ahead when hidden, since timers slow down
const MIN_BPM = 10;
const MAX_BPM = 700;

// Tanpura reference pitches, measured from the recordings (see samples/CREDITS.md).
// Tanpura drone loops, built from the recorded plucks (see samples/CREDITS.txt):
// the ringing part of each pluck, evened out and looped, so the drone is
// continuous with no pluck attacks. 'body' is the exact repeat length in
// samples at 44.1 kHz; the files hold several repeats.
const TANPURA = {
  saHz: 138.5,   // drone_sa.mp3: C#3
  paHz: 103.76,  // drone_pa.mp3: G#2, mandra Pa of that C# tanpura
  files: { sa: 'tanpura/drone_sa.mp3', pa: 'tanpura/drone_pa.mp3' },
  body: { 'tanpura/drone_sa.mp3': 58183, 'tanpura/drone_pa.mp3': 118751 },
  sampleRate: 44100,
};

// A real acoustic tanpura (see samples/CREDITS.txt): one recording, tuned
// Pa, Sa, Sa, low Sa, at four pitches. Each file holds an 18.15 s seamless
// loop (and its first 2.5 s again, so it can loop with no seam). The loop has
// three plucking rounds; `anchors` is where each round's Pa pluck falls.
export const ACOUSTIC = {
  variants: [
    { file: 'tanpura/real_pa_46.mp3', saHz: 116.54, gain: 1.06 }, // A#2
    { file: 'tanpura/real_pa_50.mp3', saHz: 146.83, gain: 1 },    // D3
    { file: 'tanpura/real_pa_54.mp3', saHz: 185.0, gain: 1 },     // F#3
    { file: 'tanpura/real_pa_58.mp3', saHz: 233.08, gain: 1 },    // A#3
  ],
  loop: 800415 / 44100,
  loopStart: 1.0,
  anchors: [1.779, 7.812, 13.798],
  round: 18.15 / 3,   // the player's own round, about 6 s
  level: 0.45,
};

// Tanpura string notes, in semitones from madhya Sa.
export const STRING_NOTES = {
  'Pa': -5, 'Ma': -7, 'Ma#': -6, 'ni': -2, 'Ni': -1, 'Sa': 0, 'kharaj': -12,
};

export function noteHz(midi, cents = 0, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12) * Math.pow(2, cents / 1200);
}

// Pick the octave of `hz` closest (in log terms) to `ref`.
function nearestOctave(hz, ref) {
  const k = Math.round(Math.log2(ref / hz));
  return hz * Math.pow(2, k);
}

export class RiyazEngine {
  constructor({ bolTable, taals, sampleBase = 'samples/' }) {
    this.bolTable = bolTable;
    this.taals = new Map(taals.map(t => [t.id, t]));
    this.compiled = new Map();
    this.sampleBase = sampleBase;
    this.buffers = new Map();      // file -> {buffer, offset}
    this.loading = new Map();      // file -> Promise
    this.rr = new Map();           // round-robin counters per group
    this.listeners = new Set();
    this.ctx = null;

    // Pitch
    this.pitch = { saMidi: 49, cents: 0, a4: 440 }; // C#3
    // Riyaz ramp: change the tempo by `step` BPM every `every` avartans until
    // it reaches `target`. Steps land on sam, like any tempo change.
    this.ramp = { on: false, step: 2, every: 4, target: 160, count: 0 };
    this.pendingPitch = null;
    this.surTabla = false;
    this.tanpuraOctave = 'auto';

    // Tabla state
    this.applyAt = 'sam';       // 'sam' | 'beat'
    this.tabla = {
      running: false, taalId: 'teentaal', variant: 'auto', bpm: 120,
      band: 'madhya', av: null, cellIdx: 0, avartan: 0, nextTime: 0,
      countIn: 0, stopRequest: null, startedAt: 0,
      // Layakari: 1 = thah, 2 = dugun, 4 = chaugun. The theka plays this many
      // times faster than the base tempo; sam still falls on the base sam.
      laya: 1,
    };
    this.pending = {};
    this.voices = { dayan: null, bayan: null, both: null };
    this.avartanLift = 1;
    this.feel = 0.8;
    this.humanize = 0.5;        // 0 = machine-exact, 1 = a relaxed live player
    this.lastTake = new Map();            // 0 = every stroke the same level, 1 = full accents and dynamics
    this.rand = mulberry32(20261231);
    this.levels = { dayan: 1, bayan: 0.85 };
    this.activeVoices = new Set();

    // Tanpura state
    this.tanpura = {
      running: false, nextTime: 0, step: 0,
      movement: 0.5, strings: 4, first: 'Pa', second: 'Ni', nextCycle: 0,
      // 'real': the acoustic recording (Pa tuning, four strings);
      // 'electronic': the drone from an electronic tanpura, any tuning.
      sound: 'real', seg: null, lastRound: -1,
      vol: { first: 0.9, sa: 0.8, kharaj: 0.7 },
      streams: [], key: '',
    };
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) fn(ev); }

  // ---- Setup ---------------------------------------------------------------

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'playback' });
    this.ctx = ctx;
    const g = (v) => { const n = ctx.createGain(); n.gain.value = v; return n; };
    const pan = () => (ctx.createStereoPanner ? ctx.createStereoPanner() : g(1));
    this.master = g(0.9);
    if (ctx.createDynamicsCompressor) {
      // A gentle limiter so loud sam strokes over the tanpura never clip.
      const lim = ctx.createDynamicsCompressor();
      lim.threshold.value = -4; lim.knee.value = 3; lim.ratio.value = 12;
      lim.attack.value = 0.003; lim.release.value = 0.12;
      this.master.connect(lim); lim.connect(ctx.destination);
    } else {
      this.master.connect(ctx.destination);
    }
    this.tablaPan = pan(); this.tablaGain = g(0.9);
    this.dayanGain = g(1.0); this.bayanGain = g(0.85);
    this.bothGain = g(0.92); // recorded strokes on both drums (dha, dhin)
    // A little width, as if sitting in front of the player: the dayan
    // slightly to one side, the bayan slightly to the other.
    const spread = (node, x) => {
      if (!ctx.createStereoPanner) { node.connect(this.tablaGain); return; }
      const p = ctx.createStereoPanner(); p.pan.value = x; node.connect(p); p.connect(this.tablaGain);
    };
    spread(this.dayanGain, 0.14); spread(this.bayanGain, -0.14); spread(this.bothGain, 0);
    this.tablaGain.connect(this.tablaPan); this.tablaPan.connect(this.master);
    this.tanpuraPan = pan(); this.tanpuraGain = g(0.6); this.tanpuraFade = g(1.0);
    this.tanpuraFade.connect(this.tanpuraGain); this.tanpuraGain.connect(this.tanpuraPan); this.tanpuraPan.connect(this.master);
    this.clickGain = g(0.5); this.clickGain.connect(this.master);
    // A small room, so the tabla and drone sound like they are in a space
    // rather than dry samples. Built here, so it works offline.
    if (ctx.createConvolver) {
      this.room = ctx.createConvolver();
      this.room.buffer = roomImpulse(ctx);
      this.roomGain = g(0.35);
      this.room.connect(this.roomGain); this.roomGain.connect(this.master);
      this.tablaSend = g(0.22); this.tablaPan.connect(this.tablaSend); this.tablaSend.connect(this.room);
      this.tanpuraSend = g(0.16); this.tanpuraPan.connect(this.tanpuraSend); this.tanpuraSend.connect(this.room);
    }
    this.startTimer();
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    });
    return ctx;
  }

  startTimer() {
    // A worker timer keeps ticking when the page is in the background, where
    // main-thread timers are slowed down. Built from a blob so it works offline.
    try {
      const src = `let id=null;onmessage=e=>{if(e.data==='start'){clearInterval(id);id=setInterval(()=>postMessage('t'),${TICK_MS});}else if(e.data==='stop'){clearInterval(id);}}`;
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      this.worker = new Worker(url);
      this.worker.onmessage = () => this.schedule();
      this.worker.postMessage('start');
    } catch (e) {
      this.worker = null;
      setInterval(() => this.schedule(), TICK_MS);
    }
  }

  async resume() {
    const ctx = this.ensureContext();
    if (ctx.state !== 'running') await ctx.resume();
  }

  // ---- Samples -------------------------------------------------------------

  async loadFile(file) {
    if (this.buffers.has(file)) return this.buffers.get(file);
    if (this.loading.has(file)) return this.loading.get(file);
    const ctx = this.ensureContext();
    const p = fetch(this.sampleBase + file)
      .then(r => { if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`); return r.arrayBuffer(); })
      .then(ab => new Promise((res, rej) => ctx.decodeAudioData(ab, res, rej)))
      .then(buffer => {
        const entry = { buffer, offset: onsetOffset(buffer) };
        this.buffers.set(file, entry);
        this.loading.delete(file);
        return entry;
      })
      .catch(err => { this.loading.delete(file); throw err; });
    this.loading.set(file, p);
    return p;
  }

  filesForGroups(groups) {
    const files = [];
    for (const g of groups) {
      const grp = this.bolTable.groups[g];
      if (grp) files.push(...grp.files.map(fileOf));
    }
    return files;
  }

  allFiles() {
    const files = new Set();
    for (const g of Object.values(this.bolTable.groups)) g.files.forEach(f => files.add(fileOf(f)));
    this.tanpuraFiles().forEach(f => files.add(f));
    return [...files];
  }

  loadGroups(groups) { return Promise.all(this.filesForGroups(groups).map(f => this.loadFile(f))); }
  loadTanpura() { return Promise.all(this.tanpuraFiles().map(f => this.loadFile(f))); }
  tanpuraFiles() { return [...Object.values(TANPURA.files), ...ACOUSTIC.variants.map(v => v.file)]; }
  loadAll() { return Promise.allSettled(this.allFiles().map(f => this.loadFile(f))); }

  pickTake(group, vel = null) {
    const grp = this.bolTable.groups[group];
    if (!grp) return null;
    // Pick a take at random, never the same one twice in a row, from those
    // already decoded. With a velocity, strong strokes lean toward the
    // brighter recorded takes and soft ones toward the darker, like a
    // player's real soft and strong strokes.
    const ready = grp.files.filter(it => this.buffers.has(fileOf(it)));
    if (!ready.length) return null;
    const last = this.lastTake.get(group);
    let pool = ready.length > 1 ? ready.filter(it => fileOf(it) !== last) : ready;
    let item;
    const f = Math.max(0, Math.min(1, this.feel));
    if (vel != null && f > 0 && pool.some(it => typeof it === 'object' && it.bright != null)) {
      const tb = Math.max(0, Math.min(1, (vel - 0.7) / 0.45));
      const w = pool.map(it => {
        const br = typeof it === 'object' && it.bright != null ? it.bright : 0.5;
        return Math.exp(-(((br - tb) / 0.45) ** 2) * f);
      });
      let r = this.rand() * w.reduce((a, x) => a + x, 0);
      item = pool[pool.length - 1];
      for (let i = 0; i < pool.length; i++) { r -= w[i]; if (r <= 0) { item = pool[i]; break; } }
    } else item = pool[Math.floor(this.rand() * pool.length)];
    this.lastTake.set(group, fileOf(item));
    return { entry: this.buffers.get(fileOf(item)), drum: grp.drum, hz: typeof item === 'object' ? item.hz : null };
  }

  // ---- Pitch ---------------------------------------------------------------

  saHz(p = this.pitch) { return noteHz(p.saMidi, p.cents, p.a4); }

  dayanRate() {
    const ref = this.bolTable.reference.dayanSaHz;
    const sa = this.saHz();
    let target = nearestOctave(sa, ref);
    // Sur tabla: when Sa is B2 or higher, tune the dayan an octave lower
    // where the recording allows it.
    if (this.surTabla && this.pitch.saMidi >= 47 && target / 2 / ref >= 0.6) target /= 2;
    return target / ref;
  }

  tanpuraSaHz() {
    const sa = this.saHz();
    let t = nearestOctave(sa, TANPURA.saHz);
    if (this.tanpuraOctave === 'lower') t /= 2;
    if (this.tanpuraOctave === 'higher') t *= 2;
    // Keep inside what the recordings can stretch to without sounding wrong.
    while (t / TANPURA.saHz > 1.6) t /= 2;
    while (t / TANPURA.saHz < 0.62) t *= 2;
    return t;
  }

  setPitch(p) {
    const next = { ...this.pitch, ...p };
    if (this.tabla.running) { this.pendingPitch = next; this.emit({ type: 'pending', what: 'pitch' }); }
    else this.pitch = next;
  }

  // ---- Tabla controls ------------------------------------------------------

  getCompiled(taalId) {
    if (!this.compiled.has(taalId)) this.compiled.set(taalId, compileTaal(this.taals.get(taalId), this.bolTable));
    return this.compiled.get(taalId);
  }

  resolveBand(taalId, variant, bpm) {
    const taal = this.taals.get(taalId);
    if (variant && variant !== 'auto' && taal.thekas[variant]) return variant;
    return bandForTempo(taal, bpm);
  }

  clampBpm(taalId, bpm) {
    const r = this.taals.get(taalId).tempoRange || [MIN_BPM, MAX_BPM];
    return Math.max(Math.max(MIN_BPM, r[0]), Math.min(Math.min(MAX_BPM, r[1]), bpm));
  }

  // bpm (optional) is the tempo to use once the new taal starts.
  setTaal(taalId, bpm) {
    if (!this.taals.has(taalId)) return;
    if (this.tabla.running) {
      if (taalId === this.tabla.taalId) { delete this.pending.taalId; delete this.pending.taalBpm; }
      else { this.pending.taalId = taalId; this.pending.taalBpm = bpm; }
      this.emit({ type: 'pending', what: 'taal' });
    } else {
      this.tabla.taalId = taalId;
      this.tabla.bpm = this.clampBpm(taalId, bpm != null ? bpm : this.tabla.bpm);
    }
  }

  // The tempo the theka actually plays at: base BPM times the laya.
  effBpm() { return this.tabla.bpm * (this.tabla.laya || 1); }

  setLaya(l) {
    l = [1, 2, 4].includes(Number(l)) ? Number(l) : 1;
    if (this.tabla.running) { this.pending.laya = l; this.emit({ type: 'pending', what: 'laya' }); }
    else this.tabla.laya = l;
  }

  setRamp(cfg) {
    Object.assign(this.ramp, cfg);
    if (cfg.on) this.ramp.count = 0;
  }

  setVariant(v) {
    if (this.tabla.running) { this.pending.variant = v; this.emit({ type: 'pending', what: 'variant' }); }
    else this.tabla.variant = v;
  }

  setTempo(bpm) {
    const taalId = this.pending.taalId || this.tabla.taalId;
    const b = this.clampBpm(taalId, Math.round(bpm * 10) / 10);
    if (this.tabla.running) { this.pending.bpm = b; this.emit({ type: 'pending', what: 'tempo' }); }
    else this.tabla.bpm = b;
    return b;
  }

  // opts: { startCell, countIn }
  async startTabla(opts = {}) {
    await this.resume();
    const t = this.tabla;
    if (t.running) return;
    await this.loadGroups(this.groupsNeeded(t.taalId));
    this.applyPending(true);
    t.band = this.resolveBand(t.taalId, t.variant, t.bpm);
    t.av = this.getCompiled(t.taalId)[t.band];
    t.cellIdx = Math.min(opts.startCell || 0, t.av.cells.length - 1);
    t.avartan = 1;
    t.countIn = opts.countIn ? t.av.cells.length : 0;
    t.countCell = 0;
    t.stopRequest = null;
    t.nextTime = this.ctx.currentTime + 0.06;
    t.startedAt = t.nextTime + (t.countIn ? this.countInLength() : 0);
    t.running = true;
    this.emit({ type: 'tabla-start', time: t.nextTime, startedAt: t.startedAt, countIn: t.countIn > 0 });
    this.schedule();
  }

  countInLength() {
    const t = this.tabla;
    return t.av.cells.reduce((s, c) => s + c.dur, 0) * 60 / t.bpm;
  }

  groupsNeeded(taalId) {
    const taal = this.taals.get(taalId);
    const need = new Set(['ke']);
    for (const [band, av] of Object.entries(this.getCompiled(taal.id))) {
      const style = this.bolTable.variantStyles[band] || {};
      for (const c of av.cells) for (const s of c.strokes) {
        const m = this.bolTable.bols[s.bol];
        if (m.both) need.add(m.both);
        if (m.dayan) need.add(m.dayan);
        if (m.bayan) need.add(m.bayan === 'ge' && style.bayanGroup ? style.bayanGroup : m.bayan);
      }
    }
    return [...need];
  }

  // mode: 'now' | 'beat' | 'sam'
  stopTabla(mode = 'sam') {
    const t = this.tabla;
    if (!t.running) return;
    if (mode === 'now' || t.countIn > 0) {
      t.running = false;
      this.choke('dayan', this.ctx.currentTime, 0.03);
      this.choke('bayan', this.ctx.currentTime, 0.03);
      this.choke('both', this.ctx.currentTime, 0.03);
      for (const v of this.activeVoices) if (v.drum === 'click' || v.time > this.ctx.currentTime) this.killVoice(v, this.ctx.currentTime);
      this.emit({ type: 'tabla-stop', time: this.ctx.currentTime });
      return;
    }
    t.stopRequest = mode;
    this.emit({ type: 'stopping', mode });
  }

  applyPending(atSam) {
    const t = this.tabla;
    const p = this.pending;
    let changed = false;
    if (atSam && p.taalId && p.taalId !== t.taalId) {
      t.taalId = p.taalId;
      t.bpm = this.clampBpm(t.taalId, p.taalBpm != null ? p.taalBpm : t.bpm);
      changed = true;
    }
    if (atSam) { delete p.taalId; delete p.taalBpm; }
    if (p.bpm != null) { t.bpm = this.clampBpm(t.taalId, p.bpm); delete p.bpm; changed = true; }
    if (p.variant != null) { t.variant = p.variant; delete p.variant; changed = true; }
    if (atSam && p.laya != null) { t.laya = p.laya; delete p.laya; changed = true; }
    if (this.pendingPitch) { this.pitch = this.pendingPitch; this.pendingPitch = null; changed = true; }
    return changed;
  }

  // ---- Tanpura controls ----------------------------------------------------

  configureTanpura(cfg) {
    Object.assign(this.tanpura, cfg);
    if (cfg.vol) this.tanpura.vol = { ...this.tanpura.vol, ...cfg.vol };
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    // Volumes change in place; only a change of note rebuilds the drone.
    if (cfg.vol) for (const st of this.tanpura.streams) st.g.gain.setTargetAtTime(this.streamVol(st.role, st.level), now, 0.05);
  }

  // The drone's strings: each is a continuous looped stream. Two madhya Sa
  // strings, slightly apart in tuning and phase, as on a real tanpura.
  tanpuraStrings() {
    const tp = this.tanpura;
    // 'at' is where in each tanpura cycle the string swells, in the order a
    // tanpura player sounds them: first string on sam, then the Sa strings,
    // then the low Sa.
    const five = tp.strings === 5;
    const list = [{ s: tp.first, role: 'first', detune: 0, phase: 0.0, at: 0 }];
    if (five) list.push({ s: tp.second, role: 'first', detune: 1.5, phase: 0.31, level: 0.8, at: 0.2 });
    list.push({ s: 'Sa', role: 'sa', detune: -1.8, phase: 0.17, at: five ? 0.38 : 0.28 });
    list.push({ s: 'Sa', role: 'sa', detune: 2.2, phase: 0.63, at: five ? 0.54 : 0.48 });
    list.push({ s: 'kharaj', role: 'kharaj', detune: 0.6, phase: 0.42, at: five ? 0.7 : 0.68 });
    return list;
  }

  tanpuraKey() {
    const tp = this.tanpura;
    return JSON.stringify([this.saHz(), this.tanpuraOctave, tp.first, tp.second, tp.strings, this.acousticOn()]);
  }

  // The real tanpura plays when it is chosen and the tuning is the one it was
  // recorded in (Pa, four strings); other tunings use the electronic drone.
  acousticOn() {
    const tp = this.tanpura;
    return tp.sound !== 'electronic' && tp.first === 'Pa' && tp.strings === 4;
  }

  // Which recording to play, and how far to retune it: the nearest of the
  // four pitches, so it moves by two semitones at most.
  acousticVariant() {
    let t = this.tanpuraSaHz();
    while (t > 262) t /= 2;
    while (t < 104) t *= 2;
    let best = ACOUSTIC.variants[0], err = Infinity;
    for (const v of ACOUSTIC.variants) {
      const e = Math.abs(Math.log(t / v.saHz));
      if (e < err) { err = e; best = v; }
    }
    return { file: best.file, rate: t / best.saHz, gain: best.gain };
  }

  // The real tanpura's round (Pa, Sa, Sa, low Sa) is timed from the BPM and
  // taal: a whole part of the avartan (n rounds to one avartan) or a whole
  // number of avartans (one round to k avartans), whichever is closest to the
  // player's own pace. Every round starts with Pa, so Pa always lands on sam.
  acousticPlan(taalId = this.tabla.taalId, bpm = this.effBpm()) {
    const taal = this.taals.get(taalId);
    const A = taal.matras * 60 / bpm;
    const target = ACOUSTIC.round / this.acousticVariant().rate;
    let best = null, err = Infinity;
    const consider = (n, k) => {
      const seconds = A * k / n;
      const e = Math.abs(Math.log(seconds / target));
      if (e < err - 1e-9) { err = e; best = { n, k, seconds, matras: taal.matras * k / n }; }
    };
    for (let n = 1; n <= 24; n++) consider(n, 1);
    for (let k = 2; k <= 8; k++) consider(1, k);
    return best;
  }

  async startTanpura() {
    await this.resume();
    await this.loadTanpura();
    const tp = this.tanpura;
    const now = this.ctx.currentTime;
    this.tanpuraFade.gain.cancelScheduledValues(now);
    this.tanpuraFade.gain.setValueAtTime(this.tanpuraFade.gain.value, now);
    this.tanpuraFade.gain.linearRampToValueAtTime(1, now + 0.05);
    if (tp.running) return;
    tp.running = true;
    tp.seg = null;
    // The first round starts when a tabla started now would play its sam.
    this.buildDrone(now + 0.06, 1.4);
    tp.nextCycle = this.acousticOn() ? now + 0.06 + this.acousticPlan().seconds : now + 0.3;
    this.emit({ type: 'tanpura-start' });
  }

  // (Re)build every string of the drone, fading the new strings in over
  // `fade` seconds and the old ones out, so a change of Sa or string never
  // cuts the sound.
  buildDrone(when, fade = 0.35) {
    const tp = this.tanpura;
    const old = tp.streams;
    tp.streams = [];
    tp.key = this.tanpuraKey();
    if (this.acousticOn()) {
      for (const st of old) this.stopStream(st, when, fade);
      // A new Sa or octave: a fresh round starts with Pa at the new pitch.
      const v = this.acousticVariant();
      if (tp.running && (!tp.seg || tp.seg.file !== v.file || Math.abs(tp.seg.rate - v.rate) > 1e-6)) {
        this.acousticRound(when, tp.seg ? 0.03 : 0.02);
        tp.nextCycle = when + this.acousticPlan().seconds;
      }
      return;
    }
    this.stopAcoustic(when, fade);
    const saT = this.tanpuraSaHz();
    for (const str of this.tanpuraStrings()) {
      const semis = STRING_NOTES[str.s] ?? 0;
      let file, ref;
      if (str.s === 'kharaj') { file = TANPURA.files.sa; ref = TANPURA.saHz; }
      else if (semis <= -4) { file = TANPURA.files.pa; ref = TANPURA.paHz; }
      else { file = TANPURA.files.sa; ref = TANPURA.saHz; }
      const entry = this.buffers.get(file);
      if (!entry) continue;
      const vol = this.streamVol(str.role, str.level);
      const target = saT * Math.pow(2, semis / 12) * Math.pow(2, str.detune / 1200);
      const st = this.startStream(entry, file, target / ref, vol, str.phase, when, fade);
      st.role = str.role; st.level = str.level || 1; st.at = str.at;
      tp.streams.push(st);
    }
    for (const st of old) this.stopStream(st, when, fade);
  }

  streamVol(role, level = 1) { return (this.tanpura.vol[role] ?? 0.8) * level * 0.5; }

  startStream(entry, file, rate, vol, phase, when, fade) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    src.playbackRate.value = rate;
    // Loop between two points one whole number of repeats apart: the sound
    // there is identical, so the loop has no seam, whatever the decoder adds.
    const body = TANPURA.body[file] / TANPURA.sampleRate;
    src.loop = true;
    src.loopStart = entry.offset + body;
    src.loopEnd = entry.offset + body * 4;
    const g = ctx.createGain();
    g.gain.value = 0;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(vol, when + fade);
    // Each string swells once per tanpura cycle, timed from the tabla's
    // tempo and taal (see swellCycle), so the drone moves with the music
    // without any pluck.
    const sw = ctx.createGain(); sw.gain.value = this.tanpuraFloor();
    // Each string also brightens as it speaks and mellows as it fades, the
    // way a tanpura's buzz blooms and settles, still without a pluck.
    let tone = null;
    if (ctx.createBiquadFilter) {
      tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.Q.value = 0.5;
      tone.frequency.value = this.tanpuraToneHz(this.tanpuraFloor());
      src.connect(tone); tone.connect(sw);
    } else src.connect(sw);
    sw.connect(g); g.connect(this.tanpuraFade);
    src.start(when, entry.offset + body * (1 + phase));
    return { src, g, sw, tone };
  }

  stopStream(st, when, fade) {
    try {
      st.g.gain.cancelScheduledValues(when);
      st.g.gain.setValueAtTime(st.g.gain.value, when);
      st.g.gain.linearRampToValueAtTime(0, when + fade);
      st.src.stop(when + fade + 0.05);
    } catch (e) {}
  }

  // One round of the real tanpura: the recording plays from one of its Pa
  // plucks, so that the Pa lands exactly at `T`. The round before rings on
  // under the new Pa and fades away, so the join hides under the pluck.
  acousticRound(T, fadeIn = 0.05) {
    const tp = this.tanpura, ctx = this.ctx;
    const v = this.acousticVariant();
    const entry = this.buffers.get(v.file);
    if (!entry) return false;
    const now = ctx.currentTime;
    if (tp.seg && Math.abs(tp.seg.T - T) < 0.03 && tp.seg.file === v.file) {
      // The same round asked for twice (the tanpura and the tabla starting
      // together): keep one. If the earlier one has not begun, the tabla's
      // sam takes its place exactly.
      if (tp.seg.when <= now || Math.abs(tp.seg.T - T) < 0.001) return false;
      try { tp.seg.src.stop(tp.seg.when); tp.seg.g.disconnect(); } catch (e) {}
      tp.seg = tp.seg.prev || null;
    }
    const when = Math.max(now, T - fadeIn);
    // Never the same recorded round twice in a row.
    let j = Math.floor(this.rand() * (ACOUSTIC.anchors.length - 1));
    if (j >= tp.lastRound && tp.lastRound >= 0) j += 1;
    j = Math.min(j, ACOUSTIC.anchors.length - 1);
    tp.lastRound = j;
    const src = ctx.createBufferSource();
    src.buffer = entry.buffer;
    src.playbackRate.value = v.rate;
    src.loop = true;
    src.loopStart = entry.offset + ACOUSTIC.loopStart;
    src.loopEnd = entry.offset + ACOUSTIC.loopStart + ACOUSTIC.loop;
    const g = ctx.createGain();
    const level = ACOUSTIC.level * v.gain;
    g.gain.value = 0;
    g.gain.setValueAtTime(0, when);
    if (T > when + 0.005) g.gain.linearRampToValueAtTime(level, T);
    else g.gain.setValueAtTime(level, when);
    src.connect(g); g.connect(this.tanpuraFade);
    src.start(when, entry.offset + ACOUSTIC.anchors[j] - (T - when) * v.rate);
    const prev = tp.seg;
    if (prev) {
      try {
        const at = Math.max(T, prev.T + 0.05);
        prev.g.gain.cancelScheduledValues(at);
        prev.g.gain.setTargetAtTime(0, at + 0.01, 0.14);
        prev.src.stop(at + 1.2);
      } catch (e) {}
    }
    if (prev) prev.prev = null;
    tp.seg = { src, g, T, when, file: v.file, rate: v.rate, prev };
    this.emit({ type: 'swell', time: T, dur: this.acousticPlan().seconds });
    return true;
  }

  stopAcoustic(when, fade = 0.35) {
    const tp = this.tanpura;
    const seg = tp.seg;
    tp.seg = null;
    if (!seg) return;
    try {
      seg.g.gain.cancelScheduledValues(when);
      seg.g.gain.setTargetAtTime(0, when, fade / 3);
      seg.src.stop(when + fade + 0.3);
    } catch (e) {}
  }

  // One tanpura cycle from `start`, lasting `dur`: a real round, or the
  // electronic strings' swells.
  tanpuraCycle(start, dur) {
    if (this.acousticOn()) this.acousticRound(start);
    else this.swellCycle(start, dur);
  }

  tanpuraCycleSeconds() {
    return this.acousticOn() ? this.acousticPlan().seconds : this.tanpuraCycleInfo().seconds;
  }

  // What the app shows about the cycle: its length in matras and seconds.
  tanpuraCycleDesc(taalId = this.tabla.taalId, bpm = this.effBpm()) {
    if (this.acousticOn()) {
      const p = this.acousticPlan(taalId, bpm);
      return { real: true, matras: p.matras, seconds: p.seconds, perAvartan: p.k === 1 ? p.n : 1 / p.k };
    }
    const m = this.tanpuraCycleMatras(taalId, bpm);
    return { real: false, matras: m, seconds: m * 60 / bpm };
  }

  // How many matras one tanpura cycle spans: a whole part of the avartan (or
  // a whole number of avartans) whose length is closest to about 4.5 s, so
  // the drone's cycle always lines up with sam and follows the BPM.
  tanpuraCycleMatras(taalId = this.tabla.taalId, bpm = this.effBpm()) {
    const taal = this.taals.get(taalId);
    const m = taal.matras;
    const spm = 60 / bpm;
    const cands = [];
    if (Number.isInteger(m)) for (let d = 2; d <= m; d++) if (m % d === 0) cands.push(d);
    for (let k = 1; k <= 4; k++) cands.push(m * k);
    let best = cands[0], err = Infinity;
    for (const c of cands) { const e = Math.abs(Math.log(c * spm / 4.5)); if (e < err - 1e-9) { err = e; best = c; } }
    return best;
  }

  tanpuraCycleInfo() {
    const matras = this.tanpuraCycleMatras();
    return { matras, seconds: matras * 60 / this.effBpm() };
  }

  // How quiet a string gets between its turns: 1 (Steady) keeps every string
  // at full level; the default 0.5 lets each fade about 10 dB, so every string
  // is heard taking its turn; full turns fade them to 0.1.
  tanpuraFloor() { return 1 - 0.9 * Math.pow(Math.max(0, Math.min(1, this.tanpura.movement)), 0.4); }

  // Schedule one tanpura cycle: each string in turn rises softly to full
  // level (about a tenth of a second, so it is heard as the next string
  // speaking, not as a pluck), then fades back toward the floor until its
  // next turn. Every step is a setTarget curve, so the level never jumps.
  // Cancels whatever was scheduled from `start` on, so the tabla's sam can
  // take over the timing cleanly.
  // Lowpass corner for a string at level `v` (floor..1): open at full level.
  tanpuraToneHz(v) { return 2200 * Math.pow(9000 / 2200, Math.max(0, Math.min(1, v))); }

  swellCycle(start, dur) {
    const floor = this.tanpuraFloor();
    const lo = this.tanpuraToneHz(floor), hi = this.tanpuraToneHz(1);
    const rise = Math.min(0.14, 0.03 + 0.025 * dur);
    const tau = 0.2 * dur;
    for (const st of this.tanpura.streams) {
      const p = st.sw.gain;
      const o = start + Math.max(0.02, (st.at || 0) * dur);
      try {
        p.cancelScheduledValues(start);
        p.setTargetAtTime(floor, start, tau);
        p.setTargetAtTime(1, o, rise / 3);
        p.setTargetAtTime(floor, o + rise, tau);
        if (st.tone) {
          const f = st.tone.frequency;
          f.cancelScheduledValues(start);
          f.setTargetAtTime(lo, start, tau);
          f.setTargetAtTime(hi, o, rise / 3);
          f.setTargetAtTime(lo, o + rise, tau * 0.8);
        }
      } catch (e) {}
    }
    this.emit({ type: 'swell', time: start, dur });
  }

  stopTanpura(fade = 1.6) {
    const tp = this.tanpura;
    if (!tp.running || !this.ctx) return;
    tp.running = false;
    const now = this.ctx.currentTime;
    const g = this.tanpuraFade.gain;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(0, now + fade);
    for (const st of tp.streams) { try { st.src.stop(now + fade + 0.05); } catch (e) {} }
    tp.streams = [];
    if (tp.seg) { try { tp.seg.src.stop(now + fade + 0.05); } catch (e) {} tp.seg = null; }
    this.emit({ type: 'tanpura-stop' });
  }

  // ---- Scheduler -----------------------------------------------------------

  schedule() {
    if (!this.ctx) return;
    const horizon = this.ctx.currentTime + (document.hidden ? LOOKAHEAD_HIDDEN : LOOKAHEAD_VISIBLE);
    let guard = 0;
    while (this.tabla.running && this.tabla.nextTime < horizon && guard++ < 256) this.scheduleCell();
    // The drone follows any change of Sa or strings. A new Sa set while the
    // tabla plays lands exactly on the tabla's sam.
    if (this.tanpura.running && this.tanpura.key !== this.tanpuraKey()) {
      const when = Math.max(this.ctx.currentTime + 0.02, this.pitchChangeAt || 0);
      this.buildDrone(when, 0.3);
    }
    // With the tabla silent (or counting in), the drone keeps its cycle from
    // the BPM and taal on its own; while the theka plays, its sam sets it.
    const tp = this.tanpura;
    if (tp.running && (!this.tabla.running || this.tabla.countIn > 0)) {
      guard = 0;
      while (tp.nextCycle < horizon && guard++ < 16) {
        const secs = this.tanpuraCycleSeconds();
        this.tanpuraCycle(tp.nextCycle, secs);
        tp.nextCycle += secs;
      }
    }
  }

  scheduleCell() {
    const t = this.tabla;
    const time = t.nextTime;

    // Count-in: one avartan of quiet clicks, louder on sam and taali.
    if (t.countIn > 0) {
      const c = t.av.cells[t.countCell];
      const take = this.pickTake('ke');
      if (take) this.play(take, time, { drum: 'click', gain: c.isSam ? 1 : (c.sign && c.sign !== '0' ? 0.75 : 0.45), dest: this.clickGain });
      this.emit({ type: 'count', time, left: t.countIn, cellIndex: c.index });
      t.nextTime = time + c.dur * 60 / t.bpm;
      t.countCell += 1; t.countIn -= 1;
      return;
    }

    // Cycle boundary: changes land here.
    const atSam = t.cellIdx === 0;
    if (atSam || this.applyAt === 'beat') {
      if (atSam && t.stopRequest === 'sam') { this.landAndStop(time); return; }
      if (atSam && t.avartan > 1) this.rampStep(time);
      const taalBefore = t.taalId;
      if (this.pendingPitch) this.pitchChangeAt = time;
      if (this.applyPending(atSam)) {
        t.band = this.resolveBand(t.taalId, t.variant, t.bpm);
        t.av = this.getCompiled(t.taalId)[t.band];
        if (t.taalId !== taalBefore) this.loadGroups(this.groupsNeeded(t.taalId)).catch(() => {});
        this.emit({ type: 'changed', time, taalId: t.taalId, band: t.band, bpm: t.bpm, laya: t.laya, pitch: this.pitch });
      } else if (t.variant === 'auto') {
        const b = this.resolveBand(t.taalId, 'auto', t.bpm);
        if (b !== t.band && atSam) { t.band = b; t.av = this.getCompiled(t.taalId)[b]; this.emit({ type: 'changed', time, taalId: t.taalId, band: b, bpm: t.bpm, pitch: this.pitch }); }
      }
    }
    if (t.stopRequest === 'beat') { this.finishStop(time); return; }

    const cell = t.av.cells[Math.min(t.cellIdx, t.av.cells.length - 1)];
    const spm = 60 / this.effBpm();
    const cellLen = cell.dur * spm;
    const style = this.bolTable.variantStyles[t.band] || {};
    const rate = this.dayanRate();
    this.emit({ type: 'cell', time, cellIndex: cell.index, avartan: t.avartan, taalId: t.taalId, band: t.band, bpm: t.bpm, laya: t.laya, dur: cellLen });
    if (cell.isSam) this.avartanLift = 1 + (this.rand() - 0.5) * 0.06; // each cycle a little different
    if (this.tanpura.running && this.acousticOn()) {
      // Real tanpura: a round starts at each of the plan's points in the
      // avartan (sam first), or on every k-th sam.
      const plan = this.acousticPlan(t.taalId, this.effBpm());
      if (plan.k === 1) {
        const step = plan.matras;
        const end = cell.start + cell.dur - 1e-9;
        for (let b = Math.ceil(cell.start / step - 1e-9) * step; b < end; b += step) {
          const T = time + (b - cell.start) * spm;
          this.acousticRound(T);
          this.tanpura.nextCycle = T + plan.seconds;
        }
      } else if (t.cellIdx === 0 && (t.avartan - 1) % plan.k === 0) {
        this.acousticRound(time);
        this.tanpura.nextCycle = time + plan.seconds;
      }
    } else if (this.tanpura.running) {
      const cm = this.tanpuraCycleMatras(t.taalId, this.effBpm());
      const pos = cell.start % cm;
      if (pos < 1e-9 || Math.abs(pos - cm) < 1e-9) {
        this.swellCycle(time, cm * spm);
        this.tanpura.nextCycle = time + cm * spm;
      }
    }
    for (const s of cell.strokes) {
      const at = time + s.at * cellLen;
      // Natural timing: a live player is a few milliseconds early or late,
      // never off the beat; sam stays closest to the clock.
      const h = Math.max(0, Math.min(1, this.humanize));
      const spread = 0.0045 * h * (cell.isSam && s.at === 0 ? 0.35 : 1) * Math.min(1, cellLen / 0.25);
      const jitter = Math.max(-0.012, Math.min(0.012, gauss(this.rand) * spread));
      this.playBol(s.bol, Math.max(time, at + jitter), this.velocity(t.av, cell, s, style), rate, style);
      this.emit({ type: 'stroke', time: at, cellIndex: cell.index, part: s.part, bol: s.bol });
    }

    t.nextTime = time + cellLen;
    t.cellIdx += 1;
    if (t.cellIdx >= t.av.cells.length) { t.cellIdx = 0; t.avartan += 1; }
  }

  // One step of the riyaz ramp, checked at each sam after the first. The new
  // tempo goes in as a pending change, so it lands on this sam.
  rampStep(time) {
    const r = this.ramp, t = this.tabla;
    if (!r.on) return;
    r.count += 1;
    if (r.count < Math.max(1, r.every)) return;
    r.count = 0;
    const cur = this.pending.bpm != null ? this.pending.bpm : t.bpm;
    const dir = Math.sign(r.target - cur);
    if (!dir) { r.on = false; this.emit({ type: 'ramp', time, bpm: cur, done: true }); return; }
    let next = cur + dir * Math.abs(r.step || 1);
    if ((dir > 0 && next >= r.target) || (dir < 0 && next <= r.target)) next = r.target;
    next = this.clampBpm(t.taalId, next);
    this.pending.bpm = next;
    const done = next === r.target || next === cur;
    if (done) r.on = false;
    this.emit({ type: 'ramp', time, bpm: next, done });
  }

  landAndStop(time) {
    const t = this.tabla;
    this.applyPending(true);
    const band = this.resolveBand(t.taalId, t.variant, t.bpm);
    const cell = this.getCompiled(t.taalId)[band].cells[0];
    const style = this.bolTable.variantStyles[band] || {};
    for (const s of cell.strokes.filter(s => s.at === 0)) this.playBol(s.bol, time, Math.min(1.15, (style.accent || 1.1)), this.dayanRate(), style);
    this.emit({ type: 'cell', time, cellIndex: 0, avartan: t.avartan, taalId: t.taalId, band, bpm: t.bpm, laya: t.laya, dur: 60 / this.effBpm(), landing: true });
    this.finishStop(time + 0.01);
  }

  finishStop(time) {
    this.tabla.running = false;
    this.tabla.stopRequest = null;
    this.emit({ type: 'tabla-stop', time });
  }

  // How hard a stroke is played, from where it falls in the cycle: sam
  // strongest, then the first beat of each taali vibhag, lighter in khaali,
  // lighter again between beats. 'feel' scales the whole shape; a small
  // variation keeps repeats from sounding stamped out. Timing is never moved.
  velocity(av, cell, s, style) {
    const kinds = this.bolTable.strokeKinds || {};
    const closed = (kinds.closed || []).includes(s.bol);
    const khaaliVibhag = (av.vibhagSigns || [])[cell.vibhag] === '0';
    let v;
    if (s.at === 0) {
      if (cell.isSam) v = style.accent || 1.1;
      else if (cell.firstOfVibhag) v = khaaliVibhag ? 0.86 : 0.95;
      else v = 0.8;
    } else {
      v = 0.66;
    }
    if (khaaliVibhag && !cell.isSam) v *= 0.92;
    if (closed) v *= (kinds.levels && kinds.levels.closed) || 0.82;
    if (s.accent === 'strong') v *= 1.15;
    if (s.accent === 'soft') v *= 0.6;
    // A slight lift into sam on the last matra of the cycle.
    if (cell.index === av.cells.length - 1) v *= 1.05;
    v *= this.avartanLift || 1;
    v *= 1 + (this.rand() - 0.5) * 0.12;
    const f = Math.max(0, Math.min(1, this.feel));
    v = 0.85 + (v - 0.85) * f;
    return Math.max(0.2, Math.min(1.2, v * (style.gain || 1)));
  }

  playBol(bol, time, vel, rate, style) {
    const m = this.bolTable.bols[bol];
    if (!m) return;
    const ref = this.bolTable.reference;
    const closed = ((this.bolTable.strokeKinds || {}).closed || []).includes(bol);
    if (m.both) {
      const take = this.pickTake(m.both, vel);
      if (take) {
        const r = rate * (take.hz ? ref.dayanSaHz / take.hz : 1);
        this.play(take, time, { drum: 'both', gain: vel, vel, rate: r, dest: this.bothGain, closed });
        return;
      }
    }
    if (m.dayan) {
      const take = this.pickTake(m.dayan, vel);
      if (take) {
        const r = rate * (take.hz ? ref.dayanSaHz / take.hz : 1);
        this.play(take, time, { drum: 'dayan', gain: vel, vel, rate: r, dest: this.dayanGain, closed });
      }
    }
    if (m.bayan) {
      const grp = m.bayan === 'ge' && style.bayanGroup && this.bolTable.groups[style.bayanGroup] ? style.bayanGroup : m.bayan;
      const take = this.pickTake(grp, vel) || this.pickTake(m.bayan, vel);
      if (take) {
        // The bayan follows the same shift as the dayan, so a recorded dha and
        // a separate ge always sound like the same drum.
        const r = rate * (take.hz ? (ref.bayanHz || take.hz) / take.hz : 1);
        this.play(take, time, { drum: 'bayan', gain: vel * (m.dayan ? 0.9 : 1), vel, rate: r, dest: this.bayanGain, closed });
      }
    }
  }

  // ---- Voices --------------------------------------------------------------

  play(take, time, { drum, gain = 1, vel = null, rate = 1, dest, closed = false }) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = take.entry.buffer;
    let startOffset = take.entry.offset;
    if (vel != null && this.humanize > 0) {
      // No two strokes quite alike: a few cents of pitch and a hair of the
      // attack, the way a hand never lands exactly the same.
      const h = Math.min(1, this.humanize);
      rate *= Math.pow(2, (gauss(this.rand) * 4 * h) / 1200);
      startOffset += this.rand() * 0.0012 * h;
    }
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    let head = g;
    if (vel != null && ctx.createBiquadFilter) {
      // Softer strokes are darker, as on a real drum.
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = 0.5;
      f.frequency.value = Math.min(18000, 1800 + 14000 * vel * vel);
      src.connect(f); f.connect(g);
      head = f;
    } else {
      src.connect(g);
    }
    g.connect(dest);
    const v = { src, g, drum, time, closed };
    if (drum === 'dayan' || drum === 'bayan' || drum === 'both') { this.damp(drum, time, closed); this.voices[drum] = v; }
    src.start(Math.max(time, ctx.currentTime), startOffset);
    this.activeVoices.add(v);
    src.onended = () => { this.activeVoices.delete(v); try { g.disconnect(); if (head !== g) head.disconnect(); } catch (e) {} };
    return v;
  }

  // A new stroke damps what is still ringing on the same drum. Closed strokes
  // (hand resting on the skin) stop it quickly; open strokes let it fade into
  // the new one, and a recorded dha keeps its bayan ringing under a dayan stroke.
  damp(drum, time, closed) {
    const T = { closed: 0.02, open: 0.07, underBoth: 0.18, bayanOpen: 0.16 };
    const hit = (slot, tau) => { const p = this.voices[slot]; if (p) { this.release(p, time, tau); this.voices[slot] = null; } };
    if (drum === 'both') {
      hit('dayan', 0.05); hit('bayan', 0.12);
      if (this.voices.both) this.release(this.voices.both, time, 0.06);
    } else if (drum === 'dayan') {
      hit('dayan', closed ? T.closed : T.open);
      const b = this.voices.both;
      if (b) { this.release(b, time, closed ? 0.05 : T.underBoth); this.voices.both = null; }
    } else if (drum === 'bayan') {
      hit('bayan', closed ? T.closed : T.bayanOpen);
      const b = this.voices.both;
      if (b && closed) { this.release(b, time, 0.04); this.voices.both = null; }
    }
  }

  choke(drum, time, tau) {
    const v = this.voices[drum];
    if (!v) return;
    this.release(v, time, tau);
    this.voices[drum] = null;
  }

  release(v, time, tau) {
    const t = Math.max(time, this.ctx.currentTime);
    try {
      v.g.gain.setTargetAtTime(0, t, tau / 2.5);
      v.src.stop(t + tau * 3 + 0.03);
    } catch (e) {}
  }

  killVoice(v, time) {
    try { v.g.gain.setValueAtTime(0, time); v.src.stop(time + 0.01); } catch (e) {}
  }

  // ---- Mixer ---------------------------------------------------------------

  setLevel(name, value) {
    if (name === 'dayan' || name === 'bayan') this.levels[name] = value;
    if (!this.ctx) return;
    if (name === 'dayan' || name === 'bayan') {
      // Recorded dha/dhin carry both drums, so they follow the average.
      this.bothGain.gain.setTargetAtTime((this.levels.dayan + this.levels.bayan) / 2 * 1.08, this.ctx.currentTime, 0.02);
    }
    const map = { master: this.master, tabla: this.tablaGain, dayan: this.dayanGain, bayan: this.bayanGain, tanpura: this.tanpuraGain, room: this.roomGain };
    const node = map[name];
    if (node) node.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  setPan(name, value) {
    if (!this.ctx) return;
    const node = name === 'tabla' ? this.tablaPan : name === 'tanpura' ? this.tanpuraPan : null;
    if (node && node.pan) node.pan.setTargetAtTime(value, this.ctx.currentTime, 0.02);
  }

  // Time as heard, for lighting the display in step with the sound.
  heardTime() {
    if (!this.ctx) return 0;
    const lat = (this.ctx.outputLatency || 0) || (this.ctx.baseLatency || 0);
    return this.ctx.currentTime - lat;
  }
}

// Where the sound starts in a decoded buffer. Decoders pad some formats with
// silence at the front; skipping it keeps every stroke on time.
export function onsetOffset(buffer) {
  const d = buffer.getChannelData(0);
  let peak = 0;
  const scan = Math.min(d.length, Math.floor(buffer.sampleRate * 0.3));
  for (let i = 0; i < scan; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
  const thr = Math.max(peak * 0.05, 1e-4);
  for (let i = 0; i < scan; i++) {
    if (Math.abs(d[i]) >= thr) return Math.max(0, (i - 16) / buffer.sampleRate);
  }
  return 0;
}

function fileOf(item) { return typeof item === 'string' ? item : item.file; }

// Small seeded random generator, so dynamics vary without Math.random churn.
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

// Standard normal random number (Box-Muller) from a uniform generator.
function gauss(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// A small, warm room: a few early reflections and a short dark tail.
function roomImpulse(ctx) {
  const sr = ctx.sampleRate || 44100;
  const len = Math.floor(sr * 1.1);
  const buf = ctx.createBuffer(2, len, sr);
  const rand = mulberry32(432);
  const taps = [0.011, 0.017, 0.023, 0.031, 0.043, 0.057];
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const n = rand() * 2 - 1;
      lp += (n - lp) * 0.22;                      // darken the tail
      d[i] = lp * Math.exp(-t / 0.16) * (t > 0.008 ? 1 : 0) * 0.6;
    }
    for (const [k, tp] of taps.entries()) {
      const i = Math.floor((tp + ch * 0.0017 * (k % 2 ? 1 : -1)) * sr);
      if (i < len) d[i] += (0.5 - k * 0.06) * (ch ? 0.9 : 1);
    }
  }
  return buf;
}
