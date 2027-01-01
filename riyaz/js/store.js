// Settings, presets and practice time, kept in localStorage on this device.

// Every Riyaz file carries the same build number; app.js checks they match.
export const BUILD = 9;

const K_SETTINGS = 'riyaz.settings.v1';
const K_PRESETS = 'riyaz.presets.v1';
const K_PRACTICE = 'riyaz.practice.v1';

function read(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage full or blocked */ }
}

// Merge saved settings over defaults, one level deep for nested objects, so a
// setting added in a later version gets its default.
export function loadSettings(defaults) {
  const saved = read(K_SETTINGS, {});
  const out = { ...defaults };
  for (const [k, v] of Object.entries(saved || {})) {
    if (!(k in defaults)) continue;
    const d = defaults[k];
    if (d && typeof d === 'object' && !Array.isArray(d) && v && typeof v === 'object') {
      out[k] = { ...d, ...v };
      if (d.vol) out[k].vol = { ...d.vol, ...(v.vol || {}) };
    } else if (typeof v === typeof d || (Array.isArray(d) && Array.isArray(v))) {
      out[k] = v;
    }
  }
  return out;
}
export function saveSettings(s) { write(K_SETTINGS, s); }

export function loadPresets() { const p = read(K_PRESETS, []); return Array.isArray(p) ? p : []; }
export function savePresets(p) { write(K_PRESETS, p); }

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addPractice(seconds) {
  const log = read(K_PRACTICE, { days: {} });
  const k = dayKey();
  log.days[k] = (log.days[k] || 0) + seconds;
  // Keep about a year of days.
  const keys = Object.keys(log.days).sort();
  while (keys.length > 400) delete log.days[keys.shift()];
  write(K_PRACTICE, log);
}

export function practiceTotals() {
  const log = read(K_PRACTICE, { days: {} });
  const today = log.days[dayKey()] || 0;
  // Week starts Monday.
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  let week = 0;
  for (let d = new Date(monday); d <= now; d.setDate(d.getDate() + 1)) week += log.days[dayKey(d)] || 0;
  return { today, week };
}
