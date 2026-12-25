"""Build local Terrarium raster-dem lossless WebP tiles from a Copernicus GLO-30 GeoTIFF.

Terrarium formula (MapLibre / Mapbox encoding='terrarium'):
    elevation_m = R * 256 + G + B / 256 - 32768

Tiles are emitted as {out_dir}/{z}/{x}/{y}.webp in standard XYZ (web mercator)
numbering, covering `bbox` plus `pad_tiles` extra ring of tiles on each side so
tilted 3D views never sample outside available terrain.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import mercantile
import numpy as np
import rasterio
from PIL import Image
from rasterio.enums import Resampling
from rasterio.transform import from_bounds
from rasterio.warp import reproject

EARTH_RADIUS = 6378137.0


def lonlat_to_mercator(lon: float, lat: float) -> tuple[float, float]:
    x = math.radians(lon) * EARTH_RADIUS
    lat_c = max(min(lat, 89.9999), -89.9999)
    y = EARTH_RADIUS * math.log(math.tan(math.pi / 4.0 + math.radians(lat_c) / 2.0))
    return x, y


def mercator_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    ul_lon, ul_lat = mercantile.ul(x, y, z)
    lr_lon, lr_lat = mercantile.ul(x + 1, y + 1, z)
    xmin, ymax = lonlat_to_mercator(ul_lon, ul_lat)
    xmax, ymin = lonlat_to_mercator(lr_lon, lr_lat)
    return xmin, ymin, xmax, ymax


# Escalón de altura por zoom, en metros. GLO-30 tiene error de metros: guardar centímetros solo agrega ruido
# que no se comprime. El escalón crece con el tamaño del píxel (18 m en z13, 144 m en z10).
STEP_M = {13: 0.25, 12: 0.5}
STEP_FAR_M = 1.0


def encode_terrarium(elev: np.ndarray, step_m: float) -> np.ndarray:
    val = np.rint(np.rint((elev + 32768.0) / step_m) * step_m * 256.0).astype(np.int64)
    r = (val >> 16) & 0xFF
    g = (val >> 8) & 0xFF
    b = val & 0xFF
    return np.stack([r, g, b], axis=-1).astype(np.uint8)


def build_dem(
    tif_path: Path,
    out_dir: Path,
    bbox: list[float],
    minzoom: int = 10,
    maxzoom: int = 13,
    pad_tiles: int = 1,
    tile_size: int = 256,
) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    w, s, e, n = bbox
    written = 0
    elev_min = None
    elev_max = None
    bbox_tile_counts = {}

    with rasterio.open(tif_path) as src:
        src_crs = src.crs
        for z in range(minzoom, maxzoom + 1):
            xs, ys = [], []
            for t in mercantile.tiles(w, s, e, n, [z]):
                xs.append(t.x)
                ys.append(t.y)
            x0, x1 = min(xs) - pad_tiles, max(xs) + pad_tiles
            y0, y1 = min(ys) - pad_tiles, max(ys) + pad_tiles
            n_tiles = 0
            for x in range(x0, x1 + 1):
                for y in range(y0, y1 + 1):
                    xmin, ymin, xmax, ymax = mercator_bounds(z, x, y)
                    dst_transform = from_bounds(
                        xmin, ymin, xmax, ymax, tile_size, tile_size
                    )
                    dst = np.full((tile_size, tile_size), np.nan, dtype=np.float64)
                    reproject(
                        source=rasterio.band(src, 1),
                        destination=dst,
                        src_transform=src.transform,
                        src_crs=src_crs,
                        src_nodata=src.nodata,
                        dst_transform=dst_transform,
                        dst_crs="EPSG:3857",
                        dst_nodata=np.nan,
                        resampling=Resampling.bilinear,
                    )
                    finite = dst[np.isfinite(dst)]
                    if finite.size == 0:
                        # Fill entirely outside source with bbox center elevation rather than nodata garbage.
                        dst = np.full((tile_size, tile_size), 2400.0, dtype=np.float64)
                    else:
                        fill_val = float(np.median(finite))
                        dst = np.where(np.isfinite(dst), dst, fill_val)
                    bmin = float(dst.min())
                    bmax = float(dst.max())
                    elev_min = bmin if elev_min is None else min(elev_min, bmin)
                    elev_max = bmax if elev_max is None else max(elev_max, bmax)

                    rgb = encode_terrarium(dst, STEP_M.get(z, STEP_FAR_M))
                    p = out_dir / str(z) / str(x) / f"{y}.webp"
                    p.parent.mkdir(parents=True, exist_ok=True)
                    Image.fromarray(rgb, mode="RGB").save(p, format="WEBP", lossless=True, quality=100, method=6)
                    written += 1
                    n_tiles += 1
            bbox_tile_counts[str(z)] = {
                "bbox_tiles": (max(xs) - min(xs) + 1) * (max(ys) - min(ys) + 1),
                "written_with_padding": n_tiles,
            }

    stats = {
        "minzoom": minzoom,
        "maxzoom": maxzoom,
        "tiles_written": written,
        "elevation_min_m": round(elev_min, 2) if elev_min is not None else None,
        "elevation_max_m": round(elev_max, 2) if elev_max is not None else None,
        "per_zoom": bbox_tile_counts,
        "source": "Copernicus DEM GLO-30 (COP-DEM_GLO-30-DTED / AWS Open Data copernicus-dem-30m)",
        "source_tif": tif_path.name,
        "vertical_datum_note": "Copernicus GLO-30 heights are surface elevation in meters above EGM2008 geoid (EPSG:4326 horizontal CRS).",
    }
    return stats


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tif", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--bbox", default="-98.795,20.050,-98.710,20.155")
    ap.add_argument("--minzoom", type=int, default=10)
    ap.add_argument("--maxzoom", type=int, default=13)
    ap.add_argument("--pad-tiles", type=int, default=1)
    ap.add_argument("--stats-out", type=Path, default=None)
    args = ap.parse_args()
    bbox = [float(v) for v in args.bbox.split(",")]
    stats = build_dem(
        args.tif, args.out, bbox, args.minzoom, args.maxzoom, args.pad_tiles
    )
    text = json.dumps(stats, indent=2)
    print(text)
    if args.stats_out:
        args.stats_out.write_text(text + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
