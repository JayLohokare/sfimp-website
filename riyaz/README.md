# Riyaz

Tabla and tanpura practice accompaniment, built from the "Riyaz Web" spec
(v1.0, Dec 31, 2026). Plain HTML, CSS and JavaScript modules with no build
step, served from `/riyaz/` on the SFIMP site. It works offline once loaded.

## Files

- `index.html`, `riyaz.css`: the page, using the site's nav, footer and `home2.css`.
- `js/engine.js`: Web Audio engine. A 25 ms tick (in a worker, so it keeps
  going in the background) schedules every stroke 120 ms ahead against
  `AudioContext.currentTime`. Changes land at the next sam (or next beat).
- `js/theka.js`: turns taal data into matra cells and strokes.
- `js/app.js`: controls, matra display, presets, timer, lock screen, offline.
- `js/store.js`: settings, presets and practice time in `localStorage`.
- `data/taals.json`, `data/bols.json`, `data/raags.json`: all content. Adding a
  taal or remapping a bol to another recording needs no code change.
- `samples/`: the recordings, with licences in `samples/CREDITS.txt`.
- `sw.js`, `manifest.webmanifest`, `icons/`: offline support and install.
- `tests/run.mjs`: run `node riyaz/tests/run.mjs` to check the data, the
  offline file list, and the scheduler on a simulated 30-minute run.

When you change any file, bump `VERSION` in `sw.js` (and the `?v=` on
`riyaz.css` and `js/app.js` in `index.html` and `sw.js`) so phones that saved
the old copy pick up the new one.

## What Phase 1 covers

- 12 taals (the ones the spec stars): Teentaal, Ektaal, Jhaptaal, Rupak,
  Keherwa, Dadra, Bhajani, Chautaal, Deepchandi, Dhamar, Jhoomra, Tilwada.
  Madhya thekas checked against two published tables (see `CREDITS.txt`).
  Vilambit and drut thekas for the big five, chosen by tempo or by hand.
- Tabla from recorded strokes, including real recorded dha and dhin (not two
  sounds layered), all from tablas tuned near C#4 and shifted to Sa; the bayan
  follows the same shift. Equal takes are rotated.
- Accents and dynamics: sam strongest, then taali beats, softer in khaali and
  between beats, a lift into sam, small variation between strokes and cycles,
  and softer strokes are darker in tone. An Accents slider runs from plain to
  strong. Timing is never moved.
- Open strokes ring into the next one, closed strokes stop the ring, and a
  recorded dha keeps its bayan resonance under a following dayan stroke.
- Real tanpura by default: a recording of an acoustic tanpura (Sankalp
  Gulati, CC BY 4.0) tuned Pa, Sa, Sa, low Sa, at four pitches, retuned by
  at most two semitones to your Sa. Each round is played from its recorded
  Pa pluck, placed on sam; rounds are a whole part of the avartan (or whole
  avartans) nearest the player's own pace of about 6 s, so the tanpura
  follows the BPM. The round before rings on under the new Pa.
- Electronic tanpura box (Sound: Electronic, and for Ma, Ni, Sa or five
  strings, which the recording does not have): a steady drone with no plucks, made from recorded CC0 plucks:
  each string is a seamless loop of the ringing part of a pluck. First string
  Pa, Ma, Ni or Sa; 4 or 5 strings; two Sa strings a few cents apart; each
  string sounds in turn once per tanpura cycle (a soft rise of about a tenth
  of a second, then a fade back), and that cycle is a whole part of the
  avartan timed from the BPM, so the tanpura follows the tabla's speed and
  lines up with sam (String turns sets how far each string fades between
  turns); per-string volume; fade-out on stop; octave
  choice. A change of Sa crossfades on the tabla's sam.
- Natural timing: strokes land a few milliseconds around the beat (never more
  than 12 ms, the cycle itself never drifts), with small changes of pitch and
  touch and takes picked at random. Set Natural timing to Exact for
  machine timing.
- A small room sound on tabla and drone (Room in the mixer), and a limiter.
- One Sa (A2 to E4), cents fine-tune (0.1 c), A 440 / 432.
- Tempo buttons, slider, tap tempo, laya readout; count-in; start from any
  matra; stop right away, at the next beat or at the next sam.
- Matra grid with sam (X), taali numbers and khaali (0), the playing bol lit.
- Mixer, user presets with export/import, favorites, raag presets for the
  tanpura's first string, riyaz timer with auto-stop and daily/weekly totals.
- Offline service worker, lock-screen controls, iOS playback session, wake lock.

## Known gaps and open decisions

- Sound quality depends on the recordings. These are the best openly licensed
  ones found; the spec's own recommendation (record SFIMP players) still
  stands, and swapping files only needs `data/bols.json` and `sw.js`.
- Only one recording per stroke loudness, so accents are made with level and tone.
- The real tanpura is one recording in Pa tuning; its strings cannot be set
  one by one, and Ma, Ni, Sa or five strings use the electronic box. The
  electronic box is a Swar Sangam recorded in C#, with no separate low Sa
  string: the kharaj plays the Sa drone an octave down.
- The tabla recordings are the best openly licensed ones found, but they are
  few (two or three takes per stroke) and from several sessions. Recording
  SFIMP players, the spec's own first choice, is the way to real quality.
- Vilambit and drut thekas, and the Bhajani split into matras, are drafts for
  a tabla player to check.
- Sounds are MP3, not Opus/AAC: the sources are MP3 already, so re-encoding
  would only lose quality, and every browser decodes MP3.
- Phase 2 and 3 (more taals, variations, layakari, swarmandal, sur-peti,
  manjira, metronome, tempo ramp, lehera, tuner, recorder) are not built.

## Updating

Every file the page loads carries one build number: `?v=N` on the CSS, script
and data URLs and on each module import, `BUILD = N` in each module, and
`riyaz-vN` in `sw.js`. Bump them all together when anything changes;
`tests/run.mjs` fails if they differ. The service worker saves a fresh copy of
every file at install (it skips the browser's own cache) and only serves an
exact match, so a phone never mixes an old file with a new one. If a phone
still ends up with a broken set, the page clears its saved files and reloads
once by itself.

## Practice tools

- Tempo ramp (Practice): changes the tempo by a set number of BPM every 1, 2,
  4 or 8 avartans until it reaches a target, up or down. Each step lands on
  sam. Changing the tempo by hand pauses it.
- Laya (transport): thah, dugun or chaugun. The theka plays 2 or 4 times
  faster on the same clock, keeping the base tempo's theka; a change lands on
  sam. The tanpura cycle follows the faster rate and still lines up with sam.
- Tuner (its own drawer): YIN pitch detection on the microphone, shown as the
  swar against the current Sa with a cents needle. Make this my Sa sets the
  Sa and fine tune from a held note. Analysis stays on the device.
- Takes: each group's takes carry a brightness rank; strong strokes (sam,
  taali) lean toward the brighter takes and soft ones toward the darker.
  The dayan sits slightly right and the bayan slightly left.
