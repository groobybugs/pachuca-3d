#!/usr/bin/env python3
"""Build public/data/mobiliario.json from local OSM nodes and city.pmtiles.

Inputs (offline, no network):
  - pipeline/source/osm_lugares.json
    Overpass `out tags geom`, © OpenStreetMap contributors, ODbL,
    osm3s.timestamp_osm_base 2026-12-25T02:54:49Z
  - public/data/city.pmtiles
    z16 layers `roads` (heading + edge) and `buildings` (exclusion)

Output:
  - public/data/mobiliario.json
    compact [[type, lng, lat, heading], ...] in source-node order

Only nodes. Ways and relations are ignored even if they carry the same tags
(this extract has way historic=monument, historic=memorial and amenity=fountain;
they are not points and are not invented as centroids).

Heading is the tangent of the nearest z16 road, degrees clockwise from north.
traffic_signals and bus_stop are moved toward that road's edge, at most 6 m.
Every output point is kept outside building footprints (0.6 m clearance).
If the OSM node itself sits inside a footprint, it is nudged to the nearest
clear sample. That escape can exceed 6 m; the 6 m cap applies to the
road-edge shift, not to leaving a building. Road half-widths below are
representative carriageway assumptions, not surveyed widths.
"""
from __future__ import annotations

import gzip
import json
import math
import mmap
from collections import Counter
from pathlib import Path

import mapbox_vector_tile
from pmtiles.reader import all_tiles
from shapely.geometry import LineString, Point, Polygon
from shapely.strtree import STRtree

from clearance import Clearance

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_lugares.json"
PMTILES_PATH = ROOT / "public" / "data" / "city.pmtiles"
OUT_PATH = ROOT / "public" / "data" / "mobiliario.json"

LON0 = -98.7525
LAT0 = 20.1175
MERC_R = 6378137.0
COS0 = math.cos(math.radians(LAT0))
# A clear spot is looked for up to this far; beyond it the object is left out.
CLEAR_REACH_M = 14.0
EDGE_SHIFT_MAX_M = 6.0
BUILDING_CLEARANCE_M = 0.6
# Representative half-widths (m) by PMTiles road class. Not surveyed.
ROAD_HALF_WIDTH = {
    "motorway": 5.5,
    "motorway_link": 4.5,
    "trunk": 5.5,
    "trunk_link": 4.5,
    "primary": 5.0,
    "primary_link": 4.0,
    "secondary": 4.0,
    "secondary_link": 3.2,
    "tertiary": 3.2,
    "tertiary_link": 2.6,
    "residential": 2.4,
    "living_street": 2.4,
    "living_street_area": 2.4,
    "unclassified": 2.4,
    "road": 2.4,
    "service": 1.8,
    "services": 1.8,
    "pedestrian": 1.4,
    "footway": 0.9,
    "cycleway": 0.9,
    "path": 0.9,
    "steps": 0.9,
    "track": 1.5,
    "platform": 0.8,
    "busway": 2.4,
    "construction": 1.2,
    "ladder": 0.8,
}
EDGE_TYPES = frozenset({"traffic_signals", "bus_stop"})


def to_local(lon: float, lat: float) -> tuple[float, float]:
    x = math.radians(lon - LON0) * MERC_R * COS0
    y = math.radians(lat - LAT0) * MERC_R
    return (x, y)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    lon = LON0 + math.degrees(x / (MERC_R * COS0))
    lat = LAT0 + math.degrees(y / MERC_R)
    return (lon, lat)


def qcoord(value: float) -> float:
    return float(f"{value:.7f}")


def qheading(value: float) -> float:
    heading = float(f"{(value % 360.0):.1f}")
    if heading >= 360.0:
        return 0.0
    return heading


def classify(tags: dict) -> str | None:
    if tags.get("highway") == "traffic_signals":
        return "traffic_signals"
    if tags.get("highway") == "bus_stop":
        return "bus_stop"
    if tags.get("highway") == "street_lamp":
        return "street_lamp"
    if tags.get("amenity") == "bench":
        return "bench"
    if tags.get("amenity") == "fountain":
        return "fountain"
    if tags.get("historic") == "memorial":
        return "memorial"
    if tags.get("historic") == "monument":
        return "monument"
    return None


def decode_z16() -> tuple[list[Polygon], list[tuple[LineString, str]]]:
    """Decode building footprints and road centrelines at z16, local metres."""
    handle = open(PMTILES_PATH, "rb")
    mm = mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)

    def get_bytes(off: int, length: int) -> bytes:
        return mm[off : off + length]

    buildings: list[Polygon] = []
    roads: list[tuple[LineString, str]] = []

    def px_ll(z: int, x: int, y: int, px: float, py: float, ext: float) -> tuple[float, float]:
        n = 2**z
        lon = (x + px / ext) / n * 360.0 - 180.0
        lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * (y + py / ext) / n))))
        return to_local(lon, lat)

    def conv(obj, z: int, x: int, y: int, ext: float):
        if isinstance(obj, list) and obj and isinstance(obj[0], (int, float)):
            return px_ll(z, x, y, obj[0], obj[1], ext)
        return [conv(v, z, x, y, ext) for v in obj]

    def add_poly(poly: Polygon) -> None:
        if poly.is_empty:
            return
        if poly.geom_type == "Polygon":
            if poly.area > 0.05:
                buildings.append(poly)
            return
        if poly.geom_type in ("MultiPolygon", "GeometryCollection"):
            for part in poly.geoms:
                if part.geom_type == "Polygon":
                    add_poly(part)

    for (z, _x, _y), raw in all_tiles(get_bytes):
        if z != 16:
            continue
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        decoded = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
        if "buildings" in decoded:
            ext = decoded["buildings"]["extent"]
            for feature in decoded["buildings"]["features"]:
                geom = feature["geometry"]
                polys = (
                    [geom["coordinates"]]
                    if geom["type"] == "Polygon"
                    else geom["coordinates"]
                    if geom["type"] == "MultiPolygon"
                    else []
                )
                for poly in polys:
                    rings = [conv(ring, z, _x, _y, ext) for ring in poly]
                    try:
                        polygon = Polygon(rings[0], rings[1:])
                        if not polygon.is_valid:
                            polygon = polygon.buffer(0)
                        add_poly(polygon)
                    except Exception:
                        continue
        if "roads" in decoded:
            ext = decoded["roads"]["extent"]
            for feature in decoded["roads"]["features"]:
                geom = feature["geometry"]
                lines = (
                    [geom["coordinates"]]
                    if geom["type"] == "LineString"
                    else geom["coordinates"]
                    if geom["type"] == "MultiLineString"
                    else []
                )
                cls = str((feature.get("properties") or {}).get("class", ""))
                for line in lines:
                    pts = conv(line, z, _x, _y, ext)
                    if len(pts) < 2:
                        continue
                    try:
                        ls = LineString(pts)
                    except Exception:
                        continue
                    if ls.length >= 0.4:
                        roads.append((ls, cls))
    mm.close()
    handle.close()
    return buildings, roads


def clamp_toward(origin: Point, target: Point, max_m: float) -> Point:
    dx = target.x - origin.x
    dy = target.y - origin.y
    dist = math.hypot(dx, dy)
    if dist <= max_m or dist == 0.0:
        return target
    scale = max_m / dist
    return Point(origin.x + dx * scale, origin.y + dy * scale)


def road_frame(line: LineString, pt: Point) -> tuple[Point, float, float, float]:
    dist = float(line.project(pt))
    closest = line.interpolate(dist)
    eps = min(0.75, max(line.length * 0.25, 0.05))
    a = line.interpolate(max(0.0, dist - eps))
    b = line.interpolate(min(line.length, dist + eps))
    dx = b.x - a.x
    dy = b.y - a.y
    norm = math.hypot(dx, dy)
    if norm < 1e-6:
        coords = list(line.coords)
        dx = coords[-1][0] - coords[0][0]
        dy = coords[-1][1] - coords[0][1]
        norm = math.hypot(dx, dy) or 1.0
    dx /= norm
    dy /= norm
    heading = math.degrees(math.atan2(dx, dy)) % 360.0
    return closest, dx, dy, heading


def main() -> None:
    osm = json.loads(OSM_PATH.read_text(encoding="utf-8"))
    timestamp = ((osm.get("osm3s") or {}).get("timestamp_osm_base"))
    if timestamp != "2026-12-25T02:54:49Z":
        raise SystemExit(f"unexpected OSM timestamp: {timestamp}")

    nodes: list[tuple[str, float, float]] = []
    for element in osm.get("elements") or []:
        if element.get("type") != "node":
            continue
        kind = classify(element.get("tags") or {})
        if kind is None:
            continue
        lon = element.get("lon")
        lat = element.get("lat")
        if not isinstance(lon, (int, float)) or not isinstance(lat, (int, float)):
            continue
        if not math.isfinite(lon) or not math.isfinite(lat):
            continue
        nodes.append((kind, float(lon), float(lat)))

    print(f"decoding city.pmtiles z16 ({len(nodes)} furniture nodes)...", flush=True)
    buildings, roads = decode_z16()
    if not roads:
        raise SystemExit("no z16 roads in city.pmtiles")
    print(f"buildings={len(buildings)} roads={len(roads)}", flush=True)

    building_geoms = buildings
    building_tree = STRtree(building_geoms)
    road_geoms = [line for line, _cls in roads]
    road_tree = STRtree(road_geoms)

    def hits_building(pt: Point, clearance: float = BUILDING_CLEARANCE_M) -> bool:
        probe = pt.buffer(clearance)
        for idx in building_tree.query(probe):
            if building_geoms[int(idx)].intersects(probe):
                return True
        return False

    def nearest_road(pt: Point) -> tuple[LineString, str]:
        idx = int(road_tree.nearest(pt))
        return roads[idx]

    def escape(origin: Point, preferred: list[Point]) -> Point:
        for candidate in preferred:
            if not hits_building(candidate):
                return candidate
        for radius in (0.8, 1.5, 2.5, 4.0, 6.0, 8.0, 12.0, 16.0, 22.0, 30.0, 40.0):
            steps = max(12, int(radius * 6))
            for step in range(steps):
                ang = (step / steps) * (2.0 * math.pi)
                candidate = Point(origin.x + math.cos(ang) * radius, origin.y + math.sin(ang) * radius)
                if not hits_building(candidate):
                    return candidate
        raise SystemExit(f"no building-clear point near {to_lonlat(origin.x, origin.y)}")

    clear = Clearance()
    omitted: Counter = Counter()
    rows: list[list] = []
    edge_shifts: list[float] = []
    escapes = 0
    unknown_classes: set[str] = set()
    for kind, lon, lat in nodes:
        origin = Point(to_local(lon, lat))
        line, cls = nearest_road(origin)
        half = ROAD_HALF_WIDTH.get(cls)
        if half is None:
            unknown_classes.add(cls)
            half = 2.4
        closest, tx, ty, heading = road_frame(line, origin)
        vx = origin.x - closest.x
        vy = origin.y - closest.y
        cross = tx * vy - ty * vx
        if math.hypot(vx, vy) < 0.05:
            primary = (ty, -tx)  # right of travel; right-hand traffic default
        elif cross >= 0.0:
            primary = (-ty, tx)
        else:
            primary = (ty, -tx)
        secondary = (ty, -tx) if primary == (-ty, tx) else (-ty, tx)

        placed = origin
        if kind in EDGE_TYPES:
            preferred: list[Point] = []
            for side in (primary, secondary):
                for extra in (0.0, 0.45, 0.9, 1.4):
                    target = Point(
                        closest.x + side[0] * (half + extra),
                        closest.y + side[1] * (half + extra),
                    )
                    preferred.append(clamp_toward(origin, target, EDGE_SHIFT_MAX_M))
                for along in (-4.0, -2.0, 2.0, 4.0):
                    base = Point(closest.x + tx * along, closest.y + ty * along)
                    target = Point(base.x + side[0] * (half + 0.45), base.y + side[1] * (half + 0.45))
                    preferred.append(clamp_toward(origin, target, EDGE_SHIFT_MAX_M))
            if not hits_building(origin):
                preferred.append(origin)
            placed = escape(origin, preferred)
            shift = math.hypot(placed.x - origin.x, placed.y - origin.y)
            edge_shifts.append(shift)
            if shift > EDGE_SHIFT_MAX_M + 0.05:
                escapes += 1
        elif hits_building(origin):
            placed = escape(origin, [])
            escapes += 1

        out_lon, out_lat = to_lonlat(placed.x, placed.y)
        # The nearest street is not the only one: at crossings and on dual carriageways the spot
        # may be on another one's asphalt. Look for the closest clear spot, or leave it out.
        spot = clear.nearest_free(out_lon, out_lat, CLEAR_REACH_M)
        if spot is None:
            omitted[kind] += 1
            continue
        out_lon, out_lat = spot
        rows.append([kind, qcoord(out_lon), qcoord(out_lat), qheading(heading)])

    inside = 0
    for kind, lon, lat, _heading in rows:
        if hits_building(Point(to_local(lon, lat)), 0.05):
            inside += 1
            print(f"inside {kind} {lon} {lat}", flush=True)
    if inside:
        raise SystemExit(f"{inside} output points still inside buildings")

    OUT_PATH.write_text(json.dumps(rows, separators=(",", ":"), ensure_ascii=True) + "\n", encoding="utf-8")
    counts = Counter(row[0] for row in rows)
    max_edge = max(edge_shifts) if edge_shifts else 0.0
    over = sum(1 for s in edge_shifts if s > EDGE_SHIFT_MAX_M + 0.05)
    print(
        json.dumps(
            {
                "rows": len(rows),
                "omitted_no_clear_spot": dict(omitted),
                "counts": dict(counts),
                "edge_shifted": len(edge_shifts),
                "max_edge_shift_m": round(max_edge, 3),
                "edge_shifts_over_6m": over,
                "building_escapes": escapes,
                "unknown_road_classes": sorted(unknown_classes),
                "inside_buildings": inside,
            },
            sort_keys=True,
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
