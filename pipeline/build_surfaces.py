#!/usr/bin/env python3
"""Build public/data/superficies.pmtiles from pipeline/data/{verde,suelos}.geojson.

Offline vector tiles (no network) with layers "verde" and "suelos", zooms 12-16,
extent 4096, 64-unit buffer on clipped geometries, and only `kind` and `sport`
properties. Coordinates are simplified only below zoom 15 (z12-z14); z15 and z16
keep unsimplified coordinates. Kinds drawn only from zoom N in the style are
omitted below N:
  - track_lane: ground-track-lane-lines minzoom 15 -> omitted at z12-z14.
  - stall: ground-stall-lines minzoom 17 -> only at z16, the tile MapLibre overzooms from.
All other kinds have a fill layer without minzoom and are present at z12-z16.
"""
from __future__ import annotations

import argparse
import gzip
import json
from collections import Counter
from pathlib import Path

import mapbox_vector_tile as mvt
import mercantile
import numpy as np
import shapely
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer
from shapely.geometry import LineString, MultiLineString, MultiPolygon, box, shape
from shapely.strtree import STRtree
from shapely.validation import make_valid

ROOT = Path(__file__).resolve().parents[1]
VERDE_GEOJSON = ROOT / "pipeline" / "data" / "verde.geojson"
SUELOS_GEOJSON = ROOT / "pipeline" / "data" / "suelos.geojson"
OUT_PMTILES = ROOT / "public" / "data" / "superficies.pmtiles"

MIN_ZOOM = 12
MAX_ZOOM = 16
EXTENT = 4096
BUFFER_UNITS = 64
MAX_TILE_GZIP_BYTES = 40_000

# Simplify tolerance in extent units (only applied when z < 15).
SIMPLIFY_UNITS_BY_ZOOM = {12: 3.0, 13: 2.0, 14: 1.0}

# Minimum zoom at which each kind is drawn by src/green.ts and src/ground.ts.
KIND_MIN_ZOOM = {
    "verde": {
        "grass": 0,
        "garden": 0,
        "scrub": 0,
        "cemetery": 0,
        "woods": 0,
        "pitch": 0,
    },
    "suelos": {
        "water": 0,
        "pool": 0,
        "track": 0,
        "playground": 0,
        "square": 0,
        "parking": 0,
        "track_lane": 15,
        "stall": 16,
    },
}

ATTRIBUTION = "© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API"


def extract_typed(geom, line: bool):
    if geom is None or geom.is_empty:
        return None
    t = geom.geom_type
    if line:
        if t == "LineString":
            return geom if len(geom.coords) >= 2 else None
        if t == "MultiLineString":
            parts = [g for g in geom.geoms if not g.is_empty and len(g.coords) >= 2]
            return LineString(parts[0]) if len(parts) == 1 else (MultiLineString(parts) if parts else None)
        if t == "GeometryCollection":
            parts = [g for g in geom.geoms if g.geom_type in ("LineString", "MultiLineString") and not g.is_empty]
            if not parts:
                return None
            merged = shapely.union_all(np.array(parts, dtype=object))
            return extract_typed(merged, True)
        return None
    if t == "Polygon":
        return geom if geom.area > 0 and len(geom.exterior.coords) >= 4 else None
    if t == "MultiPolygon":
        parts = [g for g in geom.geoms if g.geom_type == "Polygon" and g.area > 0 and len(g.exterior.coords) >= 4]
        return parts[0] if len(parts) == 1 else (MultiPolygon(parts) if parts else None)
    if t == "GeometryCollection":
        parts = [g for g in geom.geoms if g.geom_type in ("Polygon", "MultiPolygon") and not g.is_empty]
        if not parts:
            return None
        merged = shapely.union_all(np.array(parts, dtype=object))
        return extract_typed(merged, False)
    return None


def make_invalid_handler():
    def on_invalid(g):
        try:
            repaired = make_valid(g)
        except Exception:
            return None
        return extract_typed(repaired, g.geom_type in ("LineString", "MultiLineString"))

    return on_invalid


def load_items(path: Path, layer_name: str) -> list[dict]:
    data = json.loads(path.read_text(encoding="utf-8"))
    items: list[dict] = []
    min_zooms = KIND_MIN_ZOOM[layer_name]
    for feat in data["features"]:
        src_props = feat.get("properties") or {}
        kind = src_props.get("kind")
        if not kind:
            continue
        geom = shape(feat["geometry"])
        if geom.is_empty:
            continue
        if not geom.is_valid:
            geom = make_valid(geom)
        line = geom.geom_type in ("LineString", "MultiLineString")
        props: dict = {"kind": str(kind)}
        if "sport" in src_props and src_props["sport"] is not None:
            props["sport"] = str(src_props["sport"])
        items.append(
            {
                "geom": geom,
                "props": props,
                "line": line,
                "min_zoom": min_zooms.get(str(kind), 0),
            }
        )
    return items


def make_layer_index(items: list[dict]):
    geoms = np.array([it["geom"] for it in items], dtype=object)
    tree = STRtree(geoms)
    return geoms, tree


def tile_features(items: list[dict], geoms: np.ndarray, tree: STRtree, z: int, bx0, by0, bx1, by1, want_line: bool):
    span_x = bx1 - bx0
    span_y = by1 - by0
    buf_x = span_x * BUFFER_UNITS / EXTENT
    buf_y = span_y * BUFFER_UNITS / EXTENT
    qbox = box(bx0 - buf_x, by0 - buf_y, bx1 + buf_x, by1 + buf_y)
    cand = tree.query(qbox, predicate="intersects")
    tol = span_x * SIMPLIFY_UNITS_BY_ZOOM.get(z, 0.0) / EXTENT if z < 15 else 0.0
    feats = []
    for idx in cand:
        it = items[int(idx)]
        if it["line"] != want_line or it["min_zoom"] > z:
            continue
        g = it["geom"]
        try:
            if tol > 0:
                g = g.simplify(tol, preserve_topology=True)
            g = g.intersection(qbox)
        except Exception:
            continue
        g = extract_typed(g, want_line)
        if g is None or g.is_empty:
            continue
        feats.append({"properties": it["props"], "geometry": g})
    return feats


def build(out_path: Path = OUT_PMTILES) -> dict:
    verde_items = load_items(VERDE_GEOJSON, "verde")
    suelos_items = load_items(SUELOS_GEOJSON, "suelos")
    # suelos mixes polygon surfaces and line features (track_lane at z15+); split for typed extraction.
    suelos_poly = [it for it in suelos_items if not it["line"]]
    suelos_line = [it for it in suelos_items if it["line"]]

    v_geoms, v_tree = make_layer_index(verde_items)
    sp_geoms, sp_tree = make_layer_index(suelos_poly)
    sl_geoms, sl_tree = make_layer_index(suelos_line)

    minx = min(g.bounds[0] for g in np.concatenate([v_geoms, sp_geoms, sl_geoms]))
    miny = min(g.bounds[1] for g in np.concatenate([v_geoms, sp_geoms, sl_geoms]))
    maxx = max(g.bounds[2] for g in np.concatenate([v_geoms, sp_geoms, sl_geoms]))
    maxy = max(g.bounds[3] for g in np.concatenate([v_geoms, sp_geoms, sl_geoms]))

    # Margin covering the 64-unit buffer at z12 (largest tile span in the archive).
    margin = (360.0 / (2 ** MIN_ZOOM)) * (BUFFER_UNITS / EXTENT) * 1.1
    tile_keys = sorted(
        {
            (t.z, t.x, t.y)
            for z in range(MIN_ZOOM, MAX_ZOOM + 1)
            for t in mercantile.tiles(minx - margin, miny - margin, maxx + margin, maxy + margin, [z])
        },
        key=lambda t: zxy_to_tileid(t[0], t[1], t[2]),
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    stats = {
        "tiles_written": 0,
        "zoom_tile_counts": Counter(),
        "layer_feature_instances": Counter(),
        "max_tile_bytes_gz": 0,
        "max_tile_zxy": None,
        "max_tile_bytes_mvt": 0,
        "max_tile_gz_by_zoom": {},
    }

    with out_path.open("wb") as f:
        writer = Writer(f)
        for z, x, y in tile_keys:
            ul_lon, ul_lat = mercantile.ul(x, y, z)
            lr_lon, lr_lat = mercantile.ul(x + 1, y + 1, z)
            bx0, by0, bx1, by1 = ul_lon, lr_lat, lr_lon, ul_lat

            v_feats = tile_features(verde_items, v_geoms, v_tree, z, bx0, by0, bx1, by1, False)
            s_feats = tile_features(suelos_poly, sp_geoms, sp_tree, z, bx0, by0, bx1, by1, False)
            if z >= 15:
                s_feats += tile_features(suelos_line, sl_geoms, sl_tree, z, bx0, by0, bx1, by1, True)

            layers = []
            for name, feats in (("verde", v_feats), ("suelos", s_feats)):
                if feats:
                    layers.append({"name": name, "features": feats})
                    stats["layer_feature_instances"][name] += len(feats)

            if not layers:
                continue

            raw_mvt = mvt.encode(
                layers,
                default_options={
                    "quantize_bounds": (bx0, by0, bx1, by1),
                    "extents": EXTENT,
                    "y_coord_down": False,
                    "check_winding_order": True,
                    "on_invalid_geometry": make_invalid_handler(),
                },
            )
            gz = gzip.compress(raw_mvt, compresslevel=6, mtime=0)
            writer.write_tile(zxy_to_tileid(z, x, y), gz)
            stats["tiles_written"] += 1
            stats["zoom_tile_counts"][str(z)] += 1
            if len(gz) > stats["max_tile_gz_by_zoom"].get(str(z), 0):
                stats["max_tile_gz_by_zoom"][str(z)] = len(gz)
            if len(gz) > stats["max_tile_bytes_gz"]:
                stats["max_tile_bytes_gz"] = len(gz)
                stats["max_tile_zxy"] = [z, x, y]
                stats["max_tile_bytes_mvt"] = len(raw_mvt)

        header = {
            "tile_type": TileType.MVT,
            "tile_compression": Compression.GZIP,
            "min_zoom": MIN_ZOOM,
            "max_zoom": MAX_ZOOM,
            "min_lon_e7": int(round(minx * 10_000_000)),
            "min_lat_e7": int(round(miny * 10_000_000)),
            "max_lon_e7": int(round(maxx * 10_000_000)),
            "max_lat_e7": int(round(maxy * 10_000_000)),
            "center_zoom": 14,
            "center_lon_e7": int(round(-98.7525 * 10_000_000)),
            "center_lat_e7": int(round(20.1175 * 10_000_000)),
        }
        metadata = {
            "name": "pachuca-superficies",
            "format": "pbf",
            "bounds": f"{minx},{miny},{maxx},{maxy}",
            "center": "-98.7525,20.1175,14",
            "minzoom": str(MIN_ZOOM),
            "maxzoom": str(MAX_ZOOM),
            "type": "overlay",
            "version": "1",
            "description": "Pachuca green areas (verde) and ground surfaces (suelos)",
            "attribution": ATTRIBUTION,
            "vector_layers": [
                {
                    "id": "verde",
                    "description": "Green area polygons from pipeline/data/verde.geojson",
                    "minzoom": str(MIN_ZOOM),
                    "maxzoom": str(MAX_ZOOM),
                    "fields": {"kind": "String", "sport": "String"},
                },
                {
                    "id": "suelos",
                    "description": "Ground surface polygons and track_lane lines from pipeline/data/suelos.geojson",
                    "minzoom": str(MIN_ZOOM),
                    "maxzoom": str(MAX_ZOOM),
                    "fields": {"kind": "String", "sport": "String"},
                },
            ],
        }
        writer.finalize(header, metadata)

    stats["zoom_tile_counts"] = dict(stats["zoom_tile_counts"])
    stats["layer_feature_instances"] = dict(stats["layer_feature_instances"])
    stats["archive_bytes"] = out_path.stat().st_size
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path, default=OUT_PMTILES)
    args = ap.parse_args()
    stats = build(args.out)
    print(json.dumps(stats, ensure_ascii=False, sort_keys=True))
    print(
        f"largest gzip tile: z{stats['max_tile_zxy'][0]} x{stats['max_tile_zxy'][1]} y{stats['max_tile_zxy'][2]} "
        f"= {stats['max_tile_bytes_gz']} bytes ({stats['max_tile_bytes_gz'] / 1024:.2f} KiB), "
        f"limit {MAX_TILE_GZIP_BYTES} bytes"
    )
    if stats["max_tile_bytes_gz"] >= MAX_TILE_GZIP_BYTES:
        raise RuntimeError(f"Largest gzip tile {stats['max_tile_bytes_gz']} B exceeds limit {MAX_TILE_GZIP_BYTES} B")


if __name__ == "__main__":
    main()
