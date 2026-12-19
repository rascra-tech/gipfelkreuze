// Ermittelt die Gipfelkreuze der Ostalpen aus OpenStreetMap und schreibt site/data/osm.json.
//
// Normalbetrieb (GitHub Action):  node scripts/update_osm.mjs --from-file osm_elements.json
//   Die Datei erzeugt scripts/extract_osm.py aus dem Geofabrik-Auszug alps-latest.osm.pbf.
//   (Die frühere Abfrage über 84 Overpass-Kacheln dauerte ~100 s pro Kachel = ~2,5 h, und die
//   öffentlichen Overpass-Server sind laut Betreiber nicht für automatisierte Massenabfragen gedacht.)
//
// Test für einen kleinen Bereich über Overpass:  node scripts/update_osm.mjs --bbox 47.52,12.12,47.63,12.45
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { GROUPS, DEFAULTS, buildQuery, overpass, mergeElements, pack } from '../site/core.js';

const OUT = new URL('../site/data/osm.json', import.meta.url);
const argOf = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const entries = new Map();
let bbox = GROUPS[0].slice(1), source;

// Steckbrief: Angaben zum Kreuz aus den OSM-Tags von Gipfel und Kreuz-Objekt → site/data/steckbrief.json
// { "<Eintrags-Id>": { "start_date": "1983", "material": "wood", … } }, fehlende Angaben werden weggelassen.
const SB_KEYS = ['start_date', 'material', 'height', 'inscription', 'operator', 'description', 'summit:register',
  'image', 'wikimedia_commons', 'wikidata', 'website', 'subject:wikidata', 'memorial', 'religion', 'denomination'];
function writeSteckbrief(elements) {
  const tagsOf = new Map(elements.map(el => [el.type + '/' + el.id, el.tags || {}]));
  const out = {};
  const pick = (t, isPeak) => {
    const r = {};
    for (const [k, v] of Object.entries(t)) {
      if (k.startsWith('summit:cross:')) r[k.slice(13)] = v;               // z. B. summit:cross:material
      else if (SB_KEYS.includes(k)) {
        if (isPeak && ['description', 'image', 'wikimedia_commons', 'wikidata', 'website', 'start_date', 'height', 'material', 'operator'].includes(k)) continue;
        r[k] = v;                                                              // diese gehören am Gipfel zum Berg, nicht zum Kreuz
      }
    }
    return r;
  };
  for (const en of entries.values()) {
    const peakTags = en.id === en.crossId ? {} : tagsOf.get(en.id) || {};
    const crossTags = en.crossId ? tagsOf.get(en.crossId) || {} : {};
    const sb = { ...pick(peakTags, true), ...pick(crossTags, false) };
    for (const k of Object.keys(sb)) if (String(sb[k]).length > 300) sb[k] = String(sb[k]).slice(0, 300) + '…';
    if (Object.keys(sb).length) out[en.id] = sb;
  }
  writeFileSync(new URL('../site/data/steckbrief.json', import.meta.url), JSON.stringify({ updated: new Date().toISOString(), items: out }));
  console.log(`Steckbrief: ${Object.keys(out).length} Einträge mit Angaben`);
}

if (argOf('--from-file')) {
  const file = argOf('--from-file');
  const { elements, source: pbf } = JSON.parse(readFileSync(file, 'utf8'));
  const t0 = Date.now();
  mergeElements(entries, elements, DEFAULTS);
  source = 'Geofabrik-Auszug ' + (pbf || file).split(/[\\/]/).pop();
  console.log(`${elements.length} Elemente → ${entries.size} Gipfelkreuze (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  writeSteckbrief(elements);
} else if (argOf('--bbox')) {
  bbox = argOf('--bbox').split(',').map(Number);
  const els = await overpass(buildQuery(bbox.join(','), DEFAULTS),
    { headers: { 'User-Agent': 'gipfelkreuze-uebersicht (Test)' }, log: console.log });
  mergeElements(entries, els, DEFAULTS);
  source = 'Overpass (Testbereich)';
  console.log(`${els.length} Elemente → ${entries.size} Gipfelkreuze`);
} else {
  console.error('Aufruf: node scripts/update_osm.mjs --from-file osm_elements.json   oder   --bbox s,w,n,e');
  process.exit(2);
}

if (entries.size === 0) { console.error('Keine Daten erhalten – Datei bleibt unverändert.'); process.exit(1); }
mkdirSync(new URL('../site/data/', import.meta.url), { recursive: true });
writeFileSync(OUT, JSON.stringify({
  updated: new Date().toISOString(), source, bbox, options: DEFAULTS, failedTiles: [],
  fields: ['id', 'lat', 'lon', 'name', 'ele', 'src', 'crossId', 'wikipedia'],
  entries: [...entries.values()].map(pack),
}));
console.log(`Fertig: ${entries.size} Gipfelkreuze → site/data/osm.json`);
