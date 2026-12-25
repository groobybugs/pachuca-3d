#!/usr/bin/env python3
"""Genera public/data/vuelos.json: pista, rodaje y helipuertos reales de OSM para la simulación de vuelos.

Entradas locales (sin red):
  - pipeline/source/osm_aeropuerto.json: Overpass "out tags geom", OpenStreetMap contributors (ODbL).
  - public/data/dem: relieve Copernicus GLO-30, para comprobar que el circuito libra los cerros.
El circuito aéreo, la flota y las rutas de helicóptero son representativos; no son tráfico real.
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import mercantile
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "pipeline" / "source" / "osm_aeropuerto.json"
OUT = ROOT / "public" / "data" / "vuelos.json"
DEM = ROOT / "public" / "data" / "dem"

RUNWAY, TAXIWAY = 100215688, 685579293
PADS = [("way", 685586806), ("way", 685586807), ("way", 653267181), ("way", 824694248), ("node", 6031605733), ("node", 6031605734)]
HELI_ROUTES = [[0, 3], [1, 4], [2, 5]]
# Salidas de estacionamiento dibujadas en OSM: (way, rumbo relativo a la pista en grados).
PARKED = [(685579276, 270), (685579278, 270), (685579282, 90), (685579280, 90)]
# Circuito representativo por la derecha (este), en metros a lo largo y a la derecha de la pista.
CIRCUIT = {"upwind": 4200, "offset": 1400, "base": -3200, "height": 300}
MIN_CLEARANCE_M = 100.0


def dem_elevation(lng: float, lat: float) -> float:
    t = mercantile.tile(lng, lat, 13)
    b = mercantile.bounds(t)
    px = np.asarray(Image.open(DEM / "13" / str(t.x) / f"{t.y}.webp").convert("RGB")).astype(float)
    col = min(255, int((lng - b.west) / (b.east - b.west) * 256))
    row = min(255, int((b.north - lat) / (b.north - b.south) * 256))
    r, g, bl = px[row, col]
    return r * 256 + g + bl / 256 - 32768


def main() -> None:
    elements = {(e["type"], e["id"]): e for e in json.loads(SOURCE.read_text(encoding="utf-8"))["elements"]}
    line = lambda way: [[p["lon"], p["lat"]] for p in elements[("way", way)]["geometry"]]  # noqa: E731
    runway = line(RUNWAY)
    # El primer vértice de OSM queda fuera del eje: la recta de la pista empieza en el segundo.
    start, end = runway[1], runway[-1]
    k = 111320 * math.cos(math.radians(start[1]))
    east, north = (end[0] - start[0]) * k, (end[1] - start[1]) * 110574
    length = math.hypot(east, north)
    u, r = (east / length, north / length), (north / length, -east / length)
    heading = math.degrees(math.atan2(east, north)) % 360

    pads = []
    for kind, osm_id in PADS:
        e = elements[(kind, osm_id)]
        ring = [[e["lon"], e["lat"]]] if kind == "node" else [[p["lon"], p["lat"]] for p in e["geometry"][:-1]]
        lng, lat = (sum(c[i] for c in ring) / len(ring) for i in (0, 1))
        pads.append([round(lng, 7), round(lat, 7), float(e["tags"].get("height", 0))])

    airport = dem_elevation(*[(start[i] + end[i]) / 2 for i in (0, 1)])
    c = CIRCUIT
    corners = [(1500, 0), (c["upwind"], 0), (c["upwind"], c["offset"]), (c["base"], c["offset"]), (c["base"], 0)]
    worst = math.inf
    for (s0, l0), (s1, l1) in zip(corners, corners[1:]):
        for i in range(61):
            s, lateral = s0 + (s1 - s0) * i / 60, l0 + (l1 - l0) * i / 60
            lng = start[0] + (u[0] * s + r[0] * lateral) / k
            lat = start[1] + (u[1] * s + r[1] * lateral) / 110574
            if lateral == 0:  # ascenso y final: la altura crece desde la pista
                continue
            worst = min(worst, airport + min(230, c["height"]) - dem_elevation(lng, lat))
    if worst < MIN_CLEARANCE_M:
        raise SystemExit(f"El circuito pasa a {worst:.0f} m del terreno")

    data = {
        "attribution": "© OpenStreetMap contributors (ODbL 1.0)",
        "note": "Pista, rodaje y helipuertos reales; vuelos y flota representativos.",
        "runway": [[round(v, 7) for v in start], [round(v, 7) for v in end]],
        "taxi": [[round(v, 7) for v in p] for p in line(TAXIWAY)],
        "parked": [[*(round(v, 7) for v in line(way)[-1]), round((heading + rel) % 360, 1)] for way, rel in PARKED],
        "pads": pads,
        "heliRoutes": HELI_ROUTES,
        "circuit": CIRCUIT,
    }
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"pista {length:.0f} m, rumbo {heading:.1f}, aeropuerto {airport:.0f} m, margen minimo sobre terreno {worst:.0f} m, {OUT.stat().st_size} B")


if __name__ == "__main__":
    main()
