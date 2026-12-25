"""Decode real PMTiles tiles from city.pmtiles and report layer statistics.

Uses pmtiles.reader (real directory lookups over the archive) + gzip decompression
+ mapbox_vector_tile.decode to verify actual wire-format features and properties,
plus checks Terrarium DEM tiles if present.
"""
from __future__ import annotations

import argparse
import gzip
import json
import statistics
from collections import Counter
from pathlib import Path

import mapbox_vector_tile as mvt
import mercantile
import numpy as np
from PIL import Image
from pmtiles.reader import MmapSource, Reader, all_tiles

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def decode_tile_bytes(raw: bytes):
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return mvt.decode(raw)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pmtiles", type=Path, default=PROJECT_ROOT / "public" / "data" / "city.pmtiles")
    ap.add_argument("--info", type=Path, default=PROJECT_ROOT / "public" / "data" / "info.json")
    ap.add_argument("--dem-dir", type=Path, default=PROJECT_ROOT / "public" / "data" / "dem")
    ap.add_argument("--reloj", default="-98.731801,20.127571")
    ap.add_argument("--report-out", type=Path, default=PROJECT_ROOT / "pipeline" / "validation_report.json")
    ap.add_argument("--max-tile-gz-bytes", type=int, default=400_000, help="Max allowed gzipped tile bytes across the whole archive")
    args = ap.parse_args()

    with args.pmtiles.open("rb") as f:
        reader = Reader(MmapSource(f))
        hdr = reader.header()
        meta = reader.metadata()
        print("PMTiles header min_zoom=%s max_zoom=%s tile_type=%s tile_compression=%s addressed_tiles=%s" % (
            hdr["min_zoom"], hdr["max_zoom"], hdr["tile_type"], hdr["tile_compression"],
            hdr.get("addressed_tiles_count"),
        ))
        layer_meta = [l["id"] for l in meta.get("vector_layers", [])]
        print("PMTiles metadata vector_layers:", layer_meta)
        assert {"buildings", "roads", "parks"} <= set(layer_meta), "Missing required layers in metadata"

        rl_lon, rl_lat = [float(v) for v in args.reloj.split(",")]
        # 1) Landmark tile per zoom must contain buildings and roads around Reloj Monumental.
        print("\n--- Reloj Monumental tile checks ---")
        landmark_stats = {}
        for z in range(hdr["min_zoom"], hdr["max_zoom"] + 1):
            t = mercantile.tile(rl_lon, rl_lat, z)
            raw = reader.get(z, t.x, t.y)
            assert raw is not None and len(raw) > 0, f"Missing tile z={z} x={t.x} y={t.y}"
            dec = decode_tile_bytes(raw)
            counts = {k: len(v["features"]) for k, v in dec.items()}
            print(f"z{z}/{t.x}/{t.y}: compressed={len(raw)}B decoded={sum(len(v['features']) for v in dec.values())} feats layers={counts}")
            assert counts.get("buildings", 0) > 0, f"No buildings in Reloj tile z{z}"
            assert counts.get("roads", 0) > 0, f"No roads in Reloj tile z{z}"
            landmark_stats[str(z)] = {"x": t.x, "y": t.y, "layers": counts}

        # 2) Broad sample across all zooms: sample every Nth non-empty tile for full statistics.
        print("\n--- Sampled tile statistics ---")
        sample_targets = {
            12: 8,
            13: 12,
            14: 30,
            15: 60,
            16: 80,
        }
        layer_counts = Counter()
        h_values = []
        b_sources = Counter()
        road_classes = Counter()
        road_named = 0
        road_total = 0
        parks_with_name = 0
        bad_buildings = []
        bad_roads = []
        tiles_checked = 0
        compressed_sizes = []
        per_zoom_stats = {}

        info = json.loads(args.info.read_text(encoding="utf-8"))
        w, s, e, n = info["bbox"]

        # Global mobile budget check across EVERY tile in the archive (not just sample).
        global_sizes = []
        for (z, x, y), raw_b in all_tiles(reader.get_bytes):
            global_sizes.append((len(raw_b), (z, x, y)))
        global_sizes.sort(reverse=True)
        global_max_gz = global_sizes[0][0] if global_sizes else 0
        print("ALL-TILES compressed size count/max B:", len(global_sizes), global_max_gz)
        print("Top 5 largest tiles (bytes, [z,x,y]):", global_sizes[:5])
        assert global_max_gz < args.max_tile_gz_bytes, (
            f"Largest gzipped tile {global_max_gz}B exceeds budget {args.max_tile_gz_bytes}B"
        )

        for z, target_n in sample_targets.items():
            tiles = list(mercantile.tiles(w, s, e, n, [z]))
            step = max(1, len(tiles) // max(1, target_n))
            z_counts = Counter()
            for t in tiles[::step]:
                raw = reader.get(z, t.x, t.y)
                if not raw:
                    continue
                tiles_checked += 1
                compressed_sizes.append(len(raw))
                dec = decode_tile_bytes(raw)
                for lname, ldata in dec.items():
                    for feat in ldata["features"]:
                        layer_counts[lname] += 1
                        z_counts[lname] += 1
                        pr = feat.get("properties", {})
                        if lname == "buildings":
                            h = pr.get("h")
                            src = pr.get("source")
                            if not isinstance(h, (int, float)) or isinstance(h, bool) or src not in ("measured", "floors", "inegi", "google", "estimated"):
                                bad_buildings.append(pr)
                            else:
                                h_values.append(float(h))
                                b_sources[src] += 1
                        elif lname == "roads":
                            nm = pr.get("name")
                            cl = pr.get("class")
                            if not isinstance(nm, str) or not isinstance(cl, str):
                                bad_roads.append(pr)
                            else:
                                road_total += 1
                                if nm:
                                    road_named += 1
                                road_classes[cl] += 1
                        elif lname == "parks":
                            if pr.get("name"):
                                parks_with_name += 1
            per_zoom_stats[str(z)] = dict(z_counts)

        print("tiles checked:", tiles_checked)
        print("decoded feature instances per layer:", dict(layer_counts))
        print("per-zoom sampled counts:", per_zoom_stats)
        print("buildings h min/median/max m:", (round(min(h_values), 2), round(statistics.median(h_values), 2), round(max(h_values), 2)) if h_values else None)
        print("buildings source breakdown (sampled):", dict(b_sources))
        print("bad building props:", len(bad_buildings), bad_buildings[:3])
        print("roads decoded:", road_total, "named:", road_named, "bad roads:", len(bad_roads), bad_roads[:3])
        print("top road classes:", road_classes.most_common(12))
        print("parks with non-empty name (sampled):", parks_with_name)
        print("compressed tile size mean/max B:", int(statistics.mean(compressed_sizes)), max(compressed_sizes))

        assert len(bad_buildings) == 0, "Invalid building properties found"
        assert len(bad_roads) == 0, "Invalid road properties found"
        assert set(b_sources.keys()) <= {"measured", "floors", "inegi", "google", "estimated"}
        assert layer_counts["buildings"] > 1000 and layer_counts["roads"] > 500
        # LOD sanity: z14 landmark tile retains substantially more buildings than thinned z12.
        b_z12 = landmark_stats[str(min(12, hdr["max_zoom"]))]["layers"].get("buildings", 0)
        b_z14 = landmark_stats.get("14", {}).get("layers", {}).get("buildings", 0)
        print("LOD check: buildings at Reloj z12 vs z14:", b_z12, "vs", b_z14)
        assert b_z14 > b_z12, "Expected z14 to retain more buildings than thinned z12 LOD"

    # DEM checks
    dem_report = None
    if args.dem_dir.exists():
        print("\n--- DEM Terrarium checks ---")
        tiles = sorted(args.dem_dir.glob("*/*/*.webp"))
        print("DEM tiles on disk:", len(tiles))
        assert len(tiles) > 0
        zs = sorted({int(p.parent.parent.name) for p in tiles})
        print("DEM zoom levels on disk:", zs)
        # Sample center tile at max zoom and decode Terrarium values.
        dem_min, dem_max = 1e9, -1e9
        for p in tiles[:: max(1, len(tiles) // 20)]:
            im = Image.open(p)
            assert im.mode == "RGB" and im.size == (256, 256)
            arr = np.asarray(im, dtype=np.float64)
            vals = arr[:, :, 0] * 256.0 + arr[:, :, 1] + arr[:, :, 2] / 256.0 - 32768.0
            vals = vals.ravel().tolist()
            dem_min = min(dem_min, min(vals))
            dem_max = max(dem_max, max(vals))
        print(f"DEM sampled elevation range: {dem_min:.2f} m .. {dem_max:.2f} m")
        dem_report = {"tile_count": len(tiles), "zooms": zs, "sample_elev_min_m": round(dem_min, 2), "sample_elev_max_m": round(dem_max, 2)}

    report = {
        "archive_bytes": args.pmtiles.stat().st_size,
        "global_max_tile_gz_bytes": global_max_gz,
        "top5_largest_tiles": [{"bytes": b, "zxy": list(t)} for b, t in global_sizes[:5]],
        "header": {k: (v if isinstance(v, (int, str, float, bool)) else str(v)) for k, v in hdr.items()},
        "landmark_tiles": landmark_stats,
        "tiles_sampled": tiles_checked,
        "sampled_layer_instances": dict(layer_counts),
        "per_zoom_sampled": per_zoom_stats,
        "building_h_min_median_max_m": [
            round(min(h_values), 2), round(statistics.median(h_values), 2), round(max(h_values), 2)
        ],
        "building_source_sampled": dict(b_sources),
        "roads_sampled": {"total": road_total, "named": road_named, "top_classes": road_classes.most_common(15)},
        "parks_named_sampled": parks_with_name,
        "dem": dem_report,
        "all_assertions_passed": True,
    }
    args.report_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("\nVALIDATION PASSED ->", args.report_out)


if __name__ == "__main__":
    main()
