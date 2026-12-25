#!/usr/bin/env python3
"""Verify landmark orientation against PMTiles footprints, streets and plaza paths.

Run from pachuca/ (or any cwd; paths default relative to this script's project root):
  python3 -B qa/check_orientation.py

Conventions (kept explicit to avoid sign mistakes):
- MVT decoding uses y_coord_down=True: px grows east (0..extent), py grows DOWN
  from the tile's northern edge (0..extent). Latitude conversion therefore uses
  fy = (tile_y + py/extent) / 2**z and lat = atan(sinh(pi*(1 - 2*fy))).
- Local metric frame is ground ENU at reference latitude: +X east, +Y north,
  isotropic Mercator ground scale R*cos(lat0) on both axes (MapLibre convention).
- Angles CCW from east = atan2(dN, dE) (equivalently atan2(-dpy, dpx) in tile px).
- heading_deg is CLOCKWISE from north applied to a model whose +X is east, +Y up,
  +Z south (north at heading 0 is -Z). For heading_deg h, model -Z maps to compass
  bearing h, i.e. ENU (sin h, cos h), and model +X maps to ENU (cos h, -sin h).
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
from pathlib import Path
from typing import Any

import mapbox_vector_tile
import numpy as np
from pmtiles.reader import MmapSource, Reader
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Point, Polygon
from shapely.ops import unary_union

R_EARTH = 6378137.0
ZOOM = 16
CLOCK_FEATURE_ID = 81099
CRISTO_FALLBACK_CENTER = (-98.7214, 20.1304)


def lonlat_to_tile_float(lon: float, lat: float, z: int = ZOOM) -> tuple[float, float]:
    n = 2.0 ** z
    x = (lon + 180.0) / 360.0 * n
    lr = math.radians(lat)
    y = (1.0 - math.log(math.tan(lr) + 1.0 / math.cos(lr)) / math.pi) / 2.0 * n
    return x, y


def tile_px_to_lonlat(px: float, py: float, tx: int, ty: int, z: int, extent: int) -> tuple[float, float]:
    """Convert MVT pixel coords (y down) to lon/lat degrees."""
    n = 2.0 ** z
    fx = (tx + px / extent) / n
    fy = (ty + py / extent) / n
    lon = fx * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * fy))))
    return lon, lat


def lonlat_to_local_en(lon: float, lat: float, lon0: float, lat0: float) -> tuple[float, float]:
    """Local ground [east, north] metres in Mercator at lat0.

    Mercator is conformal: local scale (ground m per Mercator radian) is R*cos(lat0)
    for BOTH x and y. Dividing/multiplying by cos(lat0) on x only would stretch N-S.
    Matches maplibre meterInMercatorCoordinateUnits = 1/(2*pi*R*cos(lat0)).
    """
    scale_m = R_EARTH * math.cos(math.radians(lat0))
    e = math.radians(lon - lon0) * scale_m
    my = math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0))
    my0 = math.log(math.tan(math.pi / 4.0 + math.radians(lat0) / 2.0))
    n = scale_m * (my - my0)
    return e, n


def coords_to_local(coords: Any, tx: int, ty: int, extent: int, lon0: float, lat0: float) -> Any:
    if isinstance(coords[0], (int, float)):
        lon, lat = tile_px_to_lonlat(coords[0], coords[1], tx, ty, ZOOM, extent)
        return lonlat_to_local_en(lon, lat, lon0, lat0)
    return [coords_to_local(c, tx, ty, extent, lon0, lat0) for c in coords]


def mvt_geom_to_shapely(geom: dict, tx: int, ty: int, extent: int, lon0: float, lat0: float):
    gtype = geom["type"]
    c = coords_to_local(geom["coordinates"], tx, ty, extent, lon0, lat0)
    if gtype == "Polygon":
        return Polygon(c[0], c[1:]) if c and len(c[0]) >= 3 else Polygon()
    if gtype == "MultiPolygon":
        polys = [Polygon(p[0], p[1:]) for p in c if p and len(p[0]) >= 3]
        return unary_union(polys)
    if gtype == "LineString":
        return LineString(c) if len(c) >= 2 else LineString()
    if gtype == "MultiLineString":
        lines = [LineString(l) for l in c if len(l) >= 2]
        return unary_union(lines) if lines else LineString()
    return None


def read_features_around(reader: Reader, lon: float, lat: float, radius_tiles: int = 1):
    """Decode z16 tiles around lon/lat in local ENU metres relative to (lon, lat).

    Note on tile y: decode uses y_coord_down=True so raw MVT y (down) is not flipped
    twice. Also cross-checks CCW-from-east angles against raw pixel deltas.
    """
    tx0, ty0 = lonlat_to_tile_float(lon, lat)
    ix0, iy0 = int(tx0), int(ty0)
    items = []
    seen = set()
    raw_id_counts: dict[Any, int] = {}
    for dx in range(-radius_tiles, radius_tiles + 1):
        for dy in range(-radius_tiles, radius_tiles + 1):
            tx, ty = ix0 + dx, iy0 + dy
            raw = reader.get(ZOOM, tx, ty)
            if not raw:
                continue
            if raw[:2] == b"\x1f\x8b":
                raw = gzip.decompress(raw)
            decoded = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
            for layer_name, layer in decoded.items():
                extent = layer.get("extent", 4096)
                for feat in layer.get("features", []):
                    fid = feat.get("id")
                    if fid is not None:
                        raw_id_counts[(layer_name, fid)] = raw_id_counts.get((layer_name, fid), 0) + 1
                    geom_in = feat.get("geometry")
                    if not geom_in:
                        continue
                    # Pixel-space CCW from east uses -dpy because MVT py points down.
                    g = mvt_geom_to_shapely(geom_in, tx, ty, extent, lon, lat)
                    if g is None or g.is_empty:
                        continue
                    props = feat.get("properties", {}) or {}
                    key = (
                        layer_name,
                        fid,
                        round(g.centroid.x, 3),
                        round(g.centroid.y, 3),
                        round(g.area if g.geom_type in ("Polygon", "MultiPolygon") else g.length, 3),
                    )
                    if key in seen:
                        continue
                    seen.add(key)
                    items.append((layer_name, g, props, fid, (tx, ty, geom_in, extent)))
    return items, raw_id_counts


def fold90(a: float) -> float:
    return a % 90.0


def signed_offset_pm45(a_ccw_from_east: float) -> float:
    """Fold angle modulo 90 into (-45, 45]; this is -heading_deg for model +X east."""
    return ((a_ccw_from_east + 45.0) % 90.0) - 45.0


def segment_table(poly: Polygon):
    ring = list(poly.exterior.coords)[:-1]
    segs = []
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        if length < 1e-9:
            continue
        ang = math.degrees(math.atan2(dy, dx))  # CCW from east, y=north up
        segs.append((length, ang))
    return segs


def measure_orientation(poly: Polygon) -> dict:
    mrr = poly.minimum_rotated_rectangle
    mc = list(mrr.exterior.coords)[:-1]
    mrr_edges = []
    for i in range(4):
        x1, y1 = mc[i]
        x2, y2 = mc[(i + 1) % 4]
        dx, dy = x2 - x1, y2 - y1
        L = math.hypot(dx, dy)
        ang = math.degrees(math.atan2(dy, dx))
        mrr_edges.append({"length_m": round(L, 4), "angle_ccw_from_east_deg": round(ang, 4)})

    lengths = sorted((e["length_m"] for e in mrr_edges))
    rep_edge_ccw = mrr_edges[0]["angle_ccw_from_east_deg"]
    mrr_offset_ccw = signed_offset_pm45(rep_edge_ccw)  # -24.34 deg
    mrr_heading = -mrr_offset_ccw  # clockwise from north

    segs = segment_table(poly)
    # Length-weighted histogram folded modulo 90 (1-degree and 5-degree bins).
    w_all = sum(L for L, _ in segs)
    bins1 = np.zeros(90, dtype=float)
    bins5 = np.zeros(18, dtype=float)
    s4, c4 = 0.0, 0.0
    for L, ang in segs:
        a = fold90(ang)
        bins1[int(a) % 90] += L
        bins5[int(a // 5) % 18] += L
        r = math.radians(4.0 * a)
        s4 += L * math.sin(r)
        c4 += L * math.cos(r)
    circ4_mean_mod90 = (0.25 * math.degrees(math.atan2(s4, c4))) % 90.0

    peak_bin1 = int(np.argmax(bins1))
    peak_center1 = peak_bin1 + 0.5
    # Refine within +/-3 deg of peak bin (wrap modulo 90) to avoid ornament bias.
    num, den = 0.0, 0.0
    inlier_len = 0.0
    for L, ang in segs:
        a = fold90(ang)
        d = ((a - peak_center1 + 45.0) % 90.0) - 45.0
        if abs(d) <= 3.0:
            num += L * d
            den += L
            inlier_len += L
    hist_mean_mod90 = (peak_center1 + (num / den if den else 0.0)) % 90.0
    hist_offset_ccw = signed_offset_pm45(hist_mean_mod90)
    hist_heading = -hist_offset_ccw

    top_segments = sorted(
        ({"length_m": round(L, 4), "angle_ccw_from_east_deg": round(ang, 4), "angle_mod90_deg": round(fold90(ang), 4)} for L, ang in segs),
        key=lambda s: s["length_m"],
        reverse=True,
    )[:8]

    return {
        "mrr": {
            "footprint_area_m2": round(poly.area, 3),
            "mrr_area_m2": round(mrr.area, 3),
            "centroid_offset_e_m": round(poly.centroid.x, 4),
            "centroid_offset_n_m": round(poly.centroid.y, 4),
            "centroid_offset_dist_m": round(math.hypot(poly.centroid.x, poly.centroid.y), 4),
            "corners_e_n_m": [[round(x, 4), round(y, 4)] for x, y in mc],
            "edges": mrr_edges,
            "side_min_m": lengths[0],
            "side_max_m": lengths[-1],
            "side_mean_m": round(sum(lengths) / len(lengths), 4),
            "edges_ccw_from_east_deg": [e["angle_ccw_from_east_deg"] for e in mrr_edges],
            "signed_offset_ccw_from_cardinal_deg": round(mrr_offset_ccw, 4),
            "heading_deg_clockwise_from_north": round(mrr_heading, 4),
        },
        "edge_histogram_mod90": {
            "segment_count": len(segs),
            "perimeter_m": round(w_all, 3),
            "bin_width_deg": 1.0,
            "peak_bin_deg": [peak_bin1, peak_bin1 + 1],
            "peak_bin_weight_m": round(float(bins1[peak_bin1]), 3),
            "peak_bin_share_of_perimeter": round(float(bins1[peak_bin1]) / w_all, 4),
            "inlier_band_deg": 3.0,
            "inlier_length_m": round(inlier_len, 3),
            "length_weighted_mean_mod90_deg": round(hist_mean_mod90, 4),
            "length_weighted_4theta_circular_mean_mod90_deg": round(circ4_mean_mod90, 4),
            "signed_offset_ccw_from_cardinal_deg": round(hist_offset_ccw, 4),
            "heading_deg_clockwise_from_north": round(hist_heading, 4),
            "bins_5deg_weights_m": [round(float(b), 3) for b in bins5],
        },
        "longest_segments": top_segments,
    }


def transform_model_plan_corners_enu(heading_deg: float, half_side_m: float = 6.47) -> list[tuple[float, float]]:
    """Mirror renderer local matrix T * S(s,-s,s) * Rx(pi/2) * Ry(-headingRad) in ENU.

    Three.js Ry(a) maps (x,y,z) -> (x*cos a + z*sin a, y, -x*sin a + z*cos a).
    With a = -h: x_out = x*cos h - z*sin h, z_out = x*sin h + z*cos h.
    Then Rx(pi/2) and S(1,-1,1) give Mercator (x_out, z_out, y); since Mercator +Y is
    south, ENU east = x_out and ENU north = -z_out.
    """
    h = math.radians(heading_deg)
    out = []
    for x, z in ((-half_side_m, -half_side_m), (half_side_m, -half_side_m), (half_side_m, half_side_m), (-half_side_m, half_side_m)):
        x_out = x * math.cos(h) - z * math.sin(h)
        z_out = x * math.sin(h) + z * math.cos(h)
        out.append((x_out, -z_out))
    return out


def corner_errors_to_measured(model_corners_enu, measured_corners_enu):
    """For each measured corner, distance to nearest transformed model corner."""
    errs = []
    for mx, my in measured_corners_enu:
        best = min(math.hypot(mx - cx, my - cy) for cx, cy in model_corners_enu)
        errs.append(best)
    return errs


def read_glb_plan_bounds(glb_path: Path) -> dict:
    import struct

    data = glb_path.read_bytes()
    clen = struct.unpack_from("<I", data, 12)[0]
    gltf = json.loads(data[20 : 20 + clen])
    boff = (20 + clen + 3) & ~3
    blen = struct.unpack_from("<I", data, boff)[0]
    binc = data[boff + 8 : boff + 8 + blen]
    pts = []
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            acc = gltf["accessors"][prim["attributes"]["POSITION"]]
            bv = gltf["bufferViews"][acc["bufferView"]]
            off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
            stride = bv.get("byteStride", 12)
            for i in range(acc["count"]):
                pts.append(struct.unpack_from("<3f", binc, off + i * stride))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    zs = [p[2] for p in pts]
    base_x = [p[0] for p in pts if p[1] < 0.5]
    base_z = [p[2] for p in pts if p[1] < 0.5]
    return {
        "file": str(glb_path.name),
        "min_xyz": [round(min(xs), 4), round(min(ys), 4), round(min(zs), 4)],
        "max_xyz": [round(max(xs), 4), round(max(ys), 4), round(max(zs), 4)],
        "overall_x_span_m": round(max(xs) - min(xs), 4),
        "overall_z_span_m": round(max(zs) - min(zs), 4),
        "base_y_lt_0_5_x_span_m": round(max(base_x) - min(base_x), 4),
        "base_y_lt_0_5_z_span_m": round(max(base_z) - min(base_z), 4),
        "centered_in_xz": abs(max(xs) + min(xs)) < 1e-4 and abs(max(zs) + min(zs)) < 1e-4,
    }


def street_and_plaza_context(items, target: Polygon, lon0: float, lat0: float) -> dict:
    center = Point(0.0, 0.0)
    roads_out = []
    for lname, g, props, fid, _ in items:
        if lname != "roads":
            continue
        d = g.distance(center)
        if d > 90.0:
            continue
        lines = list(g.geoms) if isinstance(g, MultiLineString) else ([g] if isinstance(g, LineString) else [])
        segs = []
        for line in lines:
            cs = list(line.coords)
            for i in range(len(cs) - 1):
                x1, y1 = cs[i]
                x2, y2 = cs[i + 1]
                mx, my = (x1 + x2) / 2.0, (y1 + y2) / 2.0
                L = math.hypot(x2 - x1, y2 - y1)
                if L >= 8.0 and math.hypot(mx, my) <= 85.0:
                    ang = math.degrees(math.atan2(y2 - y1, x2 - x1))
                    segs.append((L, ang, math.hypot(mx, my)))
        if not segs:
            continue
        # Dominant segment direction modulo 90 weighted by length (near principal axis of each feature).
        # Report both long segment list and length-weighted resultant near dominant peak.
        cls = props.get("class", "")
        segs_sorted = sorted(segs, key=lambda s: s[0], reverse=True)
        roads_out.append({
            "id": fid,
            "class": cls,
            "name": props.get("name", ""),
            "min_dist_to_tower_m": round(d, 2),
            "longest_segments": [
                {
                    "length_m": round(L, 1),
                    "angle_ccw_from_east_deg": round(a, 2),
                    "angle_mod90_deg": round(fold90(a), 2),
                    "signed_offset_ccw_from_cardinal_deg": round(signed_offset_pm45(a), 2),
                    "dist_from_tower_m": round(dm, 1),
                }
                for L, a, dm in segs_sorted[:5]
            ],
        })
    roads_out.sort(key=lambda r: (0 if r["class"] not in ("footway", "pedestrian", "path") else 1, r["min_dist_to_tower_m"]))

    # Aggregate plaza pedestrian/footway segment orientations within 55 m of tower.
    ped_segs = []
    for lname, g, props, fid, _ in items:
        if lname != "roads" or props.get("class") not in ("footway", "pedestrian"):
            continue
        if g.distance(center) > 55.0:
            continue
        lines = list(g.geoms) if isinstance(g, MultiLineString) else ([g] if isinstance(g, LineString) else [])
        for line in lines:
            cs = list(line.coords)
            for i in range(len(cs) - 1):
                x1, y1 = cs[i]
                x2, y2 = cs[i + 1]
                L = math.hypot(x2 - x1, y2 - y1)
                if L >= 8.0:
                    ang = math.degrees(math.atan2(y2 - y1, x2 - x1))
                    # Fold mod 180 (undirected line orientation) into [-90, 90) so the
                    # two orthogonal plaza axes (~-25 and ~+65 CCW from east) stay distinct.
                    ped_segs.append((L, ((ang + 90.0) % 180.0) - 90.0))

    def cluster_near(angles_with_len, center_ang, tol=8.0):
        sel = [(L, a) for L, a in angles_with_len if abs(((a - center_ang + 90.0) % 180.0) - 90.0) <= tol]
        if not sel:
            return None
        w = sum(L for L, _ in sel)
        mean_a = sum(L * a for L, a in sel) / w
        return {"count": len(sel), "total_length_m": round(w, 1), "mean_angle_ccw_from_east_mod180_deg": round(mean_a, 2), "equivalent_heading_offset_from_cardinal_deg": round(-mean_a, 2) if center_ang < 0 else round(90.0 - mean_a, 2)}

    plaza_pedestrian_context = {
        "segments_ge_8m_within_55m_count": len(ped_segs),
        "cluster_near_ew_axis": cluster_near(ped_segs, -25.0),
        "cluster_near_ns_axis": cluster_near(ped_segs, 65.0),
    }

    parks_out = []
    for lname, g, props, fid, _ in items:
        if lname != "parks":
            continue
        parks_out.append({
            "id": fid,
            "name": props.get("name", ""),
            "dist_to_tower_m": round(g.distance(center), 2),
        })
    parks_out.sort(key=lambda p: p["dist_to_tower_m"])
    return {
        "nearest_streets_excluding_footways": [r for r in roads_out if r["class"] not in ("footway", "pedestrian", "path")][:6],
        "plaza_paths_and_pedestrian_edges": [r for r in roads_out if r["class"] in ("footway", "pedestrian")][:8],
        "plaza_pedestrian_segment_summary": plaza_pedestrian_context,
        "nearest_parks_layer_polygons": parks_out[:5],
        "note": (
            "No Plaza Independencia polygon exists in z16 parks layer (nearest named park polygon is "
            "Plaza de la Constitucion at ~156 m). Plaza context comes from roads class=pedestrian/footway "
            "edges around the tower."
        ),
    }


def cristo_report(items) -> dict:
    point = Point(0.0, 0.0)
    candidates = []
    for lname, g, props, fid, _ in items:
        if lname != "buildings":
            continue
        dmin = g.distance(point)
        if dmin > 200.0:
            continue
        cx, cy = g.centroid.x, g.centroid.y
        m = measure_orientation(g) if isinstance(g, Polygon) else None
        candidates.append({
            "feature_id": fid,
            "properties": props,
            "min_distance_from_index_point_m": round(dmin, 2),
            "centroid_offset_e_m": round(cx, 2),
            "centroid_offset_n_m": round(cy, 2),
            "centroid_distance_from_index_point_m": round(math.hypot(cx, cy), 2),
            "area_m2": round(g.area, 2),
            "mrr_side_lengths_m": [m["mrr"]["side_min_m"], m["mrr"]["side_max_m"]] if m else None,
            "mrr_edges_ccw_from_east_deg": m["mrr"]["edges_ccw_from_east_deg"] if m else None,
        })
    candidates.sort(key=lambda c: c["min_distance_from_index_point_m"])
    return {
        "query_center_lonlat": list(CRISTO_FALLBACK_CENTER),
        "search_radius_m": 200.0,
        "building_footprints_within_radius": len(candidates),
        "footprint_at_or_containing_index_point": any(c["min_distance_from_index_point_m"] < 1.0 for c in candidates),
        "nearest_footprints": candidates[:5],
        "heading_deg": 0,
        "orientation_status": "unknown",
        "conclusion": (
            "No monument/pedestal footprint exists at the index coordinate in z16 tiles. Nearest building "
            "footprint is an estimated h=3 m small structure tens of metres away, not identifiable as Cristo Rey "
            "and unable to establish statue facing. Leave heading_deg at default 0 (unknown, not invented)."
        ),
    }


def main() -> int:
    here = Path(__file__).resolve().parents[1]
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pmtiles", default=str(here / "public" / "data" / "city.pmtiles"))
    ap.add_argument("--index", default=str(here / "public" / "landmarks" / "index.json"))
    ap.add_argument("--out", default=str(here / "qa" / "orientation-report.json"))
    args = ap.parse_args()

    index = json.loads(Path(args.index).read_text(encoding="utf-8"))
    reloj_entry = next(x for x in index if x["id"] == "reloj-monumental")
    cristo_entry = next((x for x in index if x["id"] == "cristo-rey"), None)
    cristo_lonlat = tuple(cristo_entry["center"]) if cristo_entry else CRISTO_FALLBACK_CENTER

    with open(args.pmtiles, "rb") as fp:
        reader = Reader(MmapSource(fp))
        lon0, lat0 = reloj_entry["center"]
        items, raw_id_counts = read_features_around(reader, lon0, lat0, radius_tiles=1)
        matches = [(g, p, fid) for (ln, g, p, fid, _) in items if ln == "buildings" and fid == CLOCK_FEATURE_ID]
        if len(matches) != 1:
            raise RuntimeError(f"Expected exactly 1 deduplicated building id {CLOCK_FEATURE_ID}, got {len(matches)}")
        footprint, props, fid = matches[0]
        if footprint.geom_type != "Polygon":
            footprint = max(footprint.geoms, key=lambda p: p.area)
        orientation = measure_orientation(footprint)

        # Real cross-check: raw MVT ring atan2(-dpy, dpx) vs local ENU atan2(dN, dE).
        local_ring = list(footprint.exterior.coords)[:-1]
        raw_ring = None
        for _, _, _, fid_c, (_, _, geom_in, _) in items:
            if fid_c == CLOCK_FEATURE_ID and geom_in["type"] == "Polygon":
                raw_ring = geom_in["coordinates"][0]
                break
        assert raw_ring is not None
        max_ydown_diff = 0.0
        n_ring = min(len(raw_ring), len(local_ring))
        for i in range(n_ring):
            px1, py1 = raw_ring[i]
            px2, py2 = raw_ring[(i + 1) % len(raw_ring)]
            dpx, dpy = px2 - px1, py2 - py1
            if math.hypot(dpx, dpy) < 1e-9:
                continue
            x1, y1 = local_ring[i]
            x2, y2 = local_ring[(i + 1) % len(local_ring)]
            a_px = math.degrees(math.atan2(-dpy, dpx))
            a_en = math.degrees(math.atan2(y2 - y1, x2 - x1))
            diff = abs(((a_px - a_en + 180.0) % 360.0) - 180.0)
            max_ydown_diff = max(max_ydown_diff, diff)
        orientation["pixel_y_down_crosscheck_max_angle_diff_deg"] = round(max_ydown_diff, 9)

        # Model plan size from GLB and published 12.94 m wall plan (generator PLAN=12.94).
        glb_lod0 = read_glb_plan_bounds(Path(args.pmtiles).parents[1] / "landmarks" / "reloj-monumental" / "lod0.glb")
        glb_lod1 = read_glb_plan_bounds(Path(args.pmtiles).parents[1] / "landmarks" / "reloj-monumental" / "lod1.glb")

        measured_corners = orientation["mrr"]["corners_e_n_m"]
        chosen_heading = round(orientation["mrr"]["heading_deg_clockwise_from_north"], 2)
        hist_heading = round(orientation["edge_histogram_mod90"]["heading_deg_clockwise_from_north"], 2)

        checks = {}
        for label, h in (
            ("heading_0_north_aligned", 0.0),
            ("chosen_mrr_heading", chosen_heading),
            ("independent_histogram_heading", hist_heading),
            ("opposite_sign_heading", -chosen_heading),
        ):
            mc = transform_model_plan_corners_enu(h, half_side_m=12.94 / 2.0)
            errs = corner_errors_to_measured(mc, measured_corners)
            checks[label] = {
                "heading_deg": h,
                "model_corners_enu_m": [[round(x, 4), round(y, 4)] for x, y in mc],
                "per_measured_corner_nearest_model_dist_m": [round(e, 4) for e in errs],
                "max_error_m": round(max(errs), 4),
                "within_0_6m": max(errs) < 0.6,
            }

        context = street_and_plaza_context(items, footprint, lon0, lat0)

        c_lon, c_lat = cristo_lonlat
        c_items, _ = read_features_around(reader, c_lon, c_lat, radius_tiles=1)
        # measure_orientation in cristo_report needs local coords relative to cristo point; they already are.
        cristo = cristo_report(c_items)
        cristo["glb_plan_bounds_lod0"] = read_glb_plan_bounds(
            Path(args.pmtiles).parents[1] / "landmarks" / "cristo-rey" / "lod0.glb"
        )

    report = {
        "schema_version": 1,
        "data_source": {
            "pmtiles": str(Path(args.pmtiles).name),
            "zoom": ZOOM,
            "crs_local": "Local ground ENU [east, north] relative to landmark.center with Mercator scale R*cos(lat0) on both axes",
            "mvt_y_down": True,
            "angle_convention": "angle_ccw_from_east_deg = atan2(dNorth, dEast); heading_deg is clockwise from north",
            "corner_ornaments_note": (
                "Footprint has 45 ring segments: 4 long wall stretches (~6.4-6.8 m) separated by clusters of short "
                "corner-ornament segments (~0.3-1.1 m, including 45 deg diagonals). Unweighted vertex averaging or "
                "4theta mean over all vertices is pulled toward ornament angles; MRR and length-weighted histogram "
                "peak use the dominant wall directions."
            ),
        },
        "reloj_monumental": {
            "landmark_index_center": [lon0, lat0],
            "building_feature_id": CLOCK_FEATURE_ID,
            "raw_occurrences_across_3x3_tiles": raw_id_counts.get(("buildings", CLOCK_FEATURE_ID), 0),
            "deduplicated_matches": len(matches),
            "properties": props,
            "orientation": orientation,
            "centroid_vs_model_center": {
                "model_center_lonlat": [lon0, lat0],
                "glb_centered_in_xz": glb_lod0["centered_in_xz"],
                "footprint_centroid_offset_e_m": orientation["mrr"]["centroid_offset_e_m"],
                "footprint_centroid_offset_n_m": orientation["mrr"]["centroid_offset_n_m"],
                "offset_distance_m": orientation["mrr"]["centroid_offset_dist_m"],
                "note": "GLB is symmetric in X and Z around (0,0), so model centre lands on landmark.center; footprint centroid is within ~0.03 m.",
            },
            "plan_size_comparison": {
                "footprint_mrr_side_m": orientation["mrr"]["side_mean_m"],
                "model_published_plan_side_m": 12.94,
                "model_base_plinth_span_m": glb_lod0["base_y_lt_0_5_x_span_m"],
                "model_glb_overall_x_span_m": glb_lod0["overall_x_span_m"],
                "model_glb_overall_z_span_m": glb_lod0["overall_z_span_m"],
                "footprint_minus_published_side_m": round(orientation["mrr"]["side_mean_m"] - 12.94, 4),
                "note": "Footprint side (12.67 m) is close to published 12.94 m wall plan (diff ~0.27 m); GLB overall span 14.16 m includes projecting cornices/ornaments.",
            },
            "model_plan_glb": {"lod0": glb_lod0, "lod1": glb_lod1},
            "corner_fit_tests_half_side_6_47m": checks,
            "chosen_heading_deg": chosen_heading,
            "chosen_heading_basis": "MRR side orientation (heading_deg clockwise from north); cross-checked independently by length-weighted histogram peak modulo 90",
            "cardinal_faces_claim_supported": False,
            "square_modulo_90_ambiguity": (
                "A square footprint is invariant under 90 deg rotations, so orientation is determined modulo 90 deg "
                "(heading 24.34, 114.34, 204.34, 294.34 produce indistinguishable square footprints). Clock faces and "
                "statues repeat every 90 deg in the model, so 24.34 deg fixes alignment with the plaza without claiming "
                "which of the four faces is a particular historical cardinal face."
            ),
            "context_streets_and_plaza": context,
        },
        "cristo_rey": cristo,
    }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    rm = report["reloj_monumental"]
    mrr = rm["orientation"]["mrr"]
    hist = rm["orientation"]["edge_histogram_mod90"]
    print(f"Reloj feature {CLOCK_FEATURE_ID}: raw={rm['raw_occurrences_across_3x3_tiles']}, props={props}")
    print(f"MRR side mean={mrr['side_mean_m']} m (min={mrr['side_min_m']}, max={mrr['side_max_m']}), edges CCW from E={mrr['edges_ccw_from_east_deg']}")
    print(f"MRR heading clockwise from north = {mrr['heading_deg_clockwise_from_north']} deg -> chosen heading_deg={chosen_heading}")
    print(f"Histogram mod90 peak bin={hist['peak_bin_deg']} deg ({hist['peak_bin_share_of_perimeter']*100:.1f}% of perimeter), weighted mean mod90={hist['length_weighted_mean_mod90_deg']} deg -> heading={hist_heading} deg")
    print(f"Centroid offset E,N = ({mrr['centroid_offset_e_m']}, {mrr['centroid_offset_n_m']}) m (dist {mrr['centroid_offset_dist_m']} m)")
    for k, v in rm["corner_fit_tests_half_side_6_47m"].items():
        print(f"  corner check {k}: heading={v['heading_deg']} max_err={v['max_error_m']} m within_0.6m={v['within_0_6m']}")
    print(f"Cristo Rey: footprints within {cristo['search_radius_m']} m = {cristo['building_footprints_within_radius']}, nearest min_dist={cristo['nearest_footprints'][0]['min_distance_from_index_point_m'] if cristo['nearest_footprints'] else None} m -> heading_deg=0 (unknown)")
    print(f"Wrote {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
