// Übernimmt ein bestätigtes Gipfelkreuz aus einem GitHub-Issue in site/data/bestaetigt.geojson.
// Das Issue entsteht auf der Seite (Reiter „Neu gefunden“ → „Bestätigen“ oder „Eigenen Fund melden“)
// und enthält einen ```json-Block. Läuft nur für Issues des Repository-Besitzers (siehe bestaetigen.yml).
//
// Aufruf in der Action: node scripts/confirm_issue.mjs   (liest GITHUB_EVENT_PATH)
// Test lokal:           node scripts/confirm_issue.mjs --body datei.txt --dry-run
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { GROUPS } from '../site/core.js';

const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const DRY = process.argv.includes('--dry-run');
const OUT = new URL('../site/data/bestaetigt.geojson', import.meta.url);
const out = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}<<EOF\n${v}\nEOF\n`);
const fail = msg => { console.error(msg); out('meldung', '❌ ' + msg); process.exit(1); };

let body, number = null;
if (arg('--body')) body = readFileSync(arg('--body'), 'utf8');
else { const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')); body = ev.issue.body || ''; number = ev.issue.number; }

const m = body.match(/```json\s*([\s\S]*?)```/);
if (!m) fail('Kein ```json-Block im Issue gefunden.');
let d; try { d = JSON.parse(m[1]); } catch (e) { fail('JSON fehlerhaft: ' + e.message); }

const [S, W, N, E] = GROUPS[0].slice(1);
const lat = +d.lat, lon = +d.lon;
if (!(lat >= S && lat <= N && lon >= W && lon <= E)) fail(`Koordinate ${d.lat}, ${d.lon} liegt nicht in den Ostalpen.`);
const name = String(d.name || '').trim().slice(0, 80);
if (!name) fail('Name fehlt.');
const clean = v => v == null || v === '' ? null : String(v).slice(0, 300);

const fc = (() => { try { return JSON.parse(readFileSync(OUT, 'utf8')); } catch { return { type: 'FeatureCollection', features: [] }; } })();
const id = 'i' + (number ?? Date.now());
// Gleicher Punkt (< 30 m) schon bestätigt → ersetzen statt doppelt
fc.features = fc.features.filter(f => {
  const [x, y] = f.geometry.coordinates;
  return Math.hypot((y - lat) * 111200, (x - lon) * 111200 * Math.cos(lat * Math.PI / 180)) > 30;
});
fc.features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [+lon.toFixed(6), +lat.toFixed(6)] },
  properties: { id, name, ele: Number.isFinite(+d.ele) && +d.ele > 0 ? Math.round(+d.ele) : null,
    art: clean(d.art), quelle: clean(d.quelle), link: clean(d.link), datum: clean(d.datum), notiz: clean(d.notiz),
    osm: clean(d.osm), issue: number, bestaetigt: new Date().toISOString().slice(0, 10) } });
fc.updated = new Date().toISOString();
fc.license = 'eigene Bestätigungen, CC0';

const msg = `✅ ${name} (${lat.toFixed(5)}, ${lon.toFixed(5)}) in bestaetigt.geojson übernommen. ` +
  `Die Seite wird gleich neu veröffentlicht. Bitte das Kreuz auch in OpenStreetMap eintragen (summit:cross=yes am Gipfel).`;
console.log(msg);
if (DRY) { console.log(JSON.stringify(fc.features.at(-1), null, 1)); process.exit(0); }
writeFileSync(OUT, JSON.stringify(fc, null, 1));
out('meldung', msg);
