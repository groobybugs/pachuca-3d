"""Fails if anything that stands on the ground is inside a building or on the asphalt.

Usage: python pipeline/check_placement.py   (after regenerating the data)
"""

from __future__ import annotations

import json
import sys

from clearance import PMTILES_PATH, Clearance

DATA = PMTILES_PATH.parent
# Trees keep their real mapped position: a crown over the kerb is normal, a trunk in a lane is not.
SETS = {
    "mobiliario.json": lambda d: [(r[0], r[1], r[2]) for r in d],
    "canchas.json": lambda d: [(r[0], r[1], r[2]) for r in d["props"]],
    "arboles.json": lambda d: [("tree", r[0], r[1]) for r in (d["trees"] if isinstance(d, dict) else d)],
    "partidos.json": lambda d: [(r[0], r[1], r[2]) for r in d if "stadium" not in r],
}


def main() -> None:
    clear = Clearance()
    bad = 0
    for name, points in SETS.items():
        rows = points(json.loads((DATA / name).read_text(encoding="utf-8")))
        # 0.1 m tolerance: coordinates are rounded.
        wall = [r for r in rows if not clear.free(r[1], r[2], wall_m=0.0, kerb_m=-1.0)]
        road = [r for r in rows if not clear.free(r[1], r[2], wall_m=-1.0, kerb_m=0.0)]
        print(f"{name}: {len(rows)} objects, {len(wall)} in buildings, {len(road)} on asphalt")
        for row in (wall + road)[:4]:
            print("   ", *row)
        bad += len(wall) + len(road)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
