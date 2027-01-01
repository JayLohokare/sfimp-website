// Turns taal data (data/taals.json) into a playable avartan: a list of matra
// cells, each with its strokes placed at fractions of the matra.
// Pure functions, no audio, so tests can run them in Node.

// Every Riyaz file carries the same build number; app.js checks they match.
export const BUILD = 8;

export const BANDS = ['vilambit', 'madhya', 'drut'];

// Laya names for the readout. Informational only; per matra BPM.
export function layaName(bpm) {
  if (bpm < 30) return 'Ati-Vilambit';
  if (bpm < 70) return 'Vilambit';
  if (bpm <= 160) return 'Madhya';
  return 'Drut';
}

// Which theka band a tempo falls in for this taal (falls back to madhya).
export function bandForTempo(taal, bpm) {
  const bands = taal.bands;
  if (!bands) return 'madhya';
  for (const b of BANDS) {
    const r = bands[b];
    if (r && bpm >= r[0] && bpm <= r[1] && taal.thekas[b]) return b;
  }
  return 'madhya';
}

// Clap signs per matra: sam shows X (or 0 when sam is khaali), taali count
// up from 2 (or from 1 when sam is khaali), khaali shows 0.
export function signsFor(taal) {
  const signs = {};
  const khaali = new Set(taal.khaali || []);
  const taali = [...(taal.taali || [])].sort((a, b) => a - b);
  const samIsKhaali = khaali.has(1);
  let n = samIsKhaali ? 1 : 2;
  for (const m of taali) {
    if (m === 1 && !samIsKhaali) { signs[1] = 'X'; continue; }
    signs[m] = String(n++);
  }
  for (const m of khaali) signs[m] = '0';
  return signs;
}

// Expand one written token (e.g. "dhage", "tirakita", "-") into simple bols.
export function expandToken(token, bolTable) {
  const t = token.toLowerCase();
  if (t === '-' || t === '') return ['-'];
  if (bolTable.compounds[t]) return bolTable.compounds[t].slice();
  return [t];
}

// Build the avartan for one theka (array of vibhag strings).
export function compileTheka(taal, vibhagStrings, bolTable) {
  if (!Array.isArray(vibhagStrings) || vibhagStrings.length !== taal.vibhag.length) {
    throw new Error(`${taal.id}: theka has ${vibhagStrings && vibhagStrings.length} vibhags, expected ${taal.vibhag.length}`);
  }
  const signs = signsFor(taal);
  const cells = [];
  let matra = 1;
  let start = 0; // in matras from sam
  vibhagStrings.forEach((vs, vi) => {
    const len = taal.vibhag[vi];
    const cellTexts = vs.trim().split(/\s+/);
    const whole = Math.ceil(len - 1e-9);
    if (cellTexts.length !== whole) {
      throw new Error(`${taal.id}: vibhag ${vi + 1} has ${cellTexts.length} matras, expected ${whole}`);
    }
    cellTexts.forEach((ct, ci) => {
      // Fractional vibhags (e.g. 6.5-matra taals) end on a short cell.
      const isLast = ci === whole - 1;
      const frac = len - Math.floor(len);
      const dur = isLast && frac > 1e-9 ? frac : 1;
      const parts = ct.split('/');
      const strokes = [];
      parts.forEach((p, pi) => {
        // '!' before a token marks it strong, '.' marks it soft.
        let tok = p, accent = null;
        if (tok.startsWith('!')) { accent = 'strong'; tok = tok.slice(1); }
        else if (tok.startsWith('.') && tok.length > 1) { accent = 'soft'; tok = tok.slice(1); }
        const simple = expandToken(tok, bolTable);
        simple.forEach((b, bi) => {
          const at = (pi + bi / simple.length) / parts.length;
          if (b === '-') return;
          if (!bolTable.bols[b]) throw new Error(`${taal.id}: unknown bol "${b}" in "${ct}"`);
          strokes.push(accent ? { at, bol: b, part: pi, accent } : { at, bol: b, part: pi });
        });
      });
      cells.push({
        index: cells.length,
        matra,
        start,
        dur,
        vibhag: vi,
        firstOfVibhag: ci === 0,
        sign: ci === 0 ? (signs[matra] || '') : '',
        isSam: matra === 1,
        text: parts.join(' '),
        parts,
        strokes,
      });
      matra += 1;
      start += dur;
    });
  });
  const total = cells.reduce((s, c) => s + c.dur, 0);
  if (Math.abs(total - taal.matras) > 1e-6) {
    throw new Error(`${taal.id}: cells add up to ${total} matras, expected ${taal.matras}`);
  }
  const vibhagSigns = taal.vibhag.map((_, vi) => (cells.find(c => c.vibhag === vi && c.firstOfVibhag) || {}).sign || '');
  return { taalId: taal.id, cells, matras: total, vibhagSigns };
}

// Every theka of a taal, compiled, keyed by band name.
export function compileTaal(taal, bolTable) {
  const out = {};
  for (const [band, vs] of Object.entries(taal.thekas)) out[band] = compileTheka(taal, vs, bolTable);
  return out;
}

// Sample groups a taal needs (for loading what the selected taal needs first).
export function groupsForTaal(taal, bolTable) {
  const need = new Set();
  const compiled = compileTaal(taal, bolTable);
  for (const [band, av] of Object.entries(compiled)) {
    const style = bolTable.variantStyles[band] || {};
    for (const c of av.cells) for (const s of c.strokes) {
      const m = bolTable.bols[s.bol];
      if (m.both) need.add(m.both);
      if (m.dayan) need.add(m.dayan);
      if (m.bayan) need.add(m.bayan === 'ge' && style.bayanGroup ? style.bayanGroup : m.bayan);
    }
  }
  need.add('ke'); // count-in
  return [...need];
}
