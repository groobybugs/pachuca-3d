"""Build public/data/city.pmtiles (vector MVT layers) and info.json relative to project root.

Layers:
  - buildings: numeric `h` (meters) and `source` in {measured, floors, inegi, google, estimated}
    (`measured` = explicit height attribute reported in source data (Overture `height`
    or OSM `height` tag), NOT a guarantee of field surveying)
  - roads: `name` (string), `class` (OSM highway class); at z16 only, `w` (number, metres):
    drawable asphalt width where the measured gap between building walls is narrower than
    the class default. At z16 the OSM axis is also centred between walls (2 m at most) and
    ways are split where the width changes (same feature id).
  - parks: `name` (string)

Sources (all real open data, no synthetic geometry):
  - Overture Maps `building` footprints (release 2026-12-16.0) via overture_range.py
  - OSM Overpass `highway` ways (roads) and `height`/`building:levels` (height tags)
  - OSM Overpass `leisure=park` ways + Overture `land_use` subtype=park (deduplicated)

Tiles are quantized to extent=4096, zooms z12-z16, gzip-compressed in a PMTiles v3
archive via the pure-Python `pmtiles` and `mapbox-vector-tile` libraries.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import re
from collections import Counter
from pathlib import Path

import mapbox_vector_tile as mvt
from mapbox_vector_tile.encoder import on_invalid_geometry_ignore
import mercantile
import numpy as np
import shapely
import shapely.ops
from shapely.geometry import LineString, Polygon, box, mapping, shape
from shapely.strtree import STRtree
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

NUM_RE = re.compile(r"^\s*(-?\d+(?:[.,]\d+)?)\s*(?:m|mt|mts|meters?)?\s*$", re.I)
DEFAULT_FLOOR_M = 3.0
DEFAULT_FALLBACK_H = 3.0
PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_WORKDIR = Path(__file__).resolve().parent / ".cache" / "work"
# Low-zoom LOD: only significant footprints above these footprint areas (m2) at z12/z13.
# z14-z16 retain all real building footprints. info.json counts stay unique source features.
BUILDING_MIN_AREA_M2_BY_ZOOM = {12: 600.0, 13: 200.0}


def parse_number(val) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return f if math.isfinite(f) else None
    if isinstance(val, str):
        m = NUM_RE.match(val)
        if m:
            try:
                return float(m.group(1).replace(",", "."))
            except ValueError:
                return None
    return None


def first_primary_name(props: dict) -> str:
    names = props.get("names")
    if isinstance(names, dict):
        p = names.get("primary")
        if isinstance(p, str):
            return p
    return ""


def load_overpass_elements(path: Path | None) -> list:
    if not path or not path.exists() or path.stat().st_size == 0:
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"Warning: ignoring non-JSON Overpass file {path}: {exc}")
        return []
    if not isinstance(data, dict):
        return []
    return data.get("elements") or []


def load_json_gz(path: Path) -> list:
    """Load safe gzip-compressed JSON cache (never pickle)."""
    with gzip.open(path, "rt", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, list):
        raise ValueError(f"Expected JSON array in {path}")
    return data


def overpass_way_geom(el: dict):
    geom = el.get("geometry")
    if not geom or len(geom) < 2:
        return None
    coords = [(pt["lon"], pt["lat"]) for pt in geom if "lon" in pt and "lat" in pt]
    if len(coords) < 2:
        return None
    return coords


def build_buildings(overture_path: Path, osm_heights_path: Path | None, heights_path: Path | None = None):
    raw = load_json_gz(overture_path)
    geoms = []
    props_list = []
    h_arr = []
    src_arr = []
    seen = set()
    for feat in raw:
        p = feat["props"]
        oid = p.get("id")
        if oid in seen:
            continue
        seen.add(oid)
        g = shape(feat["geometry"])
        if g.is_empty or g.area <= 0:
            continue
        if not g.is_valid:
            g = shapely.make_valid(g)
        if g.is_empty or g.geom_type not in ("Polygon", "MultiPolygon"):
            continue

        height = parse_number(p.get("height"))
        floors = parse_number(p.get("num_floors"))
        if height is not None and 1.5 <= height <= 500.0:
            h, src = round(height, 1), "measured"
        elif floors is not None and 0.5 <= floors <= 100.0:
            h, src = round(floors * DEFAULT_FLOOR_M, 1), "floors"
        else:
            h, src = DEFAULT_FALLBACK_H, "estimated"

        geoms.append(g)
        props_list.append(p)
        h_arr.append(h)
        src_arr.append(src)

    bldg_geoms = np.array(geoms, dtype=object)
    match_counts = {"osm_height_overrides": 0, "osm_levels_applied": 0}

    osm_height_elements = load_overpass_elements(osm_heights_path)
    if osm_height_elements:
        osm_polys, osm_h, osm_lv = [], [], []
        for el in osm_height_elements:
            if el.get("type") != "way":
                continue
            tags = el.get("tags", {}) or {}
            hv = parse_number(tags.get("height"))
            lv = parse_number(tags.get("building:levels"))
            if hv is not None and not (1.5 <= hv <= 500.0):
                hv = None
            if lv is not None and not (0.5 <= lv <= 100.0):
                lv = None
            if hv is None and lv is None:
                continue
            coords = overpass_way_geom(el)
            if not coords or len(coords) < 4:
                continue
            pg = Polygon(coords)
            if pg.area <= 0 or not pg.is_valid:
                continue
            osm_polys.append(pg)
            osm_h.append(hv)
            osm_lv.append(lv)

        if osm_polys and len(bldg_geoms):
            tree = STRtree(osm_polys)
            pairs = tree.query(bldg_geoms, predicate="intersects")
            osm_geoms_arr = np.array(osm_polys, dtype=object)
            best_for_bldg: dict[int, tuple[float, int]] = {}
            # Process in chunks to bound peak memory.
            for start in range(0, pairs.shape[1], 200_000):
                bi = pairs[0, start : start + 200_000]
                oi = pairs[1, start : start + 200_000]
                inter_a = shapely.area(shapely.intersection(bldg_geoms[bi], osm_geoms_arr[oi]))
                min_a = np.minimum(
                    shapely.area(bldg_geoms[bi]), shapely.area(osm_geoms_arr[oi])
                )
                ratios = np.where(min_a > 0, inter_a / np.maximum(min_a, 1e-20), 0.0)
                for k in range(len(bi)):
                    r = float(ratios[k])
                    if r < 0.3:
                        continue
                    b_idx = int(bi[k])
                    prev = best_for_bldg.get(b_idx)
                    if prev is None or r > prev[0]:
                        best_for_bldg[b_idx] = (r, int(oi[k]))

            for b_idx, (_, o_idx) in best_for_bldg.items():
                oh = osm_h[o_idx]
                ol = osm_lv[o_idx]
                if oh is not None:
                    h_arr[b_idx] = round(oh, 1)
                    src_arr[b_idx] = "measured"
                    match_counts["osm_height_overrides"] += 1
                elif ol is not None and src_arr[b_idx] != "measured":
                    h_arr[b_idx] = round(ol * DEFAULT_FLOOR_M, 1)
                    src_arr[b_idx] = "floors"
                    match_counts["osm_levels_applied"] += 1

    # Heights measured by build_heights.py. A tag wins, except when it is far below two measurements
    # that agree. A tag far above them stays: the building may be newer than the images.
    if heights_path:
        match_counts["low_tags_corrected"] = 0
        measured = json.loads(gzip.decompress(heights_path.read_bytes()))
        for i, p in enumerate(props_list):
            if p["id"] not in measured:
                continue
            value, source, agreed = measured[p["id"]]
            low_tag = src_arr[i] != "estimated" and agreed and value - h_arr[i] > max(4.0, 0.5 * h_arr[i])
            if src_arr[i] == "estimated" or low_tag:
                h_arr[i], src_arr[i] = value, source
                match_counts["low_tags_corrected"] += low_tag

    out_features = []
    for i, g in enumerate(bldg_geoms):
        out_features.append(
            {
                "id": i + 1,
                "props": {"h": float(h_arr[i]), "source": str(src_arr[i])},
                "geom": g,
            }
        )
    summary = {
        "buildings": len(out_features),
        "source_breakdown": dict(Counter(src_arr)),
        **match_counts,
    }
    return out_features, summary


def build_roads(osm_highways_path: Path | None, overture_segments_path: Path | None):
    roads = []
    hw_elements = load_overpass_elements(osm_highways_path)
    if hw_elements:
        if True:
            seen_ids = set()
            for el in hw_elements:
                if el.get("type") != "way" or el["id"] in seen_ids:
                    continue
                tags = el.get("tags", {}) or {}
                cls = tags.get("highway")
                if not cls:
                    continue
                coords = overpass_way_geom(el)
                if not coords or len(coords) < 2:
                    continue
                line = LineString(coords)
                if line.length <= 0 or not line.is_valid:
                    continue
                seen_ids.add(el["id"])
                roads.append(
                    {
                        "id": len(roads) + 1,
                        "props": {"name": tags.get("name", ""), "class": str(cls)},
                        "geom": line,
                    }
                )
            return roads, {"roads": len(roads), "roads_origin": "osm_overpass_highway"}

    # Fallback: Overture transportation segments (only if OSM Overpass failed).
    if overture_segments_path and overture_segments_path.exists():
        raw = load_json_gz(overture_segments_path)
        seen = set()
        for f in raw:
            p = f["props"]
            if p.get("subtype") != "road" and p.get("class") not in (
                "motorway", "trunk", "primary", "secondary", "tertiary",
                "residential", "living_street", "service", "unclassified", "track",
                "pedestrian", "footway", "cycleway", "path", "steps",
            ):
                continue
            oid = p.get("id")
            if oid in seen:
                continue
            seen.add(oid)
            g = shape(f["geometry"])
            if g.is_empty or not g.is_valid:
                continue
            roads.append(
                {
                    "id": len(roads) + 1,
                    "props": {"name": first_primary_name(p), "class": str(p.get("class") or "unclassified")},
                    "geom": g,
                }
            )
        return roads, {"roads": len(roads), "roads_origin": "overture_transportation_segment"}
    raise RuntimeError("No road source data available (neither OSM highways nor Overture segments)")


# Asphalt width drawn per class (mirror of ASPHALT_WIDTH_M in src/streets.ts).
ASPHALT_WIDTH_M = {
    "motorway": 13, "trunk": 11.5, "primary": 10.5, "motorway_link": 7, "trunk_link": 7,
    "primary_link": 7, "secondary": 8.5, "tertiary": 7.5, "secondary_link": 6.5,
    "tertiary_link": 6.5, "residential": 6.2, "unclassified": 6.5, "living_street": 5.5,
    "service": 4.5, "road": 6.2, "busway": 7.4,
}
WALL_SAMPLE_M = 3.0
WALL_REACH_M = 12.0
SIDEWALK_MIN_M = 0.7
ASPHALT_MIN_M = 1.8
AXIS_SHIFT_MAX_M = 3.5
WIDTH_STEP_M = 0.25
# Width changes at most this much per metre of street, so it tapers instead of stepping.
WIDTH_SLOPE = 0.03


def _side_gaps(points, normals, tree, walls):
    """Distance from every point to the first wall along its normal (WALL_REACH_M if none)."""
    rays = shapely.linestrings(np.stack([points, points + normals * WALL_REACH_M], axis=1))
    ray_i, wall_i = tree.query(rays, predicate="intersects")
    hit = shapely.distance(shapely.points(points[ray_i]), shapely.intersection(rays[ray_i], walls[wall_i]))
    gap = np.full(len(points), WALL_REACH_M)
    np.minimum.at(gap, ray_i, hit)
    return gap


def _window(values, half, fn):
    padded = np.pad(values, half, mode="edge")
    return fn(np.lib.stride_tricks.sliding_window_view(padded, 2 * half + 1), axis=1)


def fit_roads_between_walls(roads, buildings):
    """Centre street axes between real building walls and narrow the asphalt only where needed.

    Every 3 m the free distance to the walls is measured on both sides. If the class width plus
    a 0.7 m pavement per side does not fit around the OSM axis, the axis moves up to 3.5 m towards
    the free side; if it still does not fit, `w` holds the asphalt width that does. Samples
    whose axis runs inside a building (passages) are left alone.
    """
    scale = np.array([111_320.0 * math.cos(math.radians(20.1)), 110_700.0])
    walls = shapely.transform(np.array([b["geom"] for b in buildings], dtype=object), lambda a: a * scale)
    tree = STRtree(walls)

    work = []
    for i, road in enumerate(roads):
        full = ASPHALT_WIDTH_M.get(road["props"]["class"])
        if full is None:
            continue
        line = shapely.transform(road["geom"], lambda a: a * scale)
        length = line.length
        n = max(2, int(math.ceil(length / WALL_SAMPLE_M)) + 1)
        at = np.linspace(0, length, n)
        xy = shapely.get_coordinates(shapely.line_interpolate_point(line, at))
        ahead = shapely.get_coordinates(shapely.line_interpolate_point(line, np.minimum(at + 1.5, length)))
        behind = shapely.get_coordinates(shapely.line_interpolate_point(line, np.maximum(at - 1.5, 0)))
        d = ahead - behind
        d /= np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-9)[:, None]
        work.append((i, full, line, at, xy, np.stack([-d[:, 1], d[:, 0]], axis=1)))

    points = np.concatenate([w[4] for w in work])
    normals = np.concatenate([w[5] for w in work])
    left = _side_gaps(points, normals, tree, walls)
    right = _side_gaps(points, -normals, tree, walls)
    inside = np.zeros(len(points), dtype=bool)
    inside[tree.query(shapely.points(points), predicate="intersects")[0]] = True
    left[inside] = right[inside] = WALL_REACH_M

    out = {}
    stats = {"street_km": 0.0, "shifted_km": 0.0, "narrowed_km": 0.0}
    offset = 0
    for i, full, line, at, xy, normal in work:
        n = len(at)
        gl = _window(left[offset:offset + n], 1, np.min)
        gr = _window(right[offset:offset + n], 1, np.min)
        offset += n
        length = line.length
        stats["street_km"] += length / 1000
        need = full / 2 + SIDEWALK_MIN_M
        shift = np.where(gl + gr >= 2 * need, np.maximum(0, need - gr) - np.maximum(0, need - gl), (gl - gr) / 2)
        shift = _window(np.clip(shift, -AXIS_SHIFT_MAX_M, AXIS_SHIFT_MAX_M), 3, np.mean)
        width = np.clip(2 * np.minimum(gl - shift, gr + shift) - 2 * SIDEWALK_MIN_M, ASPHALT_MIN_M, full)
        width = np.min(width[None, :] + WIDTH_SLOPE * np.abs(at[:, None] - at[None, :]), axis=1)
        width = np.where(width > full - 0.05, full, np.maximum(ASPHALT_MIN_M, np.floor(width / WIDTH_STEP_M) * WIDTH_STEP_M))

        if np.max(np.abs(shift)) >= 0.15:
            corners = shapely.line_locate_point(line, shapely.points(shapely.get_coordinates(line)[1:-1]))
            every = np.unique(np.concatenate([at, corners]))
            base = shapely.get_coordinates(shapely.line_interpolate_point(line, every))
            nx, ny = np.interp(every, at, normal[:, 0]), np.interp(every, at, normal[:, 1])
            nl = np.maximum(np.hypot(nx, ny), 0.3)
            move = np.interp(every, at, shift)
            moved = base + np.stack([nx / nl * move, ny / nl * move], axis=1)
            stats["shifted_km"] += length / 1000 * float(np.mean(np.abs(shift) >= 0.15))
        else:
            every, moved = None, None

        runs = []  # [first sample, last sample, width]
        for k in range(n):
            if runs and runs[-1][2] == width[k]:
                runs[-1][1] = k
            else:
                if runs:
                    # The wider side ends at the narrower sample: never wider than measured.
                    if runs[-1][2] > width[k]:
                        runs[-1][1] = k
                        runs.append([k, k, width[k]])
                    else:
                        runs.append([runs[-1][1], k, width[k]])
                else:
                    runs.append([k, k, width[k]])
        pieces = []
        for first, last, w in runs:
            a, b = at[first], at[last]
            if b - a < 0.5:
                continue
            if every is None:
                piece = shapely.ops.substring(line, a, b)
            else:
                mask = (every > a) & (every < b)
                ends = [[np.interp(t, every, moved[:, 0]), np.interp(t, every, moved[:, 1])] for t in (a, b)]
                piece = LineString(np.vstack([ends[:1], moved[mask], ends[1:]])).simplify(0.12)
            if piece.geom_type != "LineString" or piece.length <= 0:
                continue
            props = dict(roads[i]["props"])
            if w < full:
                props["w"] = round(float(w), 2)
                stats["narrowed_km"] += (b - a) / 1000
            pieces.append({"id": roads[i]["id"], "props": props, "geom": shapely.transform(piece, lambda c: c / scale)})
        out[i] = pieces or [roads[i]]
    detail = [piece for i, road in enumerate(roads) for piece in out.get(i, [road])]
    return detail, {"pieces": len(detail), **{k: round(float(v), 1) for k, v in stats.items()}}


def build_parks(osm_parks_path: Path | None, overture_land_use_path: Path | None):
    parks = []
    osm_geoms = []
    park_elements = load_overpass_elements(osm_parks_path)
    if park_elements:
        for el in park_elements:
            tags = el.get("tags", {}) or {}
            if tags.get("leisure") != "park" or el.get("type") != "way":
                continue
            coords = overpass_way_geom(el)
            if not coords or len(coords) < 4:
                continue
            pg = Polygon(coords)
            if pg.area <= 0:
                continue
            if not pg.is_valid:
                pg = shapely.make_valid(pg)
            osm_geoms.append(pg)
            parks.append(
                {
                    "id": len(parks) + 1,
                    "props": {"name": tags.get("name", "")},
                    "geom": pg,
                }
            )

    osm_arr = np.array(osm_geoms, dtype=object) if osm_geoms else None
    tree = STRtree(osm_geoms) if osm_geoms else None
    added_ov = 0
    if overture_land_use_path and overture_land_use_path.exists():
        raw = load_json_gz(overture_land_use_path)
        seen = set()
        for f in raw:
            p = f["props"]
            if p.get("subtype") != "park":
                continue
            oid = p.get("id")
            if oid in seen:
                continue
            seen.add(oid)
            g = shape(f["geometry"])
            if g.is_empty or g.area <= 0:
                continue
            if not g.is_valid:
                g = shapely.make_valid(g)
            # Deduplicate against OSM parks by overlap ratio.
            if tree is not None:
                cand = tree.query(g, predicate="intersects")
                dup = False
                for ci in cand:
                    og = osm_arr[int(ci)]
                    ov = g.intersection(og).area / max(min(g.area, og.area), 1e-20)
                    if ov > 0.35:
                        dup = True
                        break
                if dup:
                    continue
            parks.append(
                {
                    "id": len(parks) + 1,
                    "props": {"name": first_primary_name(p)},
                    "geom": g,
                }
            )
            added_ov += 1

    return parks, {
        "parks": len(parks),
        "parks_osm": len(osm_geoms),
        "parks_overture_added": added_ov,
    }


def extract_typed(geom, kind: str):
    if geom.is_empty:
        return None
    t = geom.geom_type
    if kind == "polygon":
        if t in ("Polygon", "MultiPolygon"):
            return geom
        if t == "GeometryCollection":
            polys = [g for g in geom.geoms if g.geom_type in ("Polygon", "MultiPolygon") and not g.is_empty]
            if polys:
                return shapely.union_all(np.array(polys, dtype=object))
        return None
    else:
        if t in ("LineString", "MultiLineString"):
            return geom
        if t == "GeometryCollection":
            lines = [g for g in geom.geoms if g.geom_type in ("LineString", "MultiLineString") and not g.is_empty]
            if lines:
                return shapely.union_all(np.array(lines, dtype=object))
        return None


def make_layer_payload(items, kind: str):
    geoms = np.array([it["geom"] for it in items], dtype=object)
    props = [it["props"] for it in items]
    ids = [it["id"] for it in items]
    tree = STRtree(geoms)

    def for_tile(bx0, by0, bx1, by1):
        span = bx1 - bx0
        # Wide streets that cross a tile border at an angle need their line to go on past it, or
        # the outer corner of the asphalt is missing there: 64 units are 9 m at z16.
        buf = span * (64.0 if kind == "line" else 8.0) / 4096.0
        qbox = box(bx0 - buf, by0 - buf, bx1 + buf, by1 + buf)
        cand = tree.query(qbox, predicate="intersects")
        if len(cand) == 0:
            return []
        cgeoms = shapely.intersection(geoms[cand], qbox)
        feats = []
        for k, idx in enumerate(cand):
            g = extract_typed(cgeoms[k], kind)
            if g is None or g.is_empty or not g.is_valid:
                continue
            feats.append({"id": ids[idx], "properties": props[idx], "geometry": g})
        return feats

    return for_tile


def write_pmtiles(
    out_path: Path,
    bbox: list[float],
    buildings,
    roads,
    roads_detail,
    parks,
    minzoom: int = 12,
    maxzoom: int = 16,
    center_lon: float = -98.7318,
    center_lat: float = 20.1276,
):
    w, s, e, n = bbox
    b_fn = make_layer_payload(buildings, "polygon")
    r_fn = make_layer_payload(roads, "line")
    r_detail_fn = make_layer_payload(roads_detail, "line")
    p_fn = make_layer_payload(parks, "polygon")

    # Sub-pixel simplify tolerance per zoom (computed per tile span below).
    tile_keys = sorted(
        {(t.z, t.x, t.y) for z in range(minzoom, maxzoom + 1) for t in mercantile.tiles(w, s, e, n, [z])},
        key=lambda t: zxy_to_tileid(t[0], t[1], t[2]),
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    stats = {
        "minzoom": minzoom,
        "maxzoom": maxzoom,
        "tiles_written": 0,
        "nonempty_tiles": 0,
        "layer_feature_instances": Counter(),
        "max_tile_bytes_gz": 0,
        "max_tile_zxy": None,
        "zoom_tile_counts": Counter(),
        "building_min_footprint_area_m2_by_zoom": dict(BUILDING_MIN_AREA_M2_BY_ZOOM),
        "building_instances_by_zoom": Counter(),
        "counts_note": "info.json counts are unique source features before tile clipping and z12/z13 LOD thinning; z14-z16 include all buildings.",
    }

    with out_path.open("wb") as f:
        writer = Writer(f)
        for z, x, y in tile_keys:
            ul_lon, ul_lat = mercantile.ul(x, y, z)
            lr_lon, lr_lat = mercantile.ul(x + 1, y + 1, z)
            bx0, by0, bx1, by1 = ul_lon, lr_lat, lr_lon, ul_lat
            span = bx1 - bx0

            b_feats = b_fn(bx0, by0, bx1, by1)
            r_feats = (r_detail_fn if z == maxzoom else r_fn)(bx0, by0, bx1, by1)
            p_feats = p_fn(bx0, by0, bx1, by1)
            # Aggressive z12/z13 footprint LOD + sub-pixel simplify; all buildings at z14-z16.
            tol_factor = {12: 1.0, 13: 0.65}.get(z, 0.45)
            tol = span * tol_factor / 4096.0
            min_area_m2 = BUILDING_MIN_AREA_M2_BY_ZOOM.get(z, 0.0)
            m2_per_deg2 = (111320.0 ** 2) * math.cos(math.radians((by0 + by1) / 2.0))
            min_area_deg2 = min_area_m2 / m2_per_deg2

            layers = []
            for name, feats in (("buildings", b_feats), ("roads", r_feats), ("parks", p_feats)):
                clean = []
                for ft in feats:
                    sg = ft["geometry"]
                    if name == "buildings" and min_area_deg2 > 0 and sg.area < min_area_deg2:
                        continue
                    sg = sg.simplify(tol, preserve_topology=True)
                    sg = extract_typed(sg, "line" if name == "roads" else "polygon")
                    if sg is None or sg.is_empty or not sg.is_valid:
                        continue
                    clean.append({"id": ft["id"], "properties": ft["properties"], "geometry": sg})
                if clean:
                    layers.append({"name": name, "features": clean})
                    stats["layer_feature_instances"][name] += len(clean)
                    if name == "buildings":
                        stats["building_instances_by_zoom"][str(z)] += len(clean)

            tile_id = zxy_to_tileid(z, x, y)
            if layers:
                raw_mvt = mvt.encode(
                    layers,
                    default_options={
                        "quantize_bounds": (bx0, by0, bx1, by1),
                        "extents": 4096,
                        "y_coord_down": False,
                        "check_winding_order": True,
                        "on_invalid_geometry": on_invalid_geometry_ignore,
                    },
                )
            else:
                raw_mvt = b""

            gz = gzip.compress(raw_mvt, compresslevel=6, mtime=0)
            writer.write_tile(tile_id, gz)
            stats["tiles_written"] += 1
            stats["zoom_tile_counts"][str(z)] += 1
            if layers:
                stats["nonempty_tiles"] += 1
            if len(gz) > stats["max_tile_bytes_gz"]:
                stats["max_tile_bytes_gz"] = len(gz)
                stats["max_tile_zxy"] = [z, x, y]

        header = {
            "tile_type": TileType.MVT,
            "tile_compression": Compression.GZIP,
            "min_zoom": minzoom,
            "max_zoom": maxzoom,
            "min_lon_e7": int(round(w * 10_000_000)),
            "min_lat_e7": int(round(s * 10_000_000)),
            "max_lon_e7": int(round(e * 10_000_000)),
            "max_lat_e7": int(round(n * 10_000_000)),
            "center_zoom": 15,
            "center_lon_e7": int(round(center_lon * 10_000_000)),
            "center_lat_e7": int(round(center_lat * 10_000_000)),
        }
        metadata = {
            "name": "pachuca-city",
            "format": "pbf",
            "bounds": f"{w},{s},{e},{n}",
            "center": f"{center_lon},{center_lat},15",
            "minzoom": str(minzoom),
            "maxzoom": str(maxzoom),
            "type": "overlay",
            "version": "1",
            "description": "Pachuca de Soto vector layers (buildings, roads, parks)",
            "attribution": (
                "Buildings Overture Maps Foundation & OpenStreetMap contributors (ODbL); "
                "roads and parks (c) OpenStreetMap contributors (ODbL)."
            ),
            "vector_layers": [
                {
                    "id": "buildings",
                    "description": "Building footprints; h in meters; source measured|floors|inegi|google|estimated",
                    "minzoom": str(minzoom),
                    "maxzoom": str(maxzoom),
                    "fields": {"h": "Number", "source": "String"},
                },
                {
                    "id": "roads",
                    "description": "OSM highway ways",
                    "minzoom": str(minzoom),
                    "maxzoom": str(maxzoom),
                    "fields": {"name": "String", "class": "String", "w": "Number"},
                },
                {
                    "id": "parks",
                    "description": "Parks from OSM leisure=park and Overture land_use subtype=park",
                    "minzoom": str(minzoom),
                    "maxzoom": str(maxzoom),
                    "fields": {"name": "String"},
                },
            ],
        }
        writer.finalize(header, metadata)

    stats["layer_feature_instances"] = dict(stats["layer_feature_instances"])
    stats["zoom_tile_counts"] = dict(stats["zoom_tile_counts"])
    stats["building_instances_by_zoom"] = dict(stats["building_instances_by_zoom"])
    stats["archive_bytes"] = out_path.stat().st_size
    return stats


def write_landmark_seed(osm_parks_path: Path, wiki_path: Path, out_path: Path):
    seed = []
    try:
        elements = load_overpass_elements(osm_parks_path)
        reloj_el = None
        for el in elements:
            if el.get("type") == "way" and "Monumental" in el.get("tags", {}).get("name", ""):
                reloj_el = el
                break
        if reloj_el is not None:
            coords = overpass_way_geom(reloj_el)
            c = Polygon(coords).centroid
            desc = (
                "Torre del reloj neoclasica en el centro de Pachuca de Soto, construida "
                "entre 1907 y 1910 e inaugurada el 15 de septiembre de 1910."
            )
            src_url = "https://es.wikipedia.org/wiki/Reloj_Monumental_de_Pachuca"
            if wiki_path and wiki_path.exists():
                wdata = json.loads(wiki_path.read_text(encoding="utf-8"))
                pages = wdata.get("query", {}).get("pages", {})
                for pg in pages.values():
                    ext = pg.get("extract")
                    if ext:
                        parts = [s.strip() for s in ext.split("\n") if s.strip()]
                        if parts:
                            # Keep first paragraph (concise factual summary) and cap length.
                            desc = parts[0][:420]
                    full = pg.get("fullurl")
                    if full:
                        src_url = full
            seed.append(
                {
                    "id": "reloj-monumental",
                    "name": reloj_el.get("tags", {}).get("name", "Reloj Monumental de Pachuca"),
                    "center": [round(c.x, 7), round(c.y, 7)],
                    "description": desc + " Altura documentada: 40 m.",
                    "source": src_url,
                    "model": False,
                    "height_m": 40.0,
                }
            )
    except Exception as exc:
        print("landmark seed warning:", exc)
    if out_path:
        out_path.write_text(json.dumps(seed, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return seed


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bbox", default="-98.795,20.050,-98.710,20.155")
    ap.add_argument("--workdir", type=Path, default=DEFAULT_WORKDIR)
    ap.add_argument("--out", type=Path, default=PROJECT_ROOT / "public" / "data" / "city.pmtiles")
    ap.add_argument("--info-out", type=Path, default=PROJECT_ROOT / "public" / "data" / "info.json")
    ap.add_argument("--stats-out", type=Path, default=PROJECT_ROOT / "pipeline" / "build_stats.json")
    ap.add_argument("--landmarks-seed-out", type=Path, default=PROJECT_ROOT / "pipeline" / "landmarks_seed.json")
    ap.add_argument("--minzoom", type=int, default=12)
    ap.add_argument("--maxzoom", type=int, default=16)
    ap.add_argument("--dem-minzoom", type=int, default=10)
    ap.add_argument("--dem-maxzoom", type=int, default=13)
    ap.add_argument("--no-dem", action="store_true")
    args = ap.parse_args()

    wdir = args.workdir
    bbox = [float(v) for v in args.bbox.split(",")]

    buildings, b_stats = build_buildings(
        wdir / "overture_building_bbox.json.gz", wdir / "osm_heights.json", wdir / "building_heights.json.gz"
    )
    print("buildings built:", b_stats, flush=True)
    roads, r_stats = build_roads(
        wdir / "osm_highways.json", wdir / "overture_segment_bbox.json.gz"
    )
    roads_detail, gap_stats = fit_roads_between_walls(roads, buildings)
    r_stats["wall_gap"] = gap_stats
    print("roads built:", r_stats, flush=True)
    parks, p_stats = build_parks(
        wdir / "osm_parks_reloj.json", wdir / "overture_land_use_bbox.json.gz"
    )
    print("parks built:", p_stats, flush=True)

    t_stats = write_pmtiles(
        args.out, bbox, buildings, roads, roads_detail, parks, args.minzoom, args.maxzoom
    )
    print("pmtiles stats:", t_stats, flush=True)

    info = {
        "bbox": bbox,
        "counts": {
            "buildings": len(buildings),
            "roads": len(roads),
            "parks": len(parks),
        },
        # No tag and no measurement: drawn at DEFAULT_FALLBACK_H.
        "estimated_heights": b_stats["source_breakdown"]["estimated"],
        "sources": [
            {
                "name": "Overture Maps Foundation - Buildings and Base land_use (release 2026-12-16.0)",
                "url": "https://docs.overturemaps.org/attribution/",
            },
            {
                "name": "OpenStreetMap contributors - highways, leisure=park, height and building:levels via Overpass API",
                "url": "https://www.openstreetmap.org/copyright",
            },
            {
                "name": "INEGI, Modelos Digitales de Elevación tipo superficie y terreno 1.5 m, F14D81 (2025): alturas calculadas por este proyecto, no por INEGI",
                "url": "https://www.inegi.org.mx/app/mapas/",
            },
            {
                "name": "Google Open Buildings 2.5D Temporal, 2023 (CC BY 4.0 / ODbL 1.0)",
                "url": "https://sites.research.google/gr/open-buildings/temporal/",
            },
            {
                "name": "Copernicus DEM GLO-30 (N20 W099) via AWS Open Data",
                "url": "https://registry.opendata.aws/copernicus-dem/",
            },
        ],
        "dem": None if args.no_dem else {"minzoom": args.dem_minzoom, "maxzoom": args.dem_maxzoom},
        "attribution": (
            "Buildings: Overture Maps Foundation (ODbL) and OpenStreetMap contributors (ODbL 1.0); "
            "Building heights: own calculation from INEGI elevation models (2025) and Google Open Buildings 2.5D Temporal (2023); "
            "Roads and parks: (c) OpenStreetMap contributors (ODbL 1.0), data via Overpass API; "
            "Elevation: Copernicus DEM GLO-30 (COP-DEM GLO-30 licence)."
        ),
    }
    args.info_out.parent.mkdir(parents=True, exist_ok=True)
    args.info_out.write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    full_stats = {
        "buildings": b_stats,
        "roads": r_stats,
        "parks": p_stats,
        "tiles": t_stats,
        "info": info,
    }
    if args.stats_out:
        args.stats_out.write_text(json.dumps(full_stats, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.landmarks_seed_out:
        seed = write_landmark_seed(
            wdir / "osm_parks_reloj.json",
            wdir / "reloj_wiki.json",
            args.landmarks_seed_out,
        )
        print("landmark seed:", seed, flush=True)


if __name__ == "__main__":
    main()
