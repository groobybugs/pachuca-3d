#!/usr/bin/env python3
"""Extract real OSM road centre lines from public/data/city.pmtiles (z16, layer `roads`).

Stitches tile-clipped pieces that belong to the same OSM way (`id` + `class`), dissolving
the small tile buffer overlaps without inventing geometry, simplifies to ~0.7 m in local
ground metres, and writes compact integer-delta JSON split in square zones to public/data/vida/.

Output schema (consumed by src/trafficMath.ts):
  zonas.json, read first:
  {
    "origin": [lng, lat],   // local metric origin (Web Mercator ground metres)
    "unit": 0.2,            // metres per integer coordinate unit
    "classes": [str, ...],  // OSM highway class lookup table
    "names": [str, ...],    // ONLY bus corridor names (containing Tuzobús / Tuzobus)
    "zoneM": 1250,          // side of each zone; zone 0_0 is centred on origin
    "zones": ["0_0", ...]   // existing files
  }
  {zx}_{zy}.json, one per zone, with every road that touches it (a road can be in several):
  {
    "ids": [int, ...],      // stable road number, to join zones without repeating roads
    "roads": [
      [class_index, name_index_or_-1, [x0, y0, dx1, dy1, ...], width_dm_if_narrow], ...
    ]
  }
  Coordinates are integers in `unit` metres relative to local metres of `origin`; first point
  is absolute (x0, y0), subsequent pairs are deltas from the previous point.

Run:
  python3 -B pipeline/build_traffic.py
"""
from __future__ import annotations

import gzip
import json
import math
from pathlib import Path

import mapbox_vector_tile as mvt
import numpy as np
import shapely
from shapely.geometry import LineString, MultiLineString
from shapely.strtree import STRtree
from pmtiles.reader import MmapSource, Reader

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PMTILES = PROJECT_ROOT / "public" / "data" / "city.pmtiles"
OUT_DIR = PROJECT_ROOT / "public" / "data" / "vida"

ZOOM = 16
MVT_EXTENT = 4096
ORIGIN_LNG = -98.7318
ORIGIN_LAT = 20.1276
SIMPLIFY_TOLERANCE_M = 0.85
UNIT_M = 0.2
JOIN_ENDS_M = 0.6
MAX_GZIP_BYTES = 400 * 1024
MAX_ZONE_GZIP_BYTES = 16 * 1024
# El radio de carga (ZONE_LOAD_RADIUS_M en src/trafficMath.ts) cabe en media zona: la vista inicial baja un solo archivo.
ZONE_M = 1250
MIN_PART_LENGTH_M = 6.0
MAX_SOURCE_DEVIATION_M = 1.25
# Solo las clases que circulan en la simulación (VEHICLE_CLASSES en src/trafficMath.ts).
VEHICLE_CLASSES = {"trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link", "tertiary", "tertiary_link", "residential", "unclassified", "living_street", "service", "busway", "road"}

EARTH_CIRCUMFERENCE = 2.0 * math.pi * 6378137.0


def lng_lat_to_local_meters(lng: float, lat: float) -> tuple[float, float]:
    """Exact local ground metres (east, north) relative to ORIGIN (matches TS)."""
    lat0 = math.radians(ORIGIN_LAT)
    s = 1.0 / (EARTH_CIRCUMFERENCE * math.cos(lat0))
    x0 = (ORIGIN_LNG + 180.0) / 360.0
    y0 = (1.0 - math.asinh(math.tan(lat0)) / math.pi) / 2.0
    cl = max(-85.05112878, min(85.05112878, lat))
    lat_rad = math.radians(cl)
    x = (lng + 180.0) / 360.0
    y = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0
    return ((x - x0) / s, -(y - y0) / s)


def tile_pix_to_local(px: float, py: float, tx: int, ty: int) -> tuple[float, float]:
    """Convert MVT pixel coords (y down) inside z16 tile (tx, ty) to local ground metres."""
    world_size = float(MVT_EXTENT * (1 << ZOOM))
    gx = tx * MVT_EXTENT + px
    gy = ty * MVT_EXTENT + py
    lng = (gx / world_size) * 360.0 - 180.0
    ny = gy / world_size
    lat = math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * ny))))
    return lng_lat_to_local_meters(lng, lat)


def is_bus_corridor_name(name: str) -> bool:
    return "Tuzobús" in name or "Tuzobus" in name


def clean_ring_points(coords) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for x, y in coords:
        if not (math.isfinite(x) and math.isfinite(y)):
            continue
        if out and math.hypot(out[-1][0] - x, out[-1][1] - y) < 0.05:
            continue
        out.append((float(x), float(y)))
    return out


def iter_line_geoms(geom):
    if geom is None or geom.is_empty:
        return
    if isinstance(geom, LineString):
        yield geom
    elif isinstance(geom, MultiLineString):
        for g in geom.geoms:
            if isinstance(g, LineString) and not g.is_empty:
                yield g


def join_ends(lines: list[LineString]) -> list[LineString]:
    """Give piece ends closer than JOIN_ENDS_M exactly the same coordinates."""
    ends: list[tuple[float, float]] = []

    def shared(point):
        for end in ends:
            if math.hypot(end[0] - point[0], end[1] - point[1]) < JOIN_ENDS_M:
                return end
        ends.append(point)
        return point

    out = []
    for line in lines:
        pts = list(line.coords)
        pts[0], pts[-1] = shared(pts[0]), shared(pts[-1])
        if len(pts) > 2 or pts[0] != pts[-1]:
            out.append(LineString(pts))
    return out


def narrow_width(gaps: list[tuple[float, float]], total_m: float) -> float | None:
    """Narrowest asphalt width that covers at least 10% of a way, or None if it is never tight."""
    covered = 0.0
    for width, length in sorted(gaps):
        covered += length
        if covered >= 0.1 * total_m:
            return width
    return None


def load_stitched_lines(pmtiles_path: Path):
    groups: dict[tuple[int, str], dict] = {}
    raw_pieces = 0
    decoded_road_features = 0

    with pmtiles_path.open("rb") as fh:
        reader = Reader(MmapSource(fh))
        meta = reader.metadata()
        west, south, east, north = [float(v) for v in meta["bounds"].split(",")]
        n_world = float(MVT_EXTENT * (1 << ZOOM))

        def lon_to_tile_x(lon: float) -> int:
            return int(((lon + 180.0) / 360.0) * n_world // MVT_EXTENT)

        def lat_to_tile_y(lat: float) -> int:
            s = math.sin(math.radians(lat))
            return int(((0.5 - math.log((1.0 + s) / (1.0 - s)) / (4.0 * math.pi)) * n_world) // MVT_EXTENT)

        x0, x1 = lon_to_tile_x(west), lon_to_tile_x(east)
        y0, y1 = lat_to_tile_y(north), lat_to_tile_y(south)

        tiles_read = 0
        for tx in range(x0, x1 + 1):
            for ty in range(y0, y1 + 1):
                try:
                    blob = reader.get(ZOOM, tx, ty)
                except Exception:
                    blob = None
                if not blob:
                    continue
                if blob[:2] == b"\x1f\x8b":
                    blob = gzip.decompress(blob)
                tile = mvt.decode(blob, default_options={"y_coord_down": True})
                layer = tile.get("roads")
                if not layer:
                    continue
                tiles_read += 1
                for feat in layer.get("features", []):
                    decoded_road_features += 1
                    props = feat.get("properties") or {}
                    cls = str(props.get("class") or "unclassified")
                    name = props.get("name") if isinstance(props.get("name"), str) else ""
                    fid = feat.get("id")
                    geom = feat.get("geometry")
                    gtype = geom.get("type") if geom else None
                    raw_coords = []
                    if gtype == "LineString":
                        raw_coords = [geom["coordinates"]]
                    elif gtype == "MultiLineString":
                        raw_coords = geom["coordinates"]
                    else:
                        continue

                    # Without the tile buffer: the overlap between neighbours differs by centimetres and
                    # used to come out of the merge as a street that doubles back on itself.
                    clipped = shapely.clip_by_rect(MultiLineString(raw_coords), 0, 0, MVT_EXTENT, MVT_EXTENT)
                    for part in iter_line_geoms(clipped):
                        local_pts = clean_ring_points(
                            tile_pix_to_local(px, py, tx, ty) for px, py in part.coords
                        )
                        if len(local_pts) < 2:
                            continue
                        line = LineString(local_pts)
                        raw_pieces += 1
                        key = (int(fid) if fid is not None else -raw_pieces, cls)
                        entry = groups.get(key)
                        if entry is None:
                            entry = {"lines": [], "cls": cls, "name": name, "gaps": []}
                            groups[key] = entry
                        entry["lines"].append(line)
                        if props.get("w") is not None:
                            entry["gaps"].append((float(props["w"]), line.length))
                        # Prefer non-empty name if any tile copy carries it.
                        if name and not entry["name"]:
                            entry["name"] = name

    # Stitch pieces of each OSM way: ends that meet at a tile edge are made identical and
    # linemerge joins contiguous degree-2 chains into full centre-line runs.
    stitched: list[tuple[str, str, LineString, float | None]] = []
    for (fid, cls), entry in sorted(groups.items(), key=lambda kv: kv[0]):
        union = shapely.union_all(np.array(join_ends(entry["lines"]), dtype=object))
        merged = shapely.line_merge(union)
        width = narrow_width(entry["gaps"], sum(l.length for l in entry["lines"]))
        for line in iter_line_geoms(merged):
            if line.length < MIN_PART_LENGTH_M:
                continue
            pts = clean_ring_points(list(line.coords))
            if len(pts) < 2:
                continue
            simp = LineString(pts).simplify(SIMPLIFY_TOLERANCE_M, preserve_topology=False)
            spts = clean_ring_points(list(simp.coords))
            if len(spts) < 2:
                continue
            stitched.append((cls, entry["name"] if is_bus_corridor_name(entry["name"]) else "", LineString(spts), width))

    stats = {
        "bounds": [west, south, east, north],
        "z16_tiles_with_roads": tiles_read,
        "decoded_road_features": decoded_road_features,
        "raw_line_pieces": raw_pieces,
        "unique_way_groups": len(groups),
        "stitched_lines": len(stitched),
    }
    source_union = shapely.union_all(np.array([line for _, _, line, _ in stitched], dtype=object))
    # For verification compare against pre-simplification stitched geometry too.
    pre_simplified_union = shapely.union_all(
        np.array([g for _, lines in groups.items() for g in lines["lines"]], dtype=object)
    )
    return stitched, stats, source_union, pre_simplified_union


def build_payload(stitched):
    classes = sorted({cls for cls, _, _, _ in stitched})
    class_idx = {c: i for i, c in enumerate(classes)}
    bus_names = sorted({name for _, name, _, _ in stitched if name and is_bus_corridor_name(name)})
    name_idx = {n: i for i, n in enumerate(bus_names)}

    roads_out = []
    total_verts = 0
    for cls, name, line, width in sorted(stitched, key=lambda item: (class_idx[item[0]], item[1], item[2].coords[0])):
        coords_int = []
        prev_qx = 0
        prev_qy = 0
        n_written = 0
        for i, (x, y) in enumerate(line.coords):
            qx = int(round(x / UNIT_M))
            qy = int(round(y / UNIT_M))
            if n_written > 0 and qx == prev_qx and qy == prev_qy:
                continue
            if n_written == 0:
                coords_int.extend([qx, qy])
            else:
                coords_int.extend([qx - prev_qx, qy - prev_qy])
            prev_qx, prev_qy = qx, qy
            n_written += 1
        if n_written < 2:
            continue
        ni = name_idx[name] if name else -1
        assert ni < 0 or is_bus_corridor_name(bus_names[ni])
        road = [class_idx[cls], ni, coords_int]
        if width is not None:
            road.append(int(round(width * 10)))
        roads_out.append(road)
        total_verts += n_written

    payload = {
        "origin": [ORIGIN_LNG, ORIGIN_LAT],
        "unit": UNIT_M,
        "classes": classes,
        "names": bus_names,
        "roads": roads_out,
    }
    return payload, classes, bus_names, total_verts


def verify_no_invented_streets(payload, source_tree: STRtree):
    # Decode integer deltas back to local metres and verify sample points along every
    # output segment (endpoints + quarter points + midpoints) lie on real source ways.
    unit = payload["unit"]
    sample_pts = []
    total_length_m = 0.0
    for _, _, flat, *_ in payload["roads"]:
        prev_x = flat[0] * unit
        prev_y = flat[1] * unit
        for i in range(2, len(flat), 2):
            x = prev_x + flat[i] * unit
            y = prev_y + flat[i + 1] * unit
            total_length_m += math.hypot(x - prev_x, y - prev_y)
            sample_pts.append((prev_x, prev_y))
            sample_pts.append((0.75 * prev_x + 0.25 * x, 0.75 * prev_y + 0.25 * y))
            sample_pts.append((0.5 * prev_x + 0.5 * x, 0.5 * prev_y + 0.5 * y))
            sample_pts.append((0.25 * prev_x + 0.75 * x, 0.25 * prev_y + 0.75 * y))
            prev_x, prev_y = x, y

    pts_geom = shapely.points(np.array(sample_pts, dtype=np.float64))
    nearest = source_tree.nearest(pts_geom)
    src_lines = source_tree.geometries
    dists = shapely.distance(pts_geom, src_lines[nearest])
    max_d = float(np.max(dists))
    p99_d = float(np.quantile(dists, 0.99))
    assert max_d <= MAX_SOURCE_DEVIATION_M, f"Output deviates {max_d:.2f} m from source roads (limit {MAX_SOURCE_DEVIATION_M})"
    return max_d, p99_d, len(sample_pts), total_length_m


def zones_of(flat, unit: float) -> set[tuple[int, int]]:
    """Zones touched by a polyline: each segment is cut where it crosses a zone border."""
    zones = set()
    ax, ay = flat[0] * unit / ZONE_M + 0.5, flat[1] * unit / ZONE_M + 0.5
    for i in range(2, len(flat), 2):
        bx, by = ax + flat[i] * unit / ZONE_M, ay + flat[i + 1] * unit / ZONE_M
        cuts = {0.0, 1.0}
        for a, b in ((ax, bx), (ay, by)):
            for border in range(math.ceil(min(a, b)), math.floor(max(a, b)) + 1):
                if a != b:
                    cuts.add((border - a) / (b - a))
        ts = sorted(cuts)
        for t0, t1 in zip(ts, ts[1:]):
            t = (t0 + t1) / 2
            zones.add((math.floor(ax + (bx - ax) * t), math.floor(ay + (by - ay) * t)))
        ax, ay = bx, by
    return zones


def write_zones(payload) -> dict:
    """One file per zone plus zonas.json. Returns sizes for the report."""
    by_zone: dict[tuple[int, int], list[int]] = {}
    for road_id, road in enumerate(payload["roads"]):
        for zone in zones_of(road[2], payload["unit"]):
            by_zone.setdefault(zone, []).append(road_id)
    names = {zone: f"{zone[0]}_{zone[1]}" for zone in sorted(by_zone)}
    files = {
        names[zone]: {"ids": by_zone[zone], "roads": [payload["roads"][i] for i in by_zone[zone]]} for zone in names
    }
    header = {k: payload[k] for k in ("origin", "unit", "classes", "names")}
    files["zonas"] = {**header, "zoneM": ZONE_M, "zones": list(names.values())}

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DIR.glob("*.json"):
        old.unlink()
    sizes = {}
    for name, content in files.items():
        raw = json.dumps(content, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        sizes[name] = len(gzip.compress(raw, compresslevel=9, mtime=0))
        (OUT_DIR / f"{name}.json").write_bytes(raw)
    return sizes


def main() -> None:
    stitched, stats, _src_union, pre_union = load_stitched_lines(DEFAULT_PMTILES)
    stitched = [item for item in stitched if item[0] in VEHICLE_CLASSES]
    payload, classes, bus_names, total_verts = build_payload(stitched)

    # Source tree over pre-simplification real OSM road pieces (zero simplification bias).
    pre_lines = list(pre_union.geoms) if isinstance(pre_union, MultiLineString) else [pre_union]
    pre_lines = [g for g in pre_lines if isinstance(g, LineString) and not g.is_empty]
    source_tree = STRtree(pre_lines)
    max_d, p99_d, n_sample_pts, total_length_m = verify_no_invented_streets(payload, source_tree)

    # Ensure non-bus names are never stored anywhere in payload.
    assert len(bus_names) > 0, "Expected Tuzobús corridors in city.pmtiles"
    for n in bus_names:
        assert is_bus_corridor_name(n)

    sizes = write_zones(payload)
    total_gz = sum(sizes.values())
    max_zone_gz = max(sizes.values())

    bus_corridor_roads = sum(1 for r in payload["roads"] if r[1] >= 0)
    bus_corridor_length_m = 0.0
    unit = payload["unit"]
    for _, ni, flat, *_ in payload["roads"]:
        if ni < 0:
            continue
        x, y = flat[0] * unit, flat[1] * unit
        for k in range(2, len(flat), 2):
            nx, ny = x + flat[k] * unit, y + flat[k + 1] * unit
            bus_corridor_length_m += math.hypot(nx - x, ny - y)
            x, y = nx, ny

    report = {
        **stats,
        "simplify_tolerance_m": SIMPLIFY_TOLERANCE_M,
        "unit_m": UNIT_M,
        "output_roads": len(payload["roads"]),
        "bus_corridor_roads": bus_corridor_roads,
        "bus_corridor_length_km": round(bus_corridor_length_m / 1000.0, 2),
        "output_vertices": total_verts,
        "decoded_vertices": total_verts,
        "verified_sample_points": n_sample_pts,
        "total_road_length_km": round(total_length_m / 1000.0, 1),
        "classes_count": len(classes),
        "bus_corridor_names": bus_names,
        "max_deviation_from_source_m": round(max_d, 3),
        "p99_deviation_from_source_m": round(p99_d, 3),
        "zones": len(sizes) - 1,
        "first_view_gzip_bytes": sizes["zonas"] + sizes["0_0"],
        "max_zone_gzip_bytes": max_zone_gz,
        "total_gzip_bytes": total_gz,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if total_gz > MAX_GZIP_BYTES or max_zone_gz > MAX_ZONE_GZIP_BYTES:
        raise SystemExit(f"vida/ gzip {total_gz} (max zone {max_zone_gz}) exceeds budget {MAX_GZIP_BYTES} / {MAX_ZONE_GZIP_BYTES}")


if __name__ == "__main__":
    main()
