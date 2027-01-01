// Riyaz UI: wires the controls to the engine, keeps the matra display in step
// with the sound, and stores settings, presets and practice time on the device.

// The build number is in every file name this page loads (?v=9), in sw.js and
// in each module. Bump all of them together; tests/run.mjs checks they match.
import * as engineMod from './engine.js?v=9';
import * as thekaMod from './theka.js?v=9';
import * as store from './store.js?v=9';
import * as tunerMod from './tuner.js?v=9';

const BUILD = 9;
const { RiyazEngine } = engineMod;
const { compileTaal, layaName, bandForTempo, BANDS } = thekaMod;

const $ = (id) => document.getElementById(id);
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SA_MIN = 45; // A2
const SA_MAX = 64; // E4
const noteName = (m) => `${NOTE_NAMES[m % 12]}${Math.floor(m / 12) - 1}`;
const fmtTime = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`; };
const BAND_LABEL = { vilambit: 'Vilambit', madhya: 'Madhya', drut: 'Drut' };
const LAYA_LABEL = { 1: 'thah', 2: 'dugun', 4: 'chaugun' };

let data, engine, S;
let ui = { taalId: null, band: null, cells: [], litCell: null, litPart: null, startCell: 0 };
let queue = [];
let playing = { tabla: false, tanpura: false, stopping: false, fromPlay: false, startedAt: 0, runStart: 0 };
let taps = [];

// ---------------------------------------------------------------------------
// Boot

init().catch(err => {
  console.error(err);
  // A mixed set of saved files is the usual cause; clear them and reload once.
  if (window.riyazRecover && window.riyazRecover('start failed: ' + err.message)) return;
  toast('Riyaz could not start: ' + err.message, 8000);
});

async function init() {
  const builds = [engineMod.BUILD, thekaMod.BUILD, store.BUILD, tunerMod.BUILD];
  if (builds.some(b => b !== BUILD)) throw new Error(`Riyaz files are out of step (${builds.join(', ')}, page ${BUILD})`);
  const [taals, bols, raags] = await Promise.all(['taals', 'bols', 'raags'].map(n => fetch(`data/${n}.json?v=${BUILD}`).then(r => r.json())));
  data = { taals: taals.taals, sources: taals.sources, bols, raags: raags.raags };
  data.byId = new Map(data.taals.map(t => [t.id, t]));
  S = store.loadSettings(defaults());
  if (!data.byId.has(S.taalId)) S.taalId = 'teentaal';

  engine = new RiyazEngine({ bolTable: bols, taals: data.taals, sampleBase: 'samples/' });
  engine.on(onEngineEvent);
  applySettingsToEngine();
  // A ramp never carries over from a last visit; it starts when ticked.
  S.ramp = { ...(S.ramp || defaults().ramp), on: false };
  engine.setRamp(S.ramp);

  buildSaSelect();
  bindControls();
  renderAll();
  updateTimers();
  setInterval(tickTimers, 1000);
  requestAnimationFrame(frame);
  registerServiceWorker();

  // Decode the selected taal and the tanpura now so the first Play is quick,
  // then everything else when the page is idle.
  try {
    engine.ensureContext();
    applyMix();
    await Promise.all([engine.loadGroups(engine.groupsNeeded(S.taalId)), engine.loadTanpura()]);
    const idle = window.requestIdleCallback || ((f) => setTimeout(f, 800));
    idle(() => engine.loadAll());
  } catch (e) {
    toast('Some sounds did not load. Check your connection, then reload.', 6000);
  }
}

function defaults() {
  return {
    saMidi: 49, cents: 0, a4: 440,
    taalId: 'teentaal', variant: 'auto', bpmByTaal: {},
    applyAt: 'sam', stopMode: 'sam', countIn: false, feel: 0.8, humanize: 0.5, wakeLock: false, autoStop: 0, surTabla: false,
    tanpura: { sound: 'real', first: 'Pa', strings: 4, second: 'Ni', movement: 0.5, octave: 'auto', vol: { first: 0.9, sa: 0.8, kharaj: 0.6 } },
    mix: { master: 0.9, tabla: 0.9, dayan: 1, bayan: 0.85, tanpura: 0.6, panTabla: 0, panTanpura: 0, room: 0.35 },
    favorites: ['teentaal', 'ektaal', 'jhaptaal', 'rupak', 'keherwa'],
    laya: 1, ramp: { on: false, step: 2, every: 4, target: 160 },
    theme: 'dark',
  };
}

function save() { store.saveSettings(S); }

function bpmFor(taalId) {
  const t = data.byId.get(taalId);
  const b = S.bpmByTaal[taalId] ?? t.defaultTempo ?? 100;
  return clampBpm(taalId, b);
}
function clampBpm(taalId, b) {
  const r = data.byId.get(taalId).tempoRange || [10, 700];
  return Math.max(Math.max(10, r[0]), Math.min(Math.min(700, r[1]), b));
}

function applySettingsToEngine() {
  engine.pitch = { saMidi: S.saMidi, cents: S.cents, a4: S.a4 };
  engine.surTabla = S.surTabla;
  engine.feel = S.feel;
  engine.humanize = S.humanize;
  engine.tanpuraOctave = S.tanpura.octave;
  engine.applyAt = S.applyAt;
  engine.setTaal(S.taalId, bpmFor(S.taalId));
  engine.setVariant(S.variant);
  engine.setLaya(S.laya || 1);
  engine.configureTanpura({ sound: S.tanpura.sound, first: S.tanpura.first, second: S.tanpura.second, strings: S.tanpura.strings, movement: S.tanpura.movement, vol: S.tanpura.vol });
  document.body.classList.toggle('rz-dark', S.theme !== 'light');
  document.body.classList.toggle('rz-light', S.theme === 'light');
}

function applyMix() {
  const m = S.mix;
  engine.setLevel('master', m.master); engine.setLevel('tabla', m.tabla);
  engine.setLevel('dayan', m.dayan); engine.setLevel('bayan', m.bayan);
  engine.setLevel('tanpura', m.tanpura); engine.setLevel('room', m.room);
  engine.setPan('tabla', m.panTabla); engine.setPan('tanpura', m.panTanpura);
}

// ---------------------------------------------------------------------------
// Rendering

function renderAll() {
  renderPitch();
  renderTaalList();
  renderFavs();
  renderTaalHeader();
  renderGrid(S.taalId, currentBand());
  renderTempo();
  renderVariantSelect();
  renderInstruments();
  renderPractice();
  renderMixer();
  renderPresets();
  renderRaags();
  renderTheme();
}

function currentBand() {
  const taal = data.byId.get(S.taalId);
  if (S.variant !== 'auto' && taal.thekas[S.variant]) return S.variant;
  return bandForTempo(taal, bpmFor(S.taalId));
}

function buildSaSelect() {
  const sel = $('sa-select');
  sel.innerHTML = '';
  for (let m = SA_MIN; m <= SA_MAX; m++) {
    const o = document.createElement('option');
    o.value = m; o.textContent = noteName(m);
    sel.appendChild(o);
  }
}

function renderPitch() {
  $('sa-select').value = S.saMidi;
  $('cents').value = S.cents;
  $('cents-out').textContent = `${S.cents >= 0 ? '+' : ''}${Number(S.cents).toFixed(1)} c`;
  $('ref-440').setAttribute('aria-pressed', String(S.a4 === 440));
  $('ref-432').setAttribute('aria-pressed', String(S.a4 === 432));
}

function taalMatches(t, q) {
  if (!q) return true;
  q = q.toLowerCase();
  return t.name.toLowerCase().includes(q) || (t.aliases || []).some(a => a.toLowerCase().includes(q)) || String(t.matras) === q;
}

function renderTaalList() {
  const q = $('taal-search').value.trim();
  const list = $('taal-list');
  list.innerHTML = '';
  for (const t of data.taals.filter(t => taalMatches(t, q))) {
    const item = document.createElement('div');
    item.className = 'rz-taal-item' + (t.id === S.taalId ? ' selected' : '');
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(t.id === S.taalId));
    const pick = document.createElement('button');
    pick.className = 'rz-taal-pick';
    pick.innerHTML = `<span class="n"></span><span class="m"></span>`;
    pick.querySelector('.n').textContent = t.name;
    pick.querySelector('.m').textContent = `${t.matras} matras · ${t.vibhag.join('-')}`;
    pick.addEventListener('click', () => selectTaal(t.id));
    const star = document.createElement('button');
    star.className = 'rz-star';
    const fav = S.favorites.includes(t.id);
    star.setAttribute('aria-pressed', String(fav));
    star.setAttribute('aria-label', `${fav ? 'Remove' : 'Add'} ${t.name} ${fav ? 'from' : 'to'} favorites`);
    star.textContent = fav ? '★' : '☆';
    star.addEventListener('click', () => toggleFav(t.id));
    item.append(pick, star);
    list.appendChild(item);
  }
  if (!list.children.length) list.innerHTML = '<span class="rz-muted">No taal matches that search.</span>';
}

function renderFavs() {
  const box = $('taal-favs');
  box.innerHTML = '';
  for (const id of S.favorites) {
    const t = data.byId.get(id);
    if (!t) continue;
    const b = document.createElement('button');
    b.className = 'rz-chip' + (id === S.taalId ? ' on' : '');
    b.textContent = t.name;
    b.addEventListener('click', () => selectTaal(id));
    box.appendChild(b);
  }
}

function renderTaalHeader(taalId = S.taalId, band = currentBand()) {
  const t = data.byId.get(taalId);
  $('taal-name').textContent = t.name;
  $('taal-meta').textContent = `${t.matras} matras · vibhag ${t.vibhag.join('-')}${t.aliases && t.aliases.length ? ' · also ' + t.aliases.slice(0, 2).join(', ') : ''}`;
  const draft = (t.draft || []).includes(band);
  $('theka-band').textContent = `${BAND_LABEL[band]} theka${draft ? ' (draft, needs a tabla player\'s check)' : ''}`;
  $('theka-note').textContent = '';
}

function renderGrid(taalId, band) {
  const taal = data.byId.get(taalId);
  const av = compileTaal(taal, data.bols)[band];
  ui.taalId = taalId; ui.band = band; ui.cells = []; ui.litCell = null; ui.litPart = null;
  const grid = $('theka-grid');
  grid.innerHTML = '';
  let vib = null;
  for (const c of av.cells) {
    if (c.firstOfVibhag) { vib = document.createElement('div'); vib.className = 'rz-vibhag'; grid.appendChild(vib); }
    const el = document.createElement('button');
    el.className = 'rz-cell';
    if (c.isSam) el.classList.add('sam');
    if (c.sign === '0') el.classList.add('khaali'); else if (c.sign) el.classList.add('taali');
    const signText = c.isSam ? (c.sign === '0' ? 'X 0' : 'X') : c.sign;
    const kind = c.isSam ? 'sam' : c.sign === '0' ? 'khaali' : c.sign ? `taali ${c.sign}` : '';
    el.setAttribute('aria-label', `Matra ${c.matra}${kind ? ', ' + kind : ''}: ${c.parts.join(' ')}`);
    el.innerHTML = `<span class="num">${c.matra}</span><span class="sign">${signText}</span><span class="bols"></span>`;
    const bols = el.querySelector('.bols');
    const spans = c.parts.map((p, i) => { const s = document.createElement('span'); s.textContent = p === '-' ? '–' : p.replace(/^[!.](?=.)/, ''); bols.appendChild(s); if (i < c.parts.length - 1) bols.appendChild(document.createTextNode(' ')); return s; });
    el.addEventListener('click', () => pickStartCell(c.index));
    vib.appendChild(el);
    ui.cells.push({ el, spans, cell: c });
  }
  if (ui.startCell >= ui.cells.length) ui.startCell = 0;
  markStartCell();
  $('c-matra').textContent = `${playing.tabla ? '–' : (ui.startCell + 1)} / ${taal.matras}`;
}

function markStartCell() {
  ui.cells.forEach((c, i) => c.el.classList.toggle('start', !playing.tabla && ui.startCell > 0 && i === ui.startCell));
}

function renderTempo() {
  const taalId = S.taalId;
  const r = data.byId.get(taalId).tempoRange || [10, 700];
  const slider = $('tempo');
  slider.min = Math.max(10, r[0]); slider.max = Math.min(700, r[1]);
  const b = bpmFor(taalId);
  slider.value = b;
  $('bpm').textContent = Number.isInteger(b) ? b : b.toFixed(1);
  $('laya').textContent = layaName(b) + ((S.laya || 1) > 1 ? ` · ${LAYA_LABEL[S.laya]}` : '');
  $('layakari').value = String(S.laya || 1);
  if (engine) renderTanpuraCycle();
}

function renderVariantSelect() {
  const taal = data.byId.get(S.taalId);
  const sel = $('variant');
  sel.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = 'auto';
  auto.textContent = `Auto (${BAND_LABEL[bandForTempo(taal, bpmFor(S.taalId))]})`;
  sel.appendChild(auto);
  for (const b of BANDS) {
    if (!taal.thekas[b]) continue;
    const o = document.createElement('option');
    o.value = b; o.textContent = BAND_LABEL[b] + ((taal.draft || []).includes(b) ? ' (draft)' : '');
    sel.appendChild(o);
  }
  sel.value = taal.thekas[S.variant] ? S.variant : 'auto';
}

// One tanpura cycle, as the tabla's BPM and the taal set it.
function renderTanpuraCycle() {
  const taalId = engine.pending.taalId || S.taalId;
  const bpm = bpmFor(taalId) * (S.laya || 1);
  const d = engine.tanpuraCycleDesc(taalId, bpm);
  const secs = `${d.seconds.toFixed(1)} s`;
  const tp = S.tanpura;
  const real = tp.sound !== 'electronic';
  $('tan-real-note').hidden = !real;
  document.querySelector('#card-tanpura .rz-electronic').hidden = d.real;
  if (d.real) {
    $('tan-real-out').textContent = d.perAvartan === 1 ? `Now: one round per avartan (${secs}).`
      : d.perAvartan > 1 ? `Now: ${d.perAvartan} rounds per avartan, one every ${secs}.`
      : `Now: one round every ${Math.round(1 / d.perAvartan)} avartans (${secs}).`;
  } else {
    $('tan-real-out').textContent = real ? 'It is recorded in Pa tuning with four strings, so this tuning plays on the electronic tanpura box.' : '';
    const m = Math.round(d.matras * 100) / 100;
    $('tan-speed-out').textContent = `Now: one cycle every ${m} matras (${secs}).`;
  }
}

function setSeg(id, value) {
  for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset.v === String(value)));
}

function renderInstruments() {
  const tp = S.tanpura;
  $('tan-sound').value = tp.sound || 'real';
  setSeg('first-string', tp.first);
  setSeg('string-count', tp.strings);
  $('second-wrap').hidden = tp.strings !== 5;
  $('second-string').value = tp.second;
  $('tan-speed').value = tp.movement;
  renderTanpuraCycle();
  $('tan-first').value = tp.vol.first; $('tan-sa').value = tp.vol.sa; $('tan-kharaj').value = tp.vol.kharaj;
  $('tan-octave').value = tp.octave;
  $('dayan-vol').value = S.mix.dayan; $('bayan-vol').value = S.mix.bayan;
  $('sur-tabla').checked = S.surTabla;
  $('feel').value = S.feel;
  $('humanize').value = S.humanize;
  renderPlayState();
}

function renderPlayState() {
  window.riyazBusy = playing.tabla || playing.tanpura;
  const play = $('play');
  const any = playing.tabla || playing.tanpura;
  play.classList.toggle('playing', any && !playing.stopping);
  play.classList.toggle('stopping', playing.stopping);
  const label = playing.stopping ? (S.stopMode === 'sam' ? 'At sam…' : 'Stopping') : any ? 'Stop' : 'Play';
  $('play-text').textContent = label;
  play.setAttribute('aria-label', label === 'Play' ? 'Play' : playing.stopping ? 'Stopping, press again to stop right away' : 'Stop');
  const tb = $('tabla-toggle'), tt = $('tanpura-toggle');
  tb.textContent = playing.tabla ? 'Stop' : 'Start'; tb.setAttribute('aria-pressed', String(playing.tabla));
  tt.textContent = playing.tanpura ? 'Stop' : 'Start'; tt.setAttribute('aria-pressed', String(playing.tanpura));
  $('start-hint').hidden = playing.tabla;
}

function renderPractice() {
  $('count-in').checked = S.countIn;
  setSeg('stop-mode', S.stopMode);
  setSeg('apply-mode', S.applyAt);
  $('wake-lock').checked = S.wakeLock;
  $('auto-stop').value = String(S.autoStop);
  const r = S.ramp || {};
  $('ramp-on').checked = !!r.on;
  $('ramp-step').value = r.step ?? 2;
  $('ramp-every').value = String(r.every ?? 4);
  $('ramp-target').value = r.target ?? 160;
}

function renderMixer() {
  const m = S.mix;
  $('mix-master').value = m.master; $('mix-tabla').value = m.tabla; $('mix-tanpura').value = m.tanpura;
  $('pan-tabla').value = m.panTabla; $('pan-tanpura').value = m.panTanpura; $('mix-room').value = m.room;
}

function renderRaags() {
  const sel = $('raag-select');
  if (sel.options.length > 1) return;
  for (const r of [...data.raags].sort((a, b) => a.name.localeCompare(b.name))) {
    const o = document.createElement('option');
    o.value = r.id;
    o.textContent = `${r.name} · first string ${r.tanpuraFirstString}`;
    sel.appendChild(o);
  }
}

function renderPresets() {
  const list = $('preset-list');
  list.innerHTML = '';
  const presets = store.loadPresets();
  if (!presets.length) { list.innerHTML = '<li class="rz-muted">No saved setups yet.</li>'; return; }
  presets.forEach((p, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = p.name;
    const meta = document.createElement('span'); meta.className = 'rz-muted';
    const t = data.byId.get(p.settings.taalId);
    meta.textContent = `${noteName(p.settings.saMidi)} · ${t ? t.name : p.settings.taalId} · ${p.settings.bpm} BPM`;
    const load = document.createElement('button'); load.className = 'rz-btn'; load.textContent = 'Load';
    load.addEventListener('click', () => loadPreset(p));
    const del = document.createElement('button'); del.className = 'rz-btn'; del.textContent = 'Delete';
    del.setAttribute('aria-label', `Delete preset ${p.name}`);
    del.addEventListener('click', () => { const all = store.loadPresets(); all.splice(i, 1); store.savePresets(all); renderPresets(); });
    li.append(name, meta, load, del);
    list.appendChild(li);
  });
}

function renderTheme() { $('theme-toggle').textContent = S.theme === 'light' ? 'Dark theme' : 'Light theme'; }

// ---------------------------------------------------------------------------
// Actions

function selectTaal(id) {
  if (id === S.taalId && !engine.pending.taalId) return;
  S.taalId = id;
  if (!data.byId.get(id).thekas[S.variant]) S.variant = 'auto';
  save();
  engine.setTaal(id, bpmFor(id));
  engine.setVariant(S.variant);
  engine.loadGroups(engine.groupsNeeded(id)).catch(() => {});
  renderTaalList(); renderFavs(); renderTempo(); renderVariantSelect();
  if (playing.tabla) {
    showPending('tempo-pending', `${data.byId.get(id).name} starts at the next sam`);
  } else {
    ui.startCell = 0;
    renderTaalHeader(); renderGrid(id, currentBand());
  }
  updateMediaSession();
}

function toggleFav(id) {
  const i = S.favorites.indexOf(id);
  if (i >= 0) S.favorites.splice(i, 1); else S.favorites.push(id);
  save(); renderTaalList(); renderFavs();
}

function setTempo(b, fromRamp = false) {
  b = clampBpm(S.taalId, Math.round(b * 10) / 10);
  if (!fromRamp && S.ramp && S.ramp.on && playing.tabla) {
    S.ramp.on = false; engine.setRamp({ on: false });
    $('ramp-on').checked = false;
    $('ramp-out').textContent = 'Ramp paused because you changed the tempo. Tick the box to carry on from here.';
  }
  S.bpmByTaal[S.taalId] = b;
  save();
  if (engine.pending.taalId && engine.pending.taalId === S.taalId) engine.pending.taalBpm = b;
  else engine.setTempo(b);
  renderTempo();
  renderVariantSelect();
  if (playing.tabla) showPending('tempo-pending', S.applyAt === 'sam' ? `${b} BPM from the next sam` : `${b} BPM from the next beat`);
  else if (S.variant === 'auto' && currentBand() !== ui.band) { renderTaalHeader(); renderGrid(S.taalId, currentBand()); }
  updateMediaSession();
}

function setPitch(p) {
  Object.assign(S, p);
  S.saMidi = Math.max(SA_MIN, Math.min(SA_MAX, S.saMidi));
  save();
  engine.setPitch({ saMidi: S.saMidi, cents: S.cents, a4: S.a4 });
  renderPitch();
  $('pitch-pending').hidden = !playing.tabla;
  $('pitch-pending').textContent = S.applyAt === 'sam' ? 'New pitch starts at the next sam' : 'New pitch starts at the next beat';
}

function showPending(id, text) {
  const el = $(id);
  el.textContent = text; el.hidden = false;
}
function clearPending() { $('tempo-pending').hidden = true; $('pitch-pending').hidden = true; }

function pickStartCell(i) {
  if (playing.tabla) { toast('Stop the tabla first to choose a starting matra.'); return; }
  ui.startCell = ui.startCell === i ? 0 : i;
  markStartCell();
  $('c-matra').textContent = `${ui.startCell + 1} / ${data.byId.get(S.taalId).matras}`;
  if (ui.startCell > 0) toast(`The theka will start from matra ${ui.startCell + 1}.`);
}

async function startTabla() {
  primeAudioSession();
  playing.stopping = false;
  await engine.startTabla({ startCell: ui.startCell, countIn: S.countIn });
  applyMix();
}

async function startTanpura() {
  primeAudioSession();
  await engine.startTanpura();
  applyMix();
}

async function startAll() {
  playing.fromPlay = true;
  try {
    await Promise.all([startTanpura(), startTabla()]);
  } catch (e) {
    toast('Playback could not start: ' + e.message, 6000);
  }
}

function stopAll(mode = S.stopMode) {
  if (playing.tabla) {
    playing.fromPlay = true;
    playing.stopping = mode !== 'now';
    engine.stopTabla(mode);
    if (mode === 'now') engine.stopTanpura(0.4);
  } else {
    engine.stopTanpura();
  }
  renderPlayState();
}

function onPlayPress() {
  if (playing.stopping) { stopAll('now'); return; }
  if (playing.tabla || playing.tanpura) stopAll();
  else startAll();
}

function loadPreset(p) {
  const s = p.settings;
  if (data.byId.has(s.taalId)) { S.taalId = s.taalId; S.bpmByTaal[s.taalId] = s.bpm; }
  Object.assign(S, { saMidi: s.saMidi, cents: s.cents, a4: s.a4, variant: s.variant || 'auto', surTabla: !!s.surTabla, feel: typeof s.feel === 'number' ? s.feel : S.feel, humanize: typeof s.humanize === 'number' ? s.humanize : S.humanize });
  engine.feel = S.feel; engine.humanize = S.humanize;
  S.tanpura = { ...S.tanpura, ...s.tanpura, vol: { ...S.tanpura.vol, ...(s.tanpura && s.tanpura.vol) } };
  S.mix = { ...S.mix, ...s.mix };
  save();
  engine.setPitch({ saMidi: S.saMidi, cents: S.cents, a4: S.a4 });
  engine.surTabla = S.surTabla;
  engine.tanpuraOctave = S.tanpura.octave;
  engine.setTaal(S.taalId, bpmFor(S.taalId));
  engine.setVariant(S.variant);
  engine.configureTanpura({ sound: S.tanpura.sound, first: S.tanpura.first, second: S.tanpura.second, strings: S.tanpura.strings, movement: S.tanpura.movement, vol: S.tanpura.vol });
  applyMix();
  renderAll();
  if (!playing.tabla) { renderTaalHeader(); renderGrid(S.taalId, currentBand()); }
  toast(`Loaded "${p.name}".`);
}

function currentPresetSettings() {
  return {
    saMidi: S.saMidi, cents: S.cents, a4: S.a4, taalId: S.taalId, variant: S.variant, bpm: bpmFor(S.taalId),
    surTabla: S.surTabla, feel: S.feel, humanize: S.humanize, tanpura: JSON.parse(JSON.stringify(S.tanpura)), mix: { ...S.mix },
  };
}

// ---------------------------------------------------------------------------
// Engine events -> display

function onEngineEvent(ev) {
  switch (ev.type) {
    case 'cell': case 'stroke': case 'count':
      queue.push(ev); break;
    case 'tabla-start':
      playing.tabla = true; playing.startedAt = ev.startedAt; playing.runStart = Date.now();
      markStartCell();
      renderPlayState(); updateMediaSession(); wakeLock(true); break;
    case 'tabla-stop':
      queue.push({ type: 'tabla-stop', time: ev.time }); break;
    case 'tanpura-start':
      playing.tanpura = true; if (!playing.tabla) playing.runStart = Date.now();
      renderPlayState(); updateMediaSession(); wakeLock(true); break;
    case 'tanpura-stop':
      playing.tanpura = false; renderPlayState(); afterStop(); break;
    case 'stopping':
      playing.stopping = true; renderPlayState(); break;
    case 'changed':
      queue.push({ type: 'changed', time: ev.time, taalId: ev.taalId, band: ev.band, bpm: ev.bpm, laya: ev.laya }); break;
    case 'ramp':
      queue.push({ type: 'ramp', time: ev.time, bpm: ev.bpm, done: ev.done }); break;
  }
}

function frame() {
  const now = engine ? engine.heardTime() : 0;
  let i = 0;
  while (i < queue.length && queue[i].time <= now) { handleHeard(queue[i]); i++; }
  if (i) queue.splice(0, i);
  // Keep the queue from growing without bound if the tab was hidden.
  if (queue.length > 4000) queue.splice(0, queue.length - 4000);
  if (playing.tabla && now >= playing.startedAt) $('c-elapsed').textContent = fmtTime(now - playing.startedAt);
  requestAnimationFrame(frame);
}

function handleHeard(ev) {
  if (ev.type === 'ramp') {
    S.bpmByTaal[S.taalId] = ev.bpm; save();
    renderTempo(); renderVariantSelect();
    if (ev.done) { S.ramp.on = false; save(); $('ramp-on').checked = false; }
    $('ramp-out').textContent = ev.done ? `Ramp finished at ${ev.bpm} BPM.` : `Now ${ev.bpm} BPM. Next step in ${S.ramp.every} avartan${S.ramp.every > 1 ? 's' : ''}.`;
    return;
  }
  if (ev.type === 'changed') {
    if (ev.taalId !== ui.taalId || ev.band !== ui.band) { renderTaalHeader(ev.taalId, ev.band); renderGrid(ev.taalId, ev.band); }
    clearPending();
    return;
  }
  if (ev.type === 'tabla-stop') {
    playing.tabla = false; playing.stopping = false;
    lightCell(null); clearPending();
    if (playing.fromPlay) engine.stopTanpura();
    renderPlayState(); markStartCell(); afterStop();
    return;
  }
  if (ev.type === 'count') {
    const c = ui.cells[ev.cellIndex];
    ui.cells.forEach(x => x.el.classList.remove('counting'));
    if (c) c.el.classList.add('counting');
    $('c-matra').textContent = `count ${ev.left}`;
    return;
  }
  if (ev.type === 'cell') {
    ui.cells.forEach(x => x.el.classList.remove('counting'));
    lightCell(ev.cellIndex);
    const t = data.byId.get(ui.taalId);
    $('c-matra').textContent = `${ev.cellIndex + 1} / ${t.matras}`;
    $('c-avartan').textContent = ev.avartan;
    return;
  }
  if (ev.type === 'stroke') {
    const c = ui.cells[ev.cellIndex];
    if (!c) return;
    if (ui.litPart) ui.litPart.classList.remove('on');
    ui.litPart = c.spans[ev.part] || null;
    if (ui.litPart) ui.litPart.classList.add('on');
  }
}

function lightCell(i) {
  if (ui.litCell != null && ui.cells[ui.litCell]) ui.cells[ui.litCell].el.classList.remove('lit');
  if (ui.litPart) { ui.litPart.classList.remove('on'); ui.litPart = null; }
  ui.litCell = i;
  if (i != null && ui.cells[i]) ui.cells[i].el.classList.add('lit');
}

function afterStop() {
  if (!playing.tabla && !playing.tanpura) {
    playing.fromPlay = false;
    wakeLock(false);
    if (silentEl) silentEl.pause();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  }
}

// ---------------------------------------------------------------------------
// Timers and practice log

let lastTick = Date.now();
let sessionSecs = 0;
function tickTimers() {
  const now = Date.now();
  const dt = Math.min(5, (now - lastTick) / 1000);
  lastTick = now;
  if (playing.tabla || playing.tanpura) {
    sessionSecs += dt;
    store.addPractice(dt);
    if (S.autoStop > 0 && playing.runStart && (now - playing.runStart) / 60000 >= S.autoStop && !playing.stopping) {
      toast(`Riyaz timer: ${S.autoStop} minutes done.`);
      playing.runStart = 0;
      stopAll();
    }
  }
  updateTimers();
}
function updateTimers() {
  $('t-session').textContent = fmtTime(sessionSecs);
  const p = store.practiceTotals();
  $('t-today').textContent = `${Math.round(p.today / 60)} min`;
  $('t-week').textContent = `${Math.round(p.week / 60)} min`;
}

// ---------------------------------------------------------------------------
// Audio session, lock screen, wake lock

let silentEl = null;
function primeAudioSession() {
  // iOS: play as media (not ambient) so the silent switch does not mute it.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
  // A silent looping <audio> keeps the page counted as playing media, which
  // gives lock-screen controls and keeps playback going with the screen off.
  try {
    if (!silentEl) {
      silentEl = new Audio(silentWavUrl());
      silentEl.loop = true;
      silentEl.setAttribute('playsinline', '');
    }
    silentEl.play().catch(() => {});
  } catch (e) {}
  setupMediaSession();
}

function silentWavUrl() {
  const rate = 8000, n = rate; // one second of silence
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

let mediaReady = false;
function setupMediaSession() {
  if (!('mediaSession' in navigator) || mediaReady) return;
  mediaReady = true;
  const ms = navigator.mediaSession;
  const safe = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) {} };
  safe('play', () => { if (!playing.tabla && !playing.tanpura) startAll(); });
  safe('pause', () => stopAll());
  safe('stop', () => stopAll('now'));
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
  const t = data.byId.get(S.taalId);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: `${t.name} · ${bpmFor(S.taalId)} BPM`,
    artist: `Riyaz · Sa ${noteName(S.saMidi)}`,
    album: 'SF Indian Music Project',
    artwork: [{ src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  navigator.mediaSession.playbackState = (playing.tabla || playing.tanpura) ? 'playing' : 'paused';
}

let lock = null;
async function wakeLock(on) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (on && S.wakeLock && !lock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); }
    if (!on && lock) { await lock.release(); lock = null; }
  } catch (e) { lock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (playing.tabla || playing.tanpura)) wakeLock(true);
});

// ---------------------------------------------------------------------------
// Offline

const CACHE = 'riyaz-v' + BUILD;
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) { $('offline-status').textContent = 'This browser cannot save Riyaz for offline use.'; return; }
  try {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    await navigator.serviceWorker.ready;
  } catch (e) {
    $('offline-status').textContent = 'Offline mode could not be set up in this browser.';
    return;
  }
  refreshOfflineStatus();
}

function offlineUrls() {
  return engine.allFiles().map(f => new URL('samples/' + f, location.href).href);
}

async function refreshOfflineStatus() {
  if (!('caches' in window)) return;
  const urls = offlineUrls();
  const c = await caches.open(CACHE);
  let have = 0;
  for (const u of urls) if (await c.match(u)) have++;
  $('offline-status').textContent = have === urls.length
    ? `Ready offline: the app and all ${urls.length} sounds are saved on this device.`
    : `Saved for offline: ${have} of ${urls.length} sounds. Press the button below to save the rest.`;
  return have === urls.length;
}

async function downloadAll() {
  if (!('caches' in window)) return;
  const btn = $('download-all');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const c = await caches.open(CACHE);
    await c.addAll(offlineUrls());
    await refreshOfflineStatus();
    toast('All sounds are saved. Riyaz will work with no connection.');
  } catch (e) {
    toast('Saving did not finish. Check your connection and try again.', 6000);
  } finally {
    btn.disabled = false; btn.textContent = 'Save all sounds for offline';
  }
}

// ---------------------------------------------------------------------------
// Controls

function bindControls() {
  $('play').addEventListener('click', onPlayPress);
  $('tabla-toggle').addEventListener('click', async () => {
    if (playing.tabla) { playing.fromPlay = false; engine.stopTabla(S.stopMode); }
    else { playing.fromPlay = false; await startTabla(); }
  });
  $('tanpura-toggle').addEventListener('click', async () => {
    if (playing.tanpura) engine.stopTanpura(); else await startTanpura();
  });
  $('start-all').addEventListener('click', () => { if (!playing.tabla || !playing.tanpura) { playing.fromPlay = true; if (!playing.tanpura) startTanpura(); if (!playing.tabla) startTabla(); } });
  $('stop-all').addEventListener('click', () => { playing.fromPlay = true; if (playing.tabla) stopAll(); else engine.stopTanpura(); });

  // Pitch
  $('sa-select').addEventListener('change', e => setPitch({ saMidi: Number(e.target.value) }));
  $('sa-down').addEventListener('click', () => setPitch({ saMidi: S.saMidi - 1 }));
  $('sa-up').addEventListener('click', () => setPitch({ saMidi: S.saMidi + 1 }));
  $('cents').addEventListener('input', e => setPitch({ cents: Number(e.target.value) }));
  $('ref-440').addEventListener('click', () => setPitch({ a4: 440 }));
  $('ref-432').addEventListener('click', () => setPitch({ a4: 432 }));

  // Taal
  $('taal-search').addEventListener('input', renderTaalList);

  // Tempo
  const step = (d) => setTempo(bpmFor(S.taalId) + d);
  $('t-m5').addEventListener('click', () => step(-5));
  $('t-m1').addEventListener('click', () => step(-1));
  $('t-p1').addEventListener('click', () => step(1));
  $('t-p5').addEventListener('click', () => step(5));
  $('tempo').addEventListener('input', e => setTempo(Number(e.target.value)));
  $('tap').addEventListener('click', onTap);
  $('variant').addEventListener('change', e => {
    S.variant = e.target.value; save();
    engine.setVariant(S.variant);
    if (playing.tabla) showPending('tempo-pending', 'New theka from the next sam');
    else { renderTaalHeader(); renderGrid(S.taalId, currentBand()); }
  });

  // Tabla
  $('dayan-vol').addEventListener('input', e => { S.mix.dayan = Number(e.target.value); save(); engine.setLevel('dayan', S.mix.dayan); });
  $('bayan-vol').addEventListener('input', e => { S.mix.bayan = Number(e.target.value); save(); engine.setLevel('bayan', S.mix.bayan); });
  $('sur-tabla').addEventListener('change', e => { S.surTabla = e.target.checked; save(); engine.surTabla = S.surTabla; });
  $('feel').addEventListener('input', e => { S.feel = Number(e.target.value); save(); engine.feel = S.feel; });
  $('humanize').addEventListener('input', e => { S.humanize = Number(e.target.value); save(); engine.humanize = S.humanize; });

  // Tanpura
  $('tan-sound').addEventListener('change', e => { S.tanpura.sound = e.target.value; save(); engine.configureTanpura({ sound: e.target.value }); renderInstruments(); });
  segHandler('first-string', v => { S.tanpura.first = v; engine.configureTanpura({ first: v }); renderInstruments(); });
  segHandler('string-count', v => { S.tanpura.strings = Number(v); engine.configureTanpura({ strings: Number(v) }); renderInstruments(); });
  $('second-string').addEventListener('change', e => { S.tanpura.second = e.target.value; save(); engine.configureTanpura({ second: e.target.value }); });
  $('tan-speed').addEventListener('input', e => { S.tanpura.movement = Number(e.target.value); save(); engine.configureTanpura({ movement: S.tanpura.movement }); });
  for (const [id, key] of [['tan-first', 'first'], ['tan-sa', 'sa'], ['tan-kharaj', 'kharaj']]) {
    $(id).addEventListener('input', e => { S.tanpura.vol[key] = Number(e.target.value); save(); engine.configureTanpura({ vol: { [key]: S.tanpura.vol[key] } }); });
  }
  $('tan-octave').addEventListener('change', e => { S.tanpura.octave = e.target.value; save(); engine.tanpuraOctave = e.target.value; });

  // Practice
  $('count-in').addEventListener('change', e => { S.countIn = e.target.checked; save(); });
  const readRamp = () => {
    const step = Math.max(1, Math.min(20, Math.round(Number($('ramp-step').value) || 2)));
    const every = Number($('ramp-every').value) || 4;
    const target = clampBpm(S.taalId, Math.round(Number($('ramp-target').value) || 160));
    S.ramp = { on: $('ramp-on').checked, step, every, target };
    save();
    engine.setRamp(S.ramp);
    const cur = bpmFor(S.taalId);
    $('ramp-out').textContent = !S.ramp.on ? 'A lower target slows the theka down instead. Changing the tempo yourself pauses the ramp.'
      : target === cur ? `You are already at ${target} BPM.`
      : `${target > cur ? 'Up' : 'Down'} ${step} BPM every ${every} avartan${every > 1 ? 's' : ''}, from ${cur} to ${target} BPM. Steps land on sam.`;
  };
  for (const id of ['ramp-on', 'ramp-step', 'ramp-every', 'ramp-target']) $(id).addEventListener('change', readRamp);
  $('layakari').addEventListener('change', e => {
    S.laya = Number(e.target.value) || 1; save();
    engine.setLaya(S.laya);
    renderTempo();
    if (playing.tabla) showPending('tempo-pending', `${LAYA_LABEL[S.laya][0].toUpperCase() + LAYA_LABEL[S.laya].slice(1)} from the next sam`);
  });
  bindTuner();
  segHandler('stop-mode', v => { S.stopMode = v; });
  segHandler('apply-mode', v => { S.applyAt = v; engine.applyAt = v; });
  $('wake-lock').addEventListener('change', e => { S.wakeLock = e.target.checked; save(); wakeLock(S.wakeLock && (playing.tabla || playing.tanpura)); });
  $('auto-stop').addEventListener('change', e => { S.autoStop = Number(e.target.value); save(); playing.runStart = Date.now(); });
  $('raag-select').addEventListener('change', e => {
    const r = data.raags.find(x => x.id === e.target.value);
    if (!r) return;
    S.tanpura.first = r.tanpuraFirstString; save();
    engine.configureTanpura({ first: r.tanpuraFirstString });
    renderInstruments();
    if (r.defaultTaal && data.byId.has(r.defaultTaal)) {
      // A raag preset keeps the current tempo (clamped to the taal's range).
      S.bpmByTaal[r.defaultTaal] = clampBpm(r.defaultTaal, bpmFor(S.taalId));
      selectTaal(r.defaultTaal);
    }
    toast(`${r.name}: tanpura first string ${r.tanpuraFirstString}, ${data.byId.get(r.defaultTaal).name}.`);
  });
  $('preset-save').addEventListener('click', () => {
    const name = $('preset-name').value.trim() || `${data.byId.get(S.taalId).name} in ${noteName(S.saMidi)}`;
    const all = store.loadPresets().filter(p => p.name !== name);
    all.push({ name, settings: currentPresetSettings(), savedAt: new Date().toISOString() });
    store.savePresets(all);
    $('preset-name').value = '';
    renderPresets();
    toast(`Saved "${name}".`);
  });
  $('preset-export').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify({ app: 'riyaz', version: 1, presets: store.loadPresets() }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'riyaz-presets.json';
    document.body.appendChild(a); a.click(); a.remove();
  });
  $('preset-import').addEventListener('change', async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const incoming = (j.presets || []).filter(p => p && typeof p.name === 'string' && p.settings && typeof p.settings === 'object');
      const all = store.loadPresets().filter(p => !incoming.some(q => q.name === p.name));
      store.savePresets(all.concat(incoming.map(p => ({ name: p.name.slice(0, 60), settings: p.settings, savedAt: p.savedAt }))));
      renderPresets();
      toast(`Imported ${incoming.length} preset${incoming.length === 1 ? '' : 's'}.`);
    } catch (err) {
      toast('That file is not a Riyaz presets file.', 5000);
    }
    e.target.value = '';
  });

  // Mixer
  for (const [id, key, kind] of [['mix-master', 'master', 'level'], ['mix-tabla', 'tabla', 'level'], ['mix-tanpura', 'tanpura', 'level'], ['mix-room', 'room', 'level'], ['pan-tabla', 'panTabla', 'pan'], ['pan-tanpura', 'panTanpura', 'pan']]) {
    $(id).addEventListener('input', e => {
      S.mix[key] = Number(e.target.value); save();
      if (kind === 'level') engine.setLevel(key, S.mix[key]);
      else engine.setPan(key === 'panTabla' ? 'tabla' : 'tanpura', S.mix[key]);
    });
  }

  // Offline and theme
  $('download-all').addEventListener('click', downloadAll);
  $('theme-toggle').addEventListener('click', () => { S.theme = S.theme === 'light' ? 'dark' : 'light'; save(); applySettingsToEngine(); renderTheme(); });

  // Keyboard: Space plays or stops, arrows change tempo.
  document.addEventListener('keydown', e => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'select', 'textarea', 'button', 'summary'].includes(tag)) return;
    if (e.code === 'Space') { e.preventDefault(); onPlayPress(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); step(e.shiftKey ? 5 : 1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); step(e.shiftKey ? -5 : -1); }
  });
}

function segHandler(id, fn) {
  $(id).addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    fn(b.dataset.v);
    setSeg(id, b.dataset.v);
    save();
  });
}

function onTap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2500) taps = [];
  taps.push(now);
  if (taps.length > 8) taps.shift();
  const btn = $('tap');
  btn.classList.add('flash'); setTimeout(() => btn.classList.remove('flash'), 90);
  if (taps.length >= 4) {
    const gaps = taps.slice(1).map((t, i) => t - taps[i]);
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    setTempo(Math.round(60000 / avg));
    btn.textContent = 'Tap';
  } else {
    btn.textContent = `Tap ${taps.length}`;
    setTimeout(() => { if (btn.textContent.startsWith('Tap ')) btn.textContent = 'Tap'; }, 2500);
  }
}

let toastTimer = null;
// ---------------------------------------------------------------------------
// Tuner

let tuner = null, lastReading = null;
function bindTuner() {
  $('tuner-toggle').addEventListener('click', async () => {
    if (tuner && tuner.running) { stopTuner(); return; }
    tuner = new tunerMod.Tuner(showReading);
    try {
      engine.ensureContext();
      await tuner.start(engine.ctx);
      $('tuner-toggle').textContent = 'Stop tuner';
      $('tuner-detail').textContent = 'Listening. Hold a steady note.';
    } catch (e) {
      tuner = null;
      $('tuner-detail').textContent = e && e.name === 'NotAllowedError'
        ? 'The microphone is blocked for this page. Allow it in the browser\'s site settings, then try again.'
        : 'The microphone could not start in this browser.';
    }
  });
  $('tuner-set-sa').addEventListener('click', () => {
    if (!lastReading) return;
    const p = tunerMod.saFromHz(lastReading.hz, S.a4, SA_MIN, SA_MAX);
    setPitch(p);
    toast(`Sa is now ${noteName(p.saMidi)} ${p.cents >= 0 ? '+' : ''}${p.cents.toFixed(1)} cents.`);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopTuner(); });
}

function stopTuner() {
  if (tuner) tuner.stop();
  tuner = null; lastReading = null;
  $('tuner-toggle').textContent = 'Start tuner';
  $('tuner-set-sa').disabled = true;
  $('tuner-swar').textContent = '\u2013';
  $('tuner-needle').style.left = '50%';
  $('tuner-needle').classList.remove('in');
  $('tuner-detail').textContent = 'Works best with the tabla and tanpura stopped, or with headphones.';
}

function showReading(r) {
  if (!r) { $('tuner-set-sa').disabled = !lastReading; return; }
  const sa = engine.saHz();
  const w = tunerMod.swarFor(r.hz, sa);
  const m = 69 + 12 * Math.log2(r.hz / S.a4);
  $('tuner-swar').textContent = w.swar;
  const c = Math.max(-50, Math.min(50, w.cents));
  $('tuner-needle').style.left = `${50 + c}%`;
  $('tuner-needle').classList.toggle('in', Math.abs(c) < 5);
  $('tuner-detail').textContent = `${noteName(Math.round(m))} · ${r.hz.toFixed(1)} Hz · ${c >= 0 ? '+' : ''}${c.toFixed(0)} cents from ${w.swar}`;
  if (r.steady) { lastReading = r; $('tuner-set-sa').disabled = false; }
}

function toast(msg, ms = 3000) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}
