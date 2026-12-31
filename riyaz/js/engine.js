// Riyaz audio engine: Web Audio only, every stroke scheduled ahead against
// AudioContext.currentTime by a lookahead scheduler (25 ms tick). Timing never
// comes from timer counts, so the cycle does not drift.

import { compileTaal, bandForTempo } from './theka.js';

const TICK_MS = 25;
const LOOKAHEAD_VISIBLE = 0.12;  // seconds scheduled ahead while on screen
const LOOKAHEAD_HIDDEN = 1.5;    // further ahead when hidden, since timers slow down
const MIN_BPM = 10;
const MAX_BPM = 700;

// Tanpura reference pitches, measured from the recordings (see samples/CREDITS.md).
const TANPURA = {
  saHz: 138.5,   // csharp.mp3: C#3
  paHz: 103.76,  // gsharp.mp3: G#2, mandra Pa of that C# tanpura
  files: { sa: 'tanpura/csharp.mp3', pa: 'tanpura/gsharp.mp3' },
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
    this.pendingPitch = null;
    this.surTabla = false;
    this.tanpuraOctave = 'auto';

    // Tabla state
    this.applyAt = 'sam';       // 'sam' | 'beat'
    this.tabla = {
      running: false, taalId: 'teentaal', variant: 'auto', bpm: 120,
      band: 'madhya', av: null, cellIdx: 0, avartan: 0, nextTime: 0,
      countIn: 0, stopRequest: null, startedAt: 0,
    };
    this.pending = {};
    this.voices = { dayan: null, bayan: null, both: null };
    this.avartanLift = 1;
    this.feel = 0.8;            // 0 = every stroke the same level, 1 = full accents and dynamics
    this.rand = mulberry32(20261231);
    this.levels = { dayan: 1, bayan: 0.85 };
    this.activeVoices = new Set();

    // Tanpura state
    this.tanpura = {
      running: false, nextTime: 0, step: 0,
      cycle: 5, strings: 4, first: 'Pa', second: 'Ni',
      vol: { first: 0.9, sa: 0.8, kharaj: 0.7 },
      lastVoice: new Map(),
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
    this.dayanGain.connect(this.tablaGain); this.bayanGain.connect(this.tablaGain); this.bothGain.connect(this.tablaGain);
    this.tablaGain.connect(this.tablaPan); this.tablaPan.connect(this.master);
    this.tanpuraPan = pan(); this.tanpuraGain = g(0.6); this.tanpuraFade = g(1.0);
    this.tanpuraFade.connect(this.tanpuraGain); this.tanpuraGain.connect(this.tanpuraPan); this.tanpuraPan.connect(this.master);
    this.clickGain = g(0.5); this.clickGain.connect(this.master);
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
    Object.values(TANPURA.files).forEach(f => files.add(f));
    return [...files];
  }

  loadGroups(groups) { return Promise.all(this.filesForGroups(groups).map(f => this.loadFile(f))); }
  loadTanpura() { return Promise.all(Object.values(TANPURA.files).map(f => this.loadFile(f))); }
  loadAll() { return Promise.allSettled(this.allFiles().map(f => this.loadFile(f))); }

  pickTake(group) {
    const grp = this.bolTable.groups[group];
    if (!grp) return null;
    const n = (this.rr.get(group) || 0);
    this.rr.set(group, n + 1);
    // Rotate through equivalent takes; skip ones not decoded yet.
    for (let i = 0; i < grp.files.length; i++) {
      const item = grp.files[(n + i) % grp.files.length];
      const f = fileOf(item);
      if (this.buffers.has(f)) return { entry: this.buffers.get(f), drum: grp.drum, hz: typeof item === 'object' ? item.hz : null };
    }
    return null;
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
    if (this.pendingPitch) { this.pitch = this.pendingPitch; this.pendingPitch = null; changed = true; }
    return changed;
  }

  // ---- Tanpura controls ----------------------------------------------------

  configureTanpura(cfg) { Object.assign(this.tanpura, cfg); if (cfg.vol) this.tanpura.vol = { ...this.tanpura.vol, ...cfg.vol }; }

  tanpuraPattern() {
    const tp = this.tanpura;
    if (tp.strings === 5) {
      return [
        { s: tp.first, role: 'first', at: 0 },
        { s: tp.second, role: 'first', at: 0.2 },
        { s: 'Sa', role: 'sa', at: 0.38 },
        { s: 'Sa', role: 'sa', at: 0.54 },
        { s: 'kharaj', role: 'kharaj', at: 0.7 },
      ];
    }
    return [
      { s: tp.first, role: 'first', at: 0 },
      { s: 'Sa', role: 'sa', at: 0.28 },
      { s: 'Sa', role: 'sa', at: 0.48 },
      { s: 'kharaj', role: 'kharaj', at: 0.68 },
    ];
  }

  async startTanpura() {
    await this.resume();
    await this.loadTanpura();
    const tp = this.tanpura;
    const now = this.ctx.currentTime;
    this.tanpuraFade.gain.cancelScheduledValues(now);
    this.tanpuraFade.gain.setValueAtTime(1, now);
    if (tp.running) return;
    tp.running = true;
    tp.step = 0;
    tp.cycleStart = now + 0.05;
    tp.nextTime = tp.cycleStart;
    this.emit({ type: 'tanpura-start' });
    this.schedule();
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
    for (const v of this.activeVoices) if (v.drum === 'tanpura') { try { v.src.stop(now + fade + 0.05); } catch (e) {} }
    this.emit({ type: 'tanpura-stop' });
  }

  // ---- Scheduler -----------------------------------------------------------

  schedule() {
    if (!this.ctx) return;
    const horizon = this.ctx.currentTime + (document.hidden ? LOOKAHEAD_HIDDEN : LOOKAHEAD_VISIBLE);
    let guard = 0;
    while (this.tabla.running && this.tabla.nextTime < horizon && guard++ < 256) this.scheduleCell();
    guard = 0;
    while (this.tanpura.running && this.tanpura.nextTime < horizon && guard++ < 64) this.schedulePluck();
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
      const taalBefore = t.taalId;
      if (this.applyPending(atSam)) {
        t.band = this.resolveBand(t.taalId, t.variant, t.bpm);
        t.av = this.getCompiled(t.taalId)[t.band];
        if (t.taalId !== taalBefore) this.loadGroups(this.groupsNeeded(t.taalId)).catch(() => {});
        this.emit({ type: 'changed', time, taalId: t.taalId, band: t.band, bpm: t.bpm, pitch: this.pitch });
      } else if (t.variant === 'auto') {
        const b = this.resolveBand(t.taalId, 'auto', t.bpm);
        if (b !== t.band && atSam) { t.band = b; t.av = this.getCompiled(t.taalId)[b]; this.emit({ type: 'changed', time, taalId: t.taalId, band: b, bpm: t.bpm, pitch: this.pitch }); }
      }
    }
    if (t.stopRequest === 'beat') { this.finishStop(time); return; }

    const cell = t.av.cells[Math.min(t.cellIdx, t.av.cells.length - 1)];
    const spm = 60 / t.bpm;
    const cellLen = cell.dur * spm;
    const style = this.bolTable.variantStyles[t.band] || {};
    const rate = this.dayanRate();
    this.emit({ type: 'cell', time, cellIndex: cell.index, avartan: t.avartan, taalId: t.taalId, band: t.band, bpm: t.bpm, dur: cellLen });
    if (cell.isSam) this.avartanLift = 1 + (this.rand() - 0.5) * 0.06; // each cycle a little different
    for (const s of cell.strokes) {
      const at = time + s.at * cellLen;
      this.playBol(s.bol, at, this.velocity(t.av, cell, s, style), rate, style);
      this.emit({ type: 'stroke', time: at, cellIndex: cell.index, part: s.part, bol: s.bol });
    }

    t.nextTime = time + cellLen;
    t.cellIdx += 1;
    if (t.cellIdx >= t.av.cells.length) { t.cellIdx = 0; t.avartan += 1; }
  }

  landAndStop(time) {
    const t = this.tabla;
    this.applyPending(true);
    const band = this.resolveBand(t.taalId, t.variant, t.bpm);
    const cell = this.getCompiled(t.taalId)[band].cells[0];
    const style = this.bolTable.variantStyles[band] || {};
    for (const s of cell.strokes.filter(s => s.at === 0)) this.playBol(s.bol, time, Math.min(1.15, (style.accent || 1.1)), this.dayanRate(), style);
    this.emit({ type: 'cell', time, cellIndex: 0, avartan: t.avartan, taalId: t.taalId, band, bpm: t.bpm, dur: 60 / t.bpm, landing: true });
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
      const take = this.pickTake(m.both);
      if (take) {
        const r = rate * (take.hz ? ref.dayanSaHz / take.hz : 1);
        this.play(take, time, { drum: 'both', gain: vel, vel, rate: r, dest: this.bothGain, closed });
        return;
      }
    }
    if (m.dayan) {
      const take = this.pickTake(m.dayan);
      if (take) {
        const r = rate * (take.hz ? ref.dayanSaHz / take.hz : 1);
        this.play(take, time, { drum: 'dayan', gain: vel, vel, rate: r, dest: this.dayanGain, closed });
      }
    }
    if (m.bayan) {
      const grp = m.bayan === 'ge' && style.bayanGroup && this.bolTable.groups[style.bayanGroup] ? style.bayanGroup : m.bayan;
      const take = this.pickTake(grp) || this.pickTake(m.bayan);
      if (take) {
        // The bayan follows the same shift as the dayan, so a recorded dha and
        // a separate ge always sound like the same drum.
        const r = rate * (take.hz ? (ref.bayanHz || take.hz) / take.hz : 1);
        this.play(take, time, { drum: 'bayan', gain: vel * (m.dayan ? 0.9 : 1), vel, rate: r, dest: this.bayanGain, closed });
      }
    }
  }

  schedulePluck() {
    const tp = this.tanpura;
    const pattern = this.tanpuraPattern();
    const step = pattern[tp.step % pattern.length];
    const time = tp.nextTime;
    const saT = this.tanpuraSaHz();
    let semis = STRING_NOTES[step.s] ?? 0;
    const target = saT * Math.pow(2, semis / 12);
    // Strings at or below Pa use the Pa recording, the rest the Sa recording.
    let file, ref;
    if (step.s === 'kharaj') { file = TANPURA.files.sa; ref = TANPURA.saHz; }
    else if (semis <= -4) { file = TANPURA.files.pa; ref = TANPURA.paHz; }
    else { file = TANPURA.files.sa; ref = TANPURA.saHz; }
    const entry = this.buffers.get(file);
    const vol = tp.vol[step.role] ?? 0.8;
    if (entry && vol > 0) {
      const key = step.role + ':' + (tp.step % pattern.length);
      const prev = tp.lastVoice.get(key);
      if (prev) this.release(prev, time, 0.25);
      const v = this.play({ entry, drum: 'tanpura' }, time, { drum: 'tanpura', gain: vol, rate: target / ref, dest: this.tanpuraFade });
      tp.lastVoice.set(key, v);
    }
    this.emit({ type: 'pluck', time, string: step.s });
    tp.step += 1;
    if (tp.step % pattern.length === 0) tp.cycleStart += tp.cycle;
    const nextStep = pattern[tp.step % pattern.length];
    tp.nextTime = tp.cycleStart + nextStep.at * tp.cycle;
  }

  // ---- Voices --------------------------------------------------------------

  play(take, time, { drum, gain = 1, vel = null, rate = 1, dest, closed = false }) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = take.entry.buffer;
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
    src.start(Math.max(time, ctx.currentTime), take.entry.offset);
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
    const map = { master: this.master, tabla: this.tablaGain, dayan: this.dayanGain, bayan: this.bayanGain, tanpura: this.tanpuraGain };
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
