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
- Tabla from recorded CC0 strokes; dayan tuned to Sa by playback rate; equal
  takes rotated; a new stroke damps the one still ringing on the same drum.
- Tanpura from recorded CC0 plucks, string by string: first string Pa, Ma, Ni
  or Sa; 4 or 5 strings; cycle speed; per-string volume; fade-out on stop;
  octave choice.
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
- Only one recording per stroke loudness, so accents are done with level.
- The tanpura is a Swar Sangam recorded in C#, with no separate low Sa string:
  the kharaj plays the Sa pluck an octave down. No female (higher) tanpura.
- Vilambit and drut thekas, and the Bhajani split into matras, are drafts for
  a tabla player to check.
- Sounds are MP3, not Opus/AAC: the sources are MP3 already, so re-encoding
  would only lose quality, and every browser decodes MP3.
- Phase 2 and 3 (more taals, variations, layakari, swarmandal, sur-peti,
  manjira, metronome, tempo ramp, lehera, tuner, recorder) are not built.
