#!/usr/bin/env python3
"""Match real OSM public-use places to building feature ids in city.pmtiles.

Offline inputs (no network):
  - pipeline/source/osm_lugares.json: OpenStreetMap contributors (ODbL), Overpass extract.
  - public/data/city.pmtiles: layer `buildings` at z16, MVT feature.id.

Output:
  - public/data/usos.json: {"school": [...], "health": [...], "retail": [...], "worship": [...], "civic": [...]}
    Each id list is sorted ascending and groups are pairwise disjoint.
"""
from __future__ import annotations

import gzip
import json
import math
from collections import defaultdict
from pathlib import Path

import mapbox_vector_tile
from pmtiles.reader import all_tiles
from shapely.geometry import Point, Polygon, shape
from shapely.ops import unary_union
from shapely.strtree import STRtree
from shapely.validation import make_valid

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_lugares.json"
PMTILES_PATH = ROOT / "public" / "data" / "city.pmtiles"
OUT_PATH = ROOT / "public" / "data" / "usos.json"

# Output key order is fixed; overlap resolution priority is PRIORITY below.
GROUPS = ["school", "health", "retail", "worship", "civic"]
PRIORITY = ["worship", "health", "civic", "retail", "school"]

AMENITY_TO_GROUP = {
    "school": "school",
    "university": "school",
    "college": "school",
    "hospital": "health",
    "marketplace": "retail",
    "place_of_worship": "worship",
    "theatre": "civic",
    "library": "civic",
    "townhall": "civic",
}
SHOP_TO_GROUP = {
    "mall": "retail",
    "supermarket": "retail",
}


def classify_group(tags: dict) -> str | None:
    amenity = tags.get("amenity")
    if isinstance(amenity, str) and amenity in AMENITY_TO_GROUP:
        return AMENITY_TO_GROUP[amenity]
    shop = tags.get("shop")
    if isinstance(shop, str) and shop in SHOP_TO_GROUP:
        return SHOP_TO_GROUP[shop]
    return None


def px_to_lnglat(z: int, x: int, y: int, px: float, py: float, ext: int) -> tuple[float, float]:
    n = 2 ** z
    lon = (x + px / ext) / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + py / ext) / n))))
    return lon, lat


def load_buildings() -> dict[int, object]:
    """Union z16 MVT fragments per building feature.id in lon/lat."""
    fragments: dict[int, list] = defaultdict(list)
    with open(PMTILES_PATH, "rb") as f:
        mm = mmap_map(f)
        try:
            def get_bytes(off: int, length: int) -> bytes:
                return mm[off:off + length]

            for (z, x, y), raw in all_tiles(get_bytes):
                if z != 16:
                    continue
                if raw[:2] == b"\x1f\x8b":
                    raw = gzip.decompress(raw)
                d = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
                layer = d.get("buildings")
                if not layer:
                    continue
                ext = layer.get("extent", 4096)

                def conv(obj):
                    if isinstance(obj, list) and obj and isinstance(obj[0], (int, float)):
                        return px_to_lnglat(z, x, y, obj[0], obj[1], ext)
                    return [conv(v) for v in obj]

                for ft in layer["features"]:
                    fid = ft.get("id")
                    if fid is None:
                        continue
                    g = ft.get("geometry") or {}
                    gtype = g.get("type")
                    coords = g.get("coordinates")
                    if not coords:
                        continue
                    polys = [coords] if gtype == "Polygon" else coords if gtype == "MultiPolygon" else []
                    for rings in polys:
                        ll = conv(rings)
                        try:
                            p = Polygon(ll[0], ll[1:]) if len(ll) > 0 and len(ll[0]) >= 4 else None
                            if p is None or p.is_empty or p.area <= 0:
                                continue
                            if not p.is_valid:
                                p = make_valid(p)
                            if not p.is_empty and p.area > 0:
                                fragments[int(fid)].append(p)
                        except Exception:
                            continue
        finally:
            mm.close()
    out: dict[int, object] = {}
    for fid, polys in fragments.items():
        u = unary_union(polys)
        if u.is_empty:
            continue
        out[fid] = u.buffer(0) if not u.is_valid else u
    return out


def mmap_map(f):
    import mmap
    return mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)


def feature_polygon(el: dict):
    """Closed way with inline geometry -> valid polygon; otherwise None (no invented geometry)."""
    if el.get("type") != "way":
        return None
    geom = el.get("geometry") or []
    pts = [(float(g["lon"]), float(g["lat"])) for g in geom if "lon" in g and "lat" in g]
    if len(pts) < 4:
        return None
    if abs(pts[0][0] - pts[-1][0]) > 1e-7 or abs(pts[0][1] - pts[-1][1]) > 1e-7:
        return None
    poly = Polygon(pts)
    if not poly.is_valid:
        poly = make_valid(poly)
    if poly.is_empty or poly.area <= 0:
        return None
    if poly.geom_type == "MultiPolygon":
        # Keep all parts; shapely polygonal predicates work on MultiPolygon too.
        return poly
    return poly


def feature_point(el: dict) -> Point | None:
    if el.get("type") == "node" and "lon" in el and "lat" in el:
        return Point(float(el["lon"]), float(el["lat"]))
    return None


def build() -> dict[str, list[int]]:
    buildings = load_buildings()
    ids = sorted(buildings.keys())
    geoms = [buildings[i] for i in ids]
    centroids = [g.centroid for g in geoms]
    tree = STRtree(geoms)
    cent_tree = STRtree(centroids)

    raw = json.loads(OSM_PATH.read_text(encoding="utf-8"))
    elements = raw.get("elements", [])

    claimed_by: dict[str, set[int]] = {g: set() for g in GROUPS}
    owners: dict[int, str] = {}

    for group in PRIORITY:
        for el in elements:
            tags = el.get("tags") or {}
            if classify_group(tags) != group:
                continue
            poly = feature_polygon(el)
            if poly is not None:
                # Polygon feature: every building whose centroid is inside.
                for idx in cent_tree.query(poly, predicate="intersects"):
                    bi = int(idx)
                    fid = ids[bi]
                    if fid in owners:
                        continue
                    if poly.contains(centroids[bi]) or poly.covers(centroids[bi]):
                        owners[fid] = group
                        claimed_by[group].add(fid)
                continue
            pt = feature_point(el)
            if pt is not None:
                # Point feature: only the building that contains the point (smallest area if overlapping).
                candidates = []
                for idx in tree.query(pt, predicate="intersects"):
                    bi = int(idx)
                    fid = ids[bi]
                    if fid in owners:
                        continue
                    if geoms[bi].contains(pt) or geoms[bi].covers(pt):
                        candidates.append((geoms[bi].area, fid))
                if candidates:
                    candidates.sort(key=lambda t: (t[0], t[1]))
                    fid = candidates[0][1]
                    owners[fid] = group
                    claimed_by[group].add(fid)

    result = {g: sorted(claimed_by[g]) for g in GROUPS}
    return result


def main() -> None:
    result = build()
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    for g in GROUPS:
        print(f"{g}: {len(result[g])}")


if __name__ == "__main__":
    main()
