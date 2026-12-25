#!/usr/bin/env python3
"""Build ground-surface polygons, representative parking stall lines and Pillow textures.

Inputs (offline, no network):
  - pipeline/source/osm_lugares.json: Overpass 'out tags geom' (ODbL, OpenStreetMap contributors)
  - public/data/city.pmtiles: z16 'buildings' footprints used to keep stall lines off buildings

Outputs:
  - pipeline/data/suelos.geojson: Polygon features (kind = parking, square, playground, water, pool, track)
    plus representative LineStrings (kind = stall) and track lane dividers (kind = track_lane).
  - pipeline/textures/ground_asphalt.png, ground_paving.png, ground_rubber.png (original 256 px seamless)
"""
from __future__ import annotations

import gzip
import json
import math
import mmap
import random
from collections import Counter, defaultdict
from pathlib import Path

import mapbox_vector_tile
import numpy as np
from PIL import Image, ImageDraw
from pmtiles.reader import all_tiles
from shapely.geometry import LineString, Polygon, shape
from shapely.strtree import STRtree
from shapely.validation import make_valid

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_lugares.json"
PMTILES_PATH = ROOT / "public" / "data" / "city.pmtiles"
OUT_GEOJSON = ROOT / "pipeline" / "data" / "suelos.geojson"
TEX_DIR = ROOT / "pipeline" / "textures"

LON0 = -98.7525
LAT0 = 20.1175
KX = 111320.0 * math.cos(math.radians(LAT0))
KY = 110540.0
BASE_TIMESTAMP = "2026-12-25T02:54:49Z"
ATTRIBUTION = "© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API"
SEED = 20261225

SIMPLIFY_M = 0.4
PRECISION = 6
MIN_POLY_AREA_M2 = 2.0
PARKING_STALL_MIN_AREA_M2 = 300.0
STALL_LENGTH_M = 5.0
STALL_WIDTH_M = 2.5
STALL_ROW_PITCH_M = 11.0  # 5 m stall depth + 6 m representative driving aisle (documented, not measured)
STALL_BOUNDARY_CLEARANCE_M = 0.25
BUILDING_CLEARANCE_M = 0.35
MAX_STALLS = 12000
MAX_GZIP_BYTES = 150_000
GZIP_SAFETY_BYTES = 145_000

# Representative dimensions for athletics tracks whose OSM way is a closed centerline loop (no area=yes).
TRACK_HALF_WIDTH_M = 4.2
TRACK_LANE_OFFSETS_M = (-2.8, -1.4, 0.0, 1.4, 2.8)

POLY_KIND_ORDER = ("water", "pool", "track", "playground", "square", "parking")


def to_local(lon: float, lat: float) -> tuple[float, float]:
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    return (LON0 + x / KX, LAT0 + y / KY)


def classify(tags: dict[str, str]) -> str | None:
    if tags.get("parking") == "underground":
        return None
    if tags.get("leisure") == "swimming_pool" or tags.get("amenity") == "swimming_pool":
        return "pool"
    if tags.get("natural") == "water":
        return "water"
    if tags.get("amenity") == "parking":
        return "parking"
    if tags.get("place") == "square":
        return "square"
    if tags.get("leisure") == "playground":
        return "playground"
    if tags.get("leisure") == "track":
        sport = str(tags.get("sport", ""))
        parts = [s.strip() for s in sport.split(";") if s.strip()]
        if not parts or "running" in parts or "athletics" in parts:
            return "track"
    return None


def largest_polygon(geom) -> Polygon | None:
    if geom is None or geom.is_empty:
        return None
    if geom.geom_type == "Polygon":
        return geom if geom.area > 0 else None
    if geom.geom_type == "MultiPolygon":
        polys = [g for g in geom.geoms if g.geom_type == "Polygon" and not g.is_empty and g.area > 0]
        return max(polys, key=lambda g: g.area) if polys else None
    return None


def round_ring_local(ring) -> list[list[float]]:
    out: list[list[float]] = []
    for x, y in ring:
        lon, lat = to_lonlat(x, y)
        pt = [round(lon, PRECISION), round(lat, PRECISION)]
        if not out or pt != out[-1]:
            out.append(pt)
    if len(out) >= 3 and out[0] != out[-1]:
        out.append(out[0])
    return out


def round_polygon(poly_local: Polygon) -> tuple[list[list[list[float]]] | None, Polygon | None]:
    """Round local metric polygon to 6-decimal lon/lat rings and rebuild metric polygon from those rings.

    Returns (rings_lonlat, polygon_from_those_rings_in_local_m) or (None, None). Both are valid.
    """
    coords = [round_ring_local(poly_local.exterior.coords)] + [round_ring_local(r.coords) for r in poly_local.interiors]
    coords = [r for r in coords if len(r) >= 4]
    if not coords or len(coords[0]) < 4:
        return None, None

    def as_valid(coords_ll):
        g_ll = shape({"type": "Polygon", "coordinates": coords_ll})
        if not g_ll.is_valid:
            g_ll = make_valid(g_ll)
        g_ll = largest_polygon(g_ll)
        if g_ll is None or not g_ll.is_valid:
            return None, None
        ext = [[round(x, PRECISION), round(y, PRECISION)] for x, y in g_ll.exterior.coords]
        ints = [[[round(x, PRECISION), round(y, PRECISION)] for x, y in r.coords] for r in g_ll.interiors]
        rings = [ext] + ints
        # Ensure closure after rounding.
        for r in rings:
            if r and r[0] != r[-1]:
                r.append(list(r[0]))
        rings = [r for r in rings if len(r) >= 4]
        if not rings or len(rings[0]) < 4:
            return None, None
        g_ll2 = shape({"type": "Polygon", "coordinates": rings})
        if not g_ll2.is_valid or g_ll2.is_empty:
            return None, None
        loc_rings = [[to_local(x, y) for x, y in r] for r in rings]
        ploc = Polygon(loc_rings[0], loc_rings[1:])
        if not ploc.is_valid or ploc.is_empty or ploc.area <= 0:
            return None, None
        return rings, ploc

    return as_valid(coords)


def decode_buildings_z16() -> list[Polygon]:
    f = open(PMTILES_PATH, "rb")
    mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)

    def get_bytes(off: int, length: int) -> bytes:
        return mm[off:off + length]

    buildings: list[Polygon] = []

    def conv_point(px, py, z, x, y, ext):
        n = 2 ** z
        lon = (x + px / ext) / n * 360.0 - 180.0
        lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + py / ext) / n))))
        return to_local(lon, lat)

    for (z, x, y), raw in all_tiles(get_bytes):
        if z != 16:
            continue
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        d = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
        if "buildings" not in d:
            continue
        ext = d["buildings"]["extent"]
        for ft in d["buildings"]["features"]:
            g = ft["geometry"]
            if g["type"] == "Polygon":
                polys = [g["coordinates"]]
            elif g["type"] == "MultiPolygon":
                polys = g["coordinates"]
            else:
                polys = []
            for rings_mvt in polys:
                loc_rings = [[conv_point(pt[0], pt[1], z, x, y, ext) for pt in ring] for ring in rings_mvt]
                try:
                    p = Polygon(loc_rings[0], loc_rings[1:]).buffer(0)
                    p = largest_polygon(p)
                    if p is not None and p.is_valid and 0.1 < p.area < 5_000_000:
                        buildings.append(p)
                except Exception:
                    continue
    mm.close()
    f.close()
    return buildings


def longest_edge_unit_vector(poly: Polygon) -> tuple[float, float]:
    """Longest side of the minimum-area oriented bounding box computed over convex hull edges."""
    hull = list(poly.convex_hull.exterior.coords)[:-1]
    best_area = math.inf
    best_vec = (1.0, 0.0)
    n = len(hull)
    for i in range(n):
        ax, ay = hull[i]
        bx, by = hull[(i + 1) % n]
        ex, ey = bx - ax, by - ay
        elen = math.hypot(ex, ey)
        if elen < 1e-6:
            continue
        ux, uy = ex / elen, ey / elen
        vx, vy = -uy, ux
        us = [x * ux + y * uy for x, y in hull]
        vs = [x * vx + y * vy for x, y in hull]
        su = max(us) - min(us)
        sv = max(vs) - min(vs)
        area = su * sv
        if area < best_area - 1e-6:
            best_area = area
            best_vec = (ux, uy) if su >= sv else (vx, vy)
    return best_vec


def candidate_stalls(ploc: Polygon) -> list[LineString]:
    """5 m stall divider lines parallel to the lot's longest edge, spaced 2.5 m apart along perpendicular v."""
    ux, uy = longest_edge_unit_vector(ploc)
    vx, vy = -uy, ux
    cx, cy = ploc.centroid.coords[0]
    us, vs = [], []
    for ring in [ploc.exterior, *ploc.interiors]:
        for x, y in ring.coords:
            dx, dy = x - cx, y - cy
            us.append(dx * ux + dy * uy)
            vs.append(dx * vx + dy * vy)
    umin, umax = min(us), max(us)
    vmin, vmax = min(vs), max(vs)
    safe = ploc.buffer(-(STALL_BOUNDARY_CLEARANCE_M + 0.25))
    if safe.is_empty:
        return []
    out: list[LineString] = []
    u = umin + 0.75
    while u + STALL_LENGTH_M <= umax - 0.75:
        v = vmin + 0.75
        while v <= vmax - 0.75:
            ax, ay = cx + u * ux + v * vx, cy + u * uy + v * vy
            bx, by = cx + (u + STALL_LENGTH_M) * ux + v * vx, cy + (u + STALL_LENGTH_M) * uy + v * vy
            ln = LineString([(ax, ay), (bx, by)])
            if safe.covers(ln):
                out.append(ln)
            v += STALL_WIDTH_M
        u += STALL_ROW_PITCH_M
    return out


def rounded_line_coords(ln: LineString) -> tuple[list[list[float]], LineString] | None:
    (x1, y1), (x2, y2) = ln.coords
    r1 = [round(to_lonlat(x1, y1)[0], PRECISION), round(to_lonlat(x1, y1)[1], PRECISION)]
    r2 = [round(to_lonlat(x2, y2)[0], PRECISION), round(to_lonlat(x2, y2)[1], PRECISION)]
    if r1 == r2:
        return None
    rln = LineString([to_local(*r1), to_local(*r2)])
    return ([r1, r2], rln)


def build_textures(out_dir: Path) -> list[str]:
    """Original seamless 256x256 RGB PNG textures with Pillow (periodic noise + wrapped drawing)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    size = 256
    rng = np.random.default_rng(SEED)

    def periodic_noise(sigma: float) -> np.ndarray:
        white = rng.normal(0.0, 1.0, (size, size))
        spec = np.fft.fft2(white)
        fy = np.fft.fftfreq(size)[:, None]
        fx = np.fft.fftfreq(size)[None, :]
        radius = np.sqrt(fx * fx + fy * fy)
        filt = np.exp(-(radius ** 2) / (2.0 * (sigma * 0.12) ** 2))
        smooth = np.real(np.fft.ifft2(spec * filt))
        smooth -= smooth.mean()
        smax = np.max(np.abs(smooth)) or 1.0
        return smooth / smax

    def save(arr: np.ndarray, name: str) -> str:
        arr8 = np.clip(np.rint(arr), 0, 255).astype(np.uint8)
        Image.fromarray(arr8, "RGB").save(out_dir / name, format="PNG", optimize=True)
        return name

    # 1) ground_asphalt.png: neutral asphalt grain, mean near #53565a.
    n_fine = periodic_noise(0.35)
    n_med = periodic_noise(1.1)
    base_a = np.array([83.0, 86.0, 90.0])
    asphalt = base_a[None, None, :] + n_fine[..., None] * 7.5 + n_med[..., None] * 5.0
    speck = rng.random((size, size))
    asphalt[speck > 0.985] += np.array([18.0, 18.0, 18.0])
    asphalt[speck < 0.015] -= np.array([14.0, 14.0, 14.0])
    save(asphalt, "ground_asphalt.png")

    # 2) ground_paving.png: warm stone rectangular pavers 16x8 texels, staggered joints, periodic grid.
    yy, xx = np.mgrid[0:size, 0:size]
    row = (yy // 8) % 32
    col = ((xx + (row % 2) * 8) // 16) % 16
    stone_rng = np.random.default_rng(SEED + 7)
    tones = stone_rng.normal(0.0, 1.0, (32, 16))
    tones = np.clip(tones, -2.2, 2.2) * 5.2
    stone_tone = tones[row, col]
    grout = ((yy % 8) == 0) | (((xx + (row % 2) * 8) % 16) == 0)
    grain = periodic_noise(0.45) * 3.5 + periodic_noise(1.4) * 2.5
    base_p = np.array([214.0, 198.0, 166.0])  # warm limestone/sand stone
    paving = base_p[None, None, :] + (stone_tone + grain)[..., None] * np.array([1.0, 0.95, 0.85])
    grout_col = np.array([186.0, 169.0, 140.0])
    paving[grout] = grout_col[None, :] + grain[grout, None] * 0.5
    save(paving, "ground_paving.png")

    # 3) ground_rubber.png: soft terracotta rubber with coloured flecks, wrap-around dots (seamless).
    nr1 = periodic_noise(0.4) * 4.0
    nr2 = periodic_noise(1.3) * 3.0
    base_r = np.array([206.0, 123.0, 95.0])  # soft rubber terracotta (#ce7b5f)
    rubber_arr = base_r[None, None, :] + (nr1 + nr2)[..., None] * np.array([1.0, 0.85, 0.8])
    img = Image.fromarray(np.clip(np.rint(rubber_arr), 0, 255).astype(np.uint8), "RGB")
    draw = ImageDraw.Draw(img)
    drng = random.Random(SEED + 23)
    dot_palette = [
        (232, 198, 96),   # warm yellow
        (114, 168, 198),  # sky blue
        (128, 180, 136),  # sage green
        (240, 224, 198),  # cream
        (226, 152, 120),  # light terracotta
    ]
    for _ in range(820):
        cx = drng.uniform(0.0, float(size))
        cy = drng.uniform(0.0, float(size))
        r = drng.uniform(1.2, 2.6)
        color = drng.choice(dot_palette)
        for ox in (-size, 0, size):
            for oy in (-size, 0, size):
                x0, y0 = cx + ox - r, cy + oy - r
                x1, y1 = cx + ox + r, cy + oy + r
                if x1 < 0 or y1 < 0 or x0 >= size or y0 >= size:
                    continue
                draw.ellipse([x0, y0, x1, y1], fill=color)
    img.save(out_dir / "ground_rubber.png", format="PNG", optimize=True)

    return ["ground_asphalt.png", "ground_paving.png", "ground_rubber.png"]


def main() -> None:
    osm = json.loads(OSM_PATH.read_text(encoding="utf-8"))
    timestamp = osm.get("osm3s", {}).get("timestamp_osm_base", BASE_TIMESTAMP)
    dropped: Counter[str] = Counter()

    poly_entries: dict[str, list[tuple[int, list, Polygon]]] = defaultdict(list)
    track_lane_lines: list[list[list[float]]] = []
    stall_lots: list[tuple[int, list[LineString]]] = []

    buildings = decode_buildings_z16()
    btree = STRtree(buildings)

    seen_way: set[tuple[str, int]] = set()

    for e in osm.get("elements", []):
        if e.get("type") == "relation":
            tags = e.get("tags") or {}
            if classify(tags):
                dropped["relation_without_member_geometry"] += 1
            continue
        if e.get("type") != "way" or not e.get("geometry"):
            if e.get("type") == "node" and classify(e.get("tags") or {}):
                dropped["node_not_polygon"] += 1
            continue
        tags = e.get("tags") or {}
        kind = classify(tags)
        if not kind:
            continue
        eid = int(e["id"])
        if (kind, eid) in seen_way:
            dropped["duplicate_way"] += 1
            continue
        raw_pts = [(pt["lon"], pt["lat"]) for pt in e["geometry"]]
        closed = len(raw_pts) >= 4 and raw_pts[0] == raw_pts[-1]
        if not closed:
            dropped[f"open_{kind}_way"] += 1
            continue
        lcoords = [to_local(lon, lat) for lon, lat in raw_pts]

        if kind == "track" and tags.get("area") != "yes":
            ls = LineString(lcoords)
            if ls.length < 20.0:
                dropped["track_too_short"] += 1
                continue
            hp = largest_polygon(ls.buffer(TRACK_HALF_WIDTH_M, cap_style="flat", join_style="round").simplify(SIMPLIFY_M, preserve_topology=True))
            if hp is None:
                dropped["track_invalid"] += 1
                continue
            rings, ploc = round_polygon(hp)
            if rings is None or ploc is None:
                dropped["track_invalid_rounded"] += 1
                continue
            seen_way.add((kind, eid))
            poly_entries["track"].append((eid, rings, ploc))
            inner = ploc.buffer(-0.5)
            if inner.is_empty:
                continue
            for off in TRACK_LANE_OFFSETS_M:
                try:
                    oc = ls.offset_curve(off, quad_segs=8, join_style="round")
                except Exception:
                    continue
                lines = [oc] if oc.geom_type == "LineString" else list(oc.geoms) if oc.geom_type == "MultiLineString" else []
                for ln in lines:
                    inside = ln.intersection(inner)
                    segs = [inside] if inside.geom_type == "LineString" else list(inside.geoms) if inside.geom_type == "MultiLineString" else []
                    for s in segs:
                        if s.length < 20.0:
                            continue
                        pts: list[list[float]] = []
                        for x, y in s.coords:
                            lon, lat = to_lonlat(x, y)
                            pt = [round(lon, PRECISION), round(lat, PRECISION)]
                            if not pts or pt != pts[-1]:
                                pts.append(pt)
                        if len(pts) < 2:
                            continue
                        rl = LineString([to_local(px, py) for px, py in pts])
                        if ploc.contains(rl) and rl.distance(ploc.boundary) > 0.2:
                            track_lane_lines.append(pts)
            continue

        p0 = Polygon(lcoords)
        if not p0.is_valid:
            p0 = make_valid(p0)
        p0 = largest_polygon(p0)
        if p0 is None or p0.area < MIN_POLY_AREA_M2:
            dropped[f"empty_or_small_{kind}"] += 1
            continue
        sp = largest_polygon(p0.simplify(SIMPLIFY_M, preserve_topology=True))
        if sp is None:
            dropped[f"simplify_empty_{kind}"] += 1
            continue
        rings, ploc = round_polygon(sp)
        if rings is None or ploc is None:
            dropped[f"invalid_{kind}"] += 1
            continue
        seen_way.add((kind, eid))
        poly_entries[kind].append((eid, rings, ploc))

        if (
            kind == "parking"
            and ploc.area > PARKING_STALL_MIN_AREA_M2
            and tags.get("parking") not in ("multi-storey", "underground")
            and "building" not in tags
        ):
            cands = candidate_stalls(ploc)
            valid_for_lot: list[tuple[list[list[float]], LineString]] = []
            for ln in cands:
                rc = rounded_line_coords(ln)
                if rc is None:
                    continue
                coords, rln = rc
                if not ploc.contains(rln) or rln.distance(ploc.boundary) < STALL_BOUNDARY_CLEARANCE_M:
                    continue
                idxs = btree.query(rln.buffer(BUILDING_CLEARANCE_M + 0.1))
                overlaps_building = False
                for bi in idxs:
                    if rln.distance(buildings[bi]) < BUILDING_CLEARANCE_M:
                        overlaps_building = True
                        break
                if overlaps_building:
                    continue
                valid_for_lot.append((coords, rln))
            if valid_for_lot:
                # Keep coords; order lots deterministically by osm_id.
                stall_lots.append((eid, [vc[0] for vc in valid_for_lot]))

    stall_lots.sort(key=lambda item: item[0])
    poly_entries_sorted: dict[str, list[tuple[int, list, Polygon]]] = {}
    for k in POLY_KIND_ORDER:
        poly_entries_sorted[k] = sorted(poly_entries[k], key=lambda item: item[0])

    # Round-robin selection across parking lots so the cap/sizespread is city-wide, not concentrated.
    max_per_lot = max((len(c) for _, c in stall_lots), default=0)
    rr_stalls: list[tuple[list[list[float]], int]] = []
    for idx in range(max_per_lot):
        for eid, coords_list in stall_lots:
            if idx < len(coords_list) and len(rr_stalls) < MAX_STALLS:
                rr_stalls.append((coords_list[idx], eid))

    poly_features: list[dict] = []
    for k in POLY_KIND_ORDER:
        for eid, rings, _ploc in poly_entries_sorted[k]:
            poly_features.append({
                "type": "Feature",
                "properties": {"kind": k, "osm_id": eid},
                "geometry": {"type": "Polygon", "coordinates": rings},
            })
    lane_features = [
        {"type": "Feature", "properties": {"kind": "track_lane"}, "geometry": {"type": "LineString", "coordinates": pts}}
        for pts in track_lane_lines
    ]

    base_counts = {k: len(poly_entries_sorted[k]) for k in POLY_KIND_ORDER}
    base_counts["track_lane"] = len(track_lane_lines)
    total_valid_stalls = sum(len(c) for _, c in stall_lots)

    # Trim stall tail deterministically if needed to stay safely below 150 KB gzip and <= 12000 segments.
    n_stalls = min(len(rr_stalls), MAX_STALLS)
    while True:
        dropped["stall_segments_over_limit_or_size_budget"] = max(0, total_valid_stalls - n_stalls)
        counts = dict(base_counts)
        counts["stall"] = n_stalls
        # Un MultiLineString por estacionamiento: miles de objetos sueltos pesan y tardan más en teselarse.
        lines_by_lot: dict[int, list] = {}
        for coords, eid in rr_stalls[:n_stalls]:
            lines_by_lot.setdefault(eid, []).append(coords)
        stall_features = [
            {"type": "Feature", "properties": {"kind": "stall", "osm_id": eid}, "geometry": {"type": "MultiLineString", "coordinates": lines}}
            for eid, lines in lines_by_lot.items()
        ]
        collection = {
            "type": "FeatureCollection",
            "name": "Pachuca · Suelos urbanos OSM",
            "attribution": ATTRIBUTION,
            "license": "ODbL-1.0",
            "metadata": {
                "source": ATTRIBUTION,
                "timestamp_osm_base": timestamp,
                "counts": counts,
                "dropped": dict(dropped),
                "representative": {
                    "stall": (
                        "Líneas divisorias de cajón representativas (no levantadas): 5 m de largo, "
                        "espaciadas 2.5 m (módulo 2.5x5 m), paralelas a la arista más larga del polígono; "
                        "filas cada 11 m (5 m cajón + 6 m pasillo representativo). Solo en parking >300 m2, "
                        "estrictamente dentro del polígono y fuera de edificios de city.pmtiles."
                    ),
                    "track": (
                        "Para leisure=track sin area=yes (lazo central), banda de ancho representativo "
                        f"{2 * TRACK_HALF_WIDTH_M:.1f} m (semiancho {TRACK_HALF_WIDTH_M:.1f} m) conservando el campo interior; "
                        "líneas track_lane con separaciones representativas."
                    ),
                },
            },
            "features": [*poly_features, *stall_features, *lane_features],
        }
        text = json.dumps(collection, ensure_ascii=False, separators=(",", ":")) + "\n"
        gz_bytes = len(gzip.compress(text.encode("utf-8"), 9))
        if gz_bytes <= GZIP_SAFETY_BYTES and n_stalls <= MAX_STALLS:
            break
        if n_stalls == 0:
            raise RuntimeError(f"suelos.geojson exceeds gzip budget even without stalls: {gz_bytes} B")
        n_stalls = max(0, n_stalls - max(50, math.ceil(n_stalls * 0.02)))

    OUT_GEOJSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_GEOJSON.write_text(text, encoding="utf-8")
    gz_actual = len(gzip.compress(OUT_GEOJSON.read_bytes(), 9))
    assert gz_actual < MAX_GZIP_BYTES, f"gzip too large: {gz_actual}"
    assert counts["stall"] <= MAX_STALLS

    tex_names = build_textures(TEX_DIR)
    for name in tex_names:
        im = Image.open(TEX_DIR / name)
        assert im.size == (256, 256) and im.format == "PNG", name
        arr = np.asarray(im, dtype=np.int16)
        # Seamless wrap continuity: edge-to-edge neighbor delta comparable to interior neighbor delta.
        dx_edge = np.abs(arr[:, 0] - arr[:, -1]).mean()
        dx_inner = np.abs(arr[:, 1:] - arr[:, :-1]).mean()
        dy_edge = np.abs(arr[0, :] - arr[-1, :]).mean()
        dy_inner = np.abs(arr[1:, :] - arr[:-1, :]).mean()
        print(f"texture {name} 256x256 dx_edge={dx_edge:.2f}/dx_inner={dx_inner:.2f} dy_edge={dy_edge:.2f}/dy_inner={dy_inner:.2f}")

    print(f"wrote {OUT_GEOJSON.relative_to(ROOT)} features={len(collection['features'])} gzip={gz_actual}B ({gz_actual / 1024:.2f} KiB)")
    print("counts:", json.dumps(counts, ensure_ascii=False))
    print("dropped:", json.dumps(dict(dropped), ensure_ascii=False))


if __name__ == "__main__":
    main()
