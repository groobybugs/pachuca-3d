#!/bin/sh
set -eu
cd "$(dirname "$0")"
overturemaps download --bbox=-98.795,20.080,-98.710,20.155 -f geojson --type=building -o buildings.geojson
tippecanoe -o pachuca.pmtiles -l buildings -Z12 -z16 --drop-densest-as-needed --extend-zooms-if-still-dropping buildings.geojson
