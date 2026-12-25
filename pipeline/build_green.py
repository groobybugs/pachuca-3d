#!/usr/bin/env python3
"""Build city-wide green areas, representative 3D tree points and textures.

Inputs (offline, no network):
  - pipeline/source/osm_verde.json: Overpass extract (ODbL, OpenStreetMap contributors)
  - public/data/city.pmtiles: parks/buildings/roads (for overlap + exclusion)
  - public/data/plaza.geojson: surveyed plaza trees (2 m exclusion)
  - pipeline/textures/grass.png: existing grass texture (read only)

Outputs:
  - pipeline/data/verde.geojson
  - public/data/arboles.json  (compact [lng, lat, crown_m, source] list)
  - pipeline/textures/wood.png, pitch.png, scrub.png (original 256 px seamless)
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
from PIL import Image, ImageFilter
from pmtiles.reader import all_tiles
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.ops import unary_union
from shapely.prepared import prep
from shapely.strtree import STRtree
from shapely.validation import make_valid

from clearance import Clearance

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_verde.json"
PMTILES_PATH = ROOT / "public" / "data" / "city.pmtiles"
PLAZA_PATH = ROOT / "public" / "data" / "plaza.geojson"
OUT_GEOJSON = ROOT / "pipeline" / "data" / "verde.geojson"
OUT_TREES = ROOT / "public" / "data" / "arboles.json"
TEX_DIR = ROOT / "pipeline" / "textures"

BBOX = (-98.795, 20.05, -98.71, 20.155)
LON0 = -98.7525
LAT0 = 20.1175
MERC_R = 6378137.0
COS0 = math.cos(math.radians(LAT0))
BASE_TIMESTAMP = "2026-12-25T02:32:40Z"
ATTRIBUTION = "© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API"
SEED = 20261225
TREE_MAX = 6000
WOOD_TARGET = 2600
ROW_SPACING_M = 8.0
ROW_END_MIN_M = 4.0
PLAZA_EXCLUDE_M = 2.0
SIMPLIFY_M = 0.5
# Half-width (m) used to exclude trees from road carriageways/paths.
ROAD_HALF_WIDTH = {
    "motorway": 5.5, "motorway_link": 4.5, "trunk": 5.5, "trunk_link": 4.5,
    "primary": 5.0, "primary_link": 4.0, "secondary": 4.0, "secondary_link": 3.2,
    "tertiary": 3.2, "tertiary_link": 2.6, "residential": 2.4, "living_street": 2.4,
    "living_street_area": 2.4, "unclassified": 2.4, "road": 2.4, "service": 1.8,
    "services": 1.8, "pedestrian": 1.4, "footway": 0.9, "cycleway": 0.9,
    "path": 0.9, "steps": 0.9, "track": 1.5, "platform": 0.8, "busway": 2.4,
    "construction": 1.2, "ladder": 0.8,
}


def to_local(lon: float, lat: float) -> tuple[float, float]:
    x = math.radians(lon - LON0) * MERC_R * COS0
    y = math.radians(lat - LAT0) * MERC_R
    return (x, y)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    lon = LON0 + math.degrees(x / (MERC_R * COS0))
    lat = LAT0 + math.degrees(y / MERC_R)
    return (lon, lat)


def round_ring(ring, precision: int = 6) -> list[list[float]]:
    out: list[list[float]] = []
    for x, y in ring.coords if hasattr(ring, "coords") else ring:
        lon, lat = to_lonlat(x, y)
        pt = [round(float(lon), precision), round(float(lat), precision)]
        if not out or pt != out[-1]:
            out.append(pt)
    if len(out) >= 3 and out[0] != out[-1]:
        out.append(out[0])
    return out


def polygon_to_feature(poly: Polygon, props: dict) -> dict | None:
    rings = [round_ring(poly.exterior)]
    for hole in poly.interiors:
        hr = round_ring(hole)
        if len(hr) >= 4:
            rings.append(hr)
    if len(rings[0]) < 4:
        return None
    geom = {"type": "Polygon", "coordinates": rings}
    # Validate the rounded geometry; repair if rounding introduced an error.
    try:
        g = shape(geom)
        if not g.is_valid:
            g = g.buffer(0)
            if g.geom_type == "MultiPolygon":
                g = max(g.geoms, key=lambda x: x.area)
            if g.is_empty or g.geom_type != "Polygon" or g.area <= 0:
                return None
            rings2 = [round_ring(g.exterior)] + [round_ring(h) for h in g.interiors]
            geom = {"type": "Polygon", "coordinates": [r for r in rings2 if len(r) >= 4]}
            g = shape(geom)
            if not g.is_valid or g.is_empty:
                return None
    except Exception:
        return None
    return {"type": "Feature", "properties": props, "geometry": geom}


def decode_pmtiles_z16():
    """Decode parks, buildings and roads at z16 into local metric geometries."""
    f = open(PMTILES_PATH, "rb")
    mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)

    def get_bytes(off: int, length: int) -> bytes:
        return mm[off:off + length]

    parks: dict[int, list[Polygon]] = defaultdict(list)
    buildings: list[Polygon] = []
    roads: list[tuple[LineString, str]] = []

    def px_ll(z, x, y, px, py, ext):
        n = 2 ** z
        lon = (x + px / ext) / n * 360.0 - 180.0
        lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + py / ext) / n))))
        return to_local(lon, lat)

    def conv(obj, z, x, y, ext):
        if isinstance(obj, list) and obj and isinstance(obj[0], (int, float)):
            return px_ll(z, x, y, obj[0], obj[1], ext)
        return [conv(v, z, x, y, ext) for v in obj]

    for (z, x, y), raw in all_tiles(get_bytes):
        if z != 16:
            continue
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        d = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
        if "parks" in d:
            ext = d["parks"]["extent"]
            for ft in d["parks"]["features"]:
                g = ft["geometry"]
                polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"] if g["type"] == "MultiPolygon" else []
                for poly in polys:
                    rings = [conv(r, z, x, y, ext) for r in poly]
                    try:
                        p = Polygon(rings[0], rings[1:])
                        if not p.is_empty and p.area > 0.05:
                            parks[int(ft.get("id", 0))].append(p)
                    except Exception:
                        pass
        if "buildings" in d:
            ext = d["buildings"]["extent"]
            for ft in d["buildings"]["features"]:
                g = ft["geometry"]
                polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"] if g["type"] == "MultiPolygon" else []
                for poly in polys:
                    rings = [conv(r, z, x, y, ext) for r in poly]
                    try:
                        p = Polygon(rings[0], rings[1:])
                        if not p.is_empty and p.area > 0.1:
                            buildings.append(p.buffer(0))
                    except Exception:
                        pass
        if "roads" in d:
            ext = d["roads"]["extent"]
            for ft in d["roads"]["features"]:
                g = ft["geometry"]
                lines = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"] if g["type"] == "MultiLineString" else []
                cls = str((ft.get("properties") or {}).get("class", ""))
                for line in lines:
                    pts = conv(line, z, x, y, ext)
                    if len(pts) >= 2:
                        roads.append((LineString(pts), cls))
    mm.close()
    f.close()
    park_list = [unary_union(v).buffer(0) for v in parks.values() if v]
    return park_list, buildings, roads


def is_valid_polygon_lonlat(poly: Polygon) -> bool:
    if poly is None or poly.is_empty or poly.geom_type != "Polygon":
        return False
    if not poly.is_valid:
        return False
    exterior = list(poly.exterior.coords)
    if len(exterior) < 4 or exterior[0] != exterior[-1]:
        return False
    return True


def classify(tags: dict) -> tuple[str, str | None] | None:
    if tags.get("natural") == "tree_row":
        return None
    if tags.get("natural") == "wood" or tags.get("landuse") == "forest":
        return ("woods", None)
    if tags.get("leisure") == "garden":
        return ("garden", None)
    if tags.get("leisure") == "pitch":
        sport = tags.get("sport")
        return ("pitch", sport.strip() if isinstance(sport, str) and sport.strip() else None)
    if tags.get("natural") == "scrub":
        return ("scrub", None)
    if (
        tags.get("natural") == "grassland"
        or tags.get("landuse") == "grass"
        or tags.get("landuse") == "recreation_ground"
        or tags.get("leisure") == "golf_course"
        or tags.get("leisure") == "park"
    ):
        return ("grass", None)
    if tags.get("landuse") == "cemetery":
        return ("cemetery", None)
    return None


def build_textures(out_dir: Path) -> list[str]:
    """Original seamless 256x256 RGB textures drawn with Pillow + periodic noise."""
    out_dir.mkdir(parents=True, exist_ok=True)
    size = 256
    rng = np.random.default_rng(SEED)

    def periodic_noise(sigma: float = 1.0) -> np.ndarray:
        white = rng.normal(0.0, 1.0, (size, size))
        spec = np.fft.fft2(white)
        fy = np.fft.fftfreq(size)[:, None]
        fx = np.fft.fftfreq(size)[None, :]
        radius = np.sqrt(fx * fx + fy * fy)
        filt = np.exp(-(radius ** 2) / (2.0 * (sigma * 0.08) ** 2))
        smooth = np.real(np.fft.ifft2(spec * filt))
        smooth -= smooth.mean()
        smax = np.max(np.abs(smooth)) or 1.0
        return smooth / smax

    def save_rgb(arr: np.ndarray, name: str, blur: float = 0.0) -> None:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
        img = Image.fromarray(arr, "RGB")
        if blur > 0:
            img = img.filter(ImageFilter.GaussianBlur(blur))
        img.save(out_dir / name, format="PNG", optimize=True)

    # --- wood.png: dappled woodland canopy / leaf-litter green-olive ---
    n1 = periodic_noise(1.2)
    n2 = periodic_noise(0.45)
    n3 = periodic_noise(0.22)
    base = np.array([125.0, 149.0, 104.0])  # muted woodland green
    wood = base[None, None, :] + n1[..., None] * np.array([18.0, 20.0, 14.0]) + n2[..., None] * np.array([12.0, 11.0, 9.0])
    # wrap-around leafy clumps (drawn with periodic offsets on a Pillow overlay)
    overlay = Image.new("RGB", (size, size), (127, 151, 106))
    od = overlay.load()
    arr = wood.copy()
    clump_rng = random.Random(SEED + 11)
    for _ in range(190):
        cx = clump_rng.uniform(0, size)
        cy = clump_rng.uniform(0, size)
        r = clump_rng.uniform(1.4, 4.2)
        tone = clump_rng.choice([
            (108, 134, 92), (140, 163, 116), (118, 141, 94),
            (101, 124, 86), (150, 169, 123), (133, 152, 106),
        ])
        weight = clump_rng.uniform(0.35, 0.75)
        for ox in (-size, 0, size):
            for oy in (-size, 0, size):
                x0 = int(max(0, math.floor(cx + ox - r - 2)))
                x1 = int(min(size, math.ceil(cx + ox + r + 2)))
                y0 = int(max(0, math.floor(cy + oy - r - 2)))
                y1 = int(min(size, math.ceil(cy + oy + r + 2)))
                if x0 >= x1 or y0 >= y1:
                    continue
                yy, xx = np.mgrid[y0:y1, x0:x1]
                dist = np.sqrt((xx - (cx + ox)) ** 2 + (yy - (cy + oy)) ** 2)
                mask = np.clip(1.0 - dist / max(r, 0.1), 0.0, 1.0) * weight
                for c in range(3):
                    arr[y0:y1, x0:x1, c] = arr[y0:y1, x0:x1, c] * (1 - mask) + tone[c] * mask
    arr += n3[..., None] * 4.0
    save_rgb(arr, "wood.png", blur=0.35)

    # --- scrub.png: dry olive scrub with speckled tufts ---
    b = np.array([176.0, 181.0, 139.0])
    n1 = periodic_noise(1.0)
    n2 = periodic_noise(0.35)
    scrub = b[None, None, :] + n1[..., None] * np.array([16.0, 15.0, 12.0]) + n2[..., None] * np.array([9.0, 10.0, 7.0])
    rr = random.Random(SEED + 23)
    for _ in range(1500):
        cx = rr.uniform(0, size)
        cy = rr.uniform(0, size)
        r = rr.uniform(0.6, 1.8)
        tone = rr.choice([(155, 166, 118), (188, 188, 146), (163, 163, 116), (197, 194, 156), (144, 157, 110)])
        w = rr.uniform(0.25, 0.55)
        for ox in (-size, 0, size):
            for oy in (-size, 0, size):
                x0 = max(0, int(cx + ox - r - 2)); x1 = min(size, int(cx + ox + r + 3))
                y0 = max(0, int(cy + oy - r - 2)); y1 = min(size, int(cy + oy + r + 3))
                if x0 >= x1 or y0 >= y1:
                    continue
                yy, xx = np.mgrid[y0:y1, x0:x1]
                dist = np.sqrt((xx - (cx + ox)) ** 2 + (yy - (cy + oy)) ** 2)
                mask = np.clip(1.0 - dist / max(r, 0.1), 0.0, 1.0) * w
                for c in range(3):
                    scrub[y0:y1, x0:x1, c] = scrub[y0:y1, x0:x1, c] * (1 - mask) + tone[c] * mask
    save_rgb(scrub, "scrub.png", blur=0.3)

    # --- pitch.png: soccer turf with fine grain (no stripes: terrain relief bent them into waves) ---
    yy, xx = np.mgrid[0:size, 0:size]
    turf_base = np.array([131.0, 172.0, 113.0])
    gn1 = periodic_noise(0.9)
    gn2 = periodic_noise(0.25)
    pitch = (
        turf_base[None, None, :]
        + gn1[..., None] * np.array([9.0, 11.0, 8.0])
        + gn2[..., None] * np.array([5.0, 5.0, 4.0])
    )
    # faint chalk grass flecks
    for _ in range(900):
        px = rng.integers(0, size); py = rng.integers(0, size)
        pitch[py, px] += np.array([10.0, 12.0, 8.0])
    save_rgb(pitch, "pitch.png", blur=0.25)
    return ["wood.png", "pitch.png", "scrub.png"]


def main() -> None:
    rng = random.Random(SEED)
    osm = json.loads(OSM_PATH.read_text(encoding="utf-8"))
    elements = osm.get("elements", [])

    print("decoding city.pmtiles (z16)...", flush=True)
    park_polys, buildings, roads = decode_pmtiles_z16()
    park_union = unary_union(park_polys).buffer(0)
    park_prep = prep(park_union)
    print(f"parks={len(park_polys)} buildings={len(buildings)} roads={len(roads)}", flush=True)

    bbox_poly = Polygon([
        to_local(BBOX[0], BBOX[1]), to_local(BBOX[2], BBOX[1]),
        to_local(BBOX[2], BBOX[3]), to_local(BBOX[0], BBOX[3]),
    ])

    # ---------- Green polygons ----------
    features: list[dict] = []
    seen_ids: set[int] = set()
    counts: Counter = Counter()
    dropped: Counter = Counter()
    source_counts: Counter = Counter()
    for e in elements:
        if e.get("type") != "way" or "geometry" not in e:
            continue
        oid = int(e["id"])
        if oid in seen_ids:
            dropped["duplicate_id"] += 1
            continue
        seen_ids.add(oid)
        tags = e.get("tags", {})
        cls = classify(tags)
        if cls is None:
            continue
        kind, sport = cls
        source_counts[kind] += 1
        ring_m = [to_local(p["lon"], p["lat"]) for p in e["geometry"] if "lon" in p and "lat" in p]
        if len(ring_m) < 3:
            dropped["degenerate"] += 1
            continue
        poly = Polygon(ring_m)
        if not poly.is_valid:
            poly = make_valid(poly)
            if poly.geom_type == "MultiPolygon":
                poly = max(poly.geoms, key=lambda g: g.area)
            elif poly.geom_type == "GeometryCollection":
                polys = [g for g in poly.geoms if g.geom_type == "Polygon"]
                if not polys:
                    dropped["invalid"] += 1
                    continue
                poly = max(polys, key=lambda g: g.area)
            if poly.geom_type != "Polygon":
                dropped["invalid"] += 1
                continue
        if poly.is_empty or poly.area <= 0:
            dropped["degenerate"] += 1
            continue
        if not poly.intersects(bbox_poly):
            dropped["outside_bbox"] += 1
            continue
        try:
            poly = poly.simplify(SIMPLIFY_M, preserve_topology=True)
        except Exception:
            pass
        if poly.geom_type == "MultiPolygon":
            poly = max(poly.geoms, key=lambda g: g.area)
        if poly.geom_type != "Polygon" or poly.is_empty or not poly.is_valid:
            fixed = poly.buffer(0)
            if fixed.geom_type == "MultiPolygon":
                fixed = max(fixed.geoms, key=lambda g: g.area)
            if fixed.geom_type != "Polygon" or fixed.is_empty:
                dropped["invalid_simplify"] += 1
                continue
            poly = fixed
        if poly.area < 1.0:
            dropped["tiny"] += 1
            continue
        # Resolve overlap with the parks layer: generic green polygons mostly covered
        # by parks-fill are duplicates and dropped; pitches (sports detail) and
        # cemeteries stay; partial overlaps stay on top of the park tint.
        if kind in ("woods", "garden", "grass", "scrub") and park_prep.intersects(poly):
            inter = poly.intersection(park_union)
            coverage = inter.area / max(poly.area, 1e-9)
            if coverage >= 0.85:
                dropped["parks_duplicate"] += 1
                continue
        props: dict = {"kind": kind, "osm_id": oid}
        if sport is not None:
            props["sport"] = sport
        feat = polygon_to_feature(poly, props)
        if feat is None:
            dropped["invalid_round"] += 1
            continue
        # Final validity check in lon/lat.
        out_shape = shape(feat["geometry"])
        if not is_valid_polygon_lonlat(out_shape):
            dropped["invalid_round"] += 1
            continue
        features.append(feat)
        counts[kind] += 1

    print("green source:", dict(source_counts))
    print("green kept:", dict(counts), "total", len(features))
    print("green dropped:", dict(dropped))

    # ---------- Tree exclusions ----------
    plaza = json.loads(PLAZA_PATH.read_text(encoding="utf-8"))
    plaza_pts = []
    for f in plaza.get("features", []):
        if f.get("properties", {}).get("kind") == "tree" and f.get("geometry", {}).get("type") == "Point":
            lon, lat = f["geometry"]["coordinates"][:2]
            plaza_pts.append(Point(to_local(lon, lat)))
    plaza_tree = STRtree(plaza_pts)
    building_tree = STRtree(buildings)
    road_lines = [r[0] for r in roads]
    road_classes = [r[1] for r in roads]
    road_tree = STRtree(road_lines)
    road_buf_cache: dict[int, Polygon] = {}

    def near_plaza(pt: Point) -> bool:
        for i in plaza_tree.query(pt.buffer(PLAZA_EXCLUDE_M)):
            if plaza_pts[int(i)].distance(pt) <= PLAZA_EXCLUDE_M:
                return True
        return False

    def in_building(pt: Point) -> bool:
        # Margen de tronco: el redondeo a 6 decimales puede meter un punto pegado al muro.
        return len(building_tree.query(pt.buffer(0.5), predicate="intersects")) > 0

    def on_road(pt: Point) -> bool:
        for i in road_tree.query(pt.buffer(6.0), predicate="intersects"):
            idx = int(i)
            cls = road_classes[idx]
            hw = ROAD_HALF_WIDTH.get(cls, 2.0)
            if road_lines[idx].distance(pt) <= hw:
                return True
        return False

    def tree_excluded(pt: Point) -> str | None:
        if near_plaza(pt):
            return "plaza"
        if in_building(pt):
            return "building"
        if on_road(pt):
            return "road"
        if not bbox_poly.contains(pt):
            return "outside_bbox"
        return None

    def inside_bbox_lonlat(lon: float, lat: float) -> bool:
        return BBOX[0] <= lon <= BBOX[2] and BBOX[1] <= lat <= BBOX[3]

    trees: list[list] = []
    tree_counts: Counter = Counter()
    tree_dropped: Counter = Counter()

    # 1) Mapped tree nodes.
    for e in elements:
        if e.get("type") != "node" or e.get("tags", {}).get("natural") != "tree":
            continue
        lon, lat = float(e["lon"]), float(e["lat"])
        if not inside_bbox_lonlat(lon, lat):
            tree_dropped["node_outside_bbox"] += 1
            continue
        pt = Point(to_local(lon, lat))
        why = tree_excluded(pt)
        if why:
            tree_dropped[f"node_{why}"] += 1
            continue
        oid = int(e["id"])
        tags = e.get("tags", {})
        crown = 5.6 + ((oid * 2654435761) % 240) / 100.0  # 5.6..7.99 graphic crown
        if tags.get("leaf_type") == "needleleaved":
            crown -= 0.6
        elif tags.get("leaf_type") == "broadleaved":
            crown += 0.4
        try:
            h = float(tags.get("height", ""))
            if h > 0:
                crown *= min(1.18, max(0.85, h / 9.0))
        except Exception:
            pass
        crown = round(max(4.2, min(9.5, crown)), 1)
        trees.append([round(lon, 6), round(lat, 6), crown, "node"])
        tree_counts["node"] += 1

    # 2) Representative trees spaced ~8 m along mapped tree_row ways.
    row_points: list[Point] = []
    for e in elements:
        if e.get("type") != "way" or e.get("tags", {}).get("natural") != "tree_row":
            continue
        pts_m = [to_local(p["lon"], p["lat"]) for p in e.get("geometry", []) if "lon" in p and "lat" in p]
        if len(pts_m) < 2:
            continue
        line = LineString(pts_m)
        length = line.length
        if length < 1.0:
            continue
        ds: list[float] = []
        d = 0.0
        while d <= length + 1e-6:
            ds.append(d)
            d += ROW_SPACING_M
        if not ds or (length - ds[-1]) >= ROW_END_MIN_M:
            ds.append(length)
        for d in ds:
            row_points.append(line.interpolate(min(d, length)))
    row_kept = 0
    row_seed_base = 1
    for pt in row_points:
        why = tree_excluded(pt)
        if why:
            tree_dropped[f"row_{why}"] += 1
            continue
        lon, lat = to_lonlat(pt.x, pt.y)
        crown = round(5.4 + ((row_kept * 37 + row_seed_base) % 22) / 10.0, 1)
        trees.append([round(lon, 6), round(lat, 6), crown, "row"])
        tree_counts["row"] += 1
        row_kept += 1

    # 3) Seeded representative scatter strictly inside wood/forest polygons.
    wood_polys: list[Polygon] = []
    for e in elements:
        if e.get("type") != "way":
            continue
        tags = e.get("tags", {})
        if not (tags.get("natural") == "wood" or tags.get("landuse") == "forest"):
            continue
        pts_m = [to_local(p["lon"], p["lat"]) for p in e.get("geometry", []) if "lon" in p and "lat" in p]
        if len(pts_m) < 3:
            continue
        poly = Polygon(pts_m)
        if not poly.is_valid:
            poly = make_valid(poly)
            if poly.geom_type == "MultiPolygon":
                poly = max(poly.geoms, key=lambda g: g.area)
            elif poly.geom_type != "Polygon":
                continue
        if poly.is_empty or poly.area < 20.0 or not poly.intersects(bbox_poly):
            continue
        try:
            poly = poly.simplify(0.5, preserve_topology=True)
        except Exception:
            pass
        if poly.geom_type == "MultiPolygon":
            poly = max(poly.geoms, key=lambda g: g.area)
        if poly.geom_type != "Polygon" or poly.is_empty or poly.area < 20.0:
            continue
        wood_polys.append(poly)

    remaining_budget = TREE_MAX - len(trees)
    target_wood = min(WOOD_TARGET, max(0, remaining_budget))
    usable = []
    for poly in wood_polys:
        inner = poly.buffer(-1.2)
        if inner.is_empty or inner.area < 15.0:
            inner = poly.buffer(-0.4)
        if inner.is_empty or inner.area < 8.0:
            continue
        if not inner.is_valid:
            inner = inner.buffer(0)
        if inner.geom_type == "MultiPolygon":
            inner = max(inner.geoms, key=lambda g: g.area)
        if inner.geom_type != "Polygon" or inner.is_empty:
            continue
        cx, cy = poly.centroid.x, poly.centroid.y
        if not bbox_poly.intersects(poly):
            continue
        usable.append((poly, inner, inner.area))
    # Proportional quota by usable area; every sizable wood gets at least one point.
    total_area = sum(a for _, _, a in usable)
    quotas: list[int] = []
    if usable and target_wood > 0:
        raw = [max(1.0, target_wood * a / total_area) if a >= 80.0 else target_wood * a / total_area for _, _, a in usable]
        base = [int(math.floor(v)) for v in raw]
        rem = target_wood - sum(base)
        order = sorted(range(len(usable)), key=lambda i: (-(raw[i] - base[i]), -usable[i][2], i))
        for i in order:
            if rem <= 0:
                break
            base[i] += 1
            rem -= 1
        # If floors already exceed target (many min-1), trim smallest quotas.
        while sum(base) > target_wood:
            idx = max(range(len(base)), key=lambda i: (base[i], -usable[i][2]))
            if base[idx] <= 0:
                break
            base[idx] -= 1
        quotas = base

    scatter_rng = random.Random(SEED + 41)
    wood_added = 0
    wood_attempts = 0
    for (poly, inner, area), quota in zip(usable, quotas):
        if quota <= 0:
            continue
        prep_inner = prep(inner)
        minx, miny, maxx, maxy = inner.bounds
        # min spacing grid ~ 10 m to avoid identical clumps in large woods.
        min_dist = 7.0 if area < 20000.0 else 9.0
        placed: list[Point] = []
        attempts = 0
        max_attempts = max(quota * 30, 40)
        while len(placed) < quota and attempts < max_attempts and len(trees) < TREE_MAX:
            attempts += 1
            x = scatter_rng.uniform(minx, maxx)
            y = scatter_rng.uniform(miny, maxy)
            pt = Point(x, y)
            if not prep_inner.contains(pt):
                continue
            if any(pt.distance(q) < min_dist for q in placed):
                continue
            if tree_excluded(pt):
                continue
            lon, lat = to_lonlat(x, y)
            if not inside_bbox_lonlat(lon, lat):
                continue
            # Re-check strict interior in lon/lat-rounded coordinates.
            rounded = Point(to_local(round(lon, 6), round(lat, 6)))
            if not poly.contains(rounded):
                continue
            crown = round(4.6 + scatter_rng.random() * 3.4, 1)
            trees.append([round(lon, 6), round(lat, 6), crown, "wood"])
            placed.append(pt)
            wood_added += 1
            tree_counts["wood"] += 1
        wood_attempts += attempts
    tree_dropped["wood_quota"] = max(0, target_wood - wood_added)
    # ---------- Off the asphalt ----------
    # Trunks that fall on a street as drawn move to the closest clear spot, 2.5 m at most.
    clear = Clearance()
    spots = [clear.nearest_free(t[0], t[1], 2.5) for t in trees]
    # Not onto a footpath either.
    spots = [
        p if p is None or p == (t[0], t[1]) or not on_road(Point(to_local(*p))) else None
        for t, p in zip(trees, spots)
    ]
    tree_moved = sum(1 for t, p in zip(trees, spots) if p and p != (t[0], t[1]))
    print(f"trees moved off walls or asphalt: {tree_moved}, dropped: {sum(p is None for p in spots)}")
    trees = [[round(p[0], 6), round(p[1], 6), *t[2:]] for t, p in zip(trees, spots) if p]
    tree_counts = Counter(t[3] for t in trees)

    print("trees:", dict(tree_counts), "total", len(trees), "dropped:", dict(tree_dropped))

    # ---------- Write green geojson ----------
    green_meta_counts = {
        "grass": counts.get("grass", 0),
        "garden": counts.get("garden", 0),
        "woods": counts.get("woods", 0),
        "scrub": counts.get("scrub", 0),
        "pitch": counts.get("pitch", 0),
        "cemetery": counts.get("cemetery", 0),
        "green_total": len(features),
        "trees_total": len(trees),
        "trees_node": tree_counts.get("node", 0),
        "trees_row": tree_counts.get("row", 0),
        "trees_wood": tree_counts.get("wood", 0),
    }
    collection = {
        "type": "FeatureCollection",
        "name": "Pachuca · Áreas verdes OSM",
        "attribution": ATTRIBUTION,
        "license": "ODbL-1.0",
        "metadata": {
            "source": ATTRIBUTION,
            "timestamp_osm_base": osm.get("osm3s", {}).get("timestamp_osm_base", BASE_TIMESTAMP),
            "counts": green_meta_counts,
            "dropped": dict(dropped),
            "note": (
                "Polígonos OSM natural=wood, leisure=garden, leisure=pitch, natural=scrub, "
                "grassland/grass/recreation_ground/golf_course/park y landuse=cemetery; "
                "simplificados 0.5 m y redondeados a 6 decimales. Duplicados del layer parks "
                "de city.pmtiles (cobertura >=85%) omitidos; pitches y cementerios conservados."
            ),
        },
        "features": features,
    }
    OUT_GEOJSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_GEOJSON.write_text(
        json.dumps(collection, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    with open(OUT_GEOJSON, "rb") as fh:
        gz_size = len(gzip.compress(fh.read(), 9))
    print(f"wrote {OUT_GEOJSON.relative_to(ROOT)} gzip={gz_size}B ({gz_size/1024:.1f} KiB)")

    # ---------- Write compact trees list ----------
    OUT_TREES.write_text(
        json.dumps(trees, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    print(f"wrote {OUT_TREES.relative_to(ROOT)} points={len(trees)}")

    tex = build_textures(TEX_DIR)
    print("wrote textures:", ", ".join(tex))
    print("counts:", json.dumps(green_meta_counts, ensure_ascii=False))


if __name__ == "__main__":
    main()
