#!/usr/bin/env python3
"""Build airport ground polygons and painted markings from OSM Overpass data.

Offline input:
  - pipeline/source/osm_aeropuerto.json: Overpass 'out tags geom' (© OpenStreetMap contributors, ODbL)

Output:
  - public/data/aeropuerto.geojson: compact FeatureCollection, Polygon features only,
    properties limited to {"kind": ...}, coordinates rounded to 6 decimals, < 25 KB gzip.

Kinds:
  field     aerodrome polygon (OSM way 100215707)
  runway    runway centre line (OSM way 100215688) buffered to 25 m total width, flat caps
  apron     apron polygon (OSM way 685597777)
  taxiway   all aeroway=taxiway centre lines buffered to 7.5 m total width, unioned with shapely
  pad       helipad way polygons plus 14 m diameter circles for helipad nodes;
            rooftop helipad way 824694248 ("Vía Dorada", height=81) is skipped
  mark      white runway markings: centre line dashes (30 m dash, 20 m gap, 0.9 m wide),
            two edge lines, threshold bars, numerals 03 and 21 (pilot reading direction),
            aiming point blocks. All strictly inside the runway polygon.
  taxiline  yellow taxiway centre lines, 0.4 m wide, unioned
  padmark   white ring and H per pad

All geometry is computed in local metres and converted back to lon/lat at the end.
"""
from __future__ import annotations

import gzip
import json
import math
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon, box, shape
from shapely.ops import unary_union
from shapely.validation import make_valid

ROOT = Path(__file__).resolve().parent.parent
OSM_PATH = ROOT / "pipeline" / "source" / "osm_aeropuerto.json"
OUT_GEOJSON = ROOT / "public" / "data" / "aeropuerto.geojson"

LON0 = -98.7825
LAT0 = 20.0765
KX = 111320.0 * math.cos(math.radians(LAT0))
KY = 110540.0
PRECISION = 6
ATTRIBUTION = "© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API"
LICENSE = "ODbL-1.0"
MAX_GZIP_BYTES = 25 * 1024

RUNWAY_WIDTH_M = 25.0
TAXIWAY_WIDTH_M = 7.5
TAXILINE_WIDTH_M = 0.4
NODE_HELIPAD_DIAMETER_M = 14.0

DASH_LENGTH_M = 30.0
DASH_GAP_M = 20.0
DASH_WIDTH_M = 0.9
EDGE_LINE_WIDTH_M = 0.9
EDGE_LINE_T_M = 10.6  # |t| centre of edge line; outer edge at 11.05 m < 12.5 m half-width

# Representative marking dimensions not specified as measured OSM tags (documented in AEROPUERTO.md):
THRESHOLD_START_M = 6.0
THRESHOLD_LENGTH_M = 30.0
THRESHOLD_BAR_WIDTH_M = 1.8
THRESHOLD_INNER_T_M = 1.8
THRESHOLD_PITCH_T_M = 3.0  # 1.8 m bar + 1.2 m gap -> 3 bars per side span |t| in [1.8, 9.6]
AIMING_DISTANCE_M = 300.0
AIMING_LENGTH_M = 40.0
AIMING_WIDTH_M = 4.5
AIMING_INNER_T_M = 3.0

# Block numerals on a 3x5 grid; cell 1.7 m -> glyph 5.1 m wide x 8.5 m high.
NUMERAL_CELL_M = 1.7
NUMERAL_GAP_M = 3.6
NUMERAL_CENTRE_S_M = 52.25  # glyph spans s in [48.0, 56.5] m from its landing threshold
GLYPHS: dict[str, tuple[str, ...]] = {
    "0": ("111", "101", "101", "101", "111"),
    "1": ("110", "010", "010", "010", "111"),
    "2": ("111", "001", "111", "100", "111"),
    "3": ("111", "001", "111", "001", "111"),
}


def to_local(lon: float, lat: float) -> tuple[float, float]:
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    return (LON0 + x / KX, LAT0 + y / KY)


def round_ring(ring) -> list[list[float]]:
    out: list[list[float]] = []
    for x, y in ring:
        lon, lat = to_lonlat(x, y)
        pt = [round(lon, PRECISION), round(lat, PRECISION)]
        if not out or pt != out[-1]:
            out.append(pt)
    if len(out) >= 3 and out[0] != out[-1]:
        out.append(list(out[0]))
    return out if len(out) >= 4 else []


def polygon_components(geom, min_area: float = 0.02) -> list[Polygon]:
    if geom is None or geom.is_empty:
        return []
    if not geom.is_valid:
        geom = make_valid(geom)
    parts: list[Polygon] = []
    if geom.geom_type == "Polygon":
        parts = [geom]
    elif geom.geom_type == "MultiPolygon":
        parts = list(geom.geoms)
    elif geom.geom_type == "GeometryCollection":
        for g in geom.geoms:
            if g.geom_type in ("Polygon", "MultiPolygon"):
                parts.extend(polygon_components(g, min_area=0.0))
    return [p for p in parts if not p.is_empty and p.is_valid and p.area >= min_area]


def closed_lonlat_rings(poly: Polygon) -> list[list[list[float]]]:
    rings = [round_ring(poly.exterior.coords)] + [round_ring(r.coords) for r in poly.interiors]
    rings = [r for r in rings if len(r) >= 4]
    if not rings:
        return []
    return rings


def feature_for_polygon(kind: str, poly_local: Polygon) -> tuple[dict, Polygon] | None:
    """Round to 6-decimal lon/lat and rebuild a valid Polygon; return (feature, local_from_rounded)."""
    for attempt in range(3):
        geom = poly_local if attempt == 0 else poly_local.simplify(0.05 * attempt, preserve_topology=True)
        for cand in polygon_components(geom, min_area=0.05):
            rings = closed_lonlat_rings(cand)
            if not rings:
                continue
            g_ll = shape({"type": "Polygon", "coordinates": rings})
            if not g_ll.is_valid or g_ll.is_empty or g_ll.area <= 0:
                continue
            loc_ext = [to_local(x, y) for x, y in rings[0]]
            loc_ints = [[to_local(x, y) for x, y in r] for r in rings[1:]]
            g_loc = Polygon(loc_ext, loc_ints)
            if not g_loc.is_valid or g_loc.is_empty or g_loc.area <= 0.02:
                continue
            feat = {
                "type": "Feature",
                "properties": {"kind": kind},
                "geometry": {"type": "Polygon", "coordinates": rings},
            }
            return feat, g_loc
    return None


def way_points_local(el: dict) -> list[tuple[float, float]]:
    return [to_local(p["lon"], p["lat"]) for p in el.get("geometry", [])]


def way_polygon_local(el: dict) -> Polygon | None:
    pts = way_points_local(el)
    if len(pts) < 3:
        return None
    if pts[0] != pts[-1]:
        pts.append(pts[0])
    poly = Polygon(pts)
    if not poly.is_valid:
        poly = make_valid(poly)
    comps = polygon_components(poly, min_area=1.0)
    if not comps:
        return None
    return max(comps, key=lambda p: p.area)


def rect_st(s0: float, s1: float, t0: float, t1: float, p0, u, v) -> Polygon:
    def pt(s: float, t: float) -> tuple[float, float]:
        return (p0[0] + s * u[0] + t * v[0], p0[1] + s * u[1] + t * v[1])

    return Polygon([pt(s0, t0), pt(s1, t0), pt(s1, t1), pt(s0, t1)])


def digit_polygons(text: str, s_centre: float, d, right, p0, u, v) -> list[Polygon]:
    """Build numerals in glyph coords (gx right along pilot's reading direction, gy up along landing heading).

    World mapping: world = base + gx * right + gy * d. For a pilot landing with heading d,
    glyph up (+gy) points into the runway along d and glyph right (+gx) points to the pilot's right,
    so the leftmost character in `text` is on the pilot's left and reads upright.
    """
    cell = NUMERAL_CELL_M
    stride = 3 * cell + NUMERAL_GAP_M
    # Glyph origin in world: point at s = s_centre on the centre line (t = 0).
    origin_x = p0[0] + s_centre * u[0]
    origin_y = p0[1] + s_centre * u[1]

    def to_world(gx: float, gy: float) -> tuple[float, float]:
        return (
            origin_x + gx * right[0] + gy * d[0],
            origin_y + gx * right[1] + gy * d[1],
        )

    polys: list[Polygon] = []
    for i, ch in enumerate(text):
        rows = GLYPHS[ch]
        gx_c = (i - (len(text) - 1) / 2.0) * stride
        cells: list[Polygon] = []
        for r, row in enumerate(rows):
            for c, bit in enumerate(row):
                if bit != "1":
                    continue
                gx0 = gx_c + (c - 1.5) * cell
                gy1 = (2.5 - r) * cell
                corners = [
                    to_world(gx0, gy1 - cell),
                    to_world(gx0 + cell, gy1 - cell),
                    to_world(gx0 + cell, gy1),
                    to_world(gx0, gy1),
                ]
                cells.append(Polygon(corners))
        merged = unary_union(cells)
        polys.extend(polygon_components(merged, min_area=0.5))
    return polys


def build_padmark(pad_poly: Polygon) -> list[Polygon]:
    """White ring (annulus) and H scaled to pad radius; H built as 3 non-overlapping bars unioned."""
    c = pad_poly.centroid if pad_poly.contains(pad_poly.centroid) else pad_poly.representative_point()
    cx, cy = c.x, c.y
    r = math.sqrt(pad_poly.area / math.pi)
    r_out = 0.82 * r
    r_in = 0.72 * r
    ring = Point(cx, cy).buffer(r_out, quad_segs=16).difference(Point(cx, cy).buffer(r_in, quad_segs=16))

    w = 0.75 * r
    h = 0.85 * r
    t = 0.14 * r
    left = box(cx - w / 2, cy - h / 2, cx - w / 2 + t, cy + h / 2)
    right = box(cx + w / 2 - t, cy - h / 2, cx + w / 2, cy + h / 2)
    bar = box(cx - w / 2 + t, cy - t / 2, cx + w / 2 - t, cy + t / 2)
    h_poly = unary_union([left, right, bar])

    out: list[Polygon] = []
    out.extend(polygon_components(ring.intersection(pad_poly.buffer(-0.05)), min_area=0.05))
    out.extend(polygon_components(h_poly, min_area=0.05))
    return out


def is_rooftop_helipad(el: dict) -> bool:
    tags = el.get("tags", {})
    return (
        el["id"] == 824694248
        or tags.get("name") == "Vía Dorada"
        or tags.get("location") == "roof"
        or "height" in tags
    )


def main() -> None:
    data = json.loads(OSM_PATH.read_text(encoding="utf-8"))
    elements = data["elements"]

    aerodrome_els = [e for e in elements if e["type"] == "way" and e.get("tags", {}).get("aeroway") == "aerodrome"]
    runway_els = [e for e in elements if e["type"] == "way" and e.get("tags", {}).get("aeroway") == "runway"]
    apron_els = [e for e in elements if e["type"] == "way" and e.get("tags", {}).get("aeroway") == "apron"]
    taxiway_els = [e for e in elements if e["type"] == "way" and e.get("tags", {}).get("aeroway") == "taxiway"]
    helipad_way_els = [e for e in elements if e["type"] == "way" and e.get("tags", {}).get("aeroway") == "helipad"]
    helipad_node_els = [e for e in elements if e["type"] == "node" and e.get("tags", {}).get("aeroway") == "helipad"]

    if len(aerodrome_els) != 1 or len(runway_els) != 1:
        raise RuntimeError("Expected exactly one aerodrome way and one runway way in osm_aeropuerto.json")

    features: list[dict] = []

    # 1. Field (aerodrome polygon)
    field_poly = way_polygon_local(aerodrome_els[0])
    if field_poly is None:
        raise RuntimeError("Aerodrome polygon invalid")
    res = feature_for_polygon("field", field_poly)
    if res is None:
        raise RuntimeError("Field feature failed rounding")
    features.append(res[0])

    # 2. Runway: centre line buffered to 25 m total width (half-width 12.5 m, flat caps)
    rw_el = runway_els[0]
    rw_pts = way_points_local(rw_el)
    rw_line = LineString(rw_pts)
    runway_local = rw_line.buffer(RUNWAY_WIDTH_M / 2.0, cap_style="flat", join_style="mitre")
    res = feature_for_polygon("runway", runway_local)
    if res is None:
        raise RuntimeError("Runway feature failed rounding")
    features.append(res[0])
    runway_rounded_local = res[1]

    # Frame along runway: origin at first OSM centre line vertex (SW end, threshold 03),
    # u pointing toward NE end (landing heading for runway 03), v = right of u.
    p0 = rw_pts[0]
    p1 = rw_pts[-1]
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    span = math.hypot(dx, dy)
    u = (dx / span, dy / span)
    v = (u[1], -u[0])
    centre_len = rw_line.length

    # 3. Apron
    apron_geoms = [g for g in (way_polygon_local(e) for e in apron_els) if g is not None]
    for geom in polygon_components(unary_union(apron_geoms), min_area=1.0) if apron_geoms else []:
        r = feature_for_polygon("apron", geom)
        if r is not None:
            features.append(r[0])

    # 4. Taxiway: centre lines buffered to 7.5 m total width, unioned with shapely
    taxi_lines = [LineString(way_points_local(e)) for e in taxiway_els if len(e.get("geometry", [])) >= 2]
    taxiway_union = unary_union([ln.buffer(TAXIWAY_WIDTH_M / 2.0, cap_style="round", join_style="round", quad_segs=4) for ln in taxi_lines])
    for geom in polygon_components(taxiway_union, min_area=1.0):
        r = feature_for_polygon("taxiway", geom)
        if r is not None:
            features.append(r[0])

    # 5. Pads: helipad way polygons (minus rooftop Vía Dorada) + 14 m diameter circles for helipad nodes
    pads_local: list[Polygon] = []
    for e in helipad_way_els:
        if is_rooftop_helipad(e):
            continue
        p = way_polygon_local(e)
        if p is not None:
            pads_local.append(p)
    for e in helipad_node_els:
        x, y = to_local(e["lon"], e["lat"])
        pads_local.append(Point(x, y).buffer(NODE_HELIPAD_DIAMETER_M / 2.0, quad_segs=16))

    for p in pads_local:
        r = feature_for_polygon("pad", p)
        if r is not None:
            features.append(r[0])

    # 6. Marks (kind "mark"): all strictly inside runway polygon
    marks: list[Polygon] = []

    # Dashed centre line: 30 m dash, 20 m gap, 0.9 m wide, symmetric about runway midpoint,
    # starting beyond the runway numerals.
    margin_s = 68.0
    avail = centre_len - 2 * margin_s
    n_dash = int(math.floor((avail + DASH_GAP_M) / (DASH_LENGTH_M + DASH_GAP_M)))
    span_dashes = n_dash * DASH_LENGTH_M + (n_dash - 1) * DASH_GAP_M
    s_start = (centre_len - span_dashes) / 2.0
    for k in range(n_dash):
        s0 = s_start + k * (DASH_LENGTH_M + DASH_GAP_M)
        marks.append(rect_st(s0, s0 + DASH_LENGTH_M, -DASH_WIDTH_M / 2, DASH_WIDTH_M / 2, p0, u, v))

    # Two edge lines
    for side in (-1.0, 1.0):
        t_c = side * EDGE_LINE_T_M
        hw = EDGE_LINE_WIDTH_M / 2.0
        marks.append(rect_st(8.0, centre_len - 8.0, t_c - hw, t_c + hw, p0, u, v))

    # Threshold bars at both ends (3 per side of centre line, 6 total per end)
    for end_s in (THRESHOLD_START_M, centre_len - THRESHOLD_START_M - THRESHOLD_LENGTH_M):
        for j in range(3):
            t_in = THRESHOLD_INNER_T_M + j * THRESHOLD_PITCH_T_M
            t_out = t_in + THRESHOLD_BAR_WIDTH_M
            marks.append(rect_st(end_s, end_s + THRESHOLD_LENGTH_M, t_in, t_out, p0, u, v))
            marks.append(rect_st(end_s, end_s + THRESHOLD_LENGTH_M, -t_out, -t_in, p0, u, v))

    # Numerals 03 (SW threshold, pilot landing heading +u) and 21 (NE threshold, heading -u)
    u_neg = (-u[0], -u[1])
    right_03 = (u[1], -u[0])
    right_21 = (u_neg[1], -u_neg[0])
    marks.extend(digit_polygons("03", NUMERAL_CENTRE_S_M, u, right_03, p0, u, v))
    marks.extend(digit_polygons("21", centre_len - NUMERAL_CENTRE_S_M, u_neg, right_21, p0, u, v))

    # Aiming point blocks (two blocks straddling the centre line at both ends)
    for s_aim in (AIMING_DISTANCE_M, centre_len - AIMING_DISTANCE_M - AIMING_LENGTH_M):
        t0 = AIMING_INNER_T_M
        t1 = AIMING_INNER_T_M + AIMING_WIDTH_M
        marks.append(rect_st(s_aim, s_aim + AIMING_LENGTH_M, t0, t1, p0, u, v))
        marks.append(rect_st(s_aim, s_aim + AIMING_LENGTH_M, -t1, -t0, p0, u, v))

    clip_inner = runway_rounded_local.buffer(-0.15)
    mark_count = 0
    for m in marks:
        for comp in polygon_components(m.intersection(clip_inner), min_area=0.2):
            r = feature_for_polygon("mark", comp)
            if r is None:
                continue
            # Strict containment of every rounded vertex inside rounded runway polygon.
            ring_pts = [Point(x, y) for x, y in [to_local(lon, lat) for lon, lat in r[0]["geometry"]["coordinates"][0]]]
            if not all(runway_rounded_local.contains(pt) for pt in ring_pts):
                continue
            features.append(r[0])
            mark_count += 1

    # 7. Taxiline: yellow taxiway centre lines 0.4 m wide, unioned
    taxiline_union = unary_union([
        ln.buffer(TAXILINE_WIDTH_M / 2.0, cap_style="flat", join_style="mitre") for ln in taxi_lines
    ])
    for geom in polygon_components(taxiline_union, min_area=0.05):
        r = feature_for_polygon("taxiline", geom)
        if r is not None:
            features.append(r[0])

    # 8. Padmark: white ring and H per pad
    padmark_count = 0
    for p in pads_local:
        for pm in build_padmark(p):
            r = feature_for_polygon("padmark", pm)
            if r is not None:
                features.append(r[0])
                padmark_count += 1

    collection = {
        "type": "FeatureCollection",
        "name": "aeropuerto_pachuca",
        "attribution": ATTRIBUTION,
        "license": LICENSE,
        "features": features,
    }
    raw = json.dumps(collection, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    gz = gzip.compress(raw, compresslevel=9)
    if len(gz) >= MAX_GZIP_BYTES:
        raise RuntimeError(f"aeropuerto.geojson gzip {len(gz)} bytes exceeds {MAX_GZIP_BYTES}")

    OUT_GEOJSON.parent.mkdir(parents=True, exist_ok=True)
    OUT_GEOJSON.write_bytes(raw)

    counts: dict[str, int] = {}
    for f in features:
        k = f["properties"]["kind"]
        counts[k] = counts.get(k, 0) + 1
    helipad_source_count = len(helipad_way_els) + len(helipad_node_els)
    print(f"wrote {OUT_GEOJSON} | raw {len(raw)} B | gzip {len(gz)} B (< {MAX_GZIP_BYTES} B)")
    print(f"counts by kind: {dict(sorted(counts.items()))}")
    print(f"runway centre line local length: {centre_len:.2f} m (OSM length tag {rw_el['tags'].get('length')} m), width {RUNWAY_WIDTH_M} m")
    print(f"pads: {len(pads_local)} = source helipads {helipad_source_count} - rooftop skipped {helipad_source_count - len(pads_local)}")
    print(f"taxiway ways used: {len(taxi_lines)} (all aeroway=taxiway ways in source)")
    print(f"mark features kept inside runway: {mark_count} | padmark features: {padmark_count}")


if __name__ == "__main__":
    main()
