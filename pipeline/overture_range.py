"""Fetch a small bbox from Overture Maps GeoParquet on public S3 via HTTP Range.

Why not `overturemaps download` or pyarrow S3FileSystem directly?
- AWS C++ S3 SDK tried broken IPv6 routes in this environment and stalled.
- Downloading whole ~500 MB parquet partitions is wasteful for a tiny pilot bbox.
This module reads STAC's small `collections.parquet` to find intersecting parquet
files, then fetches only matching row groups through Python `requests` forced to
IPv4, filtering on `bbox.*` column-chunk statistics first.

License: Overture Maps data (see https://docs.overturemaps.org/attribution/).
"""
from __future__ import annotations

import argparse
import gzip
import json
import socket
import time
from pathlib import Path

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests
import shapely
from shapely.geometry import mapping

_orig_gai = socket.getaddrinfo


def _ipv4_gai(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_gai(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _ipv4_gai

STAC_INDEX_URL = "https://stac.overturemaps.org/{release}/collections.parquet"
BBOX_COLS = ("bbox.xmin", "bbox.ymin", "bbox.xmax", "bbox.ymax")


class HTTPRangeFile:
    """Minimal seekable read-only file over HTTP Range with aligned block cache."""

    def __init__(self, url: str, block_size: int = 8 * 1024 * 1024):
        self.url = url
        self.session = requests.Session()
        self.pos = 0
        self.block_size = block_size
        self.blocks: dict[int, bytes] = {}
        self.closed = False
        r = self.session.head(url, timeout=30)
        r.raise_for_status()
        self.size = int(r.headers["Content-Length"])

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=0):
        if whence == 0:
            self.pos = offset
        elif whence == 1:
            self.pos += offset
        elif whence == 2:
            self.pos = self.size + offset
        return self.pos

    def _get_block(self, idx: int) -> bytes:
        if idx not in self.blocks:
            start = idx * self.block_size
            end = min(self.size, start + self.block_size) - 1
            last_err = None
            for _ in range(4):
                try:
                    r = self.session.get(
                        self.url,
                        headers={"Range": f"bytes={start}-{end}"},
                        timeout=90,
                    )
                    if r.status_code in (200, 206):
                        data = r.content
                        if r.status_code == 200 and start > 0:
                            data = data[start : end + 1]
                        self.blocks[idx] = data
                        break
                except Exception as exc:  # pragma: no cover - network retry
                    last_err = exc
                    time.sleep(1)
            if idx not in self.blocks:
                raise RuntimeError(f"Range fetch failed for {self.url} block {idx}: {last_err}")
        return self.blocks[idx]

    def read(self, n=-1):
        if n is None or n < 0:
            n = self.size - self.pos
        out = bytearray()
        remaining = n
        while remaining > 0 and self.pos < self.size:
            idx = self.pos // self.block_size
            blk = self._get_block(idx)
            off = self.pos - idx * self.block_size
            chunk = blk[off : off + remaining]
            if not chunk:
                break
            out.extend(chunk)
            self.pos += len(chunk)
            remaining -= len(chunk)
        return bytes(out)


def intersecting_files(stac_parquet: Path, collection: str, bbox: list[float]) -> list[str]:
    w, s, e, n = bbox
    t = pq.read_table(stac_parquet, columns=["collection", "bbox", "assets"])
    urls = []
    for coll, b, assets in zip(
        t.column("collection").to_pylist(),
        t.column("bbox").to_pylist(),
        t.column("assets").to_pylist(),
    ):
        if coll != collection or not b:
            continue
        if b["xmin"] < e and b["xmax"] > w and b["ymin"] < n and b["ymax"] > s:
            urls.append(assets["aws"]["href"])
    return sorted(urls)


def matching_row_groups(pf: pq.ParquetFile, bbox: list[float]) -> list[int]:
    w, s, e, n = bbox
    md = pf.metadata
    hits = []
    for rg in range(md.num_row_groups):
        rgm = md.row_group(rg)
        stats = {}
        for j in range(rgm.num_columns):
            col = rgm.column(j)
            if col.path_in_schema in BBOX_COLS:
                st = col.statistics
                if st is not None and st.has_min_max:
                    stats[col.path_in_schema] = (st.min, st.max)
        if len(stats) != 4:
            hits.append(rg)
            continue
        if (
            stats["bbox.xmin"][0] < e
            and stats["bbox.xmax"][1] > w
            and stats["bbox.ymin"][0] < n
            and stats["bbox.ymax"][1] > s
        ):
            hits.append(rg)
    return hits


def download_collection(
    collection: str,
    bbox: list[float],
    workdir: Path,
    release: str = "2026-12-16.0",
    columns: list[str] | None = None,
) -> list[dict]:
    """Return list of {'id', 'props', 'geometry': geojson_dict} intersecting bbox."""
    workdir.mkdir(parents=True, exist_ok=True)
    stac_path = workdir / f"collections-{release}.parquet"
    if not stac_path.exists():
        r = requests.get(STAC_INDEX_URL.format(release=release), timeout=60)
        r.raise_for_status()
        stac_path.write_bytes(r.content)

    urls = intersecting_files(stac_path, collection, bbox)
    print(f"[{collection}] {len(urls)} intersecting parquet files for release {release}", flush=True)

    w, s, e, n = bbox
    features: list[dict] = []
    for url in urls:
        t0 = time.time()
        httpf = HTTPRangeFile(url)
        pf = pq.ParquetFile(pa.PythonFile(httpf, mode="r"))
        rgs = matching_row_groups(pf, bbox)
        schema_names = pf.schema_arrow.names
        cols = columns or [c for c in schema_names if c not in ("sources", "facade_color", "roof_color")]
        for required in ("geometry", "bbox"):
            if required not in cols and required in schema_names:
                cols.append(required)
        tbl = pf.read_row_groups(rgs, columns=cols)
        del httpf.blocks  # free cached compressed bytes promptly

        # Vectorized bbox pre-filter on the struct column before WKB decode.
        bx = tbl.column("bbox").combine_chunks()
        xmin = bx.field("xmin")
        xmax = bx.field("xmax")
        ymin = bx.field("ymin")
        ymax = bx.field("ymax")
        mask = pc.and_(
            pc.and_(pc.less(xmin, e), pc.greater(xmax, w)),
            pc.and_(pc.less(ymin, n), pc.greater(ymax, s)),
        )
        tbl = tbl.filter(mask)
        tbl = tbl.drop(["bbox"])

        wkbs = tbl.column("geometry").to_pylist()
        geoms = shapely.from_wkb(wkbs)
        keep = shapely.intersects(shapely.box(w, s, e, n), geoms)
        d = tbl.drop(["geometry"]).to_pylist()
        kept = 0
        for i, props in enumerate(d):
            if not keep[i]:
                continue
            geom = geoms[i]
            if geom.is_empty:
                continue
            if collection == "building":
                props_clean = {
                    k: props.get(k)
                    for k in ("id", "height", "num_floors", "min_height", "class", "subtype", "names")
                }
            elif collection == "segment":
                props_clean = {
                    k: props.get(k)
                    for k in ("id", "class", "subtype", "subclass", "names", "access_restrictions")
                    if k in props
                }
            else:
                props_clean = {
                    k: props.get(k) for k in ("id", "subtype", "class", "names") if k in props
                }
            features.append(
                {
                    "props": props_clean,
                    "geometry": mapping(geom),
                }
            )
            kept += 1
        print(
            f"[{collection}] {url.rsplit('/', 1)[-1]} rgs={len(rgs)} "
            f"kept={kept} in {time.time() - t0:.1f}s",
            flush=True,
        )
    return features


def default_workdir() -> Path:
    """Project-local cache directory (inside <project_root>/pipeline/.cache/work)."""
    return Path(__file__).resolve().parent / ".cache" / "work"


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bbox", default="-98.795,20.050,-98.710,20.155")
    ap.add_argument("--release", default="2026-12-16.0")
    ap.add_argument("--workdir", type=Path, default=default_workdir())
    ap.add_argument("--collection", required=True, help="Overture type/collection, e.g. building, segment, land_use")
    args = ap.parse_args()
    bbox = [float(x) for x in args.bbox.split(",")]
    feats = download_collection(args.collection, bbox, args.workdir, args.release)
    out = args.workdir / f"overture_{args.collection}_bbox.json.gz"
    tmp = out.with_suffix(out.suffix + ".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as f:
        json.dump(feats, f, ensure_ascii=False, separators=(",", ":"))
    tmp.replace(out)
    print(f"WROTE {out} features={len(feats)} (gzip JSON, no pickle)", flush=True)


if __name__ == "__main__":
    main()
