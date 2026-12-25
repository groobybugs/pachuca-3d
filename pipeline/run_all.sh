#!/bin/sh
# Reproducible end-to-end Pachuca open-data pipeline (standalone project root).
# Works when this directory is named `pachuca` or `pachuca-3d`, with no parent starter scripts.
#
# Run from INSIDE the project root:
#   sh pipeline/run_all.sh
# Or from any other directory:
#   sh /path/to/pachuca-3d/pipeline/run_all.sh
#
# Defaults are project-local under pipeline/.cache/; override via environment if desired:
#   WORKDIR=/custom/cache/dir VENV=/custom/venv sh pipeline/run_all.sh
# Optional force flags: FORCE_OVERTURE=1, FORCE_OSM=1 (re-fetch raw sources from network).
set -eu

# Script lives in <project_root>/pipeline/run_all.sh.
PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJECT_ROOT"

BBOX="-98.795,20.050,-98.710,20.155"
RELEASE="${RELEASE:-2026-12-16.0}"
WORKDIR="${WORKDIR:-$PROJECT_ROOT/pipeline/.cache/work}"
VENV="${VENV:-$PROJECT_ROOT/pipeline/.cache/venv}"
PY="$VENV/bin/python"

mkdir -p "$WORKDIR" public/data pipeline/.cache

# 0. Starter scaffold is already generated in pipeline/starter/ and needs no parent starter/.
if [ -f pipeline/starter/config.json ]; then
    echo "Using existing starter config: pipeline/starter/config.json"
else
    echo "Note: pipeline/starter/config.json not present; continuing with explicit bbox $BBOX"
fi

# 1. Isolated Python environment (uv + pinned versions used for the delivered data).
if [ ! -x "$PY" ]; then
    uv venv --python 3.12 "$VENV"
fi
uv pip install --python "$PY" \
    pyarrow==27.0.0 requests==2.34.2 shapely==2.2.0 pmtiles==3.8.2 \
    mapbox-vector-tile==2.3.0 mercantile==1.2.1 rasterio==1.5.2 numpy==2.5.5 pillow==13.0.0 pyproj==3.8.0

# 2. Overture Maps GeoParquet via STAC index + HTTP Range (IPv4) row-group reads.
#    Cached as gzip JSON (safe data format, never pickle).
for coll in building segment land_use; do
    if [ ! -s "$WORKDIR/overture_${coll}_bbox.json.gz" ] || [ "${FORCE_OVERTURE:-0}" = "1" ]; then
        "$PY" pipeline/overture_range.py \
            --collection "$coll" --release "$RELEASE" \
            --bbox="$BBOX" --workdir "$WORKDIR"
    else
        echo "Using cached Overture gzip JSON: $WORKDIR/overture_${coll}_bbox.json.gz"
    fi
done

# 3. OSM Overpass queries (sequential with backoff to respect public capacity).
#    Overpass servers return plain-text 429/502 when busy; write to .tmp and only
#    replace destination on a valid JSON response containing "elements".
overpass_fetch() {
    out="$1"
    query="$2"
    if [ "${FORCE_OSM:-0}" != "1" ] && [ -s "$out" ] && "$PY" -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if isinstance(d,dict) and "elements" in d else 1)' "$out" 2>/dev/null; then
        echo "Using cached Overpass file $out"
        return 0
    fi
    endpoints="https://z.overpass-api.de/api/interpreter https://overpass.private.coffee/api/interpreter https://overpass-api.de/api/interpreter"
    attempt=1
    while [ "$attempt" -le 6 ]; do
        for ep in $endpoints; do
            echo "Overpass attempt $attempt via $ep for $(basename "$out")"
            curl -4 -sS -m 180 -A "generic-osm-script/1.0" \
                -G --data-urlencode "data=$query" "$ep" -o "$out.tmp" || true
            if [ -s "$out.tmp" ] && "$PY" -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if isinstance(d,dict) and "elements" in d else 1)' "$out.tmp" 2>/dev/null; then
                mv "$out.tmp" "$out"
                echo "OK: $(wc -c < "$out") bytes -> $out"
                return 0
            fi
        done
        sleep $((attempt * 6))
        attempt=$((attempt + 1))
    done
    echo "WARNING: Overpass unavailable for $(basename "$out"); pipeline will use documented fallbacks."
    rm -f "$out.tmp"
    return 0
}

# NOTE: Overpass bbox order is (south,west,north,east).
overpass_fetch "$WORKDIR/osm_highways.json" \
    "[out:json][timeout:150];way[\"highway\"](20.050,-98.795,20.155,-98.710);out tags geom;"
overpass_fetch "$WORKDIR/osm_heights.json" \
    "[out:json][timeout:150];(way[\"height\"](20.050,-98.795,20.155,-98.710);way[\"building:levels\"](20.050,-98.795,20.155,-98.710););out tags geom;"
overpass_fetch "$WORKDIR/osm_parks_reloj.json" \
    "[out:json][timeout:90];(way(207202263);way[\"leisure\"=\"park\"](20.050,-98.795,20.155,-98.710););out tags geom;"

# Verified Spanish Wikipedia summary for Reloj Monumental (height/coords context).
if [ ! -s "$WORKDIR/reloj_wiki.json" ] || [ "${FORCE_OSM:-0}" = "1" ]; then
    curl -4 -sS -m 20 -A "generic-osm-script/1.0" \
        "https://es.wikipedia.org/w/api.php?action=query&format=json&prop=coordinates|extracts|info&exintro=1&explaintext=1&inprop=url&titles=Reloj%20Monumental%20de%20Pachuca&redirects=1" \
        -o "$WORKDIR/reloj_wiki.json.tmp" || true
    if [ -s "$WORKDIR/reloj_wiki.json.tmp" ]; then
        mv "$WORKDIR/reloj_wiki.json.tmp" "$WORKDIR/reloj_wiki.json"
    fi
fi

# 4. Copernicus GLO-30 COG (public AWS S3) and Terrarium raster-dem WebP tiles z10-13.
TIF="$WORKDIR/Copernicus_DSM_COG_10_N20_00_W099_00_DEM.tif"
if [ ! -s "$TIF" ]; then
    curl -4 -fSL --retry 3 -o "$TIF" \
        "https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N20_00_W099_00_DEM/Copernicus_DSM_COG_10_N20_00_W099_00_DEM.tif"
fi
"$PY" pipeline/build_dem.py \
    --tif "$TIF" --out public/data/dem \
    --bbox="$BBOX" --minzoom 10 --maxzoom 13 --pad-tiles 1 \
    --stats-out "$WORKDIR/dem_stats.json"

# 5. Building heights measured from INEGI 1.5 m models and Google Open Buildings 2.5D.
"$PY" pipeline/build_heights.py --bbox="$BBOX" --workdir "$WORKDIR"

# 6. Vector PMTiles (buildings, roads, parks) + info.json + Reloj landmark seed.
"$PY" pipeline/build_tiles.py \
    --bbox="$BBOX" --workdir "$WORKDIR" \
    --out public/data/city.pmtiles \
    --info-out public/data/info.json \
    --stats-out pipeline/build_stats.json \
    --landmarks-seed-out pipeline/landmarks_seed.json \
    --minzoom 12 --maxzoom 16 --dem-minzoom 10 --dem-maxzoom 13

# 7. Decode and verify real tiles and DEM PNGs (enforces <400 KB max gzipped tile).
"$PY" pipeline/validate_tiles.py \
    --pmtiles public/data/city.pmtiles \
    --info public/data/info.json \
    --dem-dir public/data/dem \
    --report-out pipeline/validation_report.json \
    --max-tile-gz-bytes 400000

echo "PIPELINE COMPLETE"
