import { GROUPS, SRC, SRC_LABEL, SRC_COLOR, OSM_SRC, groupOf, dist, num, buildQuery, overpass, tiles,
         mergeElements, mergeBev, mergePoints, unpack } from './core.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let entries = new Map(), bevFeatures = [];
const extra = { [SRC.WD]: [], [SRC.BY]: [], [SRC.CM]: [], [SRC.OWN]: [] };   // weitere Zusatzquellen
const EXTRA_FILES = [[SRC.WD, 'data/wikidata.geojson', 300], [SRC.BY, 'data/by.geojson', 150], [SRC.CM, 'data/commons.geojson', 150],
  [SRC.OWN, 'data/bestaetigt.geojson', 150]];
const REPO = 'https://github.com/rascra-tech/gipfelkreuze';
let steckbrief = {}, kandidaten = [], openSb = null;
const commonsUrl = f => 'https://commons.wikimedia.org/wiki/File:' + encodeURIComponent(f.replace(/ /g, '_'));
let shown = 300, sortKey = 'ele', sortDir = -1;
let map, layer;

// ---------- Regionen ----------
const sel = $('preset');
GROUPS.forEach((g, i) => {
  const o = document.createElement('option');
  o.value = i; o.textContent = g[0];
  if (g.length === 1) o.disabled = true;
  if (g[0] === 'Kaisergebirge') o.selected = true;
  sel.appendChild(o);
});
const box = () => [+$('s').value, +$('w').value, +$('n').value, +$('e').value];
function setBox(s, w, n, e) { $('s').value = s; $('w').value = w; $('n').value = n; $('e').value = e; }
// Gewählte Gebirgsgruppe: Liste nach Gruppenzuordnung filtern (nicht nach dem Rechteck),
// damit Kreuze in Lücken zwischen den Rechtecken nicht herausfallen. null = freier Bereich.
let groupSel = null;
function applyPreset() {
  const g = GROUPS[sel.value];
  if (g.length > 1) {
    setBox(g[1], g[2], g[3], g[4]); $('regionTitle').textContent = g[0];
    groupSel = +sel.value > 0 ? g[0] : null;   // 0 = Ostalpen gesamt → Rechteck
  }
}
// Region über #hash merken/teilen (z. B. …/#karwendel)
const slug = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const fromHash = GROUPS.findIndex(g => g.length > 1 && slug(g[0]) === location.hash.slice(1));
if (fromHash >= 0) sel.value = fromHash;
applyPreset();
sel.onchange = () => {
  applyPreset(); history.replaceState(null, '', '#' + slug(GROUPS[sel.value][0]));
  shown = 300; render(true);
};

$('legend').innerHTML = 'Quelle:' + [1, 2, 3, 4, 5, 6, 7, 8].map(k => `<span class="dot" style="background:${SRC_COLOR[k]}"></span>${SRC_LABEL[k]}`).join('');

// ---------- Karte & Liste ----------
function initMap() {
  map = L.map('map', { preferCanvas: true, maxZoom: 17 });
  L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17,
    attribution: '© OpenStreetMap-Mitwirkende, SRTM | © OpenTopoMap (CC-BY-SA)' }).addTo(map);
  layer = L.layerGroup().addTo(map);
  const [s, w, n, e] = box(); map.fitBounds([[s, w], [n, e]]);
}
const mainSrc = en => Math.min(...en.src);
// OSM-Objekt, wenn die Kennung eines enthält (auch „cm/node/123“), sonst die Kartenstelle
const osmUrl = en => { const m = en.id.match(/(?:^|\/)((?:node|way|relation)\/\d+)$/);
  return m ? `https://www.openstreetmap.org/${m[1]}`
    : `https://www.openstreetmap.org/?mlat=${en.lat}&mlon=${en.lon}#map=17/${en.lat}/${en.lon}`; };

function filtered() {
  const [s, w, n, e] = box();
  const f = $('filter').value.toLowerCase(), minE = parseInt($('minEle').value) || 0;
  const want = new Set([...document.querySelectorAll('.q:checked')].map(x => +x.value));
  const onlyBev = $('onlyBev').checked;
  const inRegion = groupSel
    ? en => (en.group ??= groupOf(en.lat, en.lon)) === groupSel
    : en => en.lat >= s && en.lat <= n && en.lon >= w && en.lon <= e;
  return [...entries.values()].filter(en =>
    inRegion(en) &&
    en.src.some(k => want.has(k)) && (!onlyBev || !en.src.some(k => OSM_SRC.includes(k))) &&
    (en.name.toLowerCase().includes(f) || (en.bevName || '').toLowerCase().includes(f)) &&
    (minE === 0 || (en.ele || 0) >= minE));
}

function render(fit) {
  const list = filtered().filter(zFilter);
  list.forEach(en => en.group ??= groupOf(en.lat, en.lon));
  const zs = $('zSort').value;
  if (zs) list.sort((a, b) => (zKey(a, zs) ?? 1e9) - (zKey(b, zs) ?? 1e9));
  else list.sort((a, b) => {
    if (sortKey === 'ele') return sortDir * ((a.ele || 0) - (b.ele || 0));
    if (sortKey === 'src') return sortDir * (mainSrc(a) - mainSrc(b));
    return sortDir * String(a[sortKey] || '').localeCompare(String(b[sortKey] || ''), 'de');
  });
  $('rows').innerHTML = list.slice(0, shown).map(en => {
    const wiki = en.wikipedia ? (() => { const i = en.wikipedia.indexOf(':');
      return ` · <a target="_blank" href="https://${en.wikipedia.slice(0, i)}.wikipedia.org/wiki/${encodeURIComponent(en.wikipedia.slice(i + 1))}">Wikipedia</a>`; })() : '';
    const alt = (en.bevName && en.bevName !== en.name ? `<div style="font-size:11.5px;color:var(--mute)">BEV: ${esc(en.bevName)}</div>` : '') +
      (en.year ? `<div style="font-size:11.5px;color:var(--mute)">Kreuz errichtet ${en.year}</div>` : '');
    const wd = (en.wikidata ? ` · <a target="_blank" href="https://www.wikidata.org/wiki/${en.wikidata}">Wikidata</a>` : '') +
      (en.commons ? ` · <a target="_blank" href="${commonsUrl(en.commons)}">Foto</a>` : '');
    const sbBtn = hasSteckbrief(en) ? ` <a href="#" class="sbBtn" data-id="${esc(en.id)}" title="Steckbrief">ⓘ</a>` : '';
    return `<tr>
      <td><a href="#" data-ll="${en.lat},${en.lon}">${esc(en.name)}</a>${sbBtn}${alt}</td>
      <td class="num">${en.ele ? Math.round(en.ele) + ' m' : '–'}</td>
      <td class="hide-sm">${esc(en.group)}</td>
      <td>${en.src.map(k => `<span class="b" style="background:${SRC_COLOR[k]}">${SRC_LABEL[k]}</span>`).join('')}</td>
      <td class="zcol">${zugangHtml(en)}</td>
      <td class="hide-sm"><a target="_blank" href="${osmUrl(en)}">OSM</a>${en.crossId && en.crossId !== en.id ? ` · <a target="_blank" href="https://www.openstreetmap.org/${en.crossId}">Kreuz</a>` : ''}${wiki}${wd}</td>
    </tr>` + (openSb === en.id ? `<tr class="sb"><td colspan="6">${steckbriefHtml(en)}</td></tr>` : '');
  }).join('');
  $('moreBtn').style.display = list.length > shown ? '' : 'none';
  $('moreBtn').textContent = `Mehr anzeigen (${list.length - shown} weitere)`;

  layer.clearLayers();
  for (const en of list) {
    L.circleMarker([en.lat, en.lon], { radius: 5, color: zs ? zColor(en) : SRC_COLOR[mainSrc(en)], weight: 1, fillOpacity: .9 })
      .bindPopup(() => `<b>${esc(en.name)}</b><br>${en.ele ? Math.round(en.ele) + ' m<br>' : ''}${en.src.map(k => SRC_LABEL[k]).join(', ')}<br><a target="_blank" href="${osmUrl(en)}">in OSM öffnen</a>` +
        (en.commons ? ` · <a target="_blank" href="${commonsUrl(en.commons)}">Foto</a>` : '') +
        (hasSteckbrief(en) ? `<div style="margin-top:6px;max-width:280px">${steckbriefHtml(en)}</div>` : ''), { maxWidth: 320 })
      .addTo(layer);
  }
  if (fit) {
    const [s, w, n, e] = box(), b = L.latLngBounds([[s, w], [n, e]]);
    if (groupSel) list.forEach(en => b.extend([en.lat, en.lon]));   // auch zugeordnete Kreuze außerhalb des Rechtecks
    map.fitBounds(b);
  }
  const c = k => list.filter(en => en.src.includes(k)).length;
  const notOsm = list.filter(en => !en.src.some(k => OSM_SRC.includes(k))).length;
  $('status').textContent = `${list.length} Gipfelkreuze in der Auswahl · Kreuz-Tag ${c(1)} · Kreuz-Punkt ${c(2)} · ohne Gipfel ${c(3)} · BEV ${c(4)}` +
    (c(5) ? ` · Wikidata ${c(5)}` : '') + (c(6) ? ` · Bayern ${c(6)}` : '') + (c(7) ? ` · Commons ${c(7)}` : '') + (c(8) ? ` · Bestätigt ${c(8)}` : '') + (notOsm ? ` (davon ${notOsm} nicht in OSM)` : '');
  return list.length;
}

// ---------- Steckbrief ----------
const MAT = { wood: 'Holz', metal: 'Metall', steel: 'Stahl', stainless_steel: 'Edelstahl', iron: 'Eisen', aluminium: 'Aluminium',
  stone: 'Stein', concrete: 'Beton', bronze: 'Bronze', copper: 'Kupfer', brass: 'Messing', larch: 'Lärchenholz' };
const wdById = id => extra[SRC.WD].find(f => f.properties.wikidata === id)?.properties;
const ownNear = en => extra[SRC.OWN].find(f => { const [lo, la] = f.geometry.coordinates; return dist(en, { lat: la, lon: lo }) <= 150; })?.properties;
const articlesOf = en => kandidaten.filter(k => k.quelle !== 'osm' && k.gipfel.some(g => g.eintrag === en.id || dist(en, g) <= 150));
const hasSteckbrief = en => !!(steckbrief[en.id] || steckbrief[en.crossId] || (en.wikidata && wdById(en.wikidata)) ||
  ownNear(en) || articlesOf(en).length || en.year);
function steckbriefHtml(en) {
  const o = steckbrief[en.id] || {}, w = (en.wikidata && wdById(en.wikidata)) || {}, own = ownNear(en) || {};
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(`<dt>${k}</dt><dd>${v}</dd>`); };
  add('Errichtet', esc(o.start_date || en.year || w.year || ''));
  add('Material', esc(MAT[o.material] || o.material || w.material || ''));
  add('Höhe Kreuz', o.height ? esc(o.height) + ' m' : w.hoehe_kreuz ? w.hoehe_kreuz + ' m' : '');
  add('Errichter/Betreuer', esc(o.operator || w.errichter || ''));
  add('Inschrift', esc(o.inscription || ''));
  add('Gipfelbuch', o['summit:register'] === 'yes' ? 'ja' : o['summit:register'] === 'no' ? 'nein' : '');
  add('Beschreibung', esc(o.description || ''));
  if (own.bestaetigt) add('Bestätigt', `${esc(own.bestaetigt)}${own.art ? ' · ' + esc(own.art) : ''}${own.notiz ? ' · ' + esc(own.notiz) : ''}` +
    (own.link ? ` · <a target="_blank" href="${esc(own.link)}">Quelle</a>` : ''));
  const img = o.wikimedia_commons?.replace(/^File:/, '') || w.bild;
  if (img) add('Bild', `<a target="_blank" href="${commonsUrl(img)}">Commons</a>`);
  const arts = articlesOf(en);
  if (arts.length) add('Berichte', arts.map(a => `<a target="_blank" href="${esc(a.link)}">${esc(a.titel.slice(0, 70))}</a> (${esc(a.datum)}, ${esc(a.art)})`).join('<br>'));
  return rows.length ? `<dl class="sbgrid">${rows.join('')}</dl>` : '<span class="hint">Keine weiteren Angaben.</span>';
}

// ---------- Erreichbarkeit ----------
let zugang = { items: {} }, myPos = null, routeLayer = null;
const hm = m => m == null ? '–' : `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} h`;
const zOf = en => zugang.items[en.id];
const bestRoute = en => zOf(en)?.routen?.[0] || null;
// Fahrzeit (min) zum besten Parkplatz ab einem eingegebenen Ort: genau (OSRM) oder grob geschätzt
// Eigener Startort: genaue Fahrzeiten (OSRM) je Parkplatz, sonst Schätzung Luftlinie × 1,4 bei 60 km/h
let osrmMin = new Map(), myName = '';
const pkKey = p => p.lat + ',' + p.lon;
const isOwn = () => $('zStart').value === '__gps';
const ownExact = en => { const r = bestRoute(en); return !!r && osrmMin.has(pkKey(r.parkplatz)); };
function fahrMin(en) {
  const r = bestRoute(en); if (!r) return null;
  if (isOwn()) {
    if (!myPos) return null;
    const k = pkKey(r.parkplatz);
    return osrmMin.has(k) ? osrmMin.get(k) : Math.round(dist(myPos, r.parkplatz) / 1000 * 1.4);
  }
  return r.fahrzeit_min?.[$('zStart').value] ?? null;
}
const gehMin = en => bestRoute(en)?.gehzeit_min ?? null;
function zKey(en, k) {
  if (k === 'luft') return myPos ? dist(myPos, en) : null;
  const f = fahrMin(en), g = gehMin(en);
  if (k === 'fahr') return f; if (k === 'geh') return g;
  return f != null && g != null ? f + g : null;
}
function zColor(en) {
  const t = zKey(en, $('zSort').value === 'luft' ? 'gesamt' : $('zSort').value);
  if (t == null) return '#9ca3af';
  const m = $('zSort').value === 'gesamt' ? t : t * 2;      // Einzelzeiten gegen halbe Schwellen
  return m <= 120 ? '#1f7a4d' : m <= 240 ? '#d08a1e' : '#b91c1c';
}
function zFilter(en) {
  const r = bestRoute(en), f = num($('zFahr').value), g = num($('zGeh').value), h = num($('zHm').value), s = num($('zSac').value);
  if (!r) return !$('zNur').checked && f == null && g == null && h == null && s == null && !$('zKs').checked;
  if (f != null && (fahrMin(en) ?? 1e9) > f) return false;
  if (g != null && r.gehzeit_min > g) return false;
  if (h != null && r.hm_auf > h) return false;
  if (s != null && (r.sac || 1) > s) return false;
  if ($('zKs').checked && r.klettersteig) return false;
  return true;
}
function zugangHtml(en) {
  const z = zOf(en);
  if (!z) return '';
  if (z.weglos) return '<span class="hint">kein Weg in OSM</span>';
  if (!z.routen?.length) return '<span class="hint">kein Parkplatz gefunden</span>';
  const r = z.routen[0], p = r.parkplatz, f = fahrMin(en);
  const nav = `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lon}`;
  return `<div style="font-size:12.5px">🥾 ${hm(r.gehzeit_min)} · ${r.km} km · ↑${r.hm_auf} m${r.sac ? ' · T' + r.sac : ''}${r.klettersteig ? ' · Klettersteig' : ''}<br>
    🚗 ${f != null ? (isOwn() && !ownExact(en) ? 'ca. ' : '') + hm(f) : '–'} · <a target="_blank" href="${nav}">P ${esc(p.name || 'Parkplatz')}</a>${p.fee === 'yes' ? ' (€)' : ''}
    · <a href="#" class="wegBtn" data-id="${esc(en.id)}">Weg</a>${z.routen.length > 1 ? ` · +${z.routen.length - 1} weitere` : ''}</div>`;
}
function showRoute(en) {
  const z = zOf(en); if (!z?.routen?.length) return;
  if (routeLayer) routeLayer.remove();
  routeLayer = L.layerGroup().addTo(map);
  z.routen.forEach((r, i) => {
    L.marker([r.parkplatz.lat, r.parkplatz.lon], { title: r.parkplatz.name || 'Parkplatz' })
      .bindPopup(`<b>P ${esc(r.parkplatz.name || 'Parkplatz')}</b><br>🥾 ${hm(r.gehzeit_min)}, ${r.km} km, ↑${r.hm_auf} m`).addTo(routeLayer);
    if (r.weg) L.polyline(r.weg, { color: '#b4462f', weight: 4, opacity: .85 }).addTo(routeLayer);
  });
  map.fitBounds(L.latLngBounds([[en.lat, en.lon], ...z.routen.map(r => [r.parkplatz.lat, r.parkplatz.lon]), ...(z.routen[0].weg || [])]).pad(0.15), { maxZoom: 15 });
  window.scrollTo({ top: $('map').offsetTop - 10, behavior: 'smooth' });
}
let posMarker = null;
function setStart(lat, lon, name) {
  myPos = { lat, lon }; myName = name; osrmMin = new Map();
  let o = [...$('zStart').options].find(x => x.value === '__gps');
  if (!o) { o = new Option('', '__gps'); $('zStart').add(o); }
  o.textContent = name;
  $('zStart').value = '__gps'; if (!$('zSort').value) $('zSort').value = 'gesamt';
  if (posMarker) posMarker.remove();
  posMarker = L.circleMarker([lat, lon], { radius: 7, color: '#2563a8', fillOpacity: 1 }).bindTooltip(name).addTo(map);
  $('zExakt').disabled = false;
  $('zOrtInfo').textContent = `Start: ${name} – Fahrzeiten geschätzt. „Fahrzeiten genau“ rechnet sie über das Straßennetz.`;
  render(false);
}
// Ort suchen (Nominatim/OSM). Die Eingabe geht an nominatim.openstreetmap.org.
async function searchOrt() {
  const q = $('zOrt').value.trim(); if (!q) return;
  $('zOrtInfo').textContent = 'Suche …';
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=de&countrycodes=at,de,it,si,ch,li&q=${encodeURIComponent(q)}`);
    const j = await r.json();
    if (!j.length) { $('zOrtInfo').textContent = `„${q}“ nicht gefunden.`; return; }
    setStart(+j[0].lat, +j[0].lon, j[0].display_name.split(',').slice(0, 2).join(','));
  } catch (e) { $('zOrtInfo').textContent = 'Ortssuche nicht erreichbar: ' + e.message; }
}
$('zOrtBtn').onclick = searchOrt;
$('zOrt').addEventListener('keydown', ev => { if (ev.key === 'Enter') searchOrt(); });
$('zGps').onclick = () => {
  if (!navigator.geolocation) { alert('Standort wird vom Browser nicht unterstützt.'); return; }
  navigator.geolocation.getCurrentPosition(p => setStart(p.coords.latitude, p.coords.longitude, 'Mein Standort'),
    e => alert('Standort nicht verfügbar: ' + e.message), { enableHighAccuracy: false, timeout: 15000 });
};
// Genaue Fahrzeiten für die angezeigten Kreuze: OSRM-Demo-Server (öffentlich, ohne Schlüssel, ohne Gewähr),
// je Anfrage 1 Start + bis zu 99 Parkplätze, die nächsten zuerst.
$('zExakt').onclick = async () => {
  if (!myPos) return;
  const pks = [...new Map(filtered().map(bestRoute).filter(Boolean).map(r => [pkKey(r.parkplatz), r.parkplatz])).values()]
    .filter(p => !osrmMin.has(pkKey(p))).sort((a, b) => dist(myPos, a) - dist(myPos, b)).slice(0, 297);
  if (!pks.length) { $('zOrtInfo').textContent = 'Keine Parkplätze in der Auswahl (Zugang erst für wenige Gruppen berechnet).'; return; }
  $('zExakt').disabled = true;
  let done = 0, err = '';
  for (let i = 0; i < pks.length; i += 99) {
    const part = pks.slice(i, i + 99);
    const coords = [myPos, ...part].map(p => `${p.lon.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
    $('zOrtInfo').textContent = `Berechne Fahrzeiten … ${done}/${pks.length}`;
    try {
      const r = await fetch(`https://router.project-osrm.org/table/v1/driving/${coords}?sources=0&annotations=duration`);
      const j = await r.json();
      if (j.code !== 'Ok') throw new Error(j.message || j.code);
      part.forEach((p, k) => { const s = j.durations[0][k + 1]; if (s != null) osrmMin.set(pkKey(p), Math.round(s / 60)); });
      done += part.length;
    } catch (e) { err = e.message; break; }
    await new Promise(r => setTimeout(r, 1100));
  }
  $('zOrtInfo').textContent = `Start: ${myName} – ${done} Parkplätze genau berechnet (ohne Verkehr)` + (err ? `, Rest geschätzt (Fehler: ${err})` : '') + '.';
  $('zExakt').disabled = false;
  render(false);
};
['zFahr', 'zGeh', 'zHm'].forEach(id => $(id).addEventListener('input', () => { shown = 300; render(false); }));
['zSac', 'zKs', 'zNur', 'zSort', 'zStart'].forEach(id => $(id).addEventListener('change', () => { shown = 300; render(false); }));

// ---------- Reiter „Neu gefunden“ ----------
let mapNeu, layerNeu, meldenMarker;
const issueUrl = (title, data) => `${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(
  'Bitte nur absenden, wenn das Kreuz geprüft ist. Die Action übernimmt den Block unten in site/data/bestaetigt.geojson.\n\n```json\n' +
  JSON.stringify(data, null, 1) + '\n```\n')}`;
function confirmData(k, g) {
  return { name: g.name, lat: g.lat, lon: g.lon, ele: g.ele, art: k.art, quelle: k.quelle, link: k.link, datum: k.datum, osm: g.osm, notiz: k.titel.slice(0, 200) };
}
function renderNeu() {
  if (!mapNeu) {
    mapNeu = L.map('mapNeu', { preferCanvas: true, maxZoom: 17 });
    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17,
      attribution: '© OpenStreetMap-Mitwirkende, SRTM | © OpenTopoMap (CC-BY-SA)' }).addTo(mapNeu);
    layerNeu = L.layerGroup().addTo(mapNeu);
    mapNeu.fitBounds([[GROUPS[0][1], GROUPS[0][2]], [GROUPS[0][3], GROUPS[0][4]]]);
    mapNeu.on('click', ev => {
      if ($('meldenBox').hidden) return;
      $('mLat').value = ev.latlng.lat.toFixed(5); $('mLon').value = ev.latlng.lng.toFixed(5);
      if (meldenMarker) meldenMarker.setLatLng(ev.latlng); else meldenMarker = L.marker(ev.latlng).addTo(mapNeu);
    });
  }
  mapNeu.invalidateSize();
  const st = $('neuStatus').value, art = $('neuArt').value, q = $('neuQuelle').value;
  const list = kandidaten.filter(k => (st === 'alle' || k.status === st) && (!art || k.art === art) && (!q || k.quelle === q));
  layerNeu.clearLayers();
  const QL = { news: 'Nachrichten', osm: 'OSM neu', wikidata: 'Wikidata', bluesky: 'Bluesky' };
  $('neuList').innerHTML = list.map((k, i) => {
    const opts = k.gipfel.map((g, j) => {
      L.circleMarker([g.lat, g.lon], { radius: 6, color: g.bekannt ? '#1f7a4d' : '#c2410c', weight: 2, fillOpacity: .7 })
        .bindPopup(`<b>${esc(g.name)}</b> ${g.ele ? g.ele + ' m' : ''}<br>${esc(k.titel)}`).addTo(layerNeu);
      const where = [g.gruppe, g.bundesland, g.land].filter(Boolean).map(esc).join(', ');
      return `<div class="opt">${k.gipfel.length > 1 ? 'Möglich: ' : ''}<a href="#" data-ll="${g.lat},${g.lon}">${esc(g.name)}</a>
        ${g.ele ? g.ele + ' m' : ''} · ${where || 'Region ?'} ·
        ${k.quelle === 'osm'
          ? `<span class="pill bekannt">${g.bekannt ? 'war schon aus anderer Quelle bekannt' : 'neu in OSM – schon auf der Karte'}</span>`
          : `<span class="pill ${g.bekannt ? 'bekannt' : 'neu'}">${g.bekannt ? 'schon im Bestand' : 'nicht im Bestand'}</span>`}
        <a target="_blank" href="https://www.openstreetmap.org/${g.osm || `?mlat=${g.lat}&mlon=${g.lon}#map=16/${g.lat}/${g.lon}`}">OSM</a>
        ${k.quelle === 'osm' ? '' : `<button class="sec" data-c="${i}:${j}">Bestätigen</button>`}</div>`;
    }).join('');
    return `<div class="cand"><div class="t"><a target="_blank" href="${esc(k.link)}">${esc(k.titel)}</a></div>
      <div class="m"><span class="pill">${QL[k.quelle] || k.quelle}</span><span class="pill">${esc(k.art)}</span>
        ${esc(k.datum)}${k.herausgeber ? ' · ' + esc(k.herausgeber) : ''}${k.weitere?.length ? ` · ${k.weitere.length} weitere Berichte` : ''}</div>
      ${k.auszug && k.auszug !== k.titel ? `<div class="m">${esc(k.auszug.slice(0, 200))}</div>` : ''}
      ${opts || '<div class="opt hint">Gipfel nicht erkannt – über „Eigenen Fund melden“ selbst setzen.</div>'}</div>`;
  }).join('') || '<p class="hint">Keine Kandidaten für diese Auswahl.</p>';
  $('neuList').onclick = ev => {
    const b = ev.target.closest('button[data-c]');
    if (b) { const [i, j] = b.dataset.c.split(':').map(Number), k = list[i], g = k.gipfel[j];
      window.open(issueUrl(`Gipfelkreuz bestätigen: ${g.name}`, confirmData(k, g)), '_blank'); return; }
    const a = ev.target.closest('a[data-ll]');
    if (a) { ev.preventDefault(); const [la, lo] = a.dataset.ll.split(',').map(Number); mapNeu.setView([la, lo], 14);
      window.scrollTo({ top: $('mapNeu').offsetTop - 10, behavior: 'smooth' }); }
  };
}
$('meldenBtn').onclick = () => { $('meldenBox').hidden = !$('meldenBox').hidden; };
$('mSend').onclick = () => {
  const d = { name: $('mName').value.trim(), lat: num($('mLat').value), lon: num($('mLon').value), ele: num($('mEle').value),
    art: $('mArt').value, quelle: 'eigener Fund', link: /^https?:\/\//.test($('mNotiz').value.trim()) ? $('mNotiz').value.trim() : null,
    datum: new Date().toISOString().slice(0, 10), notiz: $('mNotiz').value.trim() || null };
  if (!d.name || d.lat == null || d.lon == null) { alert('Bitte Name und Stelle (Klick auf die Karte) angeben.'); return; }
  window.open(issueUrl(`Gipfelkreuz melden: ${d.name}`, d), '_blank');
};
['neuStatus', 'neuArt', 'neuQuelle'].forEach(id => $(id).onchange = renderNeu);
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach(t => t.hidden = t.id !== b.dataset.tab);
  if (b.dataset.tab === 'tabNeu') renderNeu(); else map.invalidateSize();
});

// ---------- Daten laden ----------
async function loadPrecomputed() {
  const info = [];
  try {
    const r = await fetch('data/osm.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    for (const a of j.entries) { const en = unpack(a); entries.set(en.id, en); }
    info.push(`OSM: ${j.entries.length} Kreuze, Stand ${new Date(j.updated).toLocaleDateString('de-AT')}`);
  } catch { info.push('OSM-Vorberechnung nicht gefunden'); }
  try {
    const [g, m] = await Promise.all([fetch('data/bev.geojson'), fetch('data/bev_meta.json')]);
    if (!g.ok) throw new Error(g.status);
    bevFeatures = (await g.json()).features || [];
    const meta = m.ok ? await m.json() : {};
    mergeBev(entries, bevFeatures);
    const st = meta.stichtag && /^\d{8}$/.test(meta.stichtag) ? `${meta.stichtag.slice(6)}.${meta.stichtag.slice(4, 6)}.${meta.stichtag.slice(0, 4)}` : '?';
    info.push(`BEV: ${bevFeatures.length} Kreuze, Stichtag ${st}`);
  } catch { info.push('BEV-Daten nicht gefunden'); }
  for (const [src, file, radius] of EXTRA_FILES) {
    try {
      const r = await fetch(file, { cache: 'no-cache' }); if (!r.ok) continue;   // Quelle (noch) nicht vorhanden
      extra[src] = (await r.json()).features || [];
      mergePoints(entries, extra[src], src, radius);
      info.push(`${SRC_LABEL[src]}: ${extra[src].length}`);
    } catch { /* optional */ }
  }
  try { const r = await fetch('data/steckbrief.json', { cache: 'no-cache' }); if (r.ok) steckbrief = (await r.json()).items || {}; } catch { }
  try {
    const r = await fetch('data/zugang.json', { cache: 'no-cache' });
    if (r.ok) zugang = await r.json();
  } catch { }
  for (const s of zugang.startorte || []) $('zStart').add(new Option(s, s));
  const gr = Object.keys(zugang.gruppen || {});
  $('zugInfo').textContent = gr.length ? `– berechnet für: ${gr.join(', ')}` : '– noch nicht berechnet';
  document.querySelectorAll('.zcol').forEach(x => x.hidden = !gr.length);
  document.head.insertAdjacentHTML('beforeend', gr.length ? '' : '<style>.zcol{display:none}</style>');
  try {
    const r = await fetch('data/kandidaten.json', { cache: 'no-cache' });
    if (r.ok) { kandidaten = (await r.json()).items || [];
      // OSM-neue zählen nicht mit: sie sind schon auf der Karte
      const n = kandidaten.filter(k => k.status === 'neu' && k.quelle !== 'osm').length;
      $('neuCount').textContent = n ? `(${n})` : ''; }
  } catch { }
  $('dataInfo').textContent = info.join(' · ');
  return entries.size > 0;
}

async function liveUpdate() {
  const [s, w, n, e] = box();
  if (!(n > s && e > w)) { $('status').textContent = 'Koordinaten prüfen.'; return; }
  const opt = { radius: parseInt($('rad').value) || 150, minEleFree: parseInt($('minEleFree').value) || 1200 };
  $('live').disabled = true;
  const fresh = new Map(), errors = [];
  const ts = (n - s) * (e - w) > 0.3 ? tiles(s, w, n, e) : [[s, w, n, e]];
  for (let i = 0; i < ts.length; i++) {
    $('status').textContent = `Live-Abfrage OSM … Teil ${i + 1}/${ts.length}`;
    $('bar').firstChild.style.width = (100 * i / ts.length) + '%';
    try { mergeElements(fresh, await overpass(buildQuery(ts[i].join(','), opt)), opt); }
    catch (err) { errors.push(err.message); }
  }
  $('bar').firstChild.style.width = '100%';
  if (fresh.size) {
    // Einträge im Bereich durch die frischen ersetzen, dann BEV neu abgleichen
    for (const [k, en] of entries) if (en.lat >= s && en.lat <= n && en.lon >= w && en.lon <= e) entries.delete(k);
    for (const [k, en] of fresh) entries.set(k, en);
    const inBox = f => { const [lo, la] = f.geometry.coordinates; return la >= s && la <= n && lo >= w && lo <= e; };
    mergeBev(entries, bevFeatures.filter(inBox));
    for (const [src, , radius] of EXTRA_FILES) mergePoints(entries, extra[src].filter(inBox), src, radius);
  }
  render(false);
  if (errors.length) $('status').textContent += ` · ${errors.length} Teil(e) fehlgeschlagen: ${errors[0]}`;
  $('live').disabled = false;
}

// ---------- Import ----------
$('imp').onchange = async ev => {
  const f = ev.target.files[0]; if (!f) return;
  const txt = await f.text(); const feats = [];
  try {
    if (/\.csv$/i.test(f.name)) {
      const lines = txt.split(/\r?\n/).filter(Boolean), sep = lines[0].includes(';') ? ';' : ',';
      const h = lines[0].split(sep).map(x => x.trim().replace(/"/g, '').toLowerCase());
      const ix = ks => h.findIndex(x => ks.includes(x));
      const iLat = ix(['lat', 'latitude', 'breite']), iLon = ix(['lon', 'lng', 'longitude', 'länge', 'laenge']),
            iName = ix(['name', 'bezeichnung', 'gipfel']), iEle = ix(['ele', 'höhe', 'hoehe']);
      for (const l of lines.slice(1)) {
        const c = l.split(sep).map(x => x.trim().replace(/^"|"$/g, ''));
        const lat = num(c[iLat]), lon = num(c[iLon]);
        if (lat != null && lon != null) feats.push({ geometry: { coordinates: [lon, lat] }, properties: { name: c[iName], ele: num(c[iEle]) } });
      }
    } else {
      for (const ft of JSON.parse(txt).features || []) if (ft.geometry?.type === 'Point') feats.push(ft);
    }
    // Punkte, die schon bekannt sind (< 150 m), überspringen; neue als „ohne Gipfel“ hinzufügen
    let matched = 0, added = 0;
    const all = [...entries.values()];
    feats.forEach((ft, i) => {
      const [lon, lat] = ft.geometry.coordinates, p = ft.properties || {};
      if (all.some(en => Math.abs(en.lat - lat) < 0.01 && dist(en, { lat, lon }) < 150)) { matched++; return; }
      const en = { id: `imp/${f.name}/${i}`, lat, lon, name: p.name || p.NAME || 'Import', ele: num(p.ele ?? p.HOEHE),
                   src: [SRC.FREE], crossId: null, wikipedia: null };
      entries.set(en.id, en); all.push(en); added++;
    });
    render(false);
    $('status').textContent = `Import: ${matched} bekannte, ${added} neue Punkte.`;
  } catch (e) { $('status').textContent = 'Import fehlgeschlagen: ' + e.message; }
};

// ---------- Bedienung ----------
$('csv').onclick = () => {
  const rows = [['Name', 'Name BEV', 'Höhe', 'Gruppe (ca.)', 'Quelle', 'Lat', 'Lon', 'OSM']].concat(
    filtered().map(en => [en.name, en.bevName || '', en.ele ? Math.round(en.ele) : '', en.group || groupOf(en.lat, en.lon),
      en.src.map(k => SRC_LABEL[k]).join(', '), en.lat, en.lon, osmUrl(en)]));
  const csv = rows.map(r => r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = 'gipfelkreuze_' + slug($('regionTitle').textContent) + '.csv';
  a.click();
};
$('fromMap').onclick = () => {
  const b = map.getBounds();
  setBox(b.getSouth().toFixed(3), b.getWest().toFixed(3), b.getNorth().toFixed(3), b.getEast().toFixed(3));
  $('regionTitle').textContent = '(Kartenausschnitt)'; groupSel = null; render(false);
};
$('live').onclick = liveUpdate;
['filter', 'minEle', 'onlyBev'].forEach(id => $(id).addEventListener('input', () => { shown = 300; render(false); }));
document.querySelectorAll('.q').forEach(x => x.addEventListener('change', () => { shown = 300; render(false); }));
['s', 'w', 'n', 'e'].forEach(id => $(id).addEventListener('change', () => { groupSel = null; render(true); }));
$('moreBtn').onclick = () => { shown += 300; render(false); };
document.querySelectorAll('th[data-k]').forEach(th => th.onclick = () => {
  const k = th.dataset.k; sortDir = sortKey === k ? -sortDir : (k === 'ele' ? -1 : 1); sortKey = k; render(false);
});
$('rows').onclick = ev => {
  const wb = ev.target.closest('a.wegBtn');
  if (wb) { ev.preventDefault(); showRoute(entries.get(wb.dataset.id)); return; }
  const s = ev.target.closest('a.sbBtn');
  if (s) { ev.preventDefault(); openSb = openSb === s.dataset.id ? null : s.dataset.id; render(false); return; }
  const a = ev.target.closest('a[data-ll]'); if (!a) return;
  ev.preventDefault(); const [la, lo] = a.dataset.ll.split(',').map(Number);
  map.setView([la, lo], 15); window.scrollTo({ top: $('map').offsetTop - 10, behavior: 'smooth' });
};

initMap();
if (await loadPrecomputed()) render(true);
else { $('status').textContent = 'Keine vorberechneten Daten – lade live aus OSM …'; await liveUpdate(); }
