#!/usr/bin/env python3
"""Build compact sports pitch list for live simulated matches (offline, no network).

Inputs:
  - pipeline/source/osm_verde.json: Overpass extract (ODbL, OpenStreetMap contributors)
  - pipeline/source/osm_lugares.json way 473611576 (Estadio Hidalgo)

Output:
  - public/data/partidos.json: list of [sport, lng, lat, length_m, width_m, heading]
    plus optional 7th item "stadium" when the pitch lies inside Estadio Hidalgo.
    heading is compass degrees clockwise from North [0, 180) of the length axis.
"""
from __future__ import annotations

import json
import math
from collections import Counter
from pathlib import Path

from shapely.geometry import Polygon
from shapely.ops import unary_union

from clearance import Clearance, save_report

ROOT = Path(__file__).resolve().parent.parent
OSM_VERDE = ROOT / "pipeline" / "source" / "osm_verde.json"
LUGARES_LOCAL = ROOT / "pipeline" / "source" / "osm_lugares.json"
OUT_PATH = ROOT / "public" / "data" / "partidos.json"

ALLOWED_SPORTS = {"soccer", "futsal", "basketball", "tennis", "volleyball"}
STADIUM_WAY_ID = 473611576
MIN_FILL = 0.8
# No match where a building or a street takes more than this share of the pitch.
BLOCKED_SHARE = 0.03
EARTH_R = 6378137.0


def element_ring(el: dict, nodes_by_id: dict[int, tuple[float, float]]) -> list[tuple[float, float]]:
    geom = el.get("geometry")
    if isinstance(geom, list) and len(geom) >= 3:
        return [(float(g["lon"]), float(g["lat"])) for g in geom if "lon" in g and "lat" in g]
    coords: list[tuple[float, float]] = []
    for nid in el.get("nodes") or []:
        pt = nodes_by_id.get(nid)
        if pt is not None:
            coords.append(pt)
    return coords


def to_local_ring(coords: list[tuple[float, float]], lon0: float, lat0: float) -> list[tuple[float, float]]:
    kx = math.radians(1.0) * EARTH_R * math.cos(math.radians(lat0))
    ky = math.radians(1.0) * EARTH_R
    return [((lon - lon0) * kx, (lat - lat0) * ky) for lon, lat in coords]


def clean_polygon(poly: Polygon) -> Polygon | None:
    if poly.is_empty:
        return None
    if not poly.is_valid:
        fixed = poly.buffer(0)
        if fixed.is_empty:
            return None
        if fixed.geom_type == "MultiPolygon":
            fixed = max(fixed.geoms, key=lambda g: g.area)
        poly = fixed
    if poly.geom_type != "Polygon" or poly.area <= 1e-6:
        return None
    return poly


def find_stadium_polygon() -> Polygon | None:
    src = LUGARES_LOCAL
    if not src.exists():
        return None
    data = json.loads(src.read_text(encoding="utf-8"))
    elements = data.get("elements") or []
    nodes_by_id = {
        e["id"]: (float(e["lon"]), float(e["lat"]))
        for e in elements
        if e.get("type") == "node" and "lon" in e and "lat" in e
    }
    polys: list[Polygon] = []
    for el in elements:
        if el.get("type") == "way" and el.get("id") == STADIUM_WAY_ID:
            ring = element_ring(el, nodes_by_id)
            if len(ring) >= 3:
                p = clean_polygon(Polygon(ring))
                if p is not None:
                    polys.append(p)
    if not polys:
        return None
    merged = unary_union(polys)
    if merged.geom_type == "MultiPolygon":
        merged = max(merged.geoms, key=lambda g: g.area)
    return merged if isinstance(merged, Polygon) else None


def build() -> list[list]:
    verde = json.loads(OSM_VERDE.read_text(encoding="utf-8"))
    elements = verde.get("elements") or []
    nodes_by_id = {
        e["id"]: (float(e["lon"]), float(e["lat"]))
        for e in elements
        if e.get("type") == "node" and "lon" in e and "lat" in e
    }
    stadium = find_stadium_polygon()
    clear = Clearance()
    blocked: list[int] = []
    out: list[list] = []

    for el in elements:
        tags = el.get("tags") or {}
        if tags.get("leisure") != "pitch":
            continue
        sport = tags.get("sport")
        if sport not in ALLOWED_SPORTS:
            continue
        ring = element_ring(el, nodes_by_id)
        if len(ring) < 4:
            continue
        if ring[0] != ring[-1]:
            ring = ring + [ring[0]]
        lonlat_poly = Polygon(ring)
        if not lonlat_poly.is_valid:
            lonlat_poly = lonlat_poly.buffer(0)
        c = lonlat_poly.centroid
        lon0, lat0 = float(c.x), float(c.y)
        local_poly = clean_polygon(Polygon(to_local_ring(ring, lon0, lat0)))
        if local_poly is None:
            continue
        rect = local_poly.minimum_rotated_rectangle
        if rect.area <= 1e-6:
            continue
        fill = local_poly.area / rect.area
        if fill <= MIN_FILL:
            continue

        cs = list(rect.exterior.coords)[:4]
        dx0, dy0 = cs[1][0] - cs[0][0], cs[1][1] - cs[0][1]
        dx1, dy1 = cs[2][0] - cs[1][0], cs[2][1] - cs[1][1]
        l0, l1 = math.hypot(dx0, dy0), math.hypot(dx1, dy1)
        length_m = max(l0, l1)
        width_m = min(l0, l1)
        vx, vy = (dx0, dy0) if l0 >= l1 else (dx1, dy1)
        heading = math.degrees(math.atan2(vx, vy)) % 180.0
        heading_r = round(heading, 2)
        if heading_r >= 180.0:
            heading_r = 0.0

        kx = math.radians(1.0) * EARTH_R * math.cos(math.radians(lat0))
        ky = math.radians(1.0) * EARTH_R
        cx = sum(pt[0] for pt in cs) / 4.0
        cy = sum(pt[1] for pt in cs) / 4.0
        lng = round(lon0 + cx / kx, 6)
        lat = round(lat0 + cy / ky, 6)

        entry: list = [sport, lng, lat, round(length_m, 1), round(width_m, 1), heading_r]
        if stadium is not None and (stadium.covers(lonlat_poly) or stadium.contains(lonlat_poly.centroid)):
            entry.append("stadium")
        elif max(clear.shares(ring)) > BLOCKED_SHARE:
            blocked.append(el["id"])  # players would run into a wall or onto the street
            continue
        out.append(entry)

    save_report(no_match=blocked)
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    counts = Counter(e[0] for e in out)
    stadium_count = sum(1 for e in out if len(e) > 6 and e[6] == "stadium")
    print(f"wrote {len(out)} pitches -> {OUT_PATH} | by sport: {dict(counts)} | stadium flags: {stadium_count} | blocked: {len(blocked)}")
    for e in out:
        if len(e) > 6:
            print("stadium pitch:", e)
    return out


if __name__ == "__main__":
    build()
