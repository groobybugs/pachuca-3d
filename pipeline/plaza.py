#!/usr/bin/env python3
"""Build static public/data/plaza.geojson and offline original textures.

Inputs:
  - Real OpenStreetMap Overpass response (trees, pedestrian areas, squares, lamps).
    Never invents trees or lamps. All positions come from OSM nodes/ways.
  - Optional local caches (no network) to bound the physical Plaza Independencia
    ground surface around the Reloj so it never spills onto vehicular streets or
    building footprints.

Textures are original, deterministic Pillow/NumPy drawings (no external images):
  - public/textures/cantera_pavers.png: seamless warm-gray cantera paving (#cfc6b6),
    one stone family, hue spread < 4 deg, tone spread < 6 %, fine joints.
  - public/textures/grass.png: seamless 256x256 muted Mexican highland grass with
    soft mowing bands and dry olive patches.
  - public/textures/tree_canopy_0..3.png: multi-tone leafy canopies with soft
    drop shadow and generous transparent margins (no clipped sprites).

Run (offline once Overpass JSON is saved):
  python3 -B pipeline/plaza.py \
    --input /tmp/overpass_plaza_raw.json
"""
from __future__ import annotations

import argparse
import json
import math
import pickle
import random
import subprocess
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFilter
import numpy as np
from shapely.geometry import LineString, Point, Polygon, mapping, shape
from shapely.ops import unary_union

ORIGIN_LON = -98.7318009
ORIGIN_LAT = 20.1275717
MERC_R = 6378137.0
OSM_ATTRIBUTION = "© OpenStreetMap contributors (ODbL 1.0), datos vía Overpass API"
OVERPASS_URL = "https://overpass-api.de/api/interpreter"
OVERPASS_QUERY = (
    "[out:json][timeout:18];("
    'node(around:320,20.1275717,-98.7318009)["natural"="tree"];'
    'way(around:90,20.1275717,-98.7318009)["highway"="pedestrian"];'
    'way(around:90,20.1275717,-98.7318009)["place"="square"];'
    'node(around:280,20.1275717,-98.7318009)["highway"="street_lamp"];'
    ");out geom;"
)
CURL_UA = "PachucaUrbanAtlas/1.0 (https://www.openstreetmap.org/copyright; local educational atlas)"

SPRITE_PX = 160
CANOPY_PX = 112  # nominal crown diameter inside the 160 px sprite (icon-size divisor)

# Non-vehicular highway classes excluded from street buffers when deriving plaza ground.
NON_VEHICULAR = {"footway", "path", "pedestrian", "steps", "corridor", "cycleway"}


def to_local(lon: float, lat: float) -> tuple[float, float]:
    x = math.radians(lon - ORIGIN_LON) * MERC_R
    y0 = math.log(math.tan(math.pi / 4.0 + math.radians(ORIGIN_LAT) / 2.0))
    y = (math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0)) - y0) * MERC_R
    return (x, y)


def to_lonlat(x: float, y: float) -> list[float]:
    lon = ORIGIN_LON + math.degrees(x / MERC_R)
    y0 = math.log(math.tan(math.pi / 4.0 + math.radians(ORIGIN_LAT) / 2.0))
    lat = math.degrees(2.0 * math.atan(math.exp((y + y0 * MERC_R) / MERC_R)) - math.pi / 2.0)
    return [round(lon, 7), round(lat, 7)]


def ring_lonlat(ring: list[tuple[float, float]] | Any) -> list[list[float]]:
    coords = [to_lonlat(float(p[0]), float(p[1])) for p in ring]
    cleaned: list[list[float]] = []
    for c in coords:
        if not cleaned or c != cleaned[-1]:
            cleaned.append(c)
    if len(cleaned) >= 3 and cleaned[0] != cleaned[-1]:
        cleaned.append(cleaned[0])
    return cleaned


def poly_features(geom: Any, props: dict[str, Any]) -> list[dict[str, Any]]:
    if geom is None or geom.is_empty:
        return []
    geoms = []
    if geom.geom_type == "Polygon":
        geoms = [geom]
    elif geom.geom_type == "MultiPolygon":
        geoms = list(geom.geoms)
    out = []
    for g in geoms:
        if g.area < 2.0:
            continue
        rings = [ring_lonlat(g.exterior.coords)] + [ring_lonlat(h.coords) for h in g.interiors]
        out.append({
            "type": "Feature",
            "properties": props,
            "geometry": {"type": "Polygon", "coordinates": rings},
        })
    return out


def add_paved_polygon(
    features: list[dict[str, Any]],
    poly: Polygon,
    kind: str,
    osm_id: int,
    extra: dict[str, Any] | None = None,
) -> None:
    base = {"kind": kind, "osm_id": int(osm_id), **(extra or {})}
    inner = poly.buffer(-2.6, join_style="mitre") if poly.area >= 120.0 else poly
    if inner.is_empty:
        inner = poly
    border = poly.difference(inner)
    feats = poly_features(inner, {**base, "part": "field", "area_m2": round(inner.area, 1)})
    bfeats = poly_features(border, {**base, "part": "border"})
    # Thin inner inlay accent band (0.45 m wide) framing the paved field.
    inner_inlay = inner.buffer(-0.45, join_style="mitre")
    inlay = inner.difference(inner_inlay) if not inner_inlay.is_empty else Polygon()
    ifeats = poly_features(inlay, {**base, "part": "inlay"})
    features.extend(feats)
    features.extend(bfeats)
    features.extend(ifeats)
    # Crisp outer kerb line (LineString) for a subtle architectural border.
    features.append({
        "type": "Feature",
        "properties": {**base, "part": "kerb"},
        "geometry": {
            "type": "LineString",
            "coordinates": ring_lonlat(poly.exterior.coords),
        },
    })


def derive_plaza_ground(
    veh_roads: list[LineString],
    buildings: list[Polygon],
) -> Any:
    veh_buf = unary_union([l.buffer(7.5, cap_style="flat", join_style="mitre") for l in veh_roads])
    b_buf = unary_union([p.buffer(1.2) for p in buildings])
    raw = Point(0.0, 0.0).buffer(62.0).difference(veh_buf).difference(b_buf)
    parts = list(raw.geoms) if hasattr(raw, "geoms") else [raw]
    parts = [p for p in parts if not p.is_empty and p.area > 100.0]
    if not parts:
        return None
    parts.sort(key=lambda g: (g.distance(Point(0.0, 0.0)), -g.area))
    core = parts[0]
    # Smooth tiny jagged corners without crossing real street/building clearances.
    smooth = core.buffer(1.4, join_style="round").buffer(-1.4, join_style="round")
    smooth = smooth.difference(veh_buf).difference(b_buf)
    sparts = list(smooth.geoms) if hasattr(smooth, "geoms") else [smooth]
    sparts = [p for p in sparts if not p.is_empty and p.distance(Point(0.0, 0.0)) < 20.0 and p.area > 150.0]
    if not sparts:
        sparts = [core]
    core = unary_union(sparts).simplify(1.3, preserve_topology=True).difference(veh_buf).difference(b_buf)
    # Monument kerb/garden ring (OSM way 207202263) stays clear around the clock base.
    reloj_ring = Polygon([(-5.3, 14.0), (-14.0, -5.1), (5.2, -14.0), (14.0, 5.1)]).buffer(
        1.6, join_style="mitre"
    )
    final = core.difference(reloj_ring)
    overlap_veh = final.intersection(veh_buf).area
    assert overlap_veh < 1.0, f"Plaza ground overlaps vehicular street buffer by {overlap_veh:.1f} m2"
    return final


def build_geojson(overpass: dict[str, Any], streets_cache: Path | None, buildings_cache: Path | None) -> dict[str, Any]:
    features: list[dict[str, Any]] = []

    # 1) Physical Plaza Independencia foreground around the Reloj (ground level only).
    veh_roads: list[LineString] = []
    buildings: list[Polygon] = []
    if streets_cache and streets_cache.exists():
        hw = json.loads(streets_cache.read_text(encoding="utf-8")).get("elements", [])
        for e in hw:
            if e.get("type") != "way" or "geometry" not in e:
                continue
            h = e.get("tags", {}).get("highway", "")
            if h in NON_VEHICULAR:
                continue
            pts = [to_local(p["lon"], p["lat"]) for p in e["geometry"] if "lon" in p and "lat" in p]
            if len(pts) >= 2 and LineString(pts).distance(Point(0.0, 0.0)) < 160.0:
                veh_roads.append(LineString(pts))
    if buildings_cache and buildings_cache.exists():
        rows = pickle.loads(buildings_cache.read_bytes())
        for r in rows:
            g = r.get("geometry")
            if g is None:
                continue
            s = shape(g) if isinstance(g, dict) else g
            if s.is_empty:
                continue
            cx = (s.bounds[0] + s.bounds[2]) / 2.0
            cy = (s.bounds[1] + s.bounds[3]) / 2.0
            if abs(cx - ORIGIN_LON) > 0.0025 or abs(cy - ORIGIN_LAT) > 0.0025:
                continue
            coords = [to_local(x, y) for x, y in s.exterior.coords]
            p = Polygon(coords)
            if not p.is_valid:
                p = p.buffer(0)
            if p.area > 5.0 and p.geom_type == "Polygon":
                buildings.append(p)
    if veh_roads and buildings:
        ground = derive_plaza_ground(veh_roads, buildings)
        if ground is not None and not ground.is_empty:
            # Polygon parts with holes (Reloj ring) become field directly to preserve holes.
            for f in poly_features(ground, {"kind": "plaza", "part": "field", "osm_id": 207202263, "origin": "streets-buildings-clearance"}):
                features.append(f)
            # Decorative perimeter border on the plaza field where wide enough.
            parts = list(ground.geoms) if ground.geom_type == "MultiPolygon" else [ground]
            for g in parts:
                inner = g.buffer(-2.8, join_style="round")
                if not inner.is_empty:
                    # Border follows outer ring and inner courtyard hole, clipped to stone band.
                    outer_band = g.difference(g.buffer(-2.8, join_style="round"))
                    features.extend(poly_features(outer_band, {"kind": "plaza", "part": "border", "osm_id": 207202263}))
                features.append({
                    "type": "Feature",
                    "properties": {"kind": "plaza", "part": "kerb", "osm_id": 207202263},
                    "geometry": {"type": "LineString", "coordinates": ring_lonlat(g.exterior.coords)},
                })

    # 2) Real OSM pedestrian areas and squares from the permitted Overpass query.
    ped_count = 0
    sq_count = 0
    seen_ways: set[int] = set()
    for e in overpass.get("elements", []):
        if e.get("type") != "way" or e["id"] in seen_ways or "geometry" not in e:
            continue
        seen_ways.add(e["id"])
        tags = e.get("tags", {})
        pts = [to_local(p["lon"], p["lat"]) for p in e.get("geometry", []) if "lon" in p and "lat" in p]
        if len(pts) < 4 or pts[0] != pts[-1]:
            continue
        poly = Polygon(pts)
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty:
            continue
        geoms = list(poly.geoms) if poly.geom_type == "MultiPolygon" else [poly]
        if tags.get("highway") == "pedestrian":
            ped_count += 1
            for g in geoms:
                add_paved_polygon(features, g, "pedestrian", int(e["id"]), {"area_m2": round(g.area, 1)})
        elif tags.get("place") == "square":
            sq_count += 1
            for g in geoms:
                add_paved_polygon(features, g, "plaza", int(e["id"]), {"osm_square": True})

    # 3) Real OSM trees (positions exact; crown_m/tone are documented graphic styling only).
    tree_count = 0
    lamp_count = 0
    seen_nodes: set[int] = set()
    for e in overpass.get("elements", []):
        if e.get("type") != "node" or e["id"] in seen_nodes:
            continue
        if "lon" not in e or "lat" not in e:
            continue
        tags = e.get("tags", {})
        if tags.get("natural") == "tree":
            seen_nodes.add(e["id"])
            tree_count += 1
            oid = int(e["id"])
            leaf_type = tags.get("leaf_type")
            leaf_cycle = tags.get("leaf_cycle")
            if leaf_cycle == "evergreen":
                tone = (oid % 2)  # 0 or 1: deeper green families
            else:
                tone = ((oid * 2654435761) % 997) % 4
            crown_m = round(8.8 + ((oid * 7919) % 29) / 10.0, 1)  # 8.8..11.6 m graphic crown diameter
            features.append({
                "type": "Feature",
                "properties": {
                    "kind": "tree",
                    "osm_id": oid,
                    "tone": int(tone),
                    "crown_m": crown_m,
                    "leaf_type": leaf_type,
                    "leaf_cycle": leaf_cycle,
                },
                "geometry": {"type": "Point", "coordinates": to_lonlat(*to_local(e["lon"], e["lat"]))},
            })
        elif tags.get("highway") == "street_lamp":
            seen_nodes.add(e["id"])
            lamp_count += 1
            features.append({
                "type": "Feature",
                "properties": {"kind": "lamp", "osm_id": int(e["id"])},
                "geometry": {"type": "Point", "coordinates": [round(e["lon"], 7), round(e["lat"], 7)]},
            })

    return {
        "type": "FeatureCollection",
        "name": "Pachuca · Plaza Independencia y arbolado OSM",
        "attribution": OSM_ATTRIBUTION,
        "license": "ODbL-1.0",
        "metadata": {
            "origin": [ORIGIN_LON, ORIGIN_LAT],
            "local_crs": "Mercator local en metros [este, norte] respecto a origin; GeoJSON en WGS84 [lon, lat]",
            "timestamp_osm_base": overpass.get("osm3s", {}).get("timestamp_osm_base"),
            "source": OSM_ATTRIBUTION,
            "overpass_url": OVERPASS_URL,
            "counts": {"trees": tree_count, "pedestrian_ways": ped_count, "square_ways": sq_count, "street_lamps": lamp_count},
            "note": "Posiciones de árboles 100% reales de OSM (natural=tree). crown_m y tone son parámetros gráficos deterministas del símbolo, no mediciones de copa.",
        },
        "features": features,
    }


def _periodic_value_noise(size: int, cells: int, seed: int) -> np.ndarray:
    """Smooth value noise periodic over `size` pixels with `cells` lattice cells per side."""
    r = np.random.default_rng(seed)
    lat = r.normal(0.0, 1.0, size=(cells, cells)).astype(np.float32)
    coords = np.linspace(0.0, cells, size, endpoint=False, dtype=np.float32)
    fl = np.floor(coords)
    i0 = fl.astype(np.int32) % cells
    i1 = (i0 + 1) % cells
    f = (coords - fl).astype(np.float32)
    w = (f * f * (3.0 - 2.0 * f)).astype(np.float32)
    wx = w[None, :]
    wy = w[:, None]
    v00 = lat[i0[:, None], i0[None, :]]
    v01 = lat[i0[:, None], i1[None, :]]
    v10 = lat[i1[:, None], i0[None, :]]
    v11 = lat[i1[:, None], i1[None, :]]
    return (v00 * (1.0 - wx) + v01 * wx) * (1.0 - wy) + (v10 * (1.0 - wx) + v11 * wx) * wy


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _seamless_cantera(path: Path) -> None:
    """256x256 seamless warm-gray cantera paving, one stone family around #cfc6b6.

    Running bond 8 slabs x 16 courses (slab 32x16 texels). Registered with
    pixelRatio 2 -> 16x8 CSS px slabs and 1 CSS px fine joints at integer zooms
    (2x larger than the previous 8x4 px blocks; 16 CSS px is ~0.8-1.1 m ground
    at z20-z20.5 close-up). All modulation is multiplicative on the base RGB so
    hue stays at the cantera hue (~38 deg) with < 1 deg spread and tone < 6 %.
    """
    size = 256
    rng = np.random.default_rng(20261224)
    base = np.array([209.0, 200.0, 184.0], dtype=np.float32)  # pre-compensated mean -> #cfc6b6

    slab_w = 32
    slab_h = 16
    rows = size // slab_h
    cols = size // slab_w

    # Per-slab tonal offset (deterministic, identical across texture wrap via col index).
    tone_table = rng.uniform(-0.015, 0.015, size=(rows, cols)).astype(np.float32)

    yy, xx = np.mgrid[0:size, 0:size]
    row = (yy // slab_h) % rows
    shift = (row % 2) * (slab_w // 2)  # running bond half-slab offset
    local_x = (xx - shift) % size
    col = (local_x // slab_w) % cols
    dx = local_x % slab_w
    dy = yy % slab_h

    slab_tone = tone_table[row, col]
    mottle = 0.004 * _periodic_value_noise(size, 8, 7801) + 0.0025 * _periodic_value_noise(size, 16, 7802)
    grain = rng.normal(0.0, 0.0022, size=(size, size)).astype(np.float32)

    # Fine joints: 2 texels (1 CSS px at pixelRatio 2) plus a 1-texel soft inner bevel.
    joint = (dx < 2) | (dy < 2)
    joint_soft = (dx == 2) | (dy == 2)
    scale = 1.0 + slab_tone + mottle + grain
    scale = np.where(joint_soft, 1.0 + slab_tone * 0.6 - 0.006, scale)
    scale = np.where(joint, 1.0 - 0.027 + grain * 0.5, scale)

    # Very slight mineral warmth variation (< 1 deg hue spread) keeps stone organic.
    warm = 0.003 * _periodic_value_noise(size, 12, 7803)
    r = base[0] * scale + warm * 5.0
    g = base[1] * scale + warm * 1.0
    b = base[2] * scale - warm * 2.5

    rgb = np.clip(np.stack([r, g, b], axis=-1), 0, 255).astype(np.uint8)
    alpha = np.full((size, size, 1), 255, dtype=np.uint8)
    Image.fromarray(np.concatenate([rgb, alpha], axis=-1), "RGBA").save(path, optimize=True)


def _seamless_grass(path: Path) -> None:
    """256x256 original seamless Mexican highland grass texture.

    Muted olive-meadow greens with soft dry straw-olive patches and gentle mowing
    bands. Uses coprime lattice periods (3, 5, 7, 11) and non-axis-aligned integer
    wavenumbers on the 256 px torus so the tile is seamless without grid-aligned
    repetition. Opaque RGBA.
    """
    size = 256
    rng = np.random.default_rng(20261225)

    base_green = np.array([141.0, 161.0, 110.0], dtype=np.float32)   # muted highland olive-meadow
    lush_green = np.array([121.0, 146.0, 97.0], dtype=np.float32)    # deeper irrigated turf
    sage_green = np.array([154.0, 171.0, 119.0], dtype=np.float32)   # sunlit sage olive
    dry_olive = np.array([166.0, 168.0, 116.0], dtype=np.float32)    # soft dry highland straw-olive

    patch = (
        0.55 * _periodic_value_noise(size, 3, 9101)
        + 0.30 * _periodic_value_noise(size, 5, 9102)
        + 0.15 * _periodic_value_noise(size, 11, 9103)
    )
    patch = patch / (np.std(patch) + 1e-6)

    dry = (
        0.60 * _periodic_value_noise(size, 3, 9201)
        + 0.28 * _periodic_value_noise(size, 7, 9202)
        + 0.12 * _periodic_value_noise(size, 11, 9203)
    )
    dry = dry / (np.std(dry) + 1e-6)

    # Base turf blend: deeper green in hollows, lighter sage on crowns.
    t_sage = _smoothstep(-0.9, 1.3, patch)[..., None]
    t_lush = _smoothstep(0.2, -1.3, patch)[..., None]
    col = base_green[None, None, :] * (1.0 - 0.55 * t_sage - 0.45 * t_lush)
    col += sage_green[None, None, :] * (0.55 * t_sage) + lush_green[None, None, :] * (0.45 * t_lush)

    # Soft dry patches (low contrast, max ~0.6 blend in patch cores, never neon or brown).
    dry_mask = _smoothstep(0.75, 2.1, dry)[..., None]
    col = col * (1.0 - 0.60 * dry_mask) + dry_olive[None, None, :] * (0.60 * dry_mask)

    # Soft mowing bands along a non-axis-aligned torus direction (wavenumber 3, 2 -> ~71 px period),
    # with gentle organic phase warp so bands never form a rigid grid.
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    warp = 0.55 * _periodic_value_noise(size, 4, 9301) + 0.25 * _periodic_value_noise(size, 7, 9302)
    phase = (2.0 * math.pi * (3.0 * xx + 2.0 * yy) / size) + warp
    mow = np.sin(phase)[..., None]
    col += mow * np.array([3.0, 3.8, 2.6], dtype=np.float32)[None, None, :]

    # Fine turf blade texture: multi-scale periodic speckle (2 px and 4 px clusters) + micro grain.
    blade = (
        0.55 * _periodic_value_noise(size, 128, 9401)
        + 0.45 * _periodic_value_noise(size, 64, 9402)
    )
    blade = blade / (np.std(blade) + 1e-6)
    micro = rng.normal(0.0, 1.0, size=(size, size)).astype(np.float32)
    grain = (2.8 * blade + 2.0 * micro)[..., None]
    col += grain * np.array([0.92, 1.0, 0.85], dtype=np.float32)[None, None, :]

    rgb = np.clip(np.round(col), 0, 255).astype(np.uint8)
    alpha = np.full((size, size, 1), 255, dtype=np.uint8)
    Image.fromarray(np.concatenate([rgb, alpha], axis=-1), "RGBA").save(path, optimize=True)


def _tree_canopy(path: Path, seed: int, palette: dict[str, tuple[int, int, int]]) -> None:
    """160x160 multi-lobed leafy canopy with sunlit SW side and soft NE drop shadow."""
    S = SPRITE_PX
    cx, cy = 80.0, 80.0
    rng = random.Random(seed)

    # Ground drop shadow cast toward NE (screen +x, -y), consistent with azimuth ~215-225 light.
    shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.ellipse((cx - 52 + 14, cy - 50 - 11, cx + 52 + 14, cy + 50 - 11), fill=(64, 50, 32, 96))
    sd.ellipse((cx - 40 + 12, cy - 38 - 9, cx + 40 + 12, cy + 38 - 9), fill=(58, 45, 28, 78))
    shadow = shadow.filter(ImageFilter.GaussianBlur(10.5))

    crown = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    cd = ImageDraw.Draw(crown)

    # Outer silhouette lobes (ring of irregular foliage masses, max radius <= 55 px).
    blobs: list[tuple[float, float, float, tuple[int, int, int]]] = []
    for i in range(26):
        ang = (2.0 * math.pi * i / 26.0) + rng.uniform(-0.08, 0.08)
        dist = rng.uniform(33.0, 41.0)
        bx = cx + dist * math.cos(ang)
        by = cy + dist * math.sin(ang)
        rad = rng.uniform(14.5, 18.0)
        blobs.append((bx, by, rad, palette["mid"]))
    # Mid and inner lobes
    for i in range(18):
        ang = rng.uniform(0, 2.0 * math.pi)
        dist = rng.uniform(8.0, 27.0)
        bx = cx + dist * math.cos(ang)
        by = cy + dist * math.sin(ang)
        rad = rng.uniform(13.0, 19.0)
        # Light from SW (left-down in screen coords): x<0, y>0 is sunlit.
        lit = max(0.0, min(1.0, ((cx - bx) * 0.78 + (by - cy) * 0.62) / 34.0 + 0.25))
        col = _mix(palette["mid"], palette["sun"], lit * 0.85) if lit > 0.45 else _mix(palette["deep"], palette["mid"], lit / 0.45)
        blobs.append((bx, by, rad, col))

    # Draw outer-to-inner: sort by distance descending so outer frame sits behind inner clusters.
    blobs.sort(key=lambda b: (b[0] - cx) ** 2 + (b[1] - cy) ** 2, reverse=True)
    for bx, by, rad, col in blobs:
        pts = []
        for k in range(14):
            a = 2.0 * math.pi * k / 14.0
            rr = rad * rng.uniform(0.84, 1.1)
            pts.append((bx + rr * math.cos(a), by + rr * math.sin(a)))
        cd.polygon(pts, fill=(*col, 255))

    # Leaf highlight flecks on sunlit SW sector and mid crown, dark crevices on NE side.
    for _ in range(210):
        a = rng.uniform(0, 2.0 * math.pi)
        r = math.sqrt(rng.uniform(0.0, 1.0)) * 49.0
        fx, fy = cx + r * math.cos(a), cy + r * math.sin(a)
        sun_score = ((cx - fx) * 0.78 + (fy - cy) * 0.62) / 50.0
        if sun_score + rng.uniform(-0.25, 0.35) > 0.12:
            col = _mix(palette["sun"], palette["spark"], rng.uniform(0.0, 0.7))
            rad = rng.uniform(1.5, 3.1)
        elif sun_score < -0.18:
            col = _mix(palette["deep"], palette["mid"], rng.uniform(0.0, 0.4))
            rad = rng.uniform(1.8, 3.4)
        else:
            col = palette["mid"]
            rad = rng.uniform(1.4, 2.6)
        cd.ellipse((fx - rad, fy - rad * 0.8, fx + rad, fy + rad * 0.8), fill=(*col, 255))

    # Ensure canopy pixels never exceed radius 57 px from sprite center.
    arr = np.array(crown, dtype=np.uint8)
    yy, xx = np.mgrid[0:S, 0:S]
    rr = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
    arr[rr > 57.0, 3] = 0
    crown = Image.fromarray(arr, "RGBA")

    merged = Image.alpha_composite(shadow, crown)
    m = np.array(merged, dtype=np.uint8)
    # Eliminar cola gaussiana ínfima (alpha < 10) y forzar margen exterior de 6 px en alpha=0:
    # así nunca hay halo cuadrado ni sprite recortado en el borde de la imagen.
    m[m[:, :, 3] < 10, 3] = 0
    m[:6, :, 3] = 0
    m[-6:, :, 3] = 0
    m[:, :6, 3] = 0
    m[:, -6:, 3] = 0
    # Color-bleed into fully transparent pixels so premultiplied sampling never creates dark halos.
    solid = m[:, :, 3] > 40
    bleed_rgb = m[:, :, :3].astype(np.float32)
    for _ in range(12):
        cnt = solid.astype(np.float32)
        acc = bleed_rgb * solid[:, :, None].astype(np.float32)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, 1), (1, -1), (-1, -1)):
            s_shift = np.roll(solid, (dy, dx), (0, 1))
            c_shift = np.roll(bleed_rgb, (dy, dx), (0, 1))
            acc += c_shift * s_shift[:, :, None].astype(np.float32)
            cnt += s_shift.astype(np.float32)
        fill = ~solid & (cnt > 0)
        avg = acc / np.maximum(cnt[:, :, None], 1.0)
        bleed_rgb[fill] = avg[fill]
        solid[fill] = True
    m[:, :, :3] = np.clip(bleed_rgb, 0, 255).astype(np.uint8)
    Image.fromarray(m, "RGBA").save(path, optimize=True)


def _mix(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    t = max(0.0, min(1.0, t))
    return (
        int(round(a[0] + (b[0] - a[0]) * t)),
        int(round(a[1] + (b[1] - a[1]) * t)),
        int(round(a[2] + (b[2] - a[2]) * t)),
    )


TREE_PALETTES = [
    {"deep": (52, 78, 44), "mid": (86, 117, 64), "sun": (128, 152, 84), "spark": (164, 178, 108)},   # olive laurel
    {"deep": (40, 68, 50), "mid": (64, 102, 72), "sun": (102, 136, 92), "spark": (140, 164, 114)},   # deep jade evergreen
    {"deep": (62, 82, 40), "mid": (102, 124, 58), "sun": (146, 160, 86), "spark": (182, 186, 112)},  # warm sunlit sage
    {"deep": (46, 72, 60), "mid": (74, 108, 88), "sun": (116, 144, 110), "spark": (152, 172, 136)},  # blue-green cypress
]


def build_textures(out_dir: Path) -> list[str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    names = ["cantera_pavers.png", "grass.png"]
    _seamless_cantera(out_dir / names[0])
    _seamless_grass(out_dir / names[1])
    for i, pal in enumerate(TREE_PALETTES):
        name = f"tree_canopy_{i}.png"
        _tree_canopy(out_dir / name, 8800 + i * 131, pal)
        names.append(name)
    return names


cols_px = 16


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", type=Path, default=Path("/tmp/overpass_plaza_raw.json"))
    ap.add_argument("--fetch", action="store_true", help="Run the permitted curl -G Overpass GET first")
    ap.add_argument("--streets-cache", type=Path, default=Path("/tmp/osm_highways.json"))
    ap.add_argument("--buildings-cache", type=Path, default=Path("/tmp/overture_building_bbox.pkl"))
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parent.parent / "public" / "data" / "plaza.geojson")
    ap.add_argument("--textures-dir", type=Path, default=Path(__file__).resolve().parent.parent / "public" / "textures")
    args = ap.parse_args()

    if args.fetch or not args.input.exists():
        cmd = [
            "curl", "-sS", "-f", "-G", "-A", CURL_UA, "--max-time", "50",
            "--data-urlencode", f"data={OVERPASS_QUERY}", OVERPASS_URL,
            "-o", str(args.input),
        ]
        subprocess.run(cmd, check=True)

    overpass = json.loads(args.input.read_text(encoding="utf-8"))
    fc = build_geojson(overpass, args.streets_cache, args.buildings_cache)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(fc, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    tex = build_textures(args.textures_dir)
    print(json.dumps({
        "geojson": str(args.out),
        "features": len(fc["features"]),
        "counts": fc["metadata"]["counts"],
        "textures": tex,
        "attribution": fc["attribution"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
