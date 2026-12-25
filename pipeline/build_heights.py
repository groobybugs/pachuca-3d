#!/usr/bin/env python3
"""Measure building heights from open rasters -> <workdir>/building_heights.json.gz.

Two independent sources, both downloaded once into the workdir:

- INEGI, Modelos Digitales de Elevación de tipo superficie y terreno, 1.5 m
  (stereo satellite images of 2017, edition 2025). Height = surface minus terrain.
- Google Open Buildings 2.5D Temporal, 2023 (Sentinel-2, about 4 m effective).

Each Overture footprint gets [height, source]. build_tiles.py applies the result.
Rules are explained in ALTURAS.md. Nothing is filled in: a footprint that neither
source resolves is left out and keeps the labelled 3 m default.
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import shutil
import urllib.request
from collections import Counter
from pathlib import Path

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.features import rasterize
from rasterio.merge import merge
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject
from rasterio.windows import Window
from shapely import transform as shapely_transform
from shapely.geometry import shape

DEFAULT_WORKDIR = Path(__file__).resolve().parent / ".cache" / "work"
UTM = "EPSG:32614"
INEGI_URL = (
    "https://www.inegi.org.mx/contenidos/productos/prod_serv/contenidos/espanol/bvinegi/productos/"
    "geografia/imagen_cartografica/1_10_000/lidar/1_5m/{kind}/{upc}_t.zip"
)
# Sheet of F14D81 -> (surface UPC, terrain UPC).
INEGI_SHEETS = {
    "b4": ("794551172797", "794551181492"),
    "c3": ("794551172827", "794551181522"),
    "c4": ("794551172834", "794551181539"),
    "e2": ("794551172896", "794551181591"),
    "e4": ("794551172919", "794551181614"),
    "f1": ("794551172926", "794551181621"),
    "f2": ("794551172933", "794551181638"),
    "f3": ("794551172940", "794551181645"),
    "f4": ("794551172957", "794551181652"),
}
GOOGLE_URL = "https://storage.googleapis.com/open-buildings-temporal-data/v1/geotiffs/"
GOOGLE_TILES = (
    "85d14_2023_06_30/tile_09ISdX17rwQ.tif",
    "85d14_2023_06_30/tile_PbORDwt2ZeY.tif",
    "85d1c_2023_06_30/tile_hvJ2qWntE44.tif",
    "85d1c_2023_06_30/tile_3J4Tbl4z5F4.tif",
    "85d1c_2023_06_30/tile_ERgieQfJew4.tif",
    "85d1c_2023_06_30/tile_azhJN_bPeG8.tif",
)
NODATA = -99.0
MIN_HEIGHT_M = 2.2  # Below this the roof is not told apart from fences, cars or terrain noise.
MIN_PRESENCE = 0.5  # Google asks to ignore heights where its building presence is low.
TREE_GAP_M = 5.0  # INEGI above Google by more than this on a small footprint: a tree, not a roof.
LARGE_ROOF_M2 = 300.0
STEP_M = 0.5  # Error is about 1.5 m; finer steps would be false precision.
CELL_PX = 334  # 500 m


def download(url: str, path: Path) -> None:
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(".part")
    req = urllib.request.Request(url, headers={"User-Agent": "generic-osm-script/1.0"})
    with urllib.request.urlopen(req, timeout=120) as r, part.open("wb") as f:
        shutil.copyfileobj(r, f)
    part.rename(path)


def inegi_height(workdir: Path, bounds) -> tuple[np.ndarray, rasterio.Affine]:
    """Surface minus terrain on the 1.5 m grid, 0 where there is no data."""
    grids = []
    for column, kind, suffix in ((0, "Superficie", "ms"), (1, "terreno", "mt")):
        sources = []
        for sheet, upcs in INEGI_SHEETS.items():
            path = workdir / "inegi" / f"{upcs[column]}_t.zip"
            download(INEGI_URL.format(kind=kind, upc=upcs[column]), path)
            sources.append(rasterio.open(f"/vsizip/{path}/conjunto_de_datos/f14d81{sheet}_{suffix}.tif"))
        grid, transform = merge(sources, bounds=bounds, res=1.5, nodata=-9999)
        grids.append(grid[0])
    surface, terrain = grids
    valid = (surface > 0) & (terrain > 0)
    return np.where(valid, surface - terrain, 0).astype(np.float32), transform


def google_window(workdir: Path, bounds) -> Path:
    """Height and presence bands of the city at 1 m, read by HTTP range."""
    path = workdir / "google_heights_2023.tif"
    if path.exists():
        return path
    left, bottom, right, top = (int(v // 4 * 4) for v in bounds)
    right, top = right + 4, top + 4
    out = np.full((2, top - bottom, right - left), NODATA, np.float32)
    for name in GOOGLE_TILES:
        with rasterio.open(f"/vsicurl/{GOOGLE_URL}{name}") as ds:
            x0, x1 = max(left, int(ds.bounds.left)), min(right, int(ds.bounds.right))
            y_low, y_high = max(bottom, int(ds.bounds.bottom)), min(top, int(ds.bounds.top))
            for y1 in range(y_high, y_low, -1024):
                y0 = max(y_low, y1 - 1024)
                window = Window((x0 - ds.bounds.left) * 2, (ds.bounds.top - y1) * 2, (x1 - x0) * 2, (y1 - y0) * 2)
                half = ds.read([2, 3], window=window)
                blocks = half.reshape(2, y1 - y0, 2, x1 - x0, 2)
                metre = np.where((blocks > NODATA).all(axis=(2, 4)), blocks.mean(axis=(2, 4)), NODATA)
                target = out[:, top - y1 : top - y0, x0 - left : x1 - left]
                empty = (target[0] == NODATA) & (metre[0] != NODATA)
                target[:, empty] = metre[:, empty]
    with rasterio.open(
        path, "w", driver="GTiff", dtype="float32", nodata=NODATA, count=2, crs=UTM, compress="deflate",
        width=out.shape[2], height=out.shape[1], transform=from_origin(left, top, 1, 1), predictor=3, tiled=True,
    ) as dst:
        dst.write(out)
    return path


def footprint_shift(height: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Pixels to move the footprints, per 500 m cell, so they sit on the measured roofs (3 m at most)."""
    clipped = np.clip(height, 0, 8)
    rows, cols = (-(-n // CELL_PX) for n in mask.shape)
    best = np.zeros((2, rows, cols))

    def contrast(m, z, dx, dy):
        h, w = m.shape
        moved = z[max(0, dy) : h + min(0, dy), max(0, dx) : w + min(0, dx)]
        inside = m[max(0, -dy) : h + min(0, -dy), max(0, -dx) : w + min(0, -dx)]
        return moved[inside].mean() - moved[~inside].mean()

    for j in range(rows):
        for i in range(cols):
            cell = np.s_[j * CELL_PX : (j + 1) * CELL_PX, i * CELL_PX : (i + 1) * CELL_PX]
            m, z = mask[cell], clipped[cell]
            if m.mean() < 0.05 or min(m.shape) < 60:
                continue
            best[:, j, i] = max((contrast(m, z, dx, dy), dx, dy) for dx in range(-2, 3) for dy in range(-2, 3))[1:]
    padded = np.pad(best, ((0, 0), (1, 1), (1, 1)), mode="edge")
    around = [padded[:, j : j + rows, i : i + cols] for j in range(3) for i in range(3)]
    dx, dy = np.median(np.stack(around), axis=0).round().astype(int)
    return dx, dy


def choose(inegi: float, google: float, presence: float, area: float) -> tuple[float, str] | None:
    seen = presence >= MIN_PRESENCE and google >= MIN_HEIGHT_M
    if inegi >= MIN_HEIGHT_M:
        if inegi - google <= TREE_GAP_M or area >= LARGE_ROOF_M2:
            return inegi, "inegi"
        return (google, "google") if seen else None
    return (google, "google") if seen else None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bbox", default="-98.795,20.050,-98.710,20.155")
    ap.add_argument("--workdir", type=Path, default=DEFAULT_WORKDIR)
    args = ap.parse_args()

    west, south, east, north = (float(v) for v in args.bbox.split(","))
    to_utm = Transformer.from_crs(4326, UTM, always_xy=True)
    xs, ys = to_utm.transform([west, west, east, east], [south, north, south, north])
    bounds = (min(xs) - 60, min(ys) - 60, max(xs) + 60, max(ys) + 60)

    height, transform = inegi_height(args.workdir, bounds)
    google = np.zeros((2, *height.shape), np.float32)
    with rasterio.open(google_window(args.workdir, bounds)) as ds:
        for band in (1, 2):
            reproject(rasterio.band(ds, band), google[band - 1], dst_transform=transform, dst_crs=UTM,
                      resampling=Resampling.bilinear)

    with gzip.open(args.workdir / "overture_building_bbox.json.gz", "rt", encoding="utf-8") as f:
        raw = json.load(f)
    footprints = {}
    for feat in raw:
        geom = shapely_transform(shape(feat["geometry"]), lambda c: np.column_stack(to_utm.transform(c[:, 0], c[:, 1])))
        footprints.setdefault(feat["props"]["id"], geom)

    mask = rasterize(footprints.values(), out_shape=height.shape, transform=transform, dtype="uint8") > 0
    shift_x, shift_y = footprint_shift(height, mask)

    result, agreement = {}, []
    for oid, geom in footprints.items():
        left, bottom, right, top = geom.bounds
        c0, r0 = (int(v) for v in ~transform * (left, top))
        c1, r1 = (int(v) + 1 for v in ~transform * (right, bottom))
        c0, r0, c1, r1 = max(c0, 0), max(r0, 0), min(c1, mask.shape[1]), min(r1, mask.shape[0])
        if c1 <= c0 or r1 <= r0:
            continue
        window = transform * rasterio.Affine.translation(c0, r0)
        inside = rasterize([geom], out_shape=(r1 - r0, c1 - c0), transform=window, dtype="uint8")
        if not inside.any():
            inside = rasterize([geom], out_shape=inside.shape, transform=window, dtype="uint8", all_touched=True)
        rows, cols = np.nonzero(inside)
        rows, cols = rows + r0, cols + c0
        if not len(rows):
            continue
        dx, dy = (int(s[rows[0] // CELL_PX, cols[0] // CELL_PX]) for s in (shift_x, shift_y))
        measured = height[np.clip(rows + dy, 0, mask.shape[0] - 1), np.clip(cols + dx, 0, mask.shape[1] - 1)]
        # 75th percentile: roof edges are smoothed towards the ground, so the median reads low.
        i75 = float(np.percentile(measured, 75))
        g50, presence = (float(np.median(band[rows, cols])) for band in google)
        picked = choose(i75, g50, presence, geom.area)
        if picked is None:
            continue
        agree = i75 >= MIN_HEIGHT_M and presence >= MIN_PRESENCE and abs(i75 - g50) <= max(2.5, 0.25 * i75)
        if agree:
            agreement.append(abs(i75 - g50))
        # The flag lets build_tiles.py correct a tag that both measurements contradict.
        result[oid] = [round(picked[0] / STEP_M) * STEP_M, picked[1], int(agree and geom.area >= 60)]

    with gzip.GzipFile(args.workdir / "building_heights.json.gz", "wb", mtime=0) as f:
        f.write(json.dumps(result, separators=(",", ":")).encode())
    heights = np.array([v[0] for v in result.values()])
    print(json.dumps({
        "footprints": len(footprints), "with_height": len(result),
        "by_source": dict(Counter(v[1] for v in result.values())),
        "percentiles_5_50_95_99": np.percentile(heights, [5, 50, 95, 99]).tolist(), "max": heights.max(),
        "both_agree": len(agreement),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
