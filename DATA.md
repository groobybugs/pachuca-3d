# Pachuca de Soto · Local Open Data (`public/data/`)

Real, verified open geospatial data for a standalone local 3D pilot of Pachuca de Soto, Hidalgo, focused on the **Reloj Monumental de Pachuca**. No mock geometry, no invented heights, no deployment, no commits.

## Standalone project layout

This directory is a **self-contained project root**. It may live as `pachuca/` inside a parent repository or be renamed/copied to **`pachuca-3d/`** and used on its own. All shell and Python entry points resolve paths from their own script location, never assuming parent files:

- `public/data/city.pmtiles` and `public/data/info.json`
- `public/data/dem/{z}/{x}/{y}` (Terrarium raster DEM, lossless WebP, height step 0.25 m at z13, 0.5 m at z12, 1 m at z10 and z11)
- `pipeline/` (reproducible pipeline scripts, `starter/` config, stats reports, local `.cache/`)
- `DATA.md` (this file)

Project-relative paths below are relative to this project root (whether named `pachuca` or `pachuca-3d`).

- Pilot bbox (WGS84, `[west, south, east, north]`): `[-98.795, 20.050, -98.710, 20.155]`
- Reloj Monumental (OSM way `207202263` footprint centroid): `[-98.7318009, 20.1275717]`

## Reproducible CLI

Run from **inside the project root** (no parent `starter/city_starter.py` needed; starter config is already in `pipeline/starter/`):

```sh
# From inside pachuca/ or renamed pachuca-3d/:
sh pipeline/run_all.sh
```

Or invoke by path from any working directory:

```sh
sh /path/to/pachuca-3d/pipeline/run_all.sh
```

Defaults and overrides:

- `WORKDIR` default: `<project_root>/pipeline/.cache/work` (raw source cache and safe **gzip JSON** Overture caches, `*.json.gz`, never pickle).
- `VENV` default: `<project_root>/pipeline/.cache/venv` (isolated Python 3.12 environment via `uv`, pinned package versions in `pipeline/run_all.sh`).
- Override via environment only when desired:
  `WORKDIR=/path/to/cache VENV=/path/to/venv sh pipeline/run_all.sh`
- `pipeline/.gitignore` excludes `pipeline/.cache/` and `__pycache__/` from git.
- Raw input caching: `run_all.sh` downloads Overture `building`/`segment`/`land_use`, OSM Overpass highways/heights/levels/parks, Wikipedia summary, and Copernicus GLO-30 COG only when missing (or with `FORCE_OVERTURE=1` / `FORCE_OSM=1`). Cached rebuilds do not re-download raw data.

Individual Python scripts also work with zero arguments from inside the project root (and from any other working directory):

```sh
python3 pipeline/build_tiles.py       # reads pipeline/.cache/work, writes public/data/city.pmtiles + info.json + stats + seed
python3 pipeline/build_dem.py --tif pipeline/.cache/work/Copernicus_DSM_COG_10_N20_00_W099_00_DEM.tif --out public/data/dem
python3 pipeline/validate_tiles.py    # reads public/data/city.pmtiles, enforces <400 KB gzipped max tile, writes pipeline/validation_report.json
```

## Files and contracts

### `public/data/city.pmtiles`
PMTiles v3 vector tile archive, `TileType.MVT`, `Compression.GZIP` per tile, extent `4096`, zooms `z12` to `z16` (`minzoom=12`, `maxzoom=16`). Built with Python `pmtiles==3.8.2` + `mapbox-vector-tile==2.3.0` (pure-Python PMTiles/MVT path, since tippecanoe binary is not required).

Vector source-layer names and properties (`source-layer` in MapLibre):

| Source layer | Geometry | Properties | Unique source features (`info.json` `counts`) |
|---|---|---|---|
| `buildings` | Polygon / MultiPolygon | `h` (numeric, meters), `source` (`"measured"` \| `"floors"` \| `"estimated"`) | 129,146 |
| `roads` | LineString / MultiLineString | `name` (string, `""` if unnamed), `class` (OSM `highway` value, e.g. `residential`, `primary`); at `z16` only, `w` (asphalt width in metres where the gap between walls is narrower than the class width) | 17,164 |
| `parks` | Polygon / MultiPolygon | `name` (string, `""` if unnamed) | 297 |

Suggested MapLibre extrusion binding:

```js
{ type: 'fill-extrusion', source: 'city', 'source-layer': 'buildings',
  paint: { 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-base': 0 } }
```

MapLibre source setup: `{ type: 'vector', url: 'pmtiles://' + new URL('./data/city.pmtiles', location.href).href }` (adapt relative URL to page location).

#### Mobile optimization: before vs after (measured on disk)

Low-zoom building LOD was strengthened so mobile devices are not asked to extrude 60k small houses in one tile. **Roads and parks are never thinned at any zoom, and all real buildings are kept at `z14`–`z16`.**

| Metric | Before (prior review build) | After (current build on disk) |
|---|---|---|
| `buildings` footprint area threshold at `z12` | >= `40 m²` | **>= `600 m²`** (`BUILDING_MIN_AREA_M2_BY_ZOOM` in `pipeline/build_tiles.py`) |
| `buildings` footprint area threshold at `z13` | >= `12 m²` | **>= `200 m²`** |
| `buildings` footprint area threshold at `z14`–`z16` | `0` (all buildings) | `0` (**all buildings kept**) |
| Simplify tolerance (`z12` / `z13` / `z14–16`, fraction of tile span / 4096) | `0.45` all zooms | `1.0` at z12, `0.65` at z13, `0.45` at z14–16 |

Current archive:

| Metric | Value |
|---|---|
| Archive size | 10,648,357 bytes (10.2 MiB) |
| Largest gzipped tile | 321,396 bytes (`z12/924/1814`, limit 400,000) |
| Building instances per zoom | z12: 2,868 · z13: 18,454 · z14: 131,340 · z15: 132,793 · z16: 135,832 |
| Roads / parks instances across tiles | 183,074 / 1,683 |

Lines keep 64 units (9 m at `z16`) past each tile border, so wide streets that cross it at an angle have no notch; polygons keep 8.

`pipeline/build_tiles.py` `min_area_deg2` uses footprint area in `m²` converted via latitude-corrected `m²/deg²`. `info.json` `counts` intentionally report **unique source features before tile clipping and z12/z13 LOD thinning** (`129,146` buildings, `17,164` roads, `297` parks); `pipeline/build_stats.json` records both the `info.json` counts and the exact per-zoom `building_instances_by_zoom` after LOD thinning.

### `public/data/info.json`
Exact contract keys (verified programmatically):

```json
{
  "bbox": [-98.795, 20.05, -98.71, 20.155],
  "counts": {"buildings": 129146, "roads": 17164, "parks": 297},
  "estimated_heights": 15280,
  "sources": [
    {"name": "Overture Maps Foundation - Buildings and Base land_use (release 2026-12-16.0)", "url": "https://docs.overturemaps.org/attribution/"},
    {"name": "OpenStreetMap contributors - highways, leisure=park, height and building:levels via Overpass API", "url": "https://www.openstreetmap.org/copyright"},
    {"name": "INEGI, Modelos Digitales de Elevación tipo superficie y terreno 1.5 m, F14D81 (2025): alturas calculadas por este proyecto, no por INEGI", "url": "https://www.inegi.org.mx/app/mapas/"},
    {"name": "Google Open Buildings 2.5D Temporal, 2023 (CC BY 4.0 / ODbL 1.0)", "url": "https://sites.research.google/gr/open-buildings/temporal/"},
    {"name": "Copernicus DEM GLO-30 (N20 W099) via AWS Open Data", "url": "https://registry.opendata.aws/copernicus-dem/"}
  ],
  "dem": {"minzoom": 10, "maxzoom": 13},
  "attribution": "Buildings: Overture Maps Foundation (ODbL) and OpenStreetMap contributors (ODbL 1.0); Building heights: own calculation from INEGI elevation models (2025) and Google Open Buildings 2.5D Temporal (2023); Roads and parks: (c) OpenStreetMap contributors (ODbL 1.0), data via Overpass API; Elevation: Copernicus DEM GLO-30 (COP-DEM GLO-30 licence)."
}
```

### `public/data/dem/{z}/{x}/{y}.webp`
- Local **Terrarium** raster-DEM tiles: `z10`–`z13` (`info.json` -> `"dem": {"minzoom": 10, "maxzoom": 13}`), standard XYZ numbering (`y=0` at north), `256x256` lossless WebP with a height step of 0.25 to 1 m by zoom, **78 tiles** (1.8 MiB total).
- Encoding formula: `elevation_m = R * 256 + G + B / 256 - 32768`.
- Padding: covers all tiles intersecting the pilot bbox **plus 1 extra ring of tiles** on every side at each zoom.
- Source: Copernicus DEM GLO-30 Cloud Optimized GeoTIFF `Copernicus_DSM_COG_10_N20_00_W099_00_DEM.tif` (`https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N20_00_W099_00_DEM/Copernicus_DSM_COG_10_N20_00_W099_00_DEM.tif`), reprojected from EPSG:4326 to EPSG:3857 with bilinear resampling via `rasterio`.
- Elevation notes: core pilot bbox elevations range from **2352.35 m to 2954.88 m** (median ~2428.64 m). Outer padded tiles extend into Hidalgo canyon country and reach **211.09 m** (source COG minimum on this 1° tile is 115 m with 0 negative pixels). Copernicus GLO-30 is a **DSM** (surface elevation, may include buildings/vegetation) with heights in meters above the EGM2008 geoid.

## Height semantics (`buildings.h` and `buildings.source`)

All heights come from real source attributes or explicitly labeled deterministic rules; never random.

**Important honesty note:** `source == "measured"` means an **explicit height value reported in the source dataset** (Overture `height` attribute or OSM `height` tag). It does **not** mean a surveyor measured the building on the ground. OSM `height` tags and Overture heights can originate from local knowledge, estimation, or imagery-derived methods by upstream mappers/providers. In the viewer legend, label `measured` as "explicit source height" (e.g. ES: "Altura reportada en fuente") rather than "medida en campo".

| `source` | Meaning | Rule (`pipeline/build_tiles.py`) | Source count |
|---|---|---|---|
| `measured` | Explicit height value reported in source data (not guaranteed ground-surveyed) | OSM `height` tag on a spatially overlapping OSM way (intersection / min-area ratio >= 0.3, best overlap wins; 9,719 overrides) or Overture `height` field in meters (plausible range 1.5–500 m) | 9,688 |
| `floors` | Height derived from floor count | OSM `building:levels` on matched polygon, or Overture `num_floors`, multiplied by `3.0 m` per floor when no `measured` height exists | 169 |
| `inegi` | INEGI surface minus terrain, 1.5 m (images of 2017) | See `ALTURAS.md` | 95,143 |
| `google` | Google Open Buildings 2.5D Temporal, 2023 | See `ALTURAS.md` | 8,866 |
| `estimated` | No tag and no measurement | `3.0 m` default, shown in the legend | 15,280 (12 %) |


## Reloj Monumental handoff (for the landmarks peer)

`public/landmarks/` belongs to the landmarks peer and is not written here. A contract-exact seed array is provided at **`pipeline/landmarks_seed.json`** (`pipeline/build_tiles.py`):

- `id`: `"reloj-monumental"`
- `name`: `"Reloj Monumental de Pachuca"` (exact `name` tag of OSM way `207202263`)
- `center`: `[-98.7318009, 20.1275717]` (centroid of OSM way `207202263` footprint)
- `description`: Wikipedia ES summary sentence + documented height
- `source`: `"https://es.wikipedia.org/wiki/Reloj_Monumental_de_Pachuca"`
- `model`: `false` (set `true` only once `landmarks/reloj-monumental/lod0.glb`, `lod1.glb`, and `manifest.json` exist)
- `height_m`: `40.0` — Evidence: Spanish Wikipedia *Reloj Monumental de Pachuca* ("Tiene 40 metros de alto"; built 1904/1907–1910, inaugurated 15 September 1910). OSM way `207202263` also has `historic=monument`, `tourism=building`, `ele=40` (`https://www.openstreetmap.org/way/207202263`).

## Code map

- `pipeline/run_all.sh` `PROJECT_ROOT` resolution; `pipeline/run_all.sh` project-local `.cache` `WORKDIR`/`VENV` defaults
- `pipeline/run_all.sh` validator `--max-tile-gz-bytes 400000` enforcement
- `pipeline/overture_range.py` `HTTPRangeFile` (8 MiB block cache over HTTP `Range` requests)
- `pipeline/overture_range.py` STAC `collections.parquet` bbox file selection; `pipeline/overture_range.py` row-group `bbox.*` pruning
- `pipeline/overture_range.py` default local workdir; `pipeline/overture_range.py` writes safe `*.json.gz` cache
- `pipeline/build_tiles.py` `PROJECT_ROOT`, `DEFAULT_WORKDIR`, `BUILDING_MIN_AREA_M2_BY_ZOOM`
- `pipeline/build_tiles.py` safe gzip JSON loader (`load_json_gz`, never pickle)
- `pipeline/build_tiles.py` building height/source computation + OSM spatial join
- `pipeline/build_tiles.py` roads (`name`, `class`); `pipeline/build_tiles.py` parks
- `pipeline/build_tiles.py` MVT quantization and PMTiles writer; `pipeline/build_tiles.py` LOD thresholds and simplify factors
- `pipeline/build_tiles.py` CLI defaults anchored to `PROJECT_ROOT`
- `pipeline/build_dem.py` Terrarium encoder; `pipeline/build_dem.py` z10–13 tile writer with padding
- `pipeline/validate_tiles.py` `PROJECT_ROOT` defaults; `pipeline/validate_tiles.py` max tile budget flag; `pipeline/validate_tiles.py` full decode + global size + LOD checks

## Data sources, licenses, and required credits

1. **Overture Maps Foundation**, release `2026-12-16.0`, themes `buildings` (`type=building`) and `base` (`type=land_use`).
   - Attribution guide: `https://docs.overturemaps.org/attribution/`
   - Credit: `© Overture Maps Foundation` plus underlying data providers (ODbL 1.0 obligations for buildings and OSM-derived land use).
2. **OpenStreetMap contributors**, via public Overpass API (ODbL 1.0).
   - Copyright/license: `https://www.openstreetmap.org/copyright`
   - Required UI credit: `© OpenStreetMap contributors`.
3. **Copernicus DEM GLO-30** (`COP-DEM_GLO-30`, AWS Open Data bucket `copernicus-dem-30m`).
   - `https://registry.opendata.aws/copernicus-dem/` and `https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM`
   - Credit: `Copernicus DEM GLO-30` (European Space Agency / European Union, COP-DEM GLO-30 licence).
4. **Reloj Monumental metadata**: Spanish Wikipedia (`https://es.wikipedia.org/wiki/Reloj_Monumental_de_Pachuca`, CC BY-SA 4.0) and OSM way `207202263` (ODbL).

## Blockers encountered and fallbacks used (explicit, no mock)

- **Overpass capacity limits**: `overpass-api.de` returned `406` / `502` capacity messages; `overpass.kumi.systems` and `overpass.private.coffee` reported overloaded. Working endpoint: `https://z.overpass-api.de/api/interpreter` (`overpass-rust` backend, OSM base timestamp `2026-12-25T01:05:06Z`). Parallel requests triggered transient `429`; sequential requests with backoff succeeded. `run_all.sh` rotates 3 endpoints with exponential backoff and validates JSON before replacing cache files.
- **Overture `overturemaps download` CLI stalled on host IPv6 routes**: replaced by `pipeline/overture_range.py` using STAC `collections.parquet` + Parquet `bbox` statistics + HTTP `Range` reads via IPv4 `requests` on `https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com`.
- **Geofabrik extracts**: `.../mexico/hidalgo-latest.osm.pbf` redirected to a `404` subpath; full Mexico PBF (`mexico-261224.osm.pbf`, 651,941,878 bytes) downloaded at only ~130 KB/s and was aborted. Partial PBF was never used. `build_roads` retains Overture `segment` fallback if OSM highways are unavailable.
- **Safe caches**: earlier scratch experiments used pickle in external scratch; current pipeline and delivered local `.cache/work` use **gzip JSON only** (`overture_*_bbox.json.gz`) and never unpickle external data.
- **Repository size rule**: `city.pmtiles` is on disk locally for the standalone app (`*.pmtiles` is gitignored in the parent repo). No heavy archive was committed, published, or deployed.
