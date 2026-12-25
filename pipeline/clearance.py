"""What is in the way of an object: building walls and asphalt, exactly as the map draws them.

Reads the z16 tiles of public/data/city.pmtiles. Every generator that puts something on the
ground (furniture, goals, matches) asks here, and check_placement.py verifies the results.
"""

from __future__ import annotations

import gzip
import json
import math
from pathlib import Path

import mapbox_vector_tile as mvt
import mercantile
import numpy as np
import shapely
from pmtiles.reader import MmapSource, Reader
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.strtree import STRtree

from build_tiles import ASPHALT_WIDTH_M

PMTILES_PATH = Path(__file__).resolve().parent.parent / "public" / "data" / "city.pmtiles"
REPORT_PATH = Path(__file__).resolve().parent / "placement_report.json"
BBOX = (-98.795, 20.05, -98.71, 20.155)
LON0, LAT0 = -98.7525, 20.1025
KX = 111_319.49 * math.cos(math.radians(LAT0))
KY = 111_319.49


def save_report(**lists: list[int]) -> None:
    """OSM ids that a generator left out or cut because something was in the way."""
    report = json.loads(REPORT_PATH.read_text()) if REPORT_PATH.exists() else {}
    report.update({key: sorted(ids) for key, ids in lists.items()})
    REPORT_PATH.write_text(json.dumps(report, sort_keys=True) + "\n")


def to_xy(coords) -> np.ndarray:
    a = np.asarray(coords, dtype=float)
    return np.stack([(a[..., 0] - LON0) * KX, (a[..., 1] - LAT0) * KY], axis=-1)


def to_lonlat(x: float, y: float) -> tuple[float, float]:
    return LON0 + x / KX, LAT0 + y / KY


class Clearance:
    def __init__(self) -> None:
        walls, asphalt = [], []
        with PMTILES_PATH.open("rb") as handle:
            reader = Reader(MmapSource(handle))
            for tile in mercantile.tiles(*BBOX, [16]):
                data = reader.get(16, tile.x, tile.y)
                if not data:
                    continue
                layers = mvt.decode(gzip.decompress(data), default_options={"y_coord_down": True})
                b = mercantile.bounds(tile)

                def ground(a, layer, b=b):
                    e = layers[layer]["extent"]
                    lon = b.west + a[:, 0] / e * (b.east - b.west)
                    lat = b.north - a[:, 1] / e * (b.north - b.south)
                    return to_xy(np.stack([lon, lat], axis=1))

                for ft in layers.get("buildings", {}).get("features", []):
                    walls.append(shapely.transform(shape(ft["geometry"]), lambda a: ground(a, "buildings")))
                for ft in layers.get("roads", {}).get("features", []):
                    p = ft["properties"]
                    width = p.get("w") or ASPHALT_WIDTH_M.get(p["class"])
                    if width:
                        line = shapely.transform(shape(ft["geometry"]), lambda a: ground(a, "roads"))
                        asphalt.append(line.buffer(width / 2))
        self.walls = np.array(walls, dtype=object)
        self.asphalt = np.array(asphalt, dtype=object)
        self.wall_tree = STRtree(self.walls)
        self.asphalt_tree = STRtree(self.asphalt)

    def _near(self, tree: STRtree, items: np.ndarray, geom):
        return shapely.union_all(shapely.make_valid(items[tree.query(geom, predicate="intersects")]))

    def shares(self, ring) -> tuple[float, float]:
        """Fraction of a lon/lat ring covered by buildings and by asphalt."""
        poly = shapely.make_valid(Polygon(to_xy(ring)))
        return tuple(
            poly.intersection(self._near(tree, items, poly)).area / poly.area
            for tree, items in ((self.wall_tree, self.walls), (self.asphalt_tree, self.asphalt))
        )

    def clip(self, coords) -> list[list[list[float]]]:
        """Parts of a lon/lat line that are neither under a building nor on asphalt."""
        line = LineString(to_xy(coords))
        blocked = shapely.union(
            self._near(self.wall_tree, self.walls, line), self._near(self.asphalt_tree, self.asphalt, line)
        )
        if blocked.is_empty:
            return [coords]
        left = line.difference(blocked)
        parts = [left] if left.geom_type == "LineString" else list(getattr(left, "geoms", []))
        return [
            [[round(v, 7) for v in to_lonlat(x, y)] for x, y in part.coords]
            for part in parts
            if part.geom_type == "LineString" and part.length >= 0.5
        ]

    def free(self, lon: float, lat: float, wall_m: float = 0.3, kerb_m: float = 0.3) -> bool:
        return self._free(Point(to_xy((lon, lat))), wall_m, kerb_m)

    def _free(self, pt: Point, wall_m: float, kerb_m: float) -> bool:
        return (
            len(self.wall_tree.query(pt, predicate="dwithin", distance=wall_m)) == 0
            and len(self.asphalt_tree.query(pt, predicate="dwithin", distance=kerb_m)) == 0
        )

    def nearest_free(self, lon: float, lat: float, reach_m: float) -> tuple[float, float] | None:
        """Closest clear spot to a point, or None if there is none within reach."""
        x, y = to_xy((lon, lat))
        if self._free(Point(x, y), 0.3, 0.3):
            return lon, lat
        for radius in np.arange(0.5, reach_m + 0.01, 0.5):
            for angle in np.linspace(0, 2 * math.pi, max(12, int(radius * 8)), endpoint=False):
                px, py = x + math.cos(angle) * radius, y + math.sin(angle) * radius
                if self._free(Point(px, py), 0.3, 0.3):
                    return to_lonlat(px, py)
        return None
