// Sucht neu errichtete oder erneuerte Gipfelkreuze und schreibt site/data/kandidaten.json.
// Treffer sind nur KANDIDATEN zur Prüfung – sie kommen nie automatisch auf die Karte.
//
// Quellen: OSM-Unterschied (neue Einträge gegenüber dem letzten osm.json), Wikidata (Errichtung im
// laufenden/letzten Jahr), Google-News-RSS (de, it), Bluesky (ohne Anmeldung).
// Auswertung per Stichwortsuche: Gipfelnamen aus dem Geofabrik-Auszug im Text suchen, gleiche Namen
// über erwähnte Orte unterscheiden, „erstmals“ / „erneuert“ an Schlüsselwörtern erkennen.
//
// Aufruf:  node scripts/find_new.mjs --peaks osm_elements.json --places orte.json [--prev osm_alt.json] [--days 14] [--dry-run]
// --dry-run: nichts schreiben, nur ausgeben.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { GROUPS, SRC, groupOf, dist, mergePoints, unpack } from '../site/core.js';

const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const DRY = process.argv.includes('--dry-run');
const DAYS = +(arg('--days') || 14);
const DATA = new URL('../site/data/', import.meta.url);
const OUT = new URL('kandidaten.json', DATA);
const UA = { 'User-Agent': 'gipfelkreuze-uebersicht (GitHub Action)' };
const [BS, BW, BN, BE] = GROUPS[0].slice(1);
const today = new Date().toISOString().slice(0, 10);
const since = new Date(Date.now() - DAYS * 864e5);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = (u, def) => { try { return JSON.parse(readFileSync(u, 'utf8')); } catch { return def; } };

// ---------- Suchbegriffe ----------
// Manche Berichte schreiben nur „Bergkreuz“ oder „Kreuz“ (Schneiderkopf, Testlauf 18.12.2026).
const NEWS_DE = ['Gipfelkreuz eingeweiht', 'neues Gipfelkreuz', 'Gipfelkreuz gesegnet', 'Gipfelkreuz errichtet',
  'Gipfelkreuz erneuert', 'Gipfelkreuzweihe', 'Kreuzsteckung', 'Bergkreuz eingeweiht', 'neues Bergkreuz',
  'Bergkreuz gesegnet', 'neues Kreuz Gipfel', 'Gipfelkreuz aufgestellt'];
const NEWS_IT = ['croce di vetta', 'nuova croce vetta'];
const BSKY = ['Gipfelkreuz', 'Bergkreuz', 'croce di vetta'];

// ---------- Hilfen für Text ----------
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
const decode = s => String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();

// Wörter, die auch Gipfelnamen sind, aber in Berichten meist etwas anderes meinen
const STOP = new Set(['kreuz', 'gipfel', 'gipfelkreuz', 'bergkreuz', 'berg', 'kogel', 'kopf', 'spitz', 'spitze', 'horn',
  'alm', 'hoehe', 'hohe', 'kamm', 'stein', 'wand', 'eck', 'joch', 'kofel', 'kuppe', 'platte', 'riedel', 'schober',
  'sonntag', 'kirche', 'kapelle', 'schoene aussicht', 'aussicht', 'hochalm', 'hochkogel', 'kreuzkogel', 'kreuzeck',
  'kreuzberg', 'kreuzjoch', 'kreuzspitze', 'kreuzkopf', 'gipfelkreuz', 'monte', 'cima', 'croce', 'punta', 'col', 'sasso',
  'pizzo', 'piz', 'corno', 'dosso', 'ostalpen', 'alpen', 'tirol', 'salzburg', 'kaernten', 'bayern', 'vorarlberg',
  'steiermark', 'suedtirol', 'trentino', 'heimat', 'jubilaeum', 'mutter', 'vater', 'kinder', 'jugend', 'landjugend',
  'feuerwehr', 'bergrettung', 'alpenverein', 'pfarre', 'messe', 'bergmesse', 'segen', 'weihe', 'frieden', 'friedenskreuz']);
const PREFIX = /^(grosse[rs]?|kleine[rs]?|hohe[rs]?|vordere[rs]?|hintere[rs]?|aeussere[rs]?|innere[rs]?|mittlere[rs]?|westliche[rs]?|oestliche[rs]?|noerdliche[rs]?|suedliche[rs]?|obere[rs]?|untere[rs]?) /;
const umlaut = s => s.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue');
const key = s => norm(umlaut(s));

// Art der Meldung: erstmals / erneuert / unklar
function artOf(text) {
  const t = key(text);
  if (/\b(erstmals|erstes gipfelkreuz|erste[snm]? kreuz|bisher kein|bislang kein|noch kein|erstmalig|prima croce)\b/.test(t)) return 'erstmals';
  if (/\b(erneuer\w*|ersetz\w*|ersatz\w*|sanier\w*|renovier\w*|restaurier\w*|altes? (gipfel)?kreuz\w*|alten (gipfel)?kreuz\w*|morsch\w*|ausgetauscht|nach \d+ jahren|neu aufgestellt|sostituit\w*|rinnovat\w*|restaurat\w*)\b/.test(t)) return 'erneuert';
  return 'unklar';
}
// Hinweis auf ein NEUES oder erneuertes Kreuz – sonst ist es meist nur ein Gipfelfoto oder eine Tourenmeldung
const NEWSIGNAL = /\b(neu\w*|eingeweiht|einweihung|weihe|gesegnet|segnung|errichtet|aufgestellt|erneuer\w*|ersetz\w*|saniert|renoviert|kreuzsteckung|nuova|inaugurat\w*|benedett\w*|posat\w*)\b/;
// Offensichtliche Fehltreffer
const NOISE = /\b(wegkreuz|feldkreuz|marterl|grabkreuz|friedhof|kreuzfahrt|kreuzung|bundesverdienstkreuz|eisernes kreuz|rotes kreuz|roten kreuz|kreuzwort|kreuzband|indoor)\b/;

// ---------- Gipfel- und Ortsverzeichnis ----------
function loadPeaks(file) {
  const { elements } = readJson(file, { elements: [] });
  const byName = new Map();
  const add = (k, p) => { if (k.length < 5 || STOP.has(k)) return; if (!byName.has(k)) byName.set(k, []); byName.get(k).push(p); };
  let n = 0;
  for (const el of elements) {
    const t = el.tags || {};
    if (t.natural !== 'peak' && t.natural !== 'volcano') continue;
    const names = new Set([t.name, t['name:de'], t['name:it'], t.alt_name, t.official_name].filter(Boolean)
      .flatMap(s => s.split(/\s*[;/]\s*/)));
    if (!names.size) continue;
    const p = { name: t.name || [...names][0], lat: el.lat, lon: el.lon, ele: parseFloat(t.ele) || null, osm: 'node/' + el.id,
      cross: !!t['summit:cross'] && t['summit:cross'] !== 'no' };
    for (const nm of names) { const k = key(nm); add(k, p); const k2 = k.replace(PREFIX, ''); if (k2 !== k) add(k2, p); }
    n++;
  }
  console.log(`Gipfelverzeichnis: ${n} Gipfel, ${byName.size} Namen`);
  return byName;
}
function loadPlaces(file) {
  const byName = new Map();
  for (const [name, lat, lon] of readJson(file, [])) {
    const k = key(name); if (k.length < 4) continue;
    if (!byName.has(k)) byName.set(k, []); byName.get(k).push({ lat, lon });
  }
  console.log(`Ortsverzeichnis: ${byName.size} Namen`);
  return byName;
}

// Alle Wortfolgen (1–4 Wörter) eines Textes, die im Verzeichnis stehen.
// Das erste Wort muss im Original großgeschrieben sein (sonst passt z. B. das Verb „plant“ zum Gipfel „Plant“).
function findNames(text, dict) {
  const orig = String(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const w = orig.map(key), hits = new Map();
  for (let len = 4; len >= 1; len--)
    for (let i = 0; i + len <= w.length; i++) {
      const k = w.slice(i, i + len).join(' ');
      if (!/^\p{Lu}/u.test(orig[i])) continue;
      if (dict.has(k) && ![...hits.keys()].some(h => h.includes(k))) hits.set(k, dict.get(k));
    }
  return hits;
}

// Gipfel zu einem Text: Kandidaten nach erwähnten Orten (≤ 25 km) eingrenzen
function geocode(text, peaks, places) {
  const pk = findNames(text, peaks);
  if (!pk.size) return [];
  const pl = [...findNames(text, places).entries()].filter(([k]) => !peaks.has(k)).flatMap(([, v]) => v);
  const out = [];
  for (const [, list] of pk) {
    let opts = list;
    if (pl.length && list.length > 1) {
      const near = list.filter(p => pl.some(o => dist(p, o) < 25000));
      if (near.length) opts = near;
    }
    // Bei sehr häufigen Namen ohne Ortsbezug nicht raten
    if (opts.length > 6) continue;
    out.push(...opts);
  }
  // doppelte Punkte entfernen
  return out.filter((p, i) => out.findIndex(q => q.osm === p.osm) === i).slice(0, 8);
}

// ---------- Bestand (wie auf der Seite) ----------
function loadBestand(osmFile) {
  const entries = new Map();
  const osm = readJson(osmFile, { entries: [] });
  for (const a of osm.entries) { const en = unpack(a); entries.set(en.id, en); }
  const extra = [['bev.geojson', SRC.BEV, 250], ['wikidata.geojson', SRC.WD, 300], ['by.geojson', SRC.BY, 150],
    ['commons.geojson', SRC.CM, 150], ['bestaetigt.geojson', SRC.OWN, 150]];
  for (const [f, src, r] of extra) {
    const fc = readJson(new URL(f, DATA), null);
    if (fc?.features && src) mergePoints(entries, fc.features, src, r);
  }
  const G = 0.01, grid = new Map();
  for (const en of entries.values()) {
    const k = Math.floor(en.lat / G) + ':' + Math.floor(en.lon / G);
    if (!grid.has(k)) grid.set(k, []); grid.get(k).push(en);
  }
  const nearest = (p, r = 150) => {
    let best = null, bd = r;
    const a = Math.floor(p.lat / G), b = Math.floor(p.lon / G);
    for (let i = a - 1; i <= a + 1; i++) for (let j = b - 2; j <= b + 2; j++)
      for (const en of grid.get(i + ':' + j) || []) { const d = dist(en, p); if (d <= bd) { bd = d; best = en; } }
    return best;
  };
  return { entries, nearest, ids: new Set(entries.keys()) };
}

// ---------- Land und Bundesland (Nominatim, mit Zwischenspeicher) ----------
const adminCache = new Map();
let nominatimCalls = 0;
async function adminOf(lat, lon) {
  const k = lat.toFixed(2) + ',' + lon.toFixed(2);
  if (adminCache.has(k)) return adminCache.get(k);
  if (nominatimCalls >= 80) return null;                 // höchstens 80 Abfragen pro Lauf (1 pro Sekunde)
  nominatimCalls++;
  await sleep(1100);
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=8&accept-language=de&lat=${lat}&lon=${lon}`,
      { headers: UA, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status);
    const a = (await r.json()).address || {};
    const v = { land: a.country || null, bundesland: a.state || a.region || null };
    adminCache.set(k, v); return v;
  } catch { return null; }
}

// ---------- Quellen ----------
async function googleNews() {
  const out = [];
  const queries = [...NEWS_DE.map(q => [q, 'hl=de&gl=AT&ceid=AT:de']), ...NEWS_DE.slice(0, 4).map(q => [q, 'hl=de&gl=DE&ceid=DE:de']),
    ...NEWS_IT.map(q => [q, 'hl=it&gl=IT&ceid=IT:it'])];
  for (const [q, loc] of queries) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(`"${q}" when:${DAYS}d`)}&${loc}`;
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const xml = await r.text();
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const it = m[1], g = re => decode((it.match(re) || [])[1]);
        const title = g(/<title>([\s\S]*?)<\/title>/), link = g(/<link>([\s\S]*?)<\/link>/);
        const date = new Date(g(/<pubDate>([\s\S]*?)<\/pubDate>/));
        if (!title || !link || isNaN(date) || date < since) continue;
        out.push({ quelle: 'news', titel: title, link, datum: date.toISOString().slice(0, 10),
          herausgeber: g(/<source[^>]*>([\s\S]*?)<\/source>/) || null, auszug: g(/<description>([\s\S]*?)<\/description>/).slice(0, 300) });
      }
    } catch (e) { console.log(`  News „${q}“: ${e.message}`); }
    await sleep(1500);
  }
  console.log(`Google News: ${out.length} Meldungen`);
  return out;
}

async function bluesky() {
  const out = [];
  for (const q of BSKY) {
    const url = `https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&limit=50&sort=latest&since=${since.toISOString()}`;
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        for (const p of (await r.json()).posts || []) {
          const text = p.record?.text || '';
          const rkey = p.uri.split('/').pop();
          out.push({ quelle: 'bluesky', titel: text.slice(0, 120), auszug: text.slice(0, 300),
            link: `https://bsky.app/profile/${p.author.handle}/post/${rkey}`, datum: (p.indexedAt || '').slice(0, 10),
            herausgeber: '@' + p.author.handle });
        }
        break;
      } catch (e) { console.log(`  Bluesky „${q}“: ${e.message}`); await sleep(5000); }
    }
  }
  console.log(`Bluesky: ${out.length} Beiträge`);
  return out;
}

function wikidataNew() {
  const fc = readJson(new URL('wikidata.geojson', DATA), { features: [] });
  const y = new Date().getFullYear();
  return fc.features.filter(f => f.properties.year >= y - 1).map(f => {
    const [lon, lat] = f.geometry.coordinates, p = f.properties;
    return { quelle: 'wikidata', titel: `${p.name || p.wikidata}: Errichtung ${p.year} laut Wikidata`,
      link: 'https://www.wikidata.org/wiki/' + p.wikidata, datum: today, auszug: '', art: 'unklar',
      punkt: { name: p.name || 'Gipfelkreuz', lat, lon, ele: p.ele, osm: null } };
  });
}

function osmDiff(prevFile, curFile) {
  if (!prevFile || !existsSync(prevFile)) { console.log('OSM-Unterschied: keine Vorversion, übersprungen'); return []; }
  const prev = new Set(readJson(prevFile, { entries: [] }).entries.map(a => a[0]));
  if (prev.size < 1000) { console.log('OSM-Unterschied: Vorversion zu klein, übersprungen'); return []; }
  const cur = readJson(curFile, { entries: [] }).entries.map(unpack);
  const neu = cur.filter(en => !prev.has(en.id));
  console.log(`OSM-Unterschied: ${neu.length} neue Einträge`);
  if (neu.length > 300) { console.log('  zu viele (Logik geändert?) → nur die ersten 300'); neu.length = 300; }
  return neu.map(en => ({ quelle: 'osm', titel: `${en.name}: neu als Gipfelkreuz in OSM`, link: 'https://www.openstreetmap.org/' + en.id,
    datum: today, auszug: '', art: 'unklar', punkt: { name: en.name, lat: en.lat, lon: en.lon, ele: en.ele, osm: en.id }, inOsmNeu: true }));
}

// ---------- Hauptteil ----------
const peaksFile = arg('--peaks'), placesFile = arg('--places');
if (!peaksFile) { console.error('Aufruf: node scripts/find_new.mjs --peaks osm_elements.json --places orte.json [--prev osm_alt.json] [--dry-run]'); process.exit(2); }
const peaks = loadPeaks(peaksFile);
const places = placesFile ? loadPlaces(placesFile) : new Map();
const prevFile = arg('--prev');
const best = loadBestand(new URL('osm.json', DATA));
const bestPrev = prevFile && existsSync(prevFile) ? loadBestand(prevFile) : best;   // für OSM-Unterschied: Stand vor dem Lauf

const old = readJson(OUT, { items: [] });
const seen = new Set(old.items.map(i => i.link));
const found = [...osmDiff(prevFile, new URL('osm.json', DATA)), ...wikidataNew(), ...await googleNews(), ...await bluesky()];

const items = [];
for (const f of found) {
  if (seen.has(f.link)) continue;
  seen.add(f.link);
  // Zeitungsname am Ende der Überschrift („… - Die Glocke“) nicht als Gipfel lesen
  const titel = f.herausgeber ? f.titel.replace(new RegExp('\\s+[-–|]\\s+' + f.herausgeber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), '') : f.titel;
  const text = `${titel} ${f.auszug === f.titel ? '' : f.auszug}`;
  if ((f.quelle === 'news' || f.quelle === 'bluesky') && !NEWSIGNAL.test(key(text))) continue;
  // Doppelte Meldungen (gleiche Überschrift bei mehreren Zeitungen) zusammenfassen
  const tkey = key(f.titel).split(' ').slice(0, 8).join(' ');
  const dup = items.find(i => i.quelle === f.quelle && key(i.titel).split(' ').slice(0, 8).join(' ') === tkey);
  if (dup) { (dup.weitere ||= []).push(f.link); continue; }
  if (f.quelle !== 'osm' && f.quelle !== 'wikidata' && NOISE.test(key(text))) continue;
  const pts = f.punkt ? [f.punkt] : geocode(text, peaks, places);
  const gipfel = [];
  for (const p of pts) {
    if (p.lat < BS || p.lat > BN || p.lon < BW || p.lon > BE) continue;
    const ref = f.inOsmNeu ? bestPrev : best;
    const en = ref.nearest(p, 150);
    gipfel.push({ name: p.name, lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), ele: p.ele ? Math.round(p.ele) : null,
      osm: p.osm, gruppe: groupOf(p.lat, p.lon) || null, bekannt: !!en, eintrag: en?.id || null });
  }
  const status = !gipfel.length ? 'nicht zugeordnet' : gipfel.every(g => g.bekannt) ? 'schon bekannt' : 'neu';
  // Mehrere Berichte zum selben Gipfel (z. B. Sonntagshorn in vier Zeitungen) → ein Kandidat mit weiteren Links
  if (gipfel.length && f.quelle === 'news') {
    const same = items.find(i => i.quelle === 'news' && i.gipfel.length && i.gipfel[0].osm === gipfel[0].osm);
    if (same) { (same.weitere ||= []).push(f.link); if (same.art === 'unklar') same.art = artOf(text); continue; }
  }
  // Ohne Gipfelbezug und ohne Wort „Gipfel“/„Berg“ ist es fast immer etwas anderes
  if (status === 'nicht zugeordnet' && !/gipfel|bergkreuz|croce di vetta|vetta/.test(key(text))) continue;
  items.push({ id: (f.quelle + ':' + f.link).slice(0, 200), quelle: f.quelle, titel: f.titel, link: f.link,
    herausgeber: f.herausgeber || null, datum: f.datum, gefunden: today, auszug: f.auszug || '',
    art: f.art || artOf(text), status, gipfel, weitere: undefined });
}

// Land und Bundesland für die Gipfel der neuen Kandidaten (nicht aus dem Text geraten)
for (const it of items) for (const g of it.gipfel) {
  const a = await adminOf(g.lat, g.lon);
  if (a) { g.land = a.land; g.bundesland = a.bundesland; }
}

// Alte Kandidaten behalten (ein Jahr), neue vorne
const keepFrom = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
const all = [...items, ...old.items.filter(i => i.gefunden >= keepFrom)];
const sum = s => all.filter(i => i.status === s).length;
console.log(`Neu in diesem Lauf: ${items.length} (neu ${items.filter(i => i.status === 'neu').length}, ` +
  `schon bekannt ${items.filter(i => i.status === 'schon bekannt').length}, nicht zugeordnet ${items.filter(i => i.status === 'nicht zugeordnet').length})`);
console.log(`Gesamt in der Liste: ${all.length} (neu ${sum('neu')}, schon bekannt ${sum('schon bekannt')}, nicht zugeordnet ${sum('nicht zugeordnet')})`);

if (DRY) {
  for (const it of items) console.log(`- [${it.status}] [${it.art}] ${it.datum} ${it.quelle}: ${it.titel}\n    ` +
    (it.gipfel.map(g => `${g.name} ${g.ele ?? ''} (${g.gruppe || '–'}, ${g.bundesland || '?'}) ${g.bekannt ? 'bekannt' : 'NEU'}`).join(' | ') || '–'));
  console.log('--dry-run: nichts geschrieben.');
} else {
  writeFileSync(OUT, JSON.stringify({ updated: new Date().toISOString(), tage: DAYS, items: all }, null, 0));
  console.log('Fertig → site/data/kandidaten.json');
}
