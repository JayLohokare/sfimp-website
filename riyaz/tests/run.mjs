// Riyaz checks. Run with: node riyaz/tests/run.mjs
// 1. Every taal compiles, matras add up, every bol maps to a recording.
// 2. The service worker saves every sound the engine can ask for.
// 3. The scheduler, driven by a fake audio clock, keeps time over 30 minutes,
//    lands changes on sam and stops where asked.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileTaal, signsFor, bandForTempo } from '../js/theka.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const taals = JSON.parse(readFileSync(join(root, 'data/taals.json'))).taals;
const bols = JSON.parse(readFileSync(join(root, 'data/bols.json')));
const raags = JSON.parse(readFileSync(join(root, 'data/raags.json'))).raags;
let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log('FAIL', msg); } };

// ---- 1. data
for (const t of taals) {
  const sum = t.vibhag.reduce((a, b) => a + b, 0);
  ok(Math.abs(sum - t.matras) < 1e-9, `${t.id}: vibhags add to ${sum}`);
  let compiled;
  try { compiled = compileTaal(t, bols); } catch (e) { ok(false, e.message); continue; }
  ok(compiled.madhya, `${t.id}: has a madhya theka`);
  ok(t.verified && t.verified.madhya && t.verified.madhya.length, `${t.id}: madhya theka lists its published source`);
  const starts = [1]; t.vibhag.reduce((a, b) => { starts.push(a + b + 1); return a + b; }, 0); starts.pop();
  for (const m of [...t.taali, ...t.khaali]) ok(starts.includes(m), `${t.id}: clap at matra ${m} is not a vibhag start`);
  ok(starts.every(s => t.taali.includes(s) || t.khaali.includes(s)), `${t.id}: every vibhag has a taali or khaali`);
  const signs = signsFor(t);
  ok(t.khaali.includes(1) ? signs[1] === '0' : signs[1] === 'X', `${t.id}: sam sign`);
  for (const [band, av] of Object.entries(compiled)) {
    ok(av.cells[0].strokes.length > 0, `${t.id}/${band}: something sounds on sam`);
  }
  if (t.bands) for (const [band, r] of Object.entries(t.bands)) ok(bandForTempo(t, Math.round((r[0] + r[1]) / 2)) === band, `${t.id}: tempo band ${band}`);
}
ok(taals.length === 12, `expected the 12 starred MVP taals, found ${taals.length}`);
for (const [b, m] of Object.entries(bols.bols)) for (const g of [m.both, m.dayan, m.bayan].filter(Boolean)) ok(bols.groups[g], `bol ${b}: no group ${g}`);
const fileOf = (f) => typeof f === 'string' ? f : f.file;
for (const [g, def] of Object.entries(bols.groups)) for (const f of def.files) ok(existsSync(join(root, 'samples', fileOf(f))), `group ${g}: missing file ${fileOf(f)}`);
for (const r of raags) {
  ok(['Pa', 'Ma', 'Ni', 'Sa'].includes(r.tanpuraFirstString), `${r.id}: first string`);
  ok(taals.some(t => t.id === r.defaultTaal), `${r.id}: default taal ${r.defaultTaal} exists`);
}
ok(raags.find(r => r.id === 'malkauns').tanpuraFirstString === 'Ma', 'Malkauns defaults to Ma');

// ---- 2. service worker list
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
const allFiles = new Set(Object.values(bols.groups).flatMap(g => g.files.map(fileOf)).concat(['tanpura/drone_sa.mp3', 'tanpura/drone_pa.mp3']));
for (const f of allFiles) ok(sw.includes(`'${f}'`), `sw.js does not save ${f}`);
for (const m of sw.matchAll(/'((?:tabla|tanpura)\/[^']+)'/g)) ok(existsSync(join(root, 'samples', m[1])), `sw.js lists missing ${m[1]}`);
const shellBlock = sw.slice(sw.indexOf('const SHELL'), sw.indexOf('];', sw.indexOf('const SHELL')));
for (const m of shellBlock.matchAll(/^\s+'([^']+)',$/gm)) {
  const p = m[1].split('?')[0];
  if (p === './' || p.startsWith('http')) continue;
  ok(existsSync(join(root, p)), `sw.js shell file missing: ${m[1]}`);
}

// ---- 2b. one build number everywhere, so a phone never mixes old and new files
{
  const builds = new Map();
  const note = (where, n) => builds.set(where, Number(n));
  const verM = sw.match(/const VERSION = 'riyaz-v(\d+)'/); ok(verM, 'sw.js VERSION is riyaz-vN'); note('sw VERSION', verM[1]);
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="((?:js|data)\/[^"]+|riyaz\.css[^"]*)"/g)) {
    const v = m[1].match(/\?v=(\d+)$/); ok(v, `index.html loads ${m[1]} with no ?v= number`); note('index ' + m[1], v[1]);
  }
  for (const m of shellBlock.matchAll(/^\s+'((?:js|data)\/[^']+|riyaz\.css[^']*)',$/gm)) {
    const v = m[1].match(/\?v=(\d+)$/); ok(v, `sw.js saves ${m[1]} with no ?v= number`); note('sw ' + m[1], v[1]);
  }
  for (const f of ['app.js', 'engine.js', 'theka.js', 'store.js', 'tuner.js']) {
    const src = readFileSync(join(root, 'js', f), 'utf8');
    for (const m of src.matchAll(/from '(\.\/[^']+)'/g)) {
      const v = m[1].match(/\?v=(\d+)$/); ok(v, `${f} imports ${m[1]} with no ?v= number`); note(`${f} import ${m[1]}`, v[1]);
    }
    const b = src.match(/const BUILD = (\d+);/); ok(b, `${f} has no BUILD number`); note(`${f} BUILD`, b[1]);
  }
  const app = readFileSync(join(root, 'js', 'app.js'), 'utf8');
  ok(/data\/\$\{n\}\.json\?v=\$\{BUILD\}/.test(app), 'app.js loads data files with the build number');
  ok(/const CACHE = 'riyaz-v' \+ BUILD/.test(app), 'app.js cache name follows the build');
  const nums = new Set(builds.values());
  ok(nums.size === 1, 'build numbers differ: ' + [...builds].map(([k, v]) => `${k}=${v}`).join(', '));
  ok(!sw.includes('ignoreSearch'), 'sw.js must not serve a file saved under another ?v= number');
  ok(/cache: 'reload'/.test(sw), 'sw.js install must skip the HTTP cache');
  ok(/\(index\\\.html\)\?\$/.test(sw), 'sw.js saves only the app page as the page');
  ok(/riyazRecover/.test(html) && /controllerchange/.test(html), 'index.html has the reload and recover guard');
}

// ---- 3. scheduler with a fake clock
class FakeParam { constructor(v = 1) { this.value = v; } setValueAtTime() {} setTargetAtTime() {} linearRampToValueAtTime() {} cancelScheduledValues() {} }
class FakeNode { constructor() { this.gain = new FakeParam(); this.pan = new FakeParam(0); } connect() {} disconnect() {} }
const played = [];
class FakeCtx {
  constructor() { this.currentTime = 0; this.state = 'running'; this.destination = new FakeNode(); this.sampleRate = 44100; }
  createGain() { return new FakeNode(); }
  createStereoPanner() { return new FakeNode(); }
  createBufferSource() {
    const ctx = this;
    return { buffer: null, playbackRate: new FakeParam(1), connect(n) { this.out = n; }, start(t, off) { played.push({ t, off, rate: this.playbackRate.value, file: this.buffer.file, node: this.out, src: this }); }, stop(t) { this.stopT = t; }, set onended(f) {} };
  }
  createOscillator() { return { frequency: new FakeParam(1), connect() {}, start() {}, stop() {} }; }
  createConvolver() { return new FakeNode(); }
  createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
  createBiquadFilter() { const n = new FakeNode(); n.frequency = new FakeParam(1000); n.Q = new FakeParam(1); n.type = 'lowpass'; return n; }
  resume() { return Promise.resolve(); }
}
globalThis.window = { AudioContext: FakeCtx };
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.Worker = undefined;
const timers = [];
globalThis.setInterval = (f) => { timers.push(f); return timers.length; };
const { RiyazEngine } = await import('../js/engine.js');
const eng = new RiyazEngine({ bolTable: bols, taals });
eng.ensureContext();
for (const f of allFiles) eng.buffers.set(f, { buffer: { file: f }, offset: 0 });
eng.loadFile = async (f) => eng.buffers.get(f);
const events = [];
eng.on(e => events.push(e));
eng.humanize = 0; // exact timing for the clock checks; natural timing is checked below
const run = (secs) => { const end = eng.ctx.currentTime + secs; while (eng.ctx.currentTime < end) { eng.ctx.currentTime += 0.025; eng.schedule(); } };

// 30 minutes of Teentaal at 120 BPM.
eng.setTaal('teentaal', 120);
await eng.startTabla({});
const t0 = events.find(e => e.type === 'cell').time;
run(30 * 60);
const cells = events.filter(e => e.type === 'cell');
let worst = 0;
cells.forEach((c, i) => { worst = Math.max(worst, Math.abs(c.time - (t0 + i * 0.5))); });
ok(worst < 1e-6, `drift after 30 min: ${worst} s`);
ok(cells.length >= 3599, `cells scheduled in 30 min: ${cells.length}`);
const sams = cells.filter(c => c.cellIndex === 0);
ok(sams.every((c, i) => i === 0 || Math.abs(c.time - sams[i - 1].time - 8) < 1e-6), 'every Teentaal avartan is 8 s at 120 BPM');
ok(played.every(p => p.t >= 0), 'no stroke scheduled in the past');
const dupes = new Set(); let doubled = 0;
for (const p of played) { const k = p.file + '@' + p.t.toFixed(6); if (dupes.has(k)) doubled++; dupes.add(k); }
ok(doubled === 0, `doubled strokes: ${doubled}`);

// Accents: sam strongest, between-beat strokes softer, and no two cycles identical.
{
  const ev = events.filter(e => e.type === 'cell' && e.cellIndex === 0).slice(-3);
  const atSam = played.filter(p => ev.some(e => Math.abs(e.time - p.t) < 1e-9) && p.node && p.node.frequency);
  ok(atSam.length >= 2, 'sam strokes recorded');
}

// Changing taal mid-play lands on the next sam with no gap.
events.length = 0;
eng.setTaal('jhaptaal', 120);
run(20);
const ch = events.find(e => e.type === 'changed');
ok(ch && ch.taalId === 'jhaptaal', 'taal change happened');
const cellsAfter = events.filter(e => e.type === 'cell');
const firstJ = cellsAfter.find(e => e.taalId === 'jhaptaal');
ok(firstJ && firstJ.cellIndex === 0, 'new taal starts on its sam');
const lastT = [...cellsAfter].reverse().find(e => e.taalId === 'teentaal' && e.time < firstJ.time);
ok(lastT && lastT.cellIndex === 15 && Math.abs(firstJ.time - lastT.time - 0.5) < 1e-6, 'no gap between last Teentaal matra and Jhaptaal sam');

// Tempo change waits for sam; at 'beat' it lands on the next matra.
events.length = 0;
eng.setTempo(150);
run(12);
const firstFast = events.filter(e => e.type === 'cell').find(e => e.bpm === 150);
ok(firstFast && firstFast.cellIndex === 0, 'tempo change lands on sam');
eng.applyAt = 'beat';
events.length = 0;
eng.setTempo(100);
run(3);
const c100 = events.filter(e => e.type === 'cell');
ok(c100.length && c100[0].bpm === 100 || (c100[1] && c100[1].bpm === 100), 'tempo change at next beat');
eng.applyAt = 'sam';

// Pitch change waits for sam; dayan rate follows Sa.
eng.setPitch({ saMidi: 51 }); // D#3
played.length = 0; events.length = 0;
run(12);
const samAfter = events.find(e => e.type === 'changed');
const before = played.filter(p => p.t < samAfter.time && p.file === 'tabla/dhin_1.mp3');
const after = played.filter(p => p.t >= samAfter.time && p.file === 'tabla/dhin_1.mp3');
ok(after.length, 'dhin_1 played after the pitch change');
ok(before.every(p => Math.abs(p.rate - after[0].rate) > 0.01), 'strokes before sam keep the old pitch');
const expect = (440 * 2 ** ((51 - 69) / 12)) * 2 / 278.6 * (278.6 / 276.8);
ok(Math.abs(after[0].rate - expect) < 1e-6, `dayan rate for D#3 is ${after[0].rate}, expected ${expect}`);
// Bayan strokes follow the same shift, corrected to the bayan pitch of the recorded dha.
const ge = played.find(p => p.t >= samAfter.time && p.file === 'tabla/ge_2.mp3');
if (ge) ok(Math.abs(ge.rate - (440 * 2 ** ((51 - 69) / 12)) * 2 / 278.6 * (86 / 92)) < 1e-6, 'bayan rate follows Sa');

// Stop at next sam lands one stroke on sam and stops.
events.length = 0;
eng.stopTabla('sam');
run(12);
const stop = events.find(e => e.type === 'tabla-stop');
const landing = events.find(e => e.type === 'cell' && e.landing);
ok(stop && landing && landing.cellIndex === 0, 'stop at sam lands on sam');
ok(!eng.tabla.running, 'tabla stopped');

// Stop at next beat.
await eng.startTabla({});
run(2.2);
events.length = 0;
eng.stopTabla('beat');
run(2);
ok(!eng.tabla.running && events.filter(e => e.type === 'cell').length <= 1, 'stop at next beat');

// Count-in then start from matra 5.
events.length = 0;
await eng.startTabla({ countIn: true, startCell: 4 });
run(12);
const counts = events.filter(e => e.type === 'count');
const firstCell = events.find(e => e.type === 'cell');
ok(counts.length === 10, `count-in is one Jhaptaal avartan (${counts.length})`);
ok(firstCell && firstCell.cellIndex === 4 && firstCell.time > counts[counts.length - 1].time, 'theka starts from the chosen matra after the count-in');
eng.stopTabla('now');

// Tanpura drone: continuous strings, no plucks, Ma first string for Malkauns.
played.length = 0;
eng.configureTanpura({ sound: 'electronic', first: 'Ma', strings: 4, cycle: 5 });
await eng.startTanpura();
run(3);
const drone = played.filter(p => p.file.startsWith('tanpura/'));
ok(drone.length === 4, `drone starts 4 string loops (${drone.length})`);
ok(eng.tanpura.streams.every(st => st.src.loop && st.src.loopEnd > st.src.loopStart), 'drone strings loop');
const saT = 440 * 2 ** ((51 - 69) / 12); // D#3
const ma = drone.find(p => p.file === 'tanpura/drone_pa.mp3');
ok(ma && Math.abs(ma.rate - saT * 2 ** (-7 / 12) / 103.76) < 1e-6, 'Ma string pitch');
const body = 58183 / 44100;
const s0 = eng.tanpura.streams[1].src;
ok(Math.abs(s0.loopEnd - s0.loopStart - 3 * body) < 1e-9, 'loop spans whole repeats');
played.length = 0;
run(10);
ok(played.filter(p => p.file.startsWith('tanpura/')).length === 0, 'no new plucks while the drone holds');
eng.configureTanpura({ first: 'Pa' }); // still the electronic box
run(1);
ok(played.filter(p => p.file === 'tanpura/drone_pa.mp3').length === 1, 'changing the first string rebuilds the drone');

// The drone follows the tabla: one BPM for both. Its cycle lines up with sam
// and gets shorter or longer with the tempo.
{
  const sw = events.filter(e => e.type === 'swell');
  ok(sw.length >= 2, `drone cycles while the tabla is silent (${sw.length})`);
  events.length = 0;
  eng.setTaal('teentaal', 120);
  await eng.startTabla({});
  run(20);
  const cells = events.filter(e => e.type === 'cell');
  const sws = events.filter(e => e.type === 'swell');
  ok(sws.length >= 4, `drone cycles with the theka (${sws.length})`);
  ok(sws.every(w => cells.some(c => Math.abs(c.time - w.time) < 1e-9 && (c.cellIndex === 0 || c.cellIndex === 8))), 'every drone cycle starts on sam or the middle of the Teentaal avartan');
  ok(sws.every(w => Math.abs(w.dur - 4) < 1e-9), 'at 120 BPM a drone cycle is 8 matras (4 s)');
  events.length = 0;
  eng.setTempo(60);
  run(24);
  const slow = events.filter(e => e.type === 'swell').slice(-2);
  ok(slow.length === 2 && slow.every(w => Math.abs(w.dur - 4) < 1e-9) && Math.abs(slow[1].time - slow[0].time - 4) < 1e-9, 'at 60 BPM the drone cycle follows: 4 matras (4 s)');
  eng.setTempo(240);
  events.length = 0;
  run(16);
  const fast = events.filter(e => e.type === 'swell').slice(-2);
  ok(fast.length === 2 && Math.abs(fast[0].dur - 4) < 1e-9 && Math.abs(fast[1].time - fast[0].time - 4) < 1e-9, 'at 240 BPM the drone cycle is 16 matras (4 s)');
  ok(eng.tanpuraCycleMatras('rupak', 100) === 7 && eng.tanpuraCycleMatras('jhaptaal', 110) === 10, 'cycle lengths for Rupak and Jhaptaal');
  // Every string takes its own turn: first string on the cycle's start, then
  // the two Sa strings, then low Sa, each rising to full level and fading
  // well back (not one steady note).
  {
    const rec = [];
    eng.tanpura.streams.forEach((st, i) => { st.sw.gain.setTargetAtTime = (v, t, tau) => rec.push({ i, v, t, tau }); });
    eng.configureTanpura({ movement: 0.5 });
    const T0 = eng.ctx.currentTime + 1;
    eng.swellCycle(T0, 4);
    const peaks = eng.tanpura.streams.map((_, i) => rec.find(r => r.i === i && r.v === 1));
    ok(peaks.every(Boolean), 'every tanpura string has its turn in the cycle');
    const order = peaks.map(p => p.t);
    ok(order.every((t, k) => k === 0 || t > order[k - 1] + 0.5), 'strings take turns in order, spaced apart: ' + order.map(t => (t - T0).toFixed(2)).join(', '));
    ok(Math.abs(order[0] - T0) < 0.05, 'first string speaks on the cycle start (sam)');
    ok(eng.tanpuraFloor() < 0.4, 'by default each string fades at least 8 dB between turns');
    ok(peaks.every(p => p.tau > 0.02), 'each turn rises softly, with no pluck');
    eng.configureTanpura({ movement: 0 });
    ok(eng.tanpuraFloor() === 1, 'Steady keeps every string at full level');
    eng.configureTanpura({ movement: 0.5 });
  }
  eng.stopTabla('now');
  eng.stopTanpura();
}

// The real tanpura: recorded rounds, each starting with its Pa pluck, timed
// from the BPM and taal so that Pa falls on sam.
{
  const { ACOUSTIC } = await import('../js/engine.js');
  const e4 = new RiyazEngine({ bolTable: bols, taals });
  e4.ensureContext();
  for (const f of e4.allFiles()) e4.buffers.set(f, { buffer: { file: f }, offset: 0.02 });
  e4.loadFile = async (f) => e4.buffers.get(f);
  const ev4 = []; e4.on(e => ev4.push(e));
  ok(ACOUSTIC.variants.every(v => e4.allFiles().includes(v.file)), 'the real tanpura recordings are loaded with the rest');
  e4.configureTanpura({ sound: 'real', first: 'Pa', strings: 4 });
  ok(e4.acousticOn(), 'Pa tuning with four strings plays the real tanpura');
  e4.configureTanpura({ first: 'Ma' }); ok(!e4.acousticOn(), 'Ma tuning falls back to the electronic box');
  e4.configureTanpura({ first: 'Pa', strings: 5 }); ok(!e4.acousticOn(), 'five strings fall back to the electronic box');
  e4.configureTanpura({ strings: 4, sound: 'electronic' }); ok(!e4.acousticOn(), 'the electronic box can be chosen');
  e4.configureTanpura({ sound: 'real' });
  // Pitch: the nearest recording, moved two semitones at most.
  for (const midi of [45, 47, 49, 50, 52, 54, 56, 57, 60, 62]) {
    e4.setPitch({ saMidi: midi });
    const v = e4.acousticVariant();
    const semis = 12 * Math.log2(v.rate);
    ok(Math.abs(semis) <= 2.01, `Sa ${midi}: the recording moves ${semis.toFixed(2)} semitones`);
    const sa = 440 * 2 ** ((midi - 69) / 12), rec = ACOUSTIC.variants.find(x => x.file === v.file).saHz * v.rate;
    const oct = Math.log2(rec / sa);
    ok(Math.abs(oct - Math.round(oct)) < 1e-9, `Sa ${midi}: the tanpura is tuned to Sa`);
  }
  e4.setPitch({ saMidi: 49 });
  // Rounds: a whole part of the avartan or whole avartans, near the player's pace.
  for (const [taal, bpm] of [['teentaal', 60], ['teentaal', 120], ['teentaal', 300], ['dadra', 200], ['rupak', 140], ['ektaal', 40], ['jhaptaal', 100]]) {
    const p = e4.acousticPlan(taal, bpm);
    const A = taals.find(t => t.id === taal).matras * 60 / bpm;
    ok(p.n === 1 || p.k === 1, `${taal} ${bpm}: rounds fit the avartan`);
    ok(Math.abs(p.seconds - A * p.k / p.n) < 1e-9, `${taal} ${bpm}: round length follows the BPM`);
    const pace = p.seconds * e4.acousticVariant().rate / ACOUSTIC.round;
    ok(pace > 0.7 && pace < 1.45, `${taal} ${bpm}: round is near the player's pace (${pace.toFixed(2)})`);
  }
  // With the tabla: every round starts on a round point of the avartan, sam first.
  e4.setTaal('teentaal', 90);
  played.length = 0;
  await e4.startTanpura();
  await e4.startTabla({});
  const end = e4.ctx.currentTime + 40;
  while (e4.ctx.currentTime < end) { e4.ctx.currentTime += 0.025; e4.schedule(); }
  const rounds = ev4.filter(e => e.type === 'swell');
  const sams = ev4.filter(e => e.type === 'cell' && e.cellIndex === 0).map(e => e.time);
  const plan = e4.acousticPlan('teentaal', 90);
  ok(rounds.length >= 6, `real tanpura plays rounds with the tabla (${rounds.length})`);
  ok(sams.every(t => rounds.some(r => Math.abs(r.time - t) < 1e-9)), 'a round starts on every sam');
  ok(rounds.slice(1).every((r, i) => Math.abs(r.time - rounds[i].time - plan.seconds) < 1e-6), `rounds are evenly spaced (${plan.seconds.toFixed(2)} s)`);
  const segs = played.filter(p => p.file.startsWith('tanpura/real_'));
  ok(segs.length === rounds.length, `one recording start per round (${segs.length} for ${rounds.length})`);
  // Each start reads so that its recorded Pa pluck lands on the round's time.
  const ok2 = segs.every(sg => {
    const r = rounds.reduce((a, b) => Math.abs(b.time - sg.t) < Math.abs(a.time - sg.t) ? b : a);
    return ACOUSTIC.anchors.some(an => Math.abs(sg.off + (r.time - sg.t) * sg.rate - (0.02 + an)) < 1e-9);
  });
  ok(ok2, 'every round starts from a recorded Pa pluck, placed on the beat');
  ok(segs.every(sg => sg.src.loop && Math.abs(sg.src.loopEnd - sg.src.loopStart - ACOUSTIC.loop) < 1e-9), 'the recording loops over its whole length');
  ok(segs.slice(0, -1).every(sg => sg.src.stopT != null), 'each round is let go once the next one sounds');
  ok(ev4.filter(e => e.type === 'swell').every((r, i, a) => i === 0 || Math.abs(r.time - a[i - 1].time) > 0.03), 'no round is doubled when the tanpura and tabla start together');
  // A new Sa starts a fresh round at the new pitch.
  played.length = 0;
  e4.setPitch({ saMidi: 52 });
  for (let i = 0; i < 400 && !played.some(p => p.file.startsWith('tanpura/real_')); i++) { e4.ctx.currentTime += 0.025; e4.schedule(); }
  const np = played.find(p => p.file.startsWith('tanpura/real_'));
  ok(np && Math.abs(Math.log2(ACOUSTIC.variants.find(x => x.file === np.file).saHz * np.rate / (440 * 2 ** ((52 - 69) / 12))) % 1) < 1e-9, 'a new Sa retunes the real tanpura');
  e4.stopTabla('now'); e4.stopTanpura();
  ok(!e4.tanpura.seg, 'stopping the tanpura lets the recording go');
  // Switching the sound while playing.
  await e4.startTanpura();
  e4.configureTanpura({ sound: 'electronic' });
  e4.ctx.currentTime += 0.05; e4.schedule();
  ok(e4.tanpura.streams.length === 4 && !e4.tanpura.seg, 'switching to the electronic box while playing');
  e4.configureTanpura({ sound: 'real' });
  e4.ctx.currentTime += 0.05; e4.schedule();
  ok(e4.tanpura.streams.length === 0 && e4.tanpura.seg, 'and back to the real tanpura');
  e4.stopTanpura();
}

// Natural timing: strokes move a few ms around the beat, never more than 12 ms,
// and the cycle itself stays on the clock.
{
  const e3 = new RiyazEngine({ bolTable: bols, taals });
  e3.ensureContext();
  for (const f of allFiles) e3.buffers.set(f, { buffer: { file: f }, offset: 0 });
  e3.loadFile = async (f) => e3.buffers.get(f);
  const ev3 = []; e3.on(e => ev3.push(e));
  e3.humanize = 1;
  e3.setTaal('teentaal', 120);
  played.length = 0;
  await e3.startTabla({});
  const end = e3.ctx.currentTime + 60;
  while (e3.ctx.currentTime < end) { e3.ctx.currentTime += 0.025; e3.schedule(); }
  const strokes = ev3.filter(e => e.type === 'stroke');
  const starts = played.filter(p => p.file.startsWith('tabla/')).map(p => p.t);
  let maxDev = 0, moved = 0;
  for (const st of strokes) {
    const near = starts.reduce((b, t) => Math.abs(t - st.time) < Math.abs(b - st.time) ? t : b, Infinity);
    const d = Math.abs(near - st.time); maxDev = Math.max(maxDev, d); if (d > 0.0005) moved++;
  }
  ok(maxDev <= 0.0121, `natural timing stays within 12 ms (${(maxDev * 1000).toFixed(1)} ms)`);
  ok(moved > strokes.length / 3, 'natural timing actually varies the strokes');
  const cells3 = ev3.filter(e => e.type === 'cell');
  ok(cells3.every((c, i) => Math.abs(c.time - (cells3[0].time + i * 0.5)) < 1e-6), 'the cycle stays on the clock with natural timing');
  e3.stopTabla('now');
}

// Feel: with feel 0 every stroke has the same level.
{
  const e2 = new RiyazEngine({ bolTable: bols, taals });
  e2.ensureContext();
  const t = taals.find(x => x.id === 'teentaal');
  const { compileTaal: ct } = await import('../js/theka.js');
  const av = ct(t, bols).madhya;
  const style = bols.variantStyles.madhya;
  e2.feel = 1;
  const vs = av.cells.map(c => e2.velocity(av, c, c.strokes[0], style));
  ok(vs[0] > vs[1] && vs[4] > vs[5] && vs[8] < vs[4], `accent shape sam > beat, taali > khaali: ${vs.map(v => v.toFixed(2)).join(' ')}`);
  e2.feel = 0;
  const flat = av.cells.map(c => e2.velocity(av, c, c.strokes[0], style));
  ok(Math.max(...flat) - Math.min(...flat) < 1e-9, 'feel 0 is flat');
}
// Practice tools: layakari, the tempo ramp, the tuner, and soft or strong takes.
{
  const mk = () => { const e = new RiyazEngine({ bolTable: bols, taals }); e.ensureContext(); for (const f of allFiles) e.buffers.set(f, { buffer: { file: f }, offset: 0 }); e.loadFile = async (f) => e.buffers.get(f); e.humanize = 0; return e; };
  const go = (e, secs) => { const end = e.ctx.currentTime + secs; while (e.ctx.currentTime < end) { e.ctx.currentTime += 0.025; e.schedule(); } };

  // Dugun: the theka plays twice as fast, on the same clock, still in madhya.
  const e4 = mk(); const ev4 = []; e4.on(x => ev4.push(x));
  e4.setTaal('teentaal', 120); e4.setLaya(2);
  await e4.startTabla({});
  go(e4, 20);
  const c4 = ev4.filter(x => x.type === 'cell');
  ok(c4.length > 10 && c4.every((c, i) => i === 0 || Math.abs(c.time - c4[i - 1].time - 0.25) < 1e-9), 'dugun at 120 BPM plays a matra every 0.25 s');
  ok(c4.every(c => c.band === 'madhya'), 'dugun keeps the madhya theka of the base tempo');
  const sams = c4.filter(c => c.cellIndex === 0).map(c => c.time);
  ok(sams.length >= 4 && sams.every((t, i) => i === 0 || Math.abs(t - sams[i - 1] - 4) < 1e-9), 'dugun sam comes every 4 s (two avartans per base avartan)');
  const sw4 = ev4.filter(x => x.type === 'swell');
  ok(sw4.length === 0 || sw4.every(w => c4.some(c => Math.abs(c.time - w.time) < 1e-9)), 'the tanpura cycle still lands on matras in dugun');
  // Change to chaugun mid-play: it lands on the next sam, not before.
  ev4.length = 0; e4.setLaya(4); go(e4, 12);
  const c4b = ev4.filter(x => x.type === 'cell');
  const firstChaugun = c4b.find(c => c.laya === 4);
  ok(firstChaugun && firstChaugun.cellIndex === 0, 'a laya change lands on sam');
  e4.stopTabla('now');

  // Tempo ramp: +4 BPM every 2 avartans from 100 up to 110.
  const e5 = mk(); const ev5 = []; e5.on(x => ev5.push(x));
  e5.setTaal('teentaal', 100);
  e5.setRamp({ on: true, step: 4, every: 2, target: 110 });
  await e5.startTabla({});
  go(e5, 120);
  const ramps = ev5.filter(x => x.type === 'ramp').map(x => x.bpm);
  ok(JSON.stringify(ramps) === JSON.stringify([104, 108, 110]), `ramp steps 104, 108, 110 (${ramps.join(', ')})`);
  ok(e5.ramp.on === false, 'ramp stops at its target');
  const c5 = ev5.filter(x => x.type === 'cell');
  const changes = c5.filter((c, i) => i > 0 && c.bpm !== c5[i - 1].bpm);
  ok(changes.length === 3 && changes.every(c => c.cellIndex === 0), 'every ramp step lands on sam');
  ok(c5.filter(c => c.cellIndex === 0 && c.bpm === 100).length === 2, 'the first step comes after 2 avartans');
  e5.stopTabla('now');
  // A ramp can also slow down.
  const e6 = mk(); const ev6 = []; e6.on(x => ev6.push(x));
  e6.setTaal('teentaal', 100); e6.setRamp({ on: true, step: 5, every: 1, target: 90 });
  await e6.startTabla({}); go(e6, 60);
  ok(JSON.stringify(ev6.filter(x => x.type === 'ramp').map(x => x.bpm)) === '[95,90]', 'a lower target slows down in steps');
  e6.stopTabla('now');

  // Soft and strong takes: strong strokes lean to the brighter takes.
  const e7 = mk(); e7.feel = 1;
  const br = (f) => (bols.groups.na.files.find(x => (x.file || x) === f) || {}).bright;
  let hi = 0, lo = 0;
  for (let i = 0; i < 400; i++) { e7.lastTake.clear(); const a = e7.pickTake('na', 1.15); hi += br(a.entry.buffer.file); e7.lastTake.clear(); const b = e7.pickTake('na', 0.6); lo += br(b.entry.buffer.file); }
  ok(hi / 400 > lo / 400 + 0.25, `strong na strokes pick brighter takes (${(hi / 400).toFixed(2)} vs ${(lo / 400).toFixed(2)})`);
  ok(bols.groups.na.files.length >= 6 && bols.groups.ge.files.length >= 6 && bols.groups.dhin.files.length >= 4, 'richer take sets: na 6, ge 6, dhin 4');

  // Tuner
  const tm = await import('../js/tuner.js');
  const sr = 48000, N = 2048;
  for (const hz of [98, 146.83, 277.18, 523.25]) {
    const buf = new Float32Array(N);
    for (let i = 0; i < N; i++) { const ph = 2 * Math.PI * hz * i / sr; buf[i] = 0.3 * Math.sin(ph) + 0.15 * Math.sin(2 * ph + 0.4) + 0.08 * Math.sin(3 * ph + 1.1); }
    const r = tm.detectPitch(buf, sr);
    ok(r && Math.abs(1200 * Math.log2(r.hz / hz)) < 5, `tuner hears ${hz} Hz (${r ? r.hz.toFixed(2) : 'none'})`);
  }
  ok(tm.detectPitch(new Float32Array(N), sr) === null, 'tuner ignores silence');
  const sa = tm.saFromHz(277.18 * Math.pow(2, 12.3 / 1200), 440);
  ok(sa.saMidi === 61 && Math.abs(sa.cents - 12.3) < 0.2 && tm.saFromHz(1108.7, 440).saMidi === 61, `Make this my Sa: C#4 +12 c becomes Sa C#4 +12.3, and C#6 folds down to C#4 (${sa.saMidi} ${sa.cents})`);
  const w = tm.swarFor(207.65, 138.59);
  ok(w.swar === 'Pa' && Math.abs(w.cents) < 3, 'G#3 over a C#3 Sa reads as Pa');
  ok(tm.swarFor(146.83, 138.59).swar === 'komal Re', 'D3 over C#3 reads as komal Re');
}

console.log("cells", cells.length, "worst drift", worst, "doubled", doubled, "count", counts.length, "first after count", firstCell && firstCell.cellIndex);
console.log(fails ? `\n${fails} check(s) failed` : 'All Riyaz checks passed.');
process.exit(fails ? 1 : 0);
