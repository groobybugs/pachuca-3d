#!/usr/bin/env python3
"""Build public/data/parque.json from local OSM playgrounds, fountains and monuments.

Input (offline, no network):
  pipeline/source/osm_lugares.json
  Overpass `out tags geom`, © OpenStreetMap contributors, ODbL,
  osm3s.timestamp_osm_base 2026-12-25T02:54:49Z

Output:
  public/data/parque.json
  compact [[type, lng, lat, heading], ...] in source-element order

Used tags only:
  leisure=playground, amenity=fountain, historic=memorial|monument,
  man_made=obelisk, historic=wayside_cross, leisure=fitness_station

One element, one category. man_made=obelisk wins over historic=memorial
(way 1273979359 is both). Ways use the polygon centroid when it lies
inside, which it does for every used way in this extract. Nodes use the
OSM point.

Playgrounds emit slide, swing, climber, seesaw. Equipment and its heading
are representative: OSM has no kit inventory. Pieces sit inside the real
polygon and do not overlap when the polygon can hold the representative
footprints. The one playground node (no polygon) gets a representative
1.2 m east/north cluster around the node, documented in PARQUES.md.

heading is degrees clockwise from north. Point features use the OSM
direction tag when it is a finite number, otherwise 0. Playground pieces
share the polygon long-axis heading used to seat them. That heading is
not a survey.
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

from shapely.geometry import Point, Polygon

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_lugares.json"
OUT_PATH = ROOT / "public" / "data" / "parque.json"

LON0 = -98.7525
LAT0 = 20.1175
MERC_R = 6378137.0
COS0 = math.cos(math.radians(LAT0))

# Representative footprints (length along heading, width across), metres.
# Not surveyed. Mesh extents in src/parkPropsGeometry.ts match these.
FOOTPRINT = {
    "slide": (3.2, 0.8),
    "swing": (1.9, 2.5),
    "climber": (1.7, 1.7),
    "seesaw": (2.8, 0.6),
}
PIECE_ORDER = ("slide", "swing", "climber", "seesaw")
# Representative cluster for a playground stored as a node. Metres east, north.
NODE_OFFSET_M = 1.2
NODE_OFFSETS = {
    "slide": (NODE_OFFSET_M, NODE_OFFSET_M),
    "swing": (-NODE_OFFSET_M, NODE_OFFSET_M),
    "climber": (-NODE_OFFSET_M, -NODE_OFFSET_M),
    "seesaw": (NODE_OFFSET_M, -NODE_OFFSET_M),
}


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
    if tags.get("man_made") == "obelisk":
        return "obelisk"
    if tags.get("historic") == "wayside_cross":
        return "cross"
    if tags.get("amenity") == "fountain":
        return "fountain"
    if tags.get("leisure") == "playground":
        return "playground"
    if tags.get("leisure") == "fitness_station":
        return "gym"
    if tags.get("historic") in ("memorial", "monument"):
        return "bust"
    return None


def tagged_heading(tags: dict) -> float | None:
    raw = tags.get("direction")
    if raw is None:
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value):
        return None
    return value % 360.0


def closed_ring(geom: list[dict]) -> bool:
    if len(geom) < 4:
        return False
    a = geom[0]
    b = geom[-1]
    return abs(a["lat"] - b["lat"]) < 1e-7 and abs(a["lon"] - b["lon"]) < 1e-7


def local_polygon(geom: list[dict]) -> Polygon:
    ring = [to_local(pt["lon"], pt["lat"]) for pt in geom]
    poly = Polygon(ring)
    if not poly.is_valid:
        poly = poly.buffer(0)
    if poly.geom_type == "MultiPolygon":
        poly = max(poly.geoms, key=lambda part: part.area)
    return poly


def point_in_ring(lon: float, lat: float, geom: list[dict]) -> bool:
    inside = False
    j = len(geom) - 1
    for i in range(len(geom)):
        yi = geom[i]["lat"]
        xi = geom[i]["lon"]
        yj = geom[j]["lat"]
        xj = geom[j]["lon"]
        if (yi > lat) != (yj > lat) and lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def principal_heading(poly: Polygon) -> float:
    coords = list(poly.exterior.coords)
    cx = sum(pt[0] for pt in coords) / len(coords)
    cy = sum(pt[1] for pt in coords) / len(coords)
    sxx = syy = sxy = 0.0
    for x, y in coords:
        dx = x - cx
        dy = y - cy
        sxx += dx * dx
        syy += dy * dy
        sxy += dx * dy
    ang = 0.5 * math.atan2(2.0 * sxy, sxx - syy)
    return math.degrees(math.atan2(math.cos(ang), math.sin(ang))) % 360.0


def basis(heading: float) -> tuple[tuple[float, float], tuple[float, float]]:
    ang = math.radians(heading)
    forward = (math.sin(ang), math.cos(ang))
    right = (math.cos(ang), -math.sin(ang))
    return forward, right


def oriented_rect(cx: float, cy: float, length: float, width: float, heading: float) -> Polygon:
    forward, right = basis(heading)
    hl = length / 2.0
    hw = width / 2.0
    corners = []
    for su in (-1.0, 1.0):
        for sv in (-1.0, 1.0):
            corners.append(
                (
                    cx + forward[0] * su * hl + right[0] * sv * hw,
                    cy + forward[1] * su * hl + right[1] * sv * hw,
                )
            )
    # su/sv loop order is not a ring. Rebuild in ring order.
    ring = [
        (
            cx - forward[0] * hl - right[0] * hw,
            cy - forward[1] * hl - right[1] * hw,
        ),
        (
            cx + forward[0] * hl - right[0] * hw,
            cy + forward[1] * hl - right[1] * hw,
        ),
        (
            cx + forward[0] * hl + right[0] * hw,
            cy + forward[1] * hl + right[1] * hw,
        ),
        (
            cx - forward[0] * hl + right[0] * hw,
            cy - forward[1] * hl + right[1] * hw,
        ),
    ]
    return Polygon(ring)


def longest_run(poly: Polygon, origin: tuple[float, float], direction: tuple[float, float]) -> tuple[float, float] | None:
    step = 0.15
    limit = 80.0
    runs: list[list[float]] = []
    run: list[float] = []
    t = -limit
    while t <= limit:
        if poly.contains(Point(origin[0] + direction[0] * t, origin[1] + direction[1] * t)):
            run.append(t)
        elif run:
            runs.append(run)
            run = []
        t += step
    if run:
        runs.append(run)
    if not runs:
        return None
    best = max(runs, key=len)
    return best[0], best[-1]


def try_line(poly: Polygon, heading: float, scale: float) -> list[tuple[str, float, float]] | None:
    centroid = poly.centroid
    if not poly.contains(centroid):
        centroid = poly.representative_point()
    forward, _right = basis(heading)
    span = longest_run(poly, (centroid.x, centroid.y), forward)
    if span is None:
        return None
    t0, t1 = span
    gap = 0.3 * scale
    need = sum(FOOTPRINT[name][0] * scale for name in PIECE_ORDER) + gap * (len(PIECE_ORDER) - 1)
    if (t1 - t0) < need + 0.05:
        return None
    cursor = (t0 + t1) / 2.0 - need / 2.0
    placed: list[tuple[str, float, float]] = []
    rects: list[Polygon] = []
    for name in PIECE_ORDER:
        length = FOOTPRINT[name][0] * scale
        width = FOOTPRINT[name][1] * scale
        t = cursor + length / 2.0
        cursor += length + gap
        cx = centroid.x + forward[0] * t
        cy = centroid.y + forward[1] * t
        rect = oriented_rect(cx, cy, length, width, heading)
        if not poly.covers(rect):
            return None
        for other in rects:
            if rect.intersects(other) and rect.intersection(other).area > 0.002:
                return None
        rects.append(rect)
        placed.append((name, cx, cy))
    return placed


def try_grid(poly: Polygon, heading: float, span_u: float, span_v: float, scale: float) -> list[tuple[str, float, float]] | None:
    centroid = poly.centroid
    if not poly.contains(centroid):
        centroid = poly.representative_point()
    forward, right = basis(heading)
    slots = {
        "slide": (-span_u, -span_v),
        "swing": (span_u, -span_v),
        "climber": (-span_u, span_v),
        "seesaw": (span_u, span_v),
    }
    placed: list[tuple[str, float, float]] = []
    rects: list[Polygon] = []
    for name in PIECE_ORDER:
        su, sv = slots[name]
        length = FOOTPRINT[name][0] * scale
        width = FOOTPRINT[name][1] * scale
        cx = centroid.x + forward[0] * su + right[0] * sv
        cy = centroid.y + forward[1] * su + right[1] * sv
        rect = oriented_rect(cx, cy, length, width, heading)
        if not poly.covers(rect):
            return None
        for other in rects:
            if rect.intersects(other) and rect.intersection(other).area > 0.002:
                return None
        rects.append(rect)
        placed.append((name, cx, cy))
    return placed


def greedy_points(poly: Polygon) -> list[tuple[str, float, float]]:
    minx, miny, maxx, maxy = poly.bounds
    span = max(maxx - minx, maxy - miny, 1.0)
    step = min(0.35, max(0.12, span / 18.0))
    candidates: list[tuple[float, float, float]] = []
    x = minx + step * 0.5
    while x < maxx:
        y = miny + step * 0.5
        while y < maxy:
            pt = Point(x, y)
            if poly.contains(pt):
                candidates.append((poly.exterior.distance(pt), x, y))
            y += step
        x += step
    if len(candidates) < 4:
        rp = poly.representative_point()
        candidates.append((poly.exterior.distance(rp), rp.x, rp.y))
    candidates.sort(reverse=True)
    picked: list[tuple[str, float, float]] = []
    used: list[tuple[float, float]] = []
    for sep in (1.6, 1.2, 0.9, 0.6, 0.35):
        picked = []
        used = []
        pool = candidates
        for name in PIECE_ORDER:
            best = None
            best_score = -1.0
            for clearance, cx, cy in pool:
                if any(math.hypot(cx - ux, cy - uy) < sep for ux, uy in used):
                    continue
                mind = min((math.hypot(cx - ux, cy - uy) for ux, uy in used), default=sep)
                score = clearance * 3.0 + mind
                if score > best_score:
                    best_score = score
                    best = (cx, cy)
            if best is None:
                break
            picked.append((name, best[0], best[1]))
            used.append(best)
        if len(picked) == 4:
            return picked
    raise RuntimeError("could not place 4 interior playground points")


def place_in_polygon(poly: Polygon) -> tuple[list[tuple[str, float, float]], float, str]:
    heading = principal_heading(poly)
    headings = (heading, (heading + 90.0) % 360.0)
    for scale in (1.0, 0.85, 0.7, 0.55, 0.4):
        for face in headings:
            placed = try_line(poly, face, scale)
            if placed:
                return placed, face, f"line:{scale:.2f}"
            for span_u, span_v in ((2.0, 1.15), (1.55, 0.9), (1.15, 0.7), (0.8, 0.5)):
                placed = try_grid(poly, face, span_u, span_v, scale)
                if placed:
                    return placed, face, f"grid:{scale:.2f}"
    placed = greedy_points(poly)
    return placed, heading, "greedy"


def emit_point(rows: list, kind: str, lon: float, lat: float, heading: float) -> None:
    rows.append([kind, qcoord(lon), qcoord(lat), qheading(heading)])


def emit_playground_node(rows: list, lon: float, lat: float) -> None:
    east0, north0 = to_local(lon, lat)
    for name in PIECE_ORDER:
        de, dn = NODE_OFFSETS[name]
        olon, olat = to_lonlat(east0 + de, north0 + dn)
        heading = math.degrees(math.atan2(de, dn)) % 360.0
        emit_point(rows, name, olon, olat, heading)


def emit_playground_way(rows: list, geom: list[dict], notes: list[str], element_id: int) -> None:
    if not closed_ring(geom):
        # This extract has none. Fall back to the vertex centroid plus the node cluster.
        lon = sum(pt["lon"] for pt in geom) / len(geom)
        lat = sum(pt["lat"] for pt in geom) / len(geom)
        emit_playground_node(rows, lon, lat)
        notes.append(f"way {element_id} open, node-cluster fallback")
        return
    poly = local_polygon(geom)
    placed, heading, how = place_in_polygon(poly)
    by_name = {name: (x, y) for name, x, y in placed}
    for name in PIECE_ORDER:
        x, y = by_name[name]
        lon, lat = to_lonlat(x, y)
        lon = qcoord(lon)
        lat = qcoord(lat)
        if not point_in_ring(lon, lat, geom):
            raise RuntimeError(f"playground {element_id} {name} left the polygon after quantize")
        emit_point(rows, name, lon, lat, heading)
    notes.append(f"way {element_id} {how} heading {qheading(heading)}")


def way_centroid_lonlat(geom: list[dict]) -> tuple[float, float]:
    poly = Polygon([(pt["lon"], pt["lat"]) for pt in geom])
    if not poly.is_valid:
        poly = poly.buffer(0)
    if poly.geom_type == "MultiPolygon":
        poly = max(poly.geoms, key=lambda part: part.area)
    centroid = poly.centroid
    if not poly.contains(centroid):
        centroid = poly.representative_point()
    return (float(centroid.x), float(centroid.y))


def main() -> int:
    data = json.loads(OSM_PATH.read_text())
    rows: list = []
    notes: list[str] = []
    counts = {name: 0 for name in ("playground", "fountain", "bust", "obelisk", "cross", "gym")}
    for element in data["elements"]:
        tags = element.get("tags") or {}
        kind = classify(tags)
        if kind is None:
            continue
        counts[kind] += 1
        if kind == "playground":
            if element["type"] == "node":
                emit_playground_node(rows, float(element["lon"]), float(element["lat"]))
                notes.append(f"node {element.get('id')} representative cluster")
            elif element["type"] == "way" and element.get("geometry"):
                emit_playground_way(rows, element["geometry"], notes, int(element.get("id") or 0))
            else:
                raise RuntimeError(f"playground {element.get('id')} has no geometry")
            continue
        heading = tagged_heading(tags)
        if heading is None:
            heading = 0.0
        if element["type"] == "node":
            emit_point(rows, kind, float(element["lon"]), float(element["lat"]), heading)
        elif element["type"] == "way" and element.get("geometry"):
            lon, lat = way_centroid_lonlat(element["geometry"])
            emit_point(rows, kind, lon, lat, heading)
        else:
            raise RuntimeError(f"{kind} {element.get('id')} has no geometry")

    OUT_PATH.write_text(json.dumps(rows, separators=(",", ":")) + "\n")
    piece_counts: dict[str, int] = {}
    for row in rows:
        piece_counts[row[0]] = piece_counts.get(row[0], 0) + 1
    print(f"elements {counts}")
    print(f"rows {len(rows)} pieces {piece_counts}")
    for note in notes:
        print(note)
    expected_rows = counts["playground"] * 4 + counts["fountain"] + counts["bust"] + counts["obelisk"] + counts["cross"] + counts["gym"]
    if len(rows) != expected_rows:
        print(f"row mismatch {len(rows)} != {expected_rows}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
