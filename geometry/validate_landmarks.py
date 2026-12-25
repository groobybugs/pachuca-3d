#!/usr/bin/env python3
"""Validate Pachuca landmark index, manifests and GLB geometry. Stdlib only."""

from __future__ import annotations

import json
import math
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LANDMARKS = ROOT / "public" / "landmarks"
BBOX = (-98.795, 20.080, -98.710, 20.155)
EXPECTED = [
    "reloj-monumental",
    "cristo-rey",
    "templo-san-francisco",
    "teatro-hidalgo",
    "palacio-municipal",
]
COMP = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
UNSIGNED = {5121, 5123, 5125}
SIZE_LIMITS = {
    ("cristo-rey", "lod0.glb"): 81181,
    ("cristo-rey", "lod1.glb"): 187538,
    ("reloj-monumental", "lod0.glb"): 133650,
    ("reloj-monumental", "lod1.glb"): 219893,
}
FAILS = []


def fail(msg):
    FAILS.append(msg)
    print("FAIL", msg)


def ok(msg):
    print("OK", msg)


def parse_glb(path):
    data = path.read_bytes()
    if data[:4] != b"glTF":
        raise ValueError("bad magic")
    version, length = struct.unpack_from("<II", data, 4)
    if version != 2 or length != len(data):
        raise ValueError(f"bad header {version} {length} {len(data)}")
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
        raise ValueError("buffer longer than chunk")
    return gltf, blob, len(data)


def read_accessor(gltf, blob, index, normalized=True):
    acc = gltf["accessors"][index]
    view = gltf["bufferViews"][acc["bufferView"]]
    comp = acc["componentType"]
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    size = COMP[comp]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    count = acc["count"]
    stride = view.get("byteStride", size * width)
    fmt = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}[comp]
    values = []
    for i in range(count):
        base = start + i * stride
        values.append(struct.unpack_from("<" + fmt * width, blob, base))
    if normalized and acc.get("normalized", False):
        if comp in (5120, 5122):
            scale = 127.0 if comp == 5120 else 32767.0
            values = [tuple(max(c / scale, -1.0) for c in row) for row in values]
        elif comp in (5121, 5123):
            scale = 255.0 if comp == 5121 else 65535.0
            values = [tuple(c / scale for c in row) for row in values]
    return acc, values


def _node_trs(gltf):
    node = gltf["nodes"][0]
    if "matrix" in node:
        m = node["matrix"]
        a = [[m[c * 4 + r] for c in range(3)] for r in range(3)]
        t = [m[12], m[13], m[14]]
        return a, t
    t = list(node.get("translation", [0.0, 0.0, 0.0]))
    s = list(node.get("scale", [1.0, 1.0, 1.0]))
    x, y, z, w = node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    rot = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    a = [[rot[r][c] * s[c] for c in range(3)] for r in range(3)]
    return a, t


def _inverse_transpose3(a):
    det = (
        a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0])
    )
    if abs(det) < 1e-15:
        raise ValueError("node transform is singular")
    c00 = a[1][1] * a[2][2] - a[1][2] * a[2][1]
    c01 = -(a[1][0] * a[2][2] - a[1][2] * a[2][0])
    c02 = a[1][0] * a[2][1] - a[1][1] * a[2][0]
    c10 = -(a[0][1] * a[2][2] - a[0][2] * a[2][1])
    c11 = a[0][0] * a[2][2] - a[0][2] * a[2][0]
    c12 = -(a[0][0] * a[2][1] - a[0][1] * a[2][0])
    c20 = a[0][1] * a[1][2] - a[0][2] * a[1][1]
    c21 = -(a[0][0] * a[1][2] - a[0][2] * a[1][0])
    c22 = a[0][0] * a[1][1] - a[0][1] * a[1][0]
    # (A^-1)^T = cofactor(A) / det
    return [
        [c00 / det, c01 / det, c02 / det],
        [c10 / det, c11 / det, c12 / det],
        [c20 / det, c21 / det, c22 / det],
    ]


def read_positions(gltf, blob, index):
    acc, values = read_accessor(gltf, blob, index, normalized=True)
    a, t = _node_trs(gltf)
    out = []
    for p in values:
        out.append(tuple(
            a[r][0] * p[0] + a[r][1] * p[1] + a[r][2] * p[2] + t[r]
            for r in range(3)
        ))
    return acc, out


def read_normals(gltf, blob, index):
    acc, values = read_accessor(gltf, blob, index, normalized=True)
    a, _t = _node_trs(gltf)
    it = _inverse_transpose3(a)
    out = []
    for n in values:
        q = [it[r][0] * n[0] + it[r][1] * n[1] + it[r][2] * n[2] for r in range(3)]
        length = math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2])
        out.append(tuple(c / length for c in q) if length > 1e-12 else (0.0, 0.0, 0.0))
    return acc, out


def valid_uv_accessor(acc):
    if acc.get("type") != "VEC2":
        return False
    if acc["componentType"] == 5126:
        return not acc.get("normalized", False)
    return acc["componentType"] in (5121, 5123) and acc.get("normalized", False)


def png_decode(data):
    """Decode the generator's 8-bit RGB PNGs, checking chunks and filters."""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("bad PNG signature")
    off = 8
    idat = bytearray()
    width = height = None
    while off + 12 <= len(data):
        length = struct.unpack_from(">I", data, off)[0]
        tag = data[off + 4:off + 8]
        payload = data[off + 8:off + 8 + length]
        if len(payload) != length or off + 12 + length > len(data):
            raise ValueError("truncated PNG chunk")
        crc = struct.unpack_from(">I", data, off + 8 + length)[0]
        if crc != zlib.crc32(tag + payload) & 0xFFFFFFFF:
            raise ValueError("bad PNG crc")
        if tag == b"IHDR":
            width, height, depth, color, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", payload
            )
            if depth != 8 or color != 2 or interlace != 0:
                raise ValueError(f"unsupported PNG {depth=} {color=} {interlace=}")
        elif tag == b"IDAT":
            idat.extend(payload)
        elif tag == b"IEND":
            break
        off += 12 + length
    if not width or not height or not idat:
        raise ValueError("missing PNG data")
    raw = zlib.decompress(bytes(idat))
    stride = width * 3
    if len(raw) != (stride + 1) * height:
        raise ValueError("bad PNG scanlines")
    rows = []
    prev = bytearray(stride)
    pos = 0
    for _y in range(height):
        mode = raw[pos]
        scan = raw[pos + 1:pos + 1 + stride]
        pos += stride + 1
        recon = bytearray(stride)
        for x in range(stride):
            a = recon[x - 3] if x >= 3 else 0
            b = prev[x]
            c = prev[x - 3] if x >= 3 else 0
            if mode == 0:
                val = scan[x]
            elif mode == 1:
                val = scan[x] + a
            elif mode == 2:
                val = scan[x] + b
            elif mode == 3:
                val = scan[x] + ((a + b) // 2)
            elif mode == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                val = scan[x] + pr
            else:
                raise ValueError(f"bad PNG filter {mode}")
            recon[x] = val & 255
        rows.append(bytes(recon))
        prev = recon
    return width, height, b"".join(rows)


def _patch_lum(rgb, w, u, v, radius=2):
    x = int(u * w)
    y = int(v * w)
    values = []
    for yy in range(max(0, y - radius), min(w, y + radius + 1)):
        for xx in range(max(0, x - radius), min(w, x + radius + 1)):
            i = (yy * w + xx) * 3
            values.append((rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3)
    return sum(values) / len(values)


def _mean_rgb(rgb):
    count = len(rgb) // 3
    return tuple(sum(rgb[i::3]) / count for i in range(3))


def _dark(rgb, w, x, y, radius=3):
    x = max(0, min(w - 1, int(x * w)))
    y = max(0, min(w - 1, int(y * w)))
    r = max(1, int(radius / 256 * w))
    count = 0
    total = 0
    for yy in range(max(0, y - r), min(w, y + r + 1)):
        for xx in range(max(0, x - r), min(w, x + r + 1)):
            i = (yy * w + xx) * 3
            lum = (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3
            count += lum < 105
            total += 1
    return count, total


def check_clock_face(rgb, w, h):
    if w != 256 or h != 256:
        fail(f"clock texture dimensions {w}x{h}")
        return
    ring = 0
    for n in range(256):
        ang = 2 * math.pi * n / 256
        u = 0.5 + 0.47 * math.sin(ang)
        v = 0.5 - 0.47 * math.cos(ang)
        count, _total = _dark(rgb, w, u, v, radius=2)
        ring += count > 0
    if ring < 240:
        fail(f"clock dark outer ring only {ring}/256 samples")
    else:
        ok(f"clock dark outer ring {ring}/256 samples")
    dial_lum = min(_patch_lum(rgb, w, u, v) for u, v in (
        (0.5, 0.28), (0.28, 0.55), (0.72, 0.55), (0.5, 0.68),
    ))
    ring_lum = _patch_lum(rgb, w, 0.5, 0.03)
    if dial_lum < 230:
        fail(f"clock dial too dark lum={dial_lum:.1f}")
    if ring_lum > 70 or dial_lum - ring_lum < 170:
        fail(f"clock contrast dial={dial_lum:.1f} ring={ring_lum:.1f}")
    ok(f"clock face contrast dial={dial_lum:.1f} ring={ring_lum:.1f} "
       f"delta={dial_lum - ring_lum:.1f}")
    for label, u, v in (
        ("hour hand 10", 0.5 + math.sin(math.radians(300)) * 0.15,
         0.5 - math.cos(math.radians(300)) * 0.15),
        ("minute hand 2", 0.5 + math.sin(math.radians(60)) * 0.22,
         0.5 - math.cos(math.radians(60)) * 0.22),
    ):
        count, _total = _dark(rgb, w, u, v, radius=7)
        if not count:
            fail(f"clock {label} missing at 10:10")
    numerals = ("XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI")
    missing = []
    for n, label in enumerate(numerals):
        ang = math.radians(n * 30)
        u = 0.5 + math.sin(ang) * 0.335
        v = 0.5 - math.cos(ang) * 0.335
        count, _total = _dark(rgb, w, u, v, radius=15)
        if count < 8:
            missing.append(label)
    if missing:
        fail(f"clock Roman numerals missing {missing}")
    else:
        ok("clock Roman numerals I..XII and hands 10:10")
    colors = len(set(zip(rgb[0::3], rgb[1::3], rgb[2::3])))
    if colors < 12:
        fail(f"clock texture colors {colors}")
    ok(f"clock texture colors={colors}")


def check_textured_glb(gltf, blob, path):
    images = gltf.get("images")
    textures = gltf.get("textures")
    samplers = gltf.get("samplers")
    if not images or not textures or not samplers:
        fail(f"{path} missing embedded textures")
        return
    if any("uri" in image for image in images):
        fail(f"{path} external image URI")
    if any(s.get("wrapS") != 10497 or s.get("wrapT") != 10497 for s in samplers):
        fail(f"{path} texture wrapping is not REPEAT")
    decoded = {}
    for n, image in enumerate(images):
        if "bufferView" not in image:
            fail(f"{path} image {n} without bufferView")
            continue
        if image.get("mimeType") != "image/png":
            fail(f"{path} image {n} mime")
        view = gltf["bufferViews"][image["bufferView"]]
        start = view.get("byteOffset", 0)
        data = blob[start:start + view["byteLength"]]
        try:
            w, h, rgb = png_decode(data)
        except Exception as exc:
            fail(f"{path} image {n} {exc}")
            continue
        decoded[n] = (w, h, rgb)
        name = image.get("name")
        mean = _mean_rgb(rgb)
        ok(f"{path.parent.name}/{path.name} texture[{n}] {name} "
           f"png={w}x{h} bytes={len(data)} mean={mean[0]:.1f},{mean[1]:.1f},{mean[2]:.1f} "
           f"colors={len(set(zip(rgb[0::3], rgb[1::3], rgb[2::3])))}")
        if name == "cantera_sillares":
            if not (215 <= mean[0] <= 238 and 208 <= mean[1] <= 232 and 192 <= mean[2] <= 218):
                fail(f"{path} stone mean outside pale cantera range {mean}")
            if min(rgb) < 165:
                fail(f"{path} stone joints too dark min={min(rgb)}")
            plain = _mean_rgb(rgb[:56 * w * 3])
            wall = _mean_rgb(rgb[56 * w * 3:])
            if sum(plain) / 3 <= sum(wall) / 3:
                fail(f"{path} dressed stone not lighter than wall {plain} {wall}")
            ok(f"{path.parent.name}/{path.name} stone plain={plain[0]:.1f},"
               f"{plain[1]:.1f},{plain[2]:.1f} wall={wall[0]:.1f},{wall[1]:.1f},{wall[2]:.1f}")
        elif name == "cobre_patina":
            if not (90 <= mean[0] <= 130 and 135 <= mean[1] <= 172 and 115 <= mean[2] <= 152):
                fail(f"{path} copper mean outside verdigris range {mean}")
            if mean[1] < mean[0] + 25 or mean[1] < mean[2] + 10:
                fail(f"{path} copper is not green {mean}")
            if min(rgb[0::3]) < 80 or max(rgb[0::3]) > 150:
                fail(f"{path} copper red/black patches")
        elif name == "metal_oscuro":
            if not (45 <= mean[0] <= 90 and 38 <= mean[1] <= 80 and 24 <= mean[2] <= 65):
                fail(f"{path} metal mean outside dark bronze range {mean}")
    for n, material in enumerate(gltf.get("materials", [])):
        pbr = material.get("pbrMetallicRoughness", {})
        index = pbr.get("baseColorTexture", {}).get("index")
        if index is None or index not in decoded:
            fail(f"{path} material {n} baseColorTexture")
        metallic = pbr.get("metallicFactor", 1)
        roughness = pbr.get("roughnessFactor", 0)
        if n == 1 and (metallic > 0.001 or roughness < 0.5):
            fail(f"{path} clock material metallic={metallic} rough={roughness}")
        if n == 2 and (metallic > 0.1 or not 0.55 <= roughness <= 0.75):
            fail(f"{path} copper material metallic={metallic} rough={roughness}")
        if n == 4 and metallic > 0.2:
            fail(f"{path} metal material metallic={metallic}")
    clock = next((n for n, image in enumerate(images) if image.get("name") == "reloj_caratula"), None)
    if clock is None or clock not in decoded:
        fail(f"{path} missing reloj_caratula")
    else:
        check_clock_face(decoded[clock][2], decoded[clock][0], decoded[clock][1])
    color_summary = None
    face_uv = {}
    panel0_dressed = 0
    panel0_wall = 0
    clock_offsets = {}
    statue_faces = {}
    for prim in gltf["meshes"][0]["primitives"]:
        attrs = prim["attributes"]
        for name in ("TEXCOORD_0", "COLOR_0"):
            if name not in attrs:
                fail(f"{path} missing {name}")
                return
        uv_acc = gltf["accessors"][attrs["TEXCOORD_0"]]
        col_acc = gltf["accessors"][attrs["COLOR_0"]]
        if not valid_uv_accessor(uv_acc):
            fail(f"{path} UV format")
        if col_acc["type"] != "VEC4" or col_acc["componentType"] != 5121 or not col_acc.get("normalized"):
            fail(f"{path} COLOR_0 format")
        if uv_acc["count"] != gltf["accessors"][attrs["POSITION"]]["count"]:
            fail(f"{path} UV count")
        if col_acc["count"] != gltf["accessors"][attrs["POSITION"]]["count"]:
            fail(f"{path} COLOR_0 count")
        _, colors = read_accessor(gltf, blob, attrs["COLOR_0"], normalized=False)
        rgb_values = [c for rgba in colors for c in rgba[:3]]
        if min(rgb_values) < 200:
            fail(f"{path} vertex colors too dark min={min(rgb_values)}")
        color_summary = (min(rgb_values), sum(rgb_values) / len(rgb_values))
        _, pos_values = read_positions(gltf, blob, attrs["POSITION"])
        _, uv_values = read_accessor(gltf, blob, attrs["TEXCOORD_0"])
        _, panels_values = read_accessor(gltf, blob, attrs["_PANEL"])
        for uv, panel in zip(uv_values, panels_values):
            if int(panel[0]) == 0:
                if uv[1] < 0.20:
                    panel0_dressed += 1
                else:
                    panel0_wall += 1
        for face, out, right in (
            ("south", (0, 0, 1), (1, 0, 0)),
            ("east", (1, 0, 0), (0, 0, -1)),
            ("north", (0, 0, -1), (-1, 0, 0)),
            ("west", (-1, 0, 0), (0, 0, 1)),
        ):
            points = [uv for uv, p, panel in zip(uv_values, pos_values, panels_values)
                      if int(panel[0]) == 1 and p[0] * out[0] + p[2] * out[2] > 6.0]
            if points:
                face_uv[face] = (
                    min(uv[0] for uv in points), max(uv[0] for uv in points),
                    min(uv[1] for uv in points), max(uv[1] for uv in points),
                )
                along = [p[0] * out[0] + p[2] * out[2] for p, panel in
                         zip(pos_values, panels_values) if int(panel[0]) == 1
                         and p[0] * out[0] + p[2] * out[2] > 6.0]
                clock_offsets[face] = min(along)
            statue = [(p[0] * right[0] + p[2] * right[2], p[1])
                      for p, panel in zip(pos_values, panels_values)
                      if int(panel[0]) == 3 and p[0] * out[0] + p[2] * out[2] > 6.0]
            if statue:
                statue_faces[face] = (
                    max(abs(t) for t, _y in statue),
                    min(y for _t, y in statue), max(y for _t, y in statue),
                )
    if panel0_dressed < 100 or panel0_wall < 100:
        fail(f"{path} dressed/wall UV split dressed={panel0_dressed} wall={panel0_wall}")
    else:
        ok(f"{path.parent.name}/{path.name} stone UV dressed={panel0_dressed} wall={panel0_wall}")
    for face in ("south", "east", "north", "west"):
        offset = clock_offsets.get(face)
        if offset is None or offset < 6.20:
            fail(f"{path} clock {face} not clearly in front offset={offset}")
        else:
            ok(f"{path.parent.name}/{path.name} clock {face} face plane offset={offset:.3f} m")
        statue = statue_faces.get(face)
        if not statue:
            fail(f"{path} missing statue {face}")
            continue
        half_width, y0, y1 = statue
        if half_width > 0.60 or not 2.70 <= y1 - y0 <= 3.02:
            fail(f"{path} statue {face} cross/crude silhouette width={half_width:.2f} "
                 f"height={y1 - y0:.2f}")
        else:
            ok(f"{path.parent.name}/{path.name} statue {face} standing draped "
               f"height={y1 - y0:.2f} m half_width={half_width:.2f} m")
    if color_summary:
        ok(f"{path.parent.name}/{path.name} COLOR_0 min={color_summary[0]} "
           f"mean={color_summary[1]:.1f} (mostly white)")
    for face in ("south", "east", "north", "west"):
        if face not in face_uv:
            fail(f"{path} missing clock UV face {face}")
            continue
        u0, u1, v0, v1 = face_uv[face]
        if not (0 <= u0 < u1 <= 1 and 0 <= v0 < v1 <= 1):
            fail(f"{path} clock UV {face} out of 0..1")
        ok(f"{path.parent.name}/{path.name} clock {face} UV "
           f"u={u0:.3f}..{u1:.3f} v={v0:.3f}..{v1:.3f}")
    ok(f"{path.parent.name}/{path.name} embedded textures, UVs and vertex colors")


def check_cristo_glb(gltf, blob, path):
    if any("uri" in b for b in gltf.get("buffers", [])):
        fail(f"{path} external buffer URI")
    images = gltf.get("images") or []
    textures = gltf.get("textures") or []
    samplers = gltf.get("samplers") or []
    if len(images) != 1 or len(textures) != 1 or not samplers:
        fail(f"{path} expected one embedded cantera texture")
        return
    if any(s.get("wrapS") != 10497 or s.get("wrapT") != 10497 for s in samplers):
        fail(f"{path} texture wrapping is not REPEAT")
    image = images[0]
    if "uri" in image or "bufferView" not in image:
        fail(f"{path} image is not embedded")
    elif image.get("mimeType") != "image/png":
        fail(f"{path} image mime {image.get('mimeType')}")
    else:
        view = gltf["bufferViews"][image["bufferView"]]
        start = view.get("byteOffset", 0)
        data = blob[start:start + view["byteLength"]]
        try:
            w, h, rgb = png_decode(data)
        except Exception as exc:
            fail(f"{path} image decode {exc}")
            w = h = 0
            rgb = b""
        if w and h:
            mean = _mean_rgb(rgb)
            name = image.get("name")
            if name != "cantera_cristo":
                fail(f"{path} unexpected texture name {name}")
            if not (215 <= mean[0] <= 238 and 208 <= mean[1] <= 232 and 192 <= mean[2] <= 218):
                fail(f"{path} pale cantera mean outside range {mean}")
            if min(rgb) < 170:
                fail(f"{path} stone joints too dark min={min(rgb)}")
            def lum(x, y):
                i = (y * w + x) * 3
                return (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3.0
            rows_joint = [sum(lum(x, y) for x in range(w)) / w
                          for y in range(h) if y % 64 < 2]
            rows_plain = [sum(lum(x, y) for x in range(w)) / w
                          for y in range(h) if y % 64 >= 2]
            row_delta = (sum(rows_plain) / len(rows_plain)
                         - sum(rows_joint) / len(rows_joint))
            cols_joint = [sum(lum(x, y) for y in range(20, 52)) / 32
                          for x in range(w) if x % 64 < 2]
            cols_plain = [sum(lum(x, y) for y in range(20, 52)) / 32
                          for x in range(w) if x % 64 >= 2]
            col_delta = (sum(cols_plain) / len(cols_plain)
                         - sum(cols_joint) / len(cols_joint))
            if row_delta < 8 or col_delta < 8:
                fail(f"{path} cantera joints not detectable row={row_delta:.1f} col={col_delta:.1f}")
            else:
                ok(f"{path.parent.name}/{path.name} texture[{image.get('name')}] "
                   f"png={w}x{h} bytes={len(data)} mean={mean[0]:.1f},{mean[1]:.1f},{mean[2]:.1f} "
                   f"joints(1.2m@256/4) row_delta={row_delta:.1f} col_delta={col_delta:.1f} min={min(rgb)}")
    for n, material in enumerate(gltf.get("materials", [])):
        pbr = material.get("pbrMetallicRoughness", {})
        index = pbr.get("baseColorTexture", {}).get("index")
        if index != 0:
            fail(f"{path} material {n} baseColorTexture {index}")
        metallic = pbr.get("metallicFactor", 1.0)
        roughness = pbr.get("roughnessFactor", 0.0)
        if metallic > 1e-6:
            fail(f"{path} material {n} metallic={metallic} (no env map)")
        if not 0.70 <= roughness <= 0.98:
            fail(f"{path} material {n} roughness={roughness}")
        ok(f"{path.parent.name}/{path.name} material[{n}] {material.get('name')} "
           f"metallic={metallic} roughness={roughness}")

    positions = []
    normals = []
    uvs = []
    colors = []
    tris = []
    for prim in gltf["meshes"][0]["primitives"]:
        attrs = prim["attributes"]
        missing = [name for name in ("NORMAL", "_PANEL", "TEXCOORD_0", "COLOR_0")
                   if name not in attrs]
        if missing:
            fail(f"{path} missing attributes {missing}")
            return
        if prim.get("mode", 4) != 4:
            fail(f"{path} primitive mode")
        _, pos = read_positions(gltf, blob, attrs["POSITION"])
        _, nrm = read_normals(gltf, blob, attrs["NORMAL"])
        _, uv = read_accessor(gltf, blob, attrs["TEXCOORD_0"])
        _, col = read_accessor(gltf, blob, attrs["COLOR_0"], normalized=False)
        uv_acc = gltf["accessors"][attrs["TEXCOORD_0"]]
        col_acc = gltf["accessors"][attrs["COLOR_0"]]
        if not valid_uv_accessor(uv_acc):
            fail(f"{path} UV format")
        if (col_acc["type"] != "VEC4" or col_acc["componentType"] != 5121
                or not col_acc.get("normalized")):
            fail(f"{path} COLOR_0 format")
        if not (len(pos) == len(nrm) == len(uv) == len(col)):
            fail(f"{path} attribute counts")
            return
        base = len(positions)
        positions.extend(pos)
        normals.extend(nrm)
        uvs.extend(uv)
        colors.extend(col)
        _, indices = read_accessor(gltf, blob, prim["indices"])
        flat = [int(v[0]) for v in indices]
        if len(flat) % 3:
            fail(f"{path} index count {len(flat)}")
        for k in range(0, len(flat), 3):
            tris.append((base + flat[k], base + flat[k + 1], base + flat[k + 2]))
    if not tris:
        fail(f"{path} no triangles")
        return

    for u, v in uvs:
        if not (math.isfinite(u) and math.isfinite(v)):
            fail(f"{path} non-finite UV")
            break
    if max(u for u, _v in uvs) - min(u for u, _v in uvs) < 0.5:
        fail(f"{path} UV span collapsed")

    gray = [(c[0] + c[1] + c[2]) / 3.0 for c in colors]
    levels = len({int(round(g)) for g in gray})
    if min(gray) < 150:
        fail(f"{path} baked AO too dark min={min(gray):.1f}")
    if max(gray) - min(gray) < 15 or levels < 8:
        fail(f"{path} baked AO variation too flat range={max(gray)-min(gray):.1f} levels={levels}")
    else:
        ok(f"{path.parent.name}/{path.name} baked AO min={min(gray):.1f} "
           f"max={max(gray):.1f} mean={sum(gray)/len(gray):.1f} levels={levels}")

    xs = [p[0] for p in positions]
    ys = [p[1] for p in positions]
    if abs(min(ys)) > 1e-3 or abs(max(ys) - 33.0) > 1e-3:
        fail(f"{path} height {min(ys):.4f}..{max(ys):.4f} != 0..33")
    pedestal_top = any(abs(p[1] - 10.0) < 1e-3 and math.hypot(p[0], p[2]) > 3.0
                       for p in positions)
    figure_base = any(abs(p[1] - 10.0) < 1e-3 and math.hypot(p[0], p[2]) <= 2.6
                      for p in positions)
    if not (pedestal_top and figure_base):
        fail(f"{path} pedestal 10 m / figure 23 m split missing")
    else:
        ok(f"{path.parent.name}/{path.name} pedestal=10.00 m figure=23.00 m total=33.00 m")
    if abs(min(xs) + max(xs)) > 0.05:
        fail(f"{path} x center off {min(xs):.3f}..{max(xs):.3f}")
    span = max(xs) - min(xs)
    if not 14.0 <= span <= 19.5:
        fail(f"{path} arm span {span:.2f} m outside 14..19.5")
    else:
        ok(f"{path.parent.name}/{path.name} arm span={span:.2f} m centered")
    arm_points = [p for p in positions if 26.8 <= p[1] <= 28.5]
    if not (any(p[0] >= 7.4 for p in arm_points)
            and any(p[0] <= -7.4 for p in arm_points)):
        fail(f"{path} open hands missing at arm ends")
    hand = [p for p in positions if abs(p[0]) >= 7.5]
    if not hand:
        fail(f"{path} no hand geometry")
    else:
        hand_h = max(p[1] for p in hand) - min(p[1] for p in hand)
        if not 0.35 <= hand_h <= 1.4:
            fail(f"{path} hand silhouette thickness {hand_h:.2f}")
        else:
            ok(f"{path.parent.name}/{path.name} hands span |x|>=7.5 height={hand_h:.2f} m")
    head = [p for p in positions if p[1] >= 29.7]
    if not head:
        fail(f"{path} missing head above chin")
    else:
        head_x = [p[0] for p in head]
        head_width = max(head_x) - min(head_x)
        head_half = max(abs(x) for x in head_x)
        if not (1.0 <= head_half <= 1.9 and 2.0 <= head_width <= 4.0):
            fail(f"{path} head silhouette width={head_width:.2f} half={head_half:.2f}")
        else:
            ok(f"{path.parent.name}/{path.name} head width={head_width:.2f} m "
               f"top={max(p[1] for p in head):.2f} m")
        if abs(min(head_x) + max(head_x)) > 0.12:
            fail(f"{path} head not centered")

    def slice_max(y0, y1, xlim=2.8):
        vals = [abs(p[0]) for p in positions
                if y0 <= p[1] <= y1 and abs(p[0]) < xlim]
        return max(vals) if vals else None

    hem = slice_max(10.02, 13.2)
    waist = slice_max(17.0, 21.2)
    upper = slice_max(23.5, 26.2)
    collar = slice_max(28.55, 28.85, 1.2)
    if None in (hem, waist, upper, collar):
        fail(f"{path} missing robe slices {hem} {waist} {upper} {collar}")
    elif not (hem > waist + 0.25 and upper > waist + 0.20 and collar < waist * 0.60):
        fail(f"{path} robe taper hem={hem:.2f} waist={waist:.2f} "
             f"upper={upper:.2f} collar={collar:.2f}")
    else:
        ok(f"{path.parent.name}/{path.name} robe taper hem={hem:.2f} "
           f"waist={waist:.2f} upper={upper:.2f} collar={collar:.2f} m")

    edge_map = {}
    align = []
    unit_bad = 0
    for n in normals:
        if abs(math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) - 1.0) > 0.03:
            unit_bad += 1
    if unit_bad:
        fail(f"{path} {unit_bad} non-unit normals")
    def pkey(p):
        return (round(p[0], 4), round(p[1], 4), round(p[2], 4))
    for i0, i1, i2 in tris:
        a, b, c = positions[i0], positions[i1], positions[i2]
        gx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1])
        gy = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2])
        gz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        glen = math.sqrt(gx * gx + gy * gy + gz * gz)
        if glen < 1e-12:
            fail(f"{path} degenerate triangle")
            continue
        nx = normals[i0][0] + normals[i1][0] + normals[i2][0]
        ny = normals[i0][1] + normals[i1][1] + normals[i2][1]
        nz = normals[i0][2] + normals[i1][2] + normals[i2][2]
        nlen = math.sqrt(nx * nx + ny * ny + nz * nz)
        align.append((gx * nx + gy * ny + gz * nz) / (glen * nlen))
        keys = (pkey(a), pkey(b), pkey(c))
        for u, v in ((keys[0], keys[1]), (keys[1], keys[2]), (keys[2], keys[0])):
            edge = (u, v) if u <= v else (v, u)
            edge_map.setdefault(edge, []).append((u, v))
    counts = {}
    inconsistent = 0
    for directions in edge_map.values():
        counts[len(directions)] = counts.get(len(directions), 0) + 1
        if len(directions) == 2 and directions[0] == directions[1]:
            inconsistent += 1
    total_edges = len(edge_map)
    boundary = counts.get(1, 0)
    nonmanifold = sum(v for k, v in counts.items() if k > 2)
    aligned = sum(1 for d in align if d > 0.1) / max(1, len(align))
    mean_align = sum(align) / max(1, len(align))
    if nonmanifold or inconsistent or boundary / max(1, total_edges) > 0.05:
        fail(f"{path} manifold-ish edges nonmanifold={nonmanifold} "
             f"inconsistent={inconsistent} boundary={boundary}/{total_edges}")
    elif aligned < 0.98 or mean_align < 0.85:
        fail(f"{path} smooth normals aligned={aligned:.3f} mean={mean_align:.3f}")
    else:
        ok(f"{path.parent.name}/{path.name} manifold-ish edges={total_edges} "
           f"closed={counts.get(2, 0)} boundary={boundary} nonmanifold={nonmanifold} "
           f"normals aligned={aligned:.3f} mean={mean_align:.3f}")


def check_manifest(path, site):
    doc = json.loads(path.read_text(encoding="utf-8"))
    required = [
        "version", "id", "name", "city_id", "center", "height_m", "height_source",
        "author", "license", "units", "up", "base_y", "lod0", "lod1",
        "attributes", "panels",
    ]
    extra = set(doc) - set(required)
    missing = [k for k in required if k not in doc]
    if missing or extra:
        fail(f"{path.name} keys missing={missing} extra={sorted(extra)}")
        return None
    if doc["version"] != 1 or doc["units"] != "m" or doc["up"] != "Y" or doc["base_y"] != 0:
        fail(f"{site['id']} frame fields")
    if doc["id"] != site["id"] or doc["city_id"] != "pachuca":
        fail(f"{site['id']} id/city")
    if doc["center"] != site["center"]:
        fail(f"{site['id']} center mismatch")
    if doc["height_m"] != site["height_m"]:
        fail(f"{site['id']} height mismatch")
    if not str(doc["height_source"]).startswith("https://"):
        fail(f"{site['id']} height_source")
    if doc["license"] not in ("MIT", "CC-BY-4.0", "CC0-1.0"):
        fail(f"{site['id']} license")
    if doc["attributes"] != ["NORMAL", "_PANEL"]:
        fail(f"{site['id']} attributes")
    if doc["lod0"] != "lod0.glb" or doc["lod1"] != "lod1.glb":
        fail(f"{site['id']} lod names")
    if not doc["author"].strip() or "http" in doc["author"].lower():
        fail(f"{site['id']} author")
    if not doc["panels"]:
        fail(f"{site['id']} panels empty")
    for key, label in doc["panels"].items():
        if not key.isdigit() or not str(label).strip():
            fail(f"{site['id']} bad panel {key}")
    lon, lat = doc["center"]
    if not (-119 <= lon <= -86 and 14 <= lat <= 33):
        fail(f"{site['id']} center outside Mexico")
    return doc


def check_glb(path, manifest, height):
    gltf, blob, nbytes = parse_glb(path)
    limit = SIZE_LIMITS.get((manifest["id"], path.name))
    if limit is not None and nbytes >= limit:
        fail(f"{path} size {nbytes} >= {limit} (45% budget)")
    else:
        ok(f"{path.parent.name}/{path.name} bytes={nbytes}")
    node = gltf["nodes"][0]
    if "matrix" in node and any(k in node for k in ("translation", "rotation", "scale")):
        fail(f"{path} node has both matrix and TRS")
    try:
        _node_trs(gltf)
    except Exception as exc:
        fail(f"{path} node transform {exc}")
    ext_used = set(gltf.get("extensionsUsed", []))
    quantized = False
    panels_seen = set()
    y_min, y_max = 1e9, -1e9
    tri_count = 0
    for prim in gltf["meshes"][0]["primitives"]:
        attrs = prim["attributes"]
        if "NORMAL" not in attrs or "_PANEL" not in attrs or "POSITION" not in attrs:
            fail(f"{path} missing attributes {sorted(attrs)}")
            return
        if prim.get("mode", 4) != 4:
            fail(f"{path} mode")
        acc, pos = read_positions(gltf, blob, attrs["POSITION"])
        nacc, norms = read_normals(gltf, blob, attrs["NORMAL"])
        pacc, panels = read_accessor(gltf, blob, attrs["_PANEL"])
        tri_count += gltf["accessors"][prim["indices"]]["count"] // 3
        pos_acc = gltf["accessors"][attrs["POSITION"]]
        if pos_acc.get("componentType") not in (5126, 5122) or pos_acc.get("type") != "VEC3":
            fail(f"{path} POSITION format")
        if pos_acc["componentType"] == 5122 or nacc["componentType"] == 5120:
            quantized = True
        if pacc.get("normalized", False):
            fail(f"{path} _PANEL normalized")
        if pacc["componentType"] not in UNSIGNED or pacc["type"] != "SCALAR":
            fail(f"{path} _PANEL type")
        if nacc["type"] != "VEC3":
            fail(f"{path} NORMAL type")
        if nacc.get("componentType") not in (5126, 5120):
            fail(f"{path} NORMAL format")
        if len(pos) != len(norms) or len(pos) != len(panels):
            fail(f"{path} attribute counts")
        for n in norms:
            length = math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2])
            if abs(length - 1) > 0.03:
                fail(f"{path} normal length {length}")
                break
        for p in pos:
            y_min = min(y_min, p[1])
            y_max = max(y_max, p[1])
        for panel in panels:
            panels_seen.add(int(panel[0]))
            if str(int(panel[0])) not in manifest["panels"]:
                fail(f"{path} unknown panel {panel[0]}")
                break
    if quantized and "KHR_mesh_quantization" not in ext_used:
        fail(f"{path} quantized without KHR_mesh_quantization")
    if abs(y_min) > 1e-3:
        fail(f"{path} base y={y_min}")
    if abs(y_max - height) > 1e-3:
        fail(f"{path} ymax {y_max} != {height}")
    if manifest["id"] == "reloj-monumental":
        check_textured_glb(gltf, blob, path)
    elif manifest["id"] == "cristo-rey":
        check_cristo_glb(gltf, blob, path)
    missing = [k for k in manifest["panels"] if int(k) not in panels_seen]
    if missing:
        fail(f"{path} missing panel ids {missing}")
    if not FAILS or FAILS[-1].split()[0] not in str(path):
        ok(f"{path.parent.name}/{path.name} y={y_min:.4f}..{y_max:.4f} "
           f"panels={sorted(panels_seen)} tris={tri_count}")
    return {"tris": tri_count, "bytes": nbytes, "vertices": len(pos)}


def main():
    index_path = LANDMARKS / "index.json"
    if not index_path.is_file():
        fail("missing index")
        return 1
    index = json.loads(index_path.read_text(encoding="utf-8"))
    if not isinstance(index, list) or [row["id"] for row in index] != EXPECTED:
        fail(f"index ids {[row.get('id') for row in index]}")
    west, south, east, north = BBOX
    for row in index:
        for key in ("id", "name", "center", "description", "source", "model", "height_m"):
            if key not in row:
                fail(f"{row.get('id')} missing {key}")
        lon, lat = row["center"]
        if not (west <= lon <= east and south <= lat <= north):
            fail(f"{row['id']} outside pilot bbox")
        if not str(row["source"]).startswith("https://"):
            fail(f"{row['id']} source")
        folder = LANDMARKS / row["id"]
        if row["model"]:
            if row["height_m"] is None:
                fail(f"{row['id']} model without height")
            manifest = check_manifest(folder / "manifest.json", row)
            if manifest:
                lod_stats = {}
                for name in ("lod0.glb", "lod1.glb"):
                    try:
                        stats = check_glb(folder / name, manifest, row["height_m"])
                        if stats:
                            lod_stats[name] = stats
                    except Exception as exc:
                        fail(f"{row['id']} {name} {exc}")
                if row["id"] == "cristo-rey" and len(lod_stats) == 2:
                    t0 = lod_stats["lod0.glb"]["tris"]
                    t1 = lod_stats["lod1.glb"]["tris"]
                    if t1 <= t0:
                        fail(f"cristo-rey lod1 not more detailed: tris {t0} -> {t1}")
                    else:
                        ok(f"cristo-rey lod1 more detailed: tris {t0} -> {t1} "
                           f"bytes {lod_stats['lod0.glb']['bytes']} -> {lod_stats['lod1.glb']['bytes']}")
        else:
            if folder.exists():
                fail(f"{row['id']} POI has a model folder")
            if row["height_m"] is not None:
                fail(f"{row['id']} POI should not claim a modeled height")
            ok(f"{row['id']} poi center={row['center']}")
    if FAILS:
        print(f"RESULT FAIL {len(FAILS)}")
        return 1
    print("RESULT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
