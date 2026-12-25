#!/usr/bin/env python3
"""Validate Plaza de Toros Vicente Segura lod0/lod1 GLBs and meta.json against local data.

Checks (prints RESULT PASS and exits 0 on success, else RESULT FAIL and exit 1):
  - file sizes: lod0 < 100 000 bytes, lod1 < 250 000 bytes; triangles < 12 000 per LOD
  - foundation at y = -9 m, base_y = 0, y_max matching meta height_m
  - local X/Z bounds inside OSM way 279586772 outline bounds (< 1 m overflow) and fitted to it
  - finite unit normals, indexed primitives, KHR_mesh_quantization
  - embedded power-of-two palette-indexed PNG textures, _PANEL values matching meta.json panels
  - meta.json center = area centroid [lng, lat], heading 0, height_source = 'estimated', hide_ids
    equal to city.pmtiles layer 'buildings' feature ids whose centroid is inside the outline
  - preview PNG exists at ../.qa/toros.png (parent folder) and TOROS.md exists

Run:
  python3 -B geometry/validate_bullring.py
"""
from __future__ import annotations

import gzip
import io
import json
import math
import struct
import sys
from pathlib import Path

import mapbox_vector_tile
from PIL import Image
from pmtiles.reader import MmapSource, Reader
from shapely.geometry import Polygon
from shapely.ops import unary_union

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LANDMARK_DIR = ROOT / "public" / "landmarks" / "plaza-toros-vicente-segura"
OSM_JSON = ROOT / "pipeline" / "source" / "osm_lugares.json"
PMTILES = ROOT / "public" / "data" / "city.pmtiles"
PREVIEW_PNG = ROOT.parent / ".qa" / "toros.png"

OSM_WAY_ID = 279586772
R_EARTH = 6378137.0
SIZE_LIMIT = {0: 100_000, 1: 250_000}
MAX_TRIS = 12_000
BOUNDS_TOL_M = 1.0
FIT_SPAN_TOL_M = 4.0

COMP_SIZE = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
COMP_FMT = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}

FAILS = []


def fail(msg):
    FAILS.append(msg)
    print("FAIL", msg)


def ok(msg):
    print("OK", msg)


def parse_glb(path):
    data = path.read_bytes()
    if data[:4] != b"glTF":
        raise ValueError(f"{path.name}: bad magic")
    version, length = struct.unpack_from("<II", data, 4)
    if version != 2 or length != len(data):
        raise ValueError(f"{path.name}: bad header version={version} length={length} file={len(data)}")
    off = 12
    chunks = {}
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        off += 8
        chunks[ctype] = data[off:off + clen]
        off += clen
    gltf = json.loads(chunks[b"JSON"].rstrip().decode("utf-8"))
    blob = chunks[b"BIN\x00"]
    if gltf["buffers"][0]["byteLength"] > len(blob):
        raise ValueError(f"{path.name}: buffer byteLength exceeds BIN chunk")
    return gltf, blob, len(data)


def read_accessor(gltf, blob, index, normalized=True):
    acc = gltf["accessors"][index]
    view = gltf["bufferViews"][acc["bufferView"]]
    comp = acc["componentType"]
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    size = COMP_SIZE[comp]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", size * width)
    fmt = COMP_FMT[comp]
    values = []
    for i in range(acc["count"]):
        row = struct.unpack_from("<" + fmt * width, blob, start + i * stride)
        values.append(row if width > 1 else row[0])
    if normalized and acc.get("normalized", False):
        out = []
        for row in values:
            seq = row if isinstance(row, tuple) else (row,)
            conv = []
            for c in seq:
                if comp == 5120:
                    conv.append(max(c / 127.0, -1.0))
                elif comp == 5122:
                    conv.append(max(c / 32767.0, -1.0))
                elif comp == 5121:
                    conv.append(c / 255.0)
                elif comp == 5123:
                    conv.append(c / 65535.0)
                else:
                    conv.append(float(c))
            out.append(tuple(conv) if isinstance(row, tuple) else conv[0])
        values = out
    return acc, values


def node_trs(gltf):
    a = [[1.0 if r == c else 0.0 for c in range(3)] for r in range(3)]
    t = [0.0, 0.0, 0.0]
    node = gltf["nodes"][0]
    if "matrix" in node:
        m = node["matrix"]
        a = [[m[c * 4 + r] for c in range(3)] for r in range(3)]
        t = [m[12], m[13], m[14]]
        return a, t
    tt = node.get("translation", [0.0, 0.0, 0.0])
    ss = node.get("scale", [1.0, 1.0, 1.0])
    a = [[ss[r] if r == c else 0.0 for c in range(3)] for r in range(3)]
    t = list(tt)
    return a, t


def lonlat_to_local_xz(lon, lat, lon0, lat0):
    s = R_EARTH * math.cos(math.radians(lat0))
    mx = math.radians(lon)
    my = math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0))
    mx0 = math.radians(lon0)
    my0 = math.log(math.tan(math.pi / 4.0 + math.radians(lat0) / 2.0))
    return s * (mx - mx0), -s * (my - my0)


def deg2num(lon, lat, z):
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    lr = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lr) + 1.0 / math.cos(lr)) / math.pi) / 2.0 * n)
    return x, y


def compute_hide_ids(poly_ll):
    ids = set()
    seen = set()
    with open(PMTILES, "rb") as fp:
        reader = Reader(MmapSource(fp))
        meta = reader.metadata()
        z_min, z_max = int(meta["minzoom"]), int(meta["maxzoom"])
        minlon, minlat, maxlon, maxlat = poly_ll.bounds
        for z in range(z_max, z_min - 1, -1):
            x0, y1 = deg2num(minlon, minlat, z)
            x1, y0 = deg2num(maxlon, maxlat, z)
            for tx in range(x0 - 1, x1 + 2):
                for ty in range(y0 - 1, y1 + 2):
                    raw = reader.get(z, tx, ty)
                    if not raw:
                        continue
                    if raw[:2] == b"\x1f\x8b":
                        raw = gzip.decompress(raw)
                    layers = mapbox_vector_tile.decode(raw, default_options={"y_coord_down": True})
                    ld = layers.get("buildings")
                    if not ld:
                        continue
                    ext = ld.get("extent", 4096)
                    n = 2 ** z
                    for feat in ld["features"]:
                        fid = feat.get("id")
                        geom = feat.get("geometry")
                        if fid is None or not geom:
                            continue

                        def conv(ring):
                            pts = []
                            for px, py in ring:
                                lon = (tx + px / ext) / n * 360.0 - 180.0
                                lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (ty + py / ext) / n))))
                                pts.append((lon, lat))
                            return pts

                        polys = []
                        if geom["type"] == "Polygon":
                            polys = [Polygon(conv(geom["coordinates"][0]))]
                        elif geom["type"] == "MultiPolygon":
                            polys = [Polygon(conv(p[0])) for p in geom["coordinates"]]
                        else:
                            continue
                        polys = [p if p.is_valid else p.buffer(0) for p in polys]
                        polys = [p for p in polys if not p.is_empty]
                        if not polys:
                            continue
                        g = unary_union(polys)
                        key = (int(fid), round(g.centroid.x, 7), round(g.centroid.y, 7))
                        if key in seen:
                            continue
                        seen.add(key)
                        if poly_ll.contains(g.centroid):
                            ids.add(int(fid))
    return sorted(ids)


def model_xz_bounds(gltf, blob):
    a, t = node_trs(gltf)
    xs, zs = [], []
    for prim in gltf["meshes"][0]["primitives"]:
        _, pos = read_accessor(gltf, blob, prim["attributes"]["POSITION"])
        for p in pos:
            wp = tuple(a[r][0] * p[0] + a[r][1] * p[1] + a[r][2] * p[2] + t[r] for r in range(3))
            xs.append(wp[0])
            zs.append(wp[2])
    return (min(xs), max(xs), min(zs), max(zs))


def check_glb(lod, meta, fp_bounds_rel_center, fp_bounds_rel_centroid):
    path = LANDMARK_DIR / f"lod{lod}.glb"
    if not path.exists():
        fail(f"{path} missing")
        return
    gltf, blob, nbytes = parse_glb(path)
    if nbytes >= SIZE_LIMIT[lod]:
        fail(f"lod{lod} size {nbytes} >= {SIZE_LIMIT[lod]}")
    else:
        ok(f"lod{lod} size {nbytes} < {SIZE_LIMIT[lod]} bytes")

    ext_u = set(gltf.get("extensionsUsed", []))
    ext_r = set(gltf.get("extensionsRequired", []))
    if "KHR_mesh_quantization" not in ext_u or "KHR_mesh_quantization" not in ext_r:
        fail(f"lod{lod} missing KHR_mesh_quantization in extensionsUsed/Required")

    images = gltf.get("images", [])
    textures = gltf.get("textures", [])
    materials = gltf.get("materials", [])
    if not images or not textures or not materials:
        fail(f"lod{lod} missing images/textures/materials")
    for i, im in enumerate(images):
        if "uri" in im or "bufferView" not in im or im.get("mimeType") != "image/png":
            fail(f"lod{lod} image {i} not embedded PNG")
            continue
        view = gltf["bufferViews"][im["bufferView"]]
        raw = blob[view["byteOffset"]:view["byteOffset"] + view["byteLength"]]
        try:
            pil = Image.open(io.BytesIO(raw))
            pil.load()
            w, h = pil.size
            if w & (w - 1) or h & (h - 1):
                fail(f"lod{lod} image {i} non power-of-two {w}x{h}")
            if pil.mode != "P":
                fail(f"lod{lod} image {i} ({im.get('name')}) not palette-indexed PNG (mode={pil.mode})")
            if max(w, h) > 512:
                fail(f"lod{lod} image {i} too large {w}x{h} (expected small texture)")
        except Exception as exc:
            fail(f"lod{lod} image {i} PNG decode failed: {exc}")
    ok(f"lod{lod} {len(images)} embedded small power-of-two palette-indexed PNG textures verified")

    for mi, mat in enumerate(materials):
        ti = mat.get("pbrMetallicRoughness", {}).get("baseColorTexture", {}).get("index")
        if ti is None or ti >= len(textures) or "source" not in textures[ti]:
            fail(f"lod{lod} material {mi} lacks embedded baseColorTexture")

    panels_meta = set(int(k) for k in meta["panels"].keys())
    panels_seen = set()
    a, t = node_trs(gltf)
    xs, ys, zs = [], [], []
    tri_total = 0
    prim_count = 0
    normals_ok = True
    for prim in gltf["meshes"][0]["primitives"]:
        prim_count += 1
        attrs = prim.get("attributes", {})
        for req in ("POSITION", "NORMAL", "TEXCOORD_0", "_PANEL"):
            if req not in attrs:
                fail(f"lod{lod} primitive missing {req}")
                return
        if prim.get("mode", 4) != 4 or "indices" not in prim:
            fail(f"lod{lod} primitive not indexed triangles")
            return
        pacc, pos_raw = read_accessor(gltf, blob, attrs["POSITION"], normalized=True)
        nacc, nrm = read_accessor(gltf, blob, attrs["NORMAL"], normalized=True)
        uacc, uv = read_accessor(gltf, blob, attrs["TEXCOORD_0"], normalized=True)
        pac, pan = read_accessor(gltf, blob, attrs["_PANEL"], normalized=False)
        iacc, ind = read_accessor(gltf, blob, prim["indices"], normalized=False)
        if pacc["componentType"] != 5122 or not pacc.get("normalized"):
            fail(f"lod{lod} POSITION not quantized normalized int16")
        if pac["componentType"] != 5121 or pac.get("normalized", False) or pac["type"] != "SCALAR":
            fail(f"lod{lod} _PANEL not uint8 scalar non-normalized")
        if not (len(pos_raw) == len(nrm) == len(pan) == len(uv)):
            fail(f"lod{lod} attribute counts mismatch")
        if len(ind) % 3 != 0:
            fail(f"lod{lod} index count not multiple of 3")
        tri_total += len(ind) // 3
        if not ind or max(ind) >= len(pos_raw):
            fail(f"lod{lod} index out of range")
            return
        for n in nrm:
            if not all(math.isfinite(c) for c in n):
                fail(f"lod{lod} non-finite normal {n}")
                normals_ok = False
                break
            raw_len = math.sqrt(sum(c * c for c in n))
            q = [n[k] / a[k][k] for k in range(3)]
            qn = math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2])
            if qn <= 1e-12 or not math.isfinite(qn) or abs(raw_len - 1.0) > 0.03:
                fail(f"lod{lod} non-unit or non-finite normal raw_len={raw_len} qn={qn}")
                normals_ok = False
                break
        for p in pos_raw:
            wp = tuple(a[r][0] * p[0] + a[r][1] * p[1] + a[r][2] * p[2] + t[r] for r in range(3))
            if not all(math.isfinite(c) for c in wp):
                fail(f"lod{lod} non-finite world position")
                normals_ok = False
                break
            xs.append(wp[0])
            ys.append(wp[1])
            zs.append(wp[2])
        for u in uv:
            if not (math.isfinite(u[0]) and math.isfinite(u[1])) or u[0] < -1e-4 or u[0] > 1.0001 or u[1] < -1e-4 or u[1] > 1.0001:
                fail(f"lod{lod} invalid or out-of-range UV {u}")
                break
        for pv in pan:
            if int(pv) not in panels_meta:
                fail(f"lod{lod} _PANEL {pv} not in meta panels")
                break
            panels_seen.add(int(pv))

    if tri_total >= MAX_TRIS:
        fail(f"lod{lod} triangles {tri_total} >= {MAX_TRIS}")
    elif normals_ok:
        ok(f"lod{lod} indexed triangles {tri_total} < {MAX_TRIS}, primitives={prim_count}, normals finite & unit, UVs in [0,1]")
    missing = panels_meta - panels_seen
    if missing:
        fail(f"lod{lod} panels listed in meta but unused: {sorted(missing)}")

    y_min, y_max = min(ys), max(ys)
    if abs(y_min + 9.0) > 1e-3 or abs(meta["base_y"]) > 1e-9:
        fail(f"lod{lod} base y_min={y_min} expected foundation at -9")
    else:
        ok(f"lod{lod} foundation at y=-9 (y_min={y_min:.6f}), base_y={meta['base_y']}")
    if abs(y_max - meta["height_m"]) > 1e-2:
        fail(f"lod{lod} y_max={y_max} differs from meta height_m {meta['height_m']}")
    else:
        ok(f"lod{lod} y_max={y_max:.4f} matches height_m={meta['height_m']}")

    gb = (min(xs), max(xs), min(zs), max(zs))

    def outside(b):
        return [max(0.0, b[0] - gb[0]), max(0.0, gb[1] - b[1]), max(0.0, b[2] - gb[2]), max(0.0, gb[3] - b[3])]

    diffs_c, diffs_p = outside(fp_bounds_rel_center), outside(fp_bounds_rel_centroid)
    max_dc, max_dp = max(diffs_c), max(diffs_p)
    if max_dc >= BOUNDS_TOL_M or max_dp >= BOUNDS_TOL_M:
        fail(f"lod{lod} bounds {gb} exceed 1 m footprint tolerance (center diffs {diffs_c}, centroid diffs {diffs_p})")
    else:
        ok(f"lod{lod} XZ bounds {[round(v, 3) for v in gb]} stay inside outline, overflow {max(max_dc, max_dp):.3f} m (< 1 m)")

    span_dx = abs((gb[1] - gb[0]) - (fp_bounds_rel_center[1] - fp_bounds_rel_center[0]))
    span_dz = abs((gb[3] - gb[2]) - (fp_bounds_rel_center[3] - fp_bounds_rel_center[2]))
    if max(span_dx, span_dz) >= FIT_SPAN_TOL_M:
        fail(f"lod{lod} XZ spans differ from outline by {span_dx:.2f}, {span_dz:.2f} m (not fitted to outline)")
    else:
        ok(f"lod{lod} XZ spans match outline within {max(span_dx, span_dz):.3f} m (< {FIT_SPAN_TOL_M} m)")


def main():
    if not (LANDMARK_DIR / "meta.json").exists():
        fail("meta.json missing")
        print("RESULT FAIL")
        return 1
    meta = json.loads((LANDMARK_DIR / "meta.json").read_text(encoding="utf-8"))

    osm = json.loads(OSM_JSON.read_text(encoding="utf-8"))
    way = next((e for e in osm.get("elements", []) if e.get("type") == "way" and e.get("id") == OSM_WAY_ID), None)
    if way is None:
        fail("OSM way 279586772 not found in osm_lugares.json")
        print("RESULT FAIL")
        return 1
    coords = [(p["lon"], p["lat"]) for p in way["geometry"]]
    poly_ll = Polygon(coords)
    if not poly_ll.is_valid:
        poly_ll = poly_ll.buffer(0)
    cent = poly_ll.centroid
    lon_c, lat_c = cent.x, cent.y

    if meta.get("height_source") != "estimated":
        fail(f"height_source must be 'estimated', got {meta.get('height_source')}")
    else:
        ok("height_source == 'estimated'")
    if meta.get("units") != "m" or meta.get("up") != "Y" or meta.get("base_y") != 0:
        fail("frame fields units/up/base_y invalid")
    else:
        ok("frame fields units=m, up=Y, base_y=0")
    if meta.get("id") != "plaza-toros-vicente-segura" or meta.get("name") != way.get("tags", {}).get("name"):
        fail(f"id or name mismatch: id={meta.get('id')} name={meta.get('name')} way name={way.get('tags', {}).get('name')}")
    else:
        ok(f"id='plaza-toros-vicente-segura' and name='{meta.get('name')}' match OSM way tags")
    if meta.get("osm_way_id") != OSM_WAY_ID:
        fail(f"osm_way_id mismatch {meta.get('osm_way_id')}")
    if meta.get("heading_deg") != 0:
        fail(f"heading_deg must be 0, got {meta.get('heading_deg')}")
    else:
        ok("heading_deg == 0")
    if set(meta.get("attributes", [])) != {"NORMAL", "_PANEL"}:
        fail("attributes must list NORMAL and _PANEL")
    if meta.get("lod0") != "lod0.glb" or meta.get("lod1") != "lod1.glb":
        fail("lod0/lod1 filenames in meta incorrect")

    mc = meta.get("center")
    if not (isinstance(mc, list) and len(mc) == 2 and all(isinstance(v, (int, float)) for v in mc)):
        fail(f"center invalid {mc}")
        print("RESULT FAIL")
        return 1
    dx, dz = lonlat_to_local_xz(mc[0], mc[1], lon_c, lat_c)
    c_off = math.hypot(dx, dz)
    if c_off > 0.5:
        fail(f"meta center {mc} offset {c_off:.3f} m from area centroid")
    else:
        ok(f"meta center {[round(mc[0], 7), round(mc[1], 7)]} within {c_off:.4f} m of area centroid [{lon_c:.7f}, {lat_c:.7f}]")

    rel_mc = [lonlat_to_local_xz(lon, lat, mc[0], mc[1]) for lon, lat in coords[:-1]]
    rel_c = [lonlat_to_local_xz(lon, lat, lon_c, lat_c) for lon, lat in coords[:-1]]

    def bounds_of(pts):
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        return (min(xs), max(xs), min(zs), max(zs))

    b_mc = bounds_of(rel_mc)
    b_c = bounds_of(rel_c)
    ok(f"outline local bounds (x_min,x_max,z_min,z_max) rel center = {[round(v, 3) for v in b_mc]}")

    expected_ids = compute_hide_ids(poly_ll)
    got_ids = meta.get("hide_ids")
    if got_ids != expected_ids or any(not isinstance(x, int) for x in got_ids or []):
        fail(f"hide_ids mismatch: meta={got_ids} expected={expected_ids}")
    else:
        ok(f"hide_ids ({len(expected_ids)} building ids) match city.pmtiles buildings centroids inside outline: {expected_ids}")

    for lod in (0, 1):
        check_glb(lod, meta, b_mc, b_c)

    try:
        import pyproj
        for lod in (0, 1):
            gltf, blob, _ = parse_glb(LANDMARK_DIR / f"lod{lod}.glb")
            gb = model_xz_bounds(gltf, blob)
            proj = pyproj.Proj(proj="tmerc", lat_0=mc[1], lon_0=mc[0], k=1.0, ellps="WGS84")
            tpm = [(x, -y) for x, y in (proj(lon, lat) for lon, lat in coords[:-1])]
            tb = bounds_of(tpm)
            mx_d = max(tb[0] - gb[0], gb[1] - tb[1], tb[2] - gb[2], gb[3] - tb[3], 0.0)
            if mx_d >= BOUNDS_TOL_M:
                fail(f"lod{lod} WGS84 tmerc bounds diff {mx_d:.3f} m >= 1 m")
            else:
                ok(f"lod{lod} also within {mx_d:.3f} m of WGS84 Transverse Mercator outline bounds")
    except ImportError:
        pass

    if PREVIEW_PNG.exists():
        try:
            im = Image.open(PREVIEW_PNG)
            im.load()
            ok(f"preview PNG exists {im.size} bytes={PREVIEW_PNG.stat().st_size} at {PREVIEW_PNG}")
        except Exception as exc:
            fail(f"preview PNG invalid: {exc}")
    else:
        fail(f"preview PNG missing at {PREVIEW_PNG}")

    toros_md = ROOT / "TOROS.md"
    if toros_md.exists() and "estimated" in toros_md.read_text(encoding="utf-8"):
        ok("TOROS.md exists and documents height_source estimated")
    else:
        fail("TOROS.md missing or does not document 'estimated' height_source")

    if FAILS:
        print(f"RESULT FAIL ({len(FAILS)} failures)")
        return 1
    print("RESULT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
