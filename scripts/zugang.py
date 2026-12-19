#!/usr/bin/env python3
"""Zugang zu den Gipfelkreuzen einer Gebirgsgruppe: beste Parkplätze, Fußweg, Gehzeit, Schwierigkeit,
Die Fahrzeit zum Parkplatz rechnet die Seite bei Bedarf ab einem eingegebenen Ort (keine festen Startorte).

Ergebnis: site/data/zugang.json (bestehende Einträge anderer Gruppen bleiben erhalten).

Aufruf:
  python -I -X utf8 scripts/zugang.py --pbf alps-latest.osm.pbf --gruppe "Chiemgauer Alpen" --dem D:/data/dem
         [--max-h 10]

Verfahren (Testfassung, zuerst für eine Gruppe von Hand prüfen):
- Wegenetz und Straßen aus dem Geofabrik-Auszug (pyosmium, Knotenkoordinaten über einen Index auf der Festplatte).
- Höhen aus dem Copernicus DEM GLO-30 (frei, 1°-Kacheln, werden bei Bedarf geladen).
- Gehzeit je Wegstück nach der Alpenvereinsformel (4 km/h, 300 Hm/h bergauf, 500 Hm/h bergab;
  größerer Wert + halber kleinerer); Suche rückwärts vom Gipfel (Dijkstra, scipy).
- Parkplätze: amenity=parking ohne access=private/customers/no, höchstens 80 m von einer Autostraße.
- Für die gewählte Route werden Länge, Auf-/Abstieg und Gehzeit mit derselben Formel über die ganze Strecke gerechnet.
- Fahrzeit: Dijkstra auf dem Straßennetz mit Richtgeschwindigkeit je Straßenart, ohne Verkehr.
Daten: © OpenStreetMap-Mitwirkende (ODbL); Copernicus DEM © DLR/Airbus, bereitgestellt unter COPERNICUS (EU, ESA).
"""
import argparse, json, math, os, re, sys, time, urllib.request
from pathlib import Path

import numpy as np
import osmium
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "site" / "data"
UA = {"User-Agent": "gipfelkreuze-uebersicht (GitHub Action)"}
T0 = time.time()


def log(*a):
    print(f"[{time.time() - T0:6.0f} s]", *a, flush=True)


# ---------- Gruppen und Bestand (wie site/core.js) ----------
def load_groups():
    src = (ROOT / "site" / "core.js").read_text(encoding="utf-8")
    block = src[src.index("export const GROUPS"):src.index("];", src.index("export const GROUPS"))]
    return [(m[0], *map(float, m[1:])) for m in
            re.findall(r"\['([^']+)',\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)\]", block)]


def hav(la1, lo1, la2, lo2):
    r = math.pi / 180
    x = math.sin((la2 - la1) * r / 2) ** 2 + math.cos(la1 * r) * math.cos(la2 * r) * math.sin((lo2 - lo1) * r / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(x))


def group_of(groups, lat, lon, max_km=30):
    best, area, near, near_km = "", 1e9, "", max_km
    for g in groups[1:]:
        name, s, w, n, e = g
        dla = s - lat if lat < s else lat - n if lat > n else 0
        dlo = w - lon if lon < w else lon - e if lon > e else 0
        d = math.hypot(dla * 111.2, dlo * 111.2 * math.cos(lat * math.pi / 180))
        if d == 0:
            a = (n - s) * (e - w)
            if a < area:
                area, best = a, name
        elif d < near_km:
            near_km, near = d, name
    return best or near


def load_crosses(groups, gruppe):
    """Alle Einträge (OSM + Zusatzquellen), doppelte (< 150 m) zusammengefasst – wie auf der Seite."""
    out = []
    osm = json.loads((DATA / "osm.json").read_text(encoding="utf-8"))
    for a in osm["entries"]:
        out.append({"id": a[0], "lat": a[1], "lon": a[2], "name": a[3], "ele": a[4]})
    for f in ["bev.geojson", "wikidata.geojson", "by.geojson", "commons.geojson", "bestaetigt.geojson"]:
        p = DATA / f
        if not p.exists():
            continue
        pre = {"bev.geojson": "bev/", "wikidata.geojson": "wd/", "by.geojson": "by/", "commons.geojson": "cm/", "bestaetigt.geojson": "own/"}[f]
        for ft in json.loads(p.read_text(encoding="utf-8")).get("features", []):
            lon, lat = ft["geometry"]["coordinates"]
            pr = ft.get("properties") or {}
            if any(abs(c["lat"] - lat) < 0.003 and hav(c["lat"], c["lon"], lat, lon) < 150 for c in out):
                continue
            out.append({"id": pre + str(pr.get("id") or f"{lat},{lon}"), "lat": lat, "lon": lon,
                        "name": pr.get("name") or "Gipfelkreuz", "ele": pr.get("ele")})
    sel = [c for c in out if group_of(groups, c["lat"], c["lon"]) == gruppe]
    return sel


# ---------- Höhenmodell ----------
class DEM:
    def __init__(self, folder):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.tiles = {}

    def _tile(self, la, lo):
        k = (la, lo)
        if k not in self.tiles:
            name = f"Copernicus_DSM_COG_10_N{la:02d}_00_E{lo:03d}_00_DEM"
            f = self.folder / (name + ".tif")
            if not f.exists():
                url = f"https://copernicus-dem-30m.s3.amazonaws.com/{name}/{name}.tif"
                log(f"lade Höhenkachel {name} …")
                req = urllib.request.Request(url, headers=UA)
                with urllib.request.urlopen(req, timeout=300) as r, open(f.with_suffix(".part"), "wb") as o:
                    while True:
                        b = r.read(1 << 20)
                        if not b:
                            break
                        o.write(b)
                f.with_suffix(".part").rename(f)
            import tifffile
            self.tiles[k] = tifffile.imread(f).astype(np.float32)
        return self.tiles[k]

    def heights(self, lat, lon):
        """Höhen für Arrays lat/lon (bilinear)."""
        out = np.zeros(len(lat), np.float32)
        tla, tlo = np.floor(lat).astype(int), np.floor(lon).astype(int)
        for la, lo in set(zip(tla.tolist(), tlo.tolist())):
            m = (tla == la) & (tlo == lo)
            a = self._tile(la, lo)
            h, w = a.shape
            y = (la + 1 - lat[m]) * (h - 1)
            x = (lon[m] - lo) * (w - 1)
            y0, x0 = np.clip(np.floor(y).astype(int), 0, h - 2), np.clip(np.floor(x).astype(int), 0, w - 2)
            fy, fx = y - y0, x - x0
            out[m] = (a[y0, x0] * (1 - fy) * (1 - fx) + a[y0 + 1, x0] * fy * (1 - fx)
                      + a[y0, x0 + 1] * (1 - fy) * fx + a[y0 + 1, x0 + 1] * fy * fx)
        return out


# ---------- OSM lesen ----------
FOOT_HW = {"path", "footway", "track", "steps", "bridleway", "pedestrian", "living_street", "residential",
           "unclassified", "service", "tertiary", "tertiary_link", "secondary", "secondary_link", "road", "via_ferrata",
           "cycleway"}
CAR_SPEED = {"motorway": 110, "motorway_link": 60, "trunk": 90, "trunk_link": 50, "primary": 75, "primary_link": 45,
             "secondary": 65, "secondary_link": 40, "tertiary": 55, "tertiary_link": 35, "unclassified": 40,
             "residential": 30, "living_street": 10, "service": 15, "road": 30, "track": 12}
NO = {"no", "private"}
SAC = {"hiking": 1, "mountain_hiking": 2, "demanding_mountain_hiking": 3, "alpine_hiking": 4,
       "demanding_alpine_hiking": 5, "difficult_alpine_hiking": 6}


def foot_ok(t):
    hw = t.get("highway")
    if hw not in FOOT_HW and t.get("aerialway") is None:
        return False
    if t.get("foot") in NO:
        return False
    if t.get("access") in NO and t.get("foot") not in ("yes", "designated", "permissive"):
        return False
    return hw is not None


def car_speed(t):
    hw = t.get("highway")
    if hw not in CAR_SPEED:
        return None
    if hw == "track" and t.get("motor_vehicle") not in ("yes", "destination") and t.get("access") not in ("yes",):
        return None
    if t.get("access") in NO | {"agricultural", "forestry", "delivery"} and t.get("motor_vehicle") not in ("yes", "destination"):
        return None
    if t.get("motor_vehicle") in NO | {"agricultural", "forestry"} or t.get("motorcar") in NO:
        return None
    try:
        ms = float(str(t.get("maxspeed", "")).split()[0])
        return min(CAR_SPEED[hw], ms * 0.9)
    except (ValueError, IndexError):          # fehlt, „none“, „AT:rural“ …
        return CAR_SPEED[hw]


def read_osm(pbf, bbox_foot, bbox_car, idx_file):
    """Wege im Fußbereich, Straßen im Autobereich, Parkplätze. Gibt Knotenlisten zurück."""
    s1, w1, n1, e1 = bbox_foot
    s2, w2, n2, e2 = bbox_car
    foot, car, parking = [], [], []
    # Eigene Indexdatei je Auszug: unter Windows lässt sich die alte erst nach Prozessende löschen,
    # und ein wiederverwendeter Index lieferte falsche Koordinaten (Test 19.12.2026).
    # Ohne --idx: Index im Arbeitsspeicher (sparse_mem_array, 16 Byte je Knoten). Für einen kleinen Gruppen-Auszug reicht das;
    # dense_file_array füllte am 19.12.2026 die Platte des GitHub-Rechners (14 GB) komplett.
    if idx_file is None:
        loc_index = osmium.index.create_map("sparse_mem_array")
    else:
        idx_file = Path(str(idx_file) + "." + Path(pbf).stem.split(".")[0])
        if idx_file.exists():
            idx_file.unlink()
        loc_index = osmium.index.create_map(("sparse_file_array," if os.name == "nt" else "dense_file_array,") + str(idx_file))
    fp = (osmium.FileProcessor(pbf, osmium.osm.NODE | osmium.osm.WAY)
          # Linux: dichtes Feld als Sparse-Datei; Windows kennt das nicht → sortierte Paare (bis ~11 GB für die Alpen)
          .with_locations(loc_index)
          .with_filter(osmium.filter.KeyFilter("highway", "amenity")))
    n = 0
    for o in fp:
        t = o.tags
        if o.is_node():
            if t.get("amenity") == "parking":
                la, lo = o.location.lat, o.location.lon
                if s1 <= la <= n1 and w1 <= lo <= e1:
                    parking.append((la, lo, dict(t), "node/%d" % o.id))
            continue
        n += 1
        if n % 2_000_000 == 0:
            log(f"  {n:,} Wege gelesen")
        try:
            nodes = o.nodes
            la0, lo0 = nodes[0].location.lat, nodes[0].location.lon
        except Exception:
            continue
        in_foot = s1 <= la0 <= n1 and w1 <= lo0 <= e1
        in_car = s2 <= la0 <= n2 and w2 <= lo0 <= e2
        if not (in_foot or in_car):
            continue
        tt = dict(t)
        pts = []
        for nd in nodes:
            if nd.location.valid():
                pts.append((nd.ref, nd.location.lat, nd.location.lon))
        if len(pts) < 2:
            continue
        if tt.get("amenity") == "parking":
            if in_foot:
                parking.append((sum(p[1] for p in pts) / len(pts), sum(p[2] for p in pts) / len(pts), tt, "way/%d" % o.id))
            continue
        if in_foot and foot_ok(tt):
            foot.append((pts, tt))
        if in_car:
            sp = car_speed(tt)
            if sp:
                car.append((pts, sp, tt.get("oneway") == "yes" or tt.get("junction") == "roundabout" or tt.get("highway") == "motorway"))
    log(f"OSM: {len(foot):,} Fußwege, {len(car):,} Straßen, {len(parking):,} Parkplätze")
    del fp, loc_index
    import gc
    gc.collect()
    if idx_file is not None:
        try:
            idx_file.unlink()
        except OSError:
            log(f"Hinweis: Indexdatei {idx_file} bitte von Hand löschen")
    return foot, car, parking


# ---------- Graphen ----------
def build_foot_graph(foot, dem):
    ids, lat, lon = {}, [], []
    for pts, _ in foot:
        for ref, la, lo in pts:
            if ref not in ids:
                ids[ref] = len(lat)
                lat.append(la)
                lon.append(lo)
    lat, lon = np.array(lat), np.array(lon)
    log(f"Fußgraph: {len(lat):,} Knoten, Höhen …")
    z = dem.heights(lat, lon)
    a, b, cost, info = [], [], [], []      # info: (Länge m, sac, Klettersteig)
    for pts, t in foot:
        sac = SAC.get(t.get("sac_scale"), 0)
        vf = t.get("highway") == "via_ferrata" or "via_ferrata_scale" in t
        if vf:
            sac = max(sac, 4)
        for (r1, la1, lo1), (r2, la2, lo2) in zip(pts, pts[1:]):
            i, j = ids[r1], ids[r2]
            d = hav(la1, lo1, la2, lo2)
            dz = float(z[j] - z[i])
            for u, v, up in ((i, j, dz), (j, i, -dz)):
                h = d / 4000
                vt = max(up, 0) / 300 + max(-up, 0) / 500
                a.append(u); b.append(v)
                cost.append(max(h, vt) + min(h, vt) / 2 + 1e-6)
                info.append((d, sac, vf))
    n = len(lat)
    g = sparse_min(a, b, cost, n)
    # Kanteninfo über (u,v) nachschlagen
    einfo = {}
    for u, v, inf in zip(a, b, info):
        einfo[(u, v)] = inf
    log(f"Fußgraph: {g.nnz:,} Kanten")
    return g, lat, lon, z, einfo


def build_car_graph(car):
    ids, lat, lon = {}, [], []
    a, b, cost = [], [], []
    for pts, sp, oneway in car:
        for ref, la, lo in pts:
            if ref not in ids:
                ids[ref] = len(lat); lat.append(la); lon.append(lo)
        for (r1, la1, lo1), (r2, la2, lo2) in zip(pts, pts[1:]):
            i, j = ids[r1], ids[r2]
            t = hav(la1, lo1, la2, lo2) / 1000 / sp + 1e-7
            a.append(i); b.append(j); cost.append(t)
            if not oneway:
                a.append(j); b.append(i); cost.append(t)
    n = len(lat)
    g = sparse_min(a, b, cost, n)
    log(f"Straßengraph: {n:,} Knoten, {g.nnz:,} Kanten")
    return g, np.array(lat), np.array(lon)


def sparse_min(a, b, cost, n):
    """Graph aus Kantenlisten; doppelte Kanten (gleiche Straße aus mehreren Auszügen) NICHT addieren,
    sondern die kürzere behalten – csr_matrix würde sie aufsummieren (Fehler im Test 19.12.2026)."""
    a, b, cost = np.asarray(a), np.asarray(b), np.asarray(cost)
    o = np.lexsort((cost, b, a))
    a, b, cost = a[o], b[o], cost[o]
    first = np.ones(len(a), bool)
    first[1:] = (a[1:] != a[:-1]) | (b[1:] != b[:-1])
    return csr_matrix((cost[first], (a[first], b[first])), shape=(n, n))


class Grid:
    """Nächster Knoten zu einem Punkt (Gitter 0,005°)."""
    def __init__(self, lat, lon, c=0.005):
        self.c, self.lat, self.lon, self.g = c, lat, lon, {}
        for i, (la, lo) in enumerate(zip((lat / c).astype(int).tolist(), (lon / c).astype(int).tolist())):
            self.g.setdefault((la, lo), []).append(i)

    def nearest(self, la, lo, maxd):
        a, b, best, bd = int(la / self.c), int(lo / self.c), None, maxd
        r = max(1, int(maxd / 400) + 1)
        for i in range(a - r, a + r + 1):
            for j in range(b - r, b + r + 1):
                for k in self.g.get((i, j), ()):
                    d = hav(la, lo, self.lat[k], self.lon[k])
                    if d < bd:
                        bd, best = d, k
        return best, bd


def dav(km, up, down):
    h = km / 4
    v = up / 300 + down / 500
    return max(h, v) + min(h, v) / 2


def simplify(coords, tol=25):
    """Douglas-Peucker in Metern (grob), damit die Wege klein bleiben."""
    if len(coords) < 3:
        return coords
    def perp(p, a, b):
        ky = 111200; kx = 111200 * math.cos(math.radians(a[0]))
        ax, ay, bx, by, px, py = a[1] * kx, a[0] * ky, b[1] * kx, b[0] * ky, p[1] * kx, p[0] * ky
        dx, dy = bx - ax, by - ay
        if dx == dy == 0:
            return math.hypot(px - ax, py - ay)
        t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
        return math.hypot(px - ax - t * dx, py - ay - t * dy)
    keep = [False] * len(coords); keep[0] = keep[-1] = True
    stack = [(0, len(coords) - 1)]
    while stack:
        i, j = stack.pop()
        dm, k = 0, None
        for m in range(i + 1, j):
            d = perp(coords[m], coords[i], coords[j])
            if d > dm:
                dm, k = d, m
        if k is not None and dm > tol:
            keep[k] = True
            stack += [(i, k), (k, j)]
    return [c for c, f in zip(coords, keep) if f]


# ---------- Hauptteil ----------
def main():
    if "--list-groups" in sys.argv:          # alle Gruppennamen (ohne „Ostalpen gesamt“), je Zeile einer
        for gr in load_groups()[1:]:
            print(gr[0])
        return
    ap = argparse.ArgumentParser()
    ap.add_argument("--pbf", required=True)
    ap.add_argument("--gruppe", required=True)
    ap.add_argument("--dem", default="dem")
    ap.add_argument("--max-h", type=float, default=10.0, help="längste Gehzeit, die noch gesucht wird (10 h, damit lange Touren wie der Watzmann dabei sind)")
    ap.add_argument("--idx", default=None, help="Datei für den Knotenindex (mehrere GB) – nur für große Auszüge; ohne Angabe im Arbeitsspeicher")
    ap.add_argument("--out", default=str(DATA / "zugang.json"))
    ap.add_argument("--cache", default=None, help="eingelesene OSM-Daten hier zwischenspeichern (Tests)")
    ap.add_argument("--auto-pbf", nargs="*", help="weitere OSM-Auszüge nur für das Straßennetz (Fahrzeit)")
    ap.add_argument("--print-bbox", action="store_true", help="nur den nötigen Ausschnitt ausgeben (W,S,O,N) und beenden")
    args = ap.parse_args()

    groups = load_groups()
    g = next((x for x in groups if x[0] == args.gruppe), None)
    if not g:
        sys.exit("Gruppe nicht gefunden: " + args.gruppe)
    crosses = load_crosses(groups, args.gruppe)
    if not args.print_bbox:
        log(f"{args.gruppe}: {len(crosses)} Gipfelkreuze")
    s = min([g[1]] + [c["lat"] for c in crosses]) - 0.08
    n = max([g[3]] + [c["lat"] for c in crosses]) + 0.08
    w = min([g[2]] + [c["lon"] for c in crosses]) - 0.11
    e = max([g[4]] + [c["lon"] for c in crosses]) + 0.11
    starts = []          # keine festen Startorte (Datenschutz): Fahrzeit rechnet die Seite ab einem eingegebenen Ort
    cs = min([s] + [p["lat"] - 0.1 for p in starts]); cn = max([n] + [p["lat"] + 0.1 for p in starts])
    cw = min([w] + [p["lon"] - 0.15 for p in starts]); ce = max([e] + [p["lon"] + 0.15 for p in starts])

    if args.print_bbox:          # für „osmium extract -b W,S,O,N“ in der Action
        print(f"{cw:.3f},{cs:.3f},{ce:.3f},{cn:.3f}")
        return

    idx = Path(args.idx) if args.idx else None   # ohne --idx: Index im Arbeitsspeicher (kleine Auszüge)
    cache = Path(args.cache) if args.cache else None
    if cache and cache.exists():
        import pickle
        foot, car, parking = pickle.loads(cache.read_bytes())
        log(f"aus Zwischenspeicher: {len(foot):,} Fußwege, {len(car):,} Straßen, {len(parking):,} Parkplätze")
    else:
        foot, car, parking = read_osm(args.pbf, (s, w, n, e), (cs, cw, cn, ce), idx)
        # Weitere Auszüge nur für Straßen (optional)
        for extra in args.auto_pbf or []:
            _, car2, _ = read_osm(extra, (0, 0, 0, 0), (cs, cw, cn, ce), idx)
            car += car2
        if cache:
            import pickle
            cache.write_bytes(pickle.dumps((foot, car, parking)))

    dem = DEM(args.dem)
    G, lat, lon, z, einfo = build_foot_graph(foot, dem)
    grid = Grid(lat, lon)
    CG, clat, clon = build_car_graph(car)
    # Nur das größte zusammenhängende Straßennetz: Start und Parkplätze nicht an abgeschnittene Stücke hängen
    from scipy.sparse.csgraph import connected_components
    ncomp, lab = connected_components(CG, directed=True, connection="strong")
    main_c = np.bincount(lab).argmax()
    keep = lab == main_c
    log(f"Straßennetz: {ncomp:,} Teile, größtes {keep.sum():,} von {len(keep):,} Knoten")
    cgrid = Grid(np.where(keep, clat, 0.0), np.where(keep, clon, 0.0))

    # Parkplätze: öffentlich und an einer Autostraße
    pk = []
    for la, lo, t, oid in parking:
        if t.get("access") in ("private", "customers", "no", "permit", "delivery") or t.get("parking") in ("garage_boxes",):
            continue
        ci, cd = cgrid.nearest(la, lo, 80)
        fi, fd = grid.nearest(la, lo, 150)
        if ci is None or fi is None:
            continue
        pk.append({"osm": oid, "lat": round(la, 6), "lon": round(lo, 6), "name": t.get("name"), "fee": t.get("fee"),
                   "foot": fi, "car": ci})
    log(f"Parkplätze nutzbar: {len(pk)}")
    pk_foot = np.array([p["foot"] for p in pk])

    # Fahrzeiten von den Startorten zu allen Parkplätzen
    drive = {}
    for st in starts:
        si, sd = cgrid.nearest(st["lat"], st["lon"], 3000)
        if si is None:
            log(f"Startort {st['name']}: keine Straße in der Nähe (liegt er im OSM-Auszug?)"); continue
        dist_h = dijkstra(CG, indices=si)
        drive[st["name"]] = [None if not np.isfinite(dist_h[p["car"]]) else round(float(dist_h[p["car"]]) * 60) for p in pk]
        ok = sum(1 for x in drive[st["name"]] if x is not None)
        log(f"Fahrzeiten ab {st['name']} (Straße {sd:.0f} m entfernt): {ok}/{len(pk)} Parkplätze erreichbar")

    GT = G.T.tocsr()          # rückwärts: Kosten Parkplatz → Gipfel
    res = {}
    for k, c in enumerate(crosses):
        pi, pd = grid.nearest(c["lat"], c["lon"], 250)
        if pi is None:
            res[c["id"]] = {"weglos": True}
            continue
        dist_h, pred = dijkstra(GT, indices=pi, limit=args.max_h, return_predecessors=True)
        tt = dist_h[pk_foot]
        order = [i for i in np.argsort(tt) if np.isfinite(tt[i])]
        chosen = []
        for i in order:
            if all(hav(pk[i]["lat"], pk[i]["lon"], pk[j]["lat"], pk[j]["lon"]) > 700 for j in chosen):
                chosen.append(i)
            if len(chosen) == 3:
                break
        routes = []
        for i in chosen:
            # Weg vom Parkplatz zum Gipfel: Vorgänger im Rückwärtsgraphen zeigen Richtung Gipfel
            path, v = [], pk[i]["foot"]
            while v != pi and v >= 0:
                path.append(v); v = pred[v]
            path.append(pi)
            km = up = down = 0.0; sac = 0; vf = False
            for u, v in zip(path, path[1:]):
                d, sc, f = einfo.get((u, v), einfo.get((v, u), (0, 0, False)))
                km += d / 1000; sac = max(sac, sc); vf = vf or f
                dz = float(z[v] - z[u]); up += max(dz, 0); down += max(-dz, 0)
            coords = simplify([[round(float(lat[x]), 5), round(float(lon[x]), 5)] for x in path])
            r = {"parkplatz": {k2: pk[i][k2] for k2 in ("osm", "lat", "lon", "name", "fee")},
                 "km": round(km, 1), "hm_auf": int(round(up)), "hm_ab": int(round(down)),
                 "gehzeit_min": int(round(dav(km, up, down) * 60)), "sac": sac or None, "klettersteig": vf}
            if drive:
                r["fahrzeit_min"] = {nm: v[i] for nm, v in drive.items()}
            if not routes:
                r["weg"] = coords
            routes.append(r)
        res[c["id"]] = {"name": c["name"], "routen": routes} if routes else {"name": c["name"], "kein_parkplatz": True}
        if (k + 1) % 25 == 0:
            log(f"  {k + 1}/{len(crosses)} Kreuze")

    out = Path(args.out)
    old = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {"items": {}, "gruppen": {}}
    old["items"].update(res)
    old.setdefault("gruppen", {})[args.gruppe] = time.strftime("%Y-%m-%d")
    old["updated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    old.pop("startorte", None)
    old["hinweis"] = "Gehzeit nach Alpenvereinsformel, Fahrzeit ohne Verkehr – Richtwerte, vor Ort prüfen."
    out.write_text(json.dumps(old, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    nr = sum(1 for v in res.values() if v.get("routen"))
    log(f"Fertig: {nr}/{len(res)} Kreuze mit Route → {out}")


if __name__ == "__main__":
    main()
