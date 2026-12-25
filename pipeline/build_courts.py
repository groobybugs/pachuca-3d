#!/usr/bin/env python3
"""White court markings and representative goals/hoops from OSM pitches.

Input (offline): pipeline/source/osm_verde.json — leisure=pitch ways.
Output: public/data/canchas.json

  {"lines": [[[lng, lat], ...], ...], "props": [["goal"|"hoop", lng, lat, heading], ...]}

The border of every pitch is the real OSM ring. Internal lines exist only when the
pitch is roughly rectangular (area / minimum-rotated-rectangle > 0.8) and the sport
is soccer, basketball, tennis or volleyball. Those lines use representative
proportions (not surveyed measurements) scaled to that pitch's length and width,
then clipped to the real polygon.

Goals (soccer, futsal) and hoops (basketball) sit at both ends of the long axis.
Their positions and the painted layout are representative: this extract has no
goal or hoop nodes and no measured line dimensions.
"""
from __future__ import annotations

import gzip
import json
import math
from collections import Counter
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon
from shapely.validation import make_valid

from clearance import Clearance, save_report

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_verde.json"
OUT_PATH = ROOT / "public" / "data" / "canchas.json"

LON0 = -98.7525
LAT0 = 20.1175
MERC_R = 6378137.0
COS0 = math.cos(math.radians(LAT0))
FILL_MIN = 0.8
GZIP_MAX = 120 * 1024
# Pitches with more than this share under a building are not painted.
COVERED_SHARE = 0.35

# Representative proportions. Not measured on these pitches.
SOCCER_L, SOCCER_W = 105.0, 68.0
SOCCER_CIRCLE = 9.15
SOCCER_PEN_D, SOCCER_PEN_W = 16.5, 40.32
SOCCER_GOAL_D, SOCCER_GOAL_W = 5.5, 18.32
BB_L, BB_W = 28.0, 15.0
BB_CIRCLE = 1.8
BB_KEY_D, BB_KEY_W = 5.8, 4.9
TENNIS_L, TENNIS_W = 23.77, 10.97
TENNIS_SERVICE = 6.40
TENNIS_SINGLES = 8.23
VOLLEY_L = 18.0
VOLLEY_ATTACK = 3.0

MARK_SPORTS = {"soccer", "basketball", "tennis", "volleyball"}
GOAL_SPORTS = {"soccer", "futsal"}
HOOP_SPORTS = {"basketball"}


def to_local(lon: float, lat: float) -> tuple[float, float]:
    x = math.radians(lon - LON0) * MERC_R * COS0
    y = math.radians(lat - LAT0) * MERC_R
    return (x, y)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    lon = LON0 + math.degrees(x / (MERC_R * COS0))
    lat = LAT0 + math.degrees(y / MERC_R)
    return (lon, lat)


def heading_toward(frm: tuple[float, float], to: tuple[float, float]) -> float:
    h = math.degrees(math.atan2(to[0] - frm[0], to[1] - frm[1])) % 360.0
    h = round(h, 1)
    if h == 360.0 or h == -0.0:
        h = 0.0
    return h


def circle(radius: float, n: int = 12) -> list[tuple[float, float]]:
    pts = []
    for i in range(n + 1):
        a = 2.0 * math.pi * i / n
        pts.append((radius * math.cos(a), radius * math.sin(a)))
    return pts


def u_shape(sign: float, length: float, depth: float, width: float) -> list[tuple[float, float]]:
    a0 = sign * length / 2.0
    a1 = sign * (length / 2.0 - depth)
    h = width / 2.0
    return [(a0, -h), (a1, -h), (a1, h), (a0, h)]


def soccer_template(length: float, width: float) -> list[list[tuple[float, float]]]:
    lines = [[(0.0, -width / 2.0), (0.0, width / 2.0)]]
    radius = min(SOCCER_CIRCLE * min(length / SOCCER_L, width / SOCCER_W), min(length, width) * 0.46)
    if radius >= 0.6:
        lines.append(circle(radius))
    pen_d = min(SOCCER_PEN_D / SOCCER_L * length, length * 0.46)
    pen_w = min(SOCCER_PEN_W / SOCCER_W * width, width * 0.96)
    goal_d = min(SOCCER_GOAL_D / SOCCER_L * length, pen_d * 0.85)
    goal_w = min(SOCCER_GOAL_W / SOCCER_W * width, pen_w * 0.85)
    if pen_d >= 0.8 and pen_w >= 1.0:
        lines.append(u_shape(1.0, length, pen_d, pen_w))
        lines.append(u_shape(-1.0, length, pen_d, pen_w))
    if goal_d >= 0.4 and goal_w >= 0.6:
        lines.append(u_shape(1.0, length, goal_d, goal_w))
        lines.append(u_shape(-1.0, length, goal_d, goal_w))
    return lines


def basketball_template(length: float, width: float) -> list[list[tuple[float, float]]]:
    lines = [[(0.0, -width / 2.0), (0.0, width / 2.0)]]
    radius = min(BB_CIRCLE * min(length / BB_L, width / BB_W), min(length, width) * 0.45)
    if radius >= 0.35:
        lines.append(circle(radius))
    key_d = min(BB_KEY_D / BB_L * length, length * 0.45)
    key_w = min(BB_KEY_W / BB_W * width, width * 0.85)
    if key_d >= 0.4 and key_w >= 0.4:
        lines.append(u_shape(1.0, length, key_d, key_w))
        lines.append(u_shape(-1.0, length, key_d, key_w))
    return lines


def tennis_template(length: float, width: float) -> list[list[tuple[float, float]]]:
    service = min(TENNIS_SERVICE / TENNIS_L * length, length * 0.45)
    singles = min(TENNIS_SINGLES / TENNIS_W * width, width * 0.96)
    half = singles / 2.0
    return [
        [(0.0, -width / 2.0), (0.0, width / 2.0)],
        [(service, -half), (service, half)],
        [(-service, -half), (-service, half)],
        [(service, 0.0), (-service, 0.0)],
    ]


def volleyball_template(length: float, width: float) -> list[list[tuple[float, float]]]:
    attack = min(VOLLEY_ATTACK / VOLLEY_L * length, length * 0.45)
    return [
        [(0.0, -width / 2.0), (0.0, width / 2.0)],
        [(attack, -width / 2.0), (attack, width / 2.0)],
        [(-attack, -width / 2.0), (-attack, width / 2.0)],
    ]


def frame_of(poly: Polygon) -> tuple[tuple[float, float], float, float, tuple[float, float], tuple[float, float], float]:
    mrr = poly.minimum_rotated_rectangle
    coords = list(mrr.exterior.coords)
    edges = []
    for i in range(4):
        dx = coords[i + 1][0] - coords[i][0]
        dy = coords[i + 1][1] - coords[i][1]
        edges.append((math.hypot(dx, dy), dx, dy))
    edges.sort(key=lambda e: e[0], reverse=True)
    length = edges[0][0]
    width = edges[2][0]
    dx, dy = edges[0][1], edges[0][2]
    if width > length:
        length, width = width, length
        dx, dy = edges[2][1], edges[2][2]
    norm = math.hypot(dx, dy) or 1.0
    u = (dx / norm, dy / norm)
    v = (u[1], -u[0])
    centre_pt = mrr.centroid
    if not poly.covers(centre_pt):
        centre_pt = poly.representative_point()
    centre = (centre_pt.x, centre_pt.y)
    fill = poly.area / mrr.area if mrr.area else 0.0
    return centre, length, width, u, v, fill


def iter_lines(geom) -> list[list[tuple[float, float]]]:
    if geom.is_empty:
        return []
    kind = geom.geom_type
    if kind == "LineString":
        coords = list(geom.coords)
        if len(coords) >= 2 and geom.length >= 0.3:
            return [coords]
        return []
    if kind == "MultiLineString":
        out: list[list[tuple[float, float]]] = []
        for part in geom.geoms:
            out.extend(iter_lines(part))
        return out
    if kind == "GeometryCollection":
        out = []
        for part in geom.geoms:
            out.extend(iter_lines(part))
        return out
    return []


def pull_inside(x: float, y: float, poly: Polygon) -> tuple[float, float]:
    pt = Point(x, y)
    if poly.covers(pt):
        return (x, y)
    if pt.distance(poly) <= 0.02:
        return (x, y)
    nearest = poly.boundary.interpolate(poly.boundary.project(pt))
    centre = poly.centroid
    vx, vy = centre.x - nearest.x, centre.y - nearest.y
    norm = math.hypot(vx, vy) or 1.0
    nx, ny = nearest.x + vx / norm * 0.05, nearest.y + vy / norm * 0.05
    if poly.covers(Point(nx, ny)):
        return (nx, ny)
    return (nearest.x, nearest.y)


def to_lnglat_line(coords: list[tuple[float, float]], poly: Polygon) -> list[list[float]] | None:
    out: list[list[float]] = []
    for x, y in coords:
        x, y = pull_inside(x, y, poly)
        lon, lat = to_lonlat(x, y)
        pt = [round(lon, 7), round(lat, 7)]
        if not out or out[-1] != pt:
            out.append(pt)
    if len(out) < 2:
        return None
    return out


def clip_template(
    template: list[list[tuple[float, float]]],
    poly: Polygon,
    centre: tuple[float, float],
    u: tuple[float, float],
    v: tuple[float, float],
) -> list[list[list[float]]]:
    emitted: list[list[list[float]]] = []
    for raw in template:
        local = []
        for along, across in raw:
            local.append((
                centre[0] + along * u[0] + across * v[0],
                centre[1] + along * u[1] + across * v[1],
            ))
        if len(local) < 2:
            continue
        inter = LineString(local).intersection(poly)
        for part in iter_lines(inter):
            line = to_lnglat_line(part, poly)
            if line:
                emitted.append(line)
    return emitted


def central_span(poly: Polygon, centre: tuple[float, float], u: tuple[float, float]) -> LineString | None:
    far = 500.0
    axis = LineString([
        (centre[0] - u[0] * far, centre[1] - u[1] * far),
        (centre[0] + u[0] * far, centre[1] + u[1] * far),
    ])
    inter = axis.intersection(poly)
    parts: list[LineString] = []
    if inter.geom_type == "LineString":
        parts = [inter]
    elif inter.geom_type == "MultiLineString":
        parts = [g for g in inter.geoms if g.geom_type == "LineString"]
    elif inter.geom_type == "GeometryCollection":
        parts = [g for g in inter.geoms if g.geom_type == "LineString"]
    if not parts:
        return None
    here = Point(centre)
    return min(parts, key=lambda g: g.distance(here))


def place_prop(
    poly: Polygon,
    span: LineString,
    from_start: bool,
    inset: float,
) -> tuple[float, float] | None:
    length = span.length
    if length < 4.0:
        return None
    dist = min(inset, length * 0.18)
    if dist < 0.2:
        return None
    along = dist if from_start else length - dist
    pt = span.interpolate(along)
    if not poly.covers(pt):
        for extra in (0.15, 0.4, 0.8, 1.2):
            trial = min(dist + extra, length * 0.22)
            along = trial if from_start else length - trial
            cand = span.interpolate(along)
            if poly.covers(cand):
                pt = cand
                break
        else:
            return None
    return (pt.x, pt.y)


def border_line(element: dict) -> list[list[float]] | None:
    ring: list[list[float]] = []
    for pt in element["geometry"]:
        pair = [pt["lon"], pt["lat"]]
        if not ring or ring[-1] != pair:
            ring.append(pair)
    if len(ring) >= 2 and ring[0] != ring[-1]:
        ring.append(ring[0])
    if len(ring) < 4:
        return None
    return ring


def as_polygon(element: dict) -> Polygon | None:
    coords = [to_local(pt["lon"], pt["lat"]) for pt in element["geometry"]]
    if len(coords) < 4:
        return None
    poly = Polygon(coords)
    if not poly.is_valid:
        poly = make_valid(poly)
    if poly.geom_type == "MultiPolygon":
        poly = max(poly.geoms, key=lambda g: g.area)
    if poly.is_empty or poly.geom_type != "Polygon" or poly.area <= 1.0:
        return None
    return poly


def max_outside(line: list[list[float]], poly: Polygon) -> float:
    worst = 0.0
    for lon, lat in line:
        pt = Point(to_local(lon, lat))
        if poly.covers(pt):
            continue
        worst = max(worst, pt.distance(poly))
    return worst


def main() -> None:
    raw = json.loads(OSM_PATH.read_text())
    clear = Clearance()
    covered: list[int] = []
    cut: list[int] = []
    no_props: list[int] = []
    pitches = [
        el for el in raw["elements"]
        if el.get("type") == "way" and (el.get("tags") or {}).get("leisure") == "pitch" and el.get("geometry")
    ]
    lines: list[list[list[float]]] = []
    props: list[list[object]] = []
    by_sport = Counter()
    rect_by_sport = Counter()
    mark_by_sport = Counter()
    prop_by_sport = Counter()
    worst = 0.0
    dropped = 0

    for el in pitches:
        sport = ((el.get("tags") or {}).get("sport") or "").strip().lower()
        by_sport[sport or "none"] += 1
        poly = as_polygon(el)
        border = border_line(el)
        if poly is None or border is None:
            dropped += 1
            continue
        in_building, on_asphalt = clear.shares([(p["lon"], p["lat"]) for p in el["geometry"]])
        if in_building > COVERED_SHARE:
            covered.append(el["id"])  # roofed, or built over since it was mapped: the building hides it
            continue
        first_line = len(lines)
        lines.append(border)
        worst = max(worst, max_outside(border, poly))

        centre, length, width, u, v, fill = frame_of(poly)
        rectangular = fill > FILL_MIN and length >= 6.0 and width >= 4.0
        if rectangular:
            rect_by_sport[sport or "none"] += 1
        if rectangular and sport in MARK_SPORTS:
            if sport == "soccer":
                template = soccer_template(length, width)
            elif sport == "basketball":
                template = basketball_template(length, width)
            elif sport == "tennis":
                template = tennis_template(length, width)
            else:
                template = volleyball_template(length, width)
            painted = clip_template(template, poly, centre, u, v)
            for line in painted:
                worst = max(worst, max_outside(line, poly))
            lines.extend(painted)
            mark_by_sport[sport] += 1
        if in_building > 0 or on_asphalt > 0:
            cut.append(el["id"])
            lines[first_line:] = [part for line in lines[first_line:] for part in clear.clip(line)]

        kind = "goal" if sport in GOAL_SPORTS else "hoop" if sport in HOOP_SPORTS else ""
        if not kind:
            continue
        span = central_span(poly, centre, u)
        if span is None:
            continue
        inset = 0.4 if kind == "goal" else min(2.2, max(1.2, 1.575 * (length / BB_L)))
        inset = min(inset, span.length * 0.12)
        ends = (
            place_prop(poly, span, True, inset),
            place_prop(poly, span, False, inset),
        )
        if ends[0] is None or ends[1] is None:
            continue
        if not all(clear.free(*to_lonlat(end[0], end[1]), wall_m=0.2, kerb_m=0.2) for end in ends):
            no_props.append(el["id"])
            continue
        for i, end in enumerate(ends):
            other = ends[1 - i]
            assert end is not None and other is not None
            lon, lat = to_lonlat(end[0], end[1])
            heading = heading_toward(end, other)
            props.append([kind, round(lon, 7), round(lat, 7), heading])
            worst = max(worst, max_outside([[lon, lat]], poly))
        prop_by_sport[sport] += 2

    payload = {"lines": lines, "props": props}
    text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(text)
    gz = gzip.compress(text.encode(), compresslevel=9)
    print("pitches", len(pitches), "dropped", dropped)
    print("covered by buildings", len(covered), "cut", len(cut), "without goals or hoops", len(no_props))
    save_report(covered=covered, cut=cut, no_props=no_props)
    print("sports", dict(by_sport))
    print("rectangular", dict(rect_by_sport))
    print("marked", dict(mark_by_sport))
    print("props", dict(prop_by_sport), "n", len(props))
    print("lines", len(lines))
    print("bytes", len(text.encode()), "gzip", len(gz))
    print("max_outside_m", round(worst, 4))
    if worst > 0.25:
        raise SystemExit(f"marking outside polygon by {worst:.3f} m")
    if len(gz) >= GZIP_MAX:
        raise SystemExit(f"gzip {len(gz)} >= {GZIP_MAX}")
    if len(pitches) != 319:
        raise SystemExit(f"expected 319 pitches, got {len(pitches)}")


if __name__ == "__main__":
    main()
