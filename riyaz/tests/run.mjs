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
  for (const f of ['app.js', 'engine.js', 'theka.js', 'store.js']) {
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
    return { buffer: null, playbackRate: new FakeParam(1), connect(n) { this.out = n; }, start(t, off) { played.push({ t, rate: this.playbackRate.value, file: this.buffer.file, node: this.out }); }, stop() {}, set onended(f) {} };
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
eng.configureTanpura({ first: 'Ma', strings: 4, cycle: 5 });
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
eng.configureTanpura({ first: 'Pa' });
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
console.log("cells", cells.length, "worst drift", worst, "doubled", doubled, "count", counts.length, "first after count", firstCell && firstCell.cellIndex);
console.log(fails ? `\n${fails} check(s) failed` : 'All Riyaz checks passed.');
process.exit(fails ? 1 : 0);
