#!/usr/bin/env python3
"""Build Estadio Hidalgo lod0.glb, lod1.glb and meta.json from local data only.

Inputs (no network):
  - pipeline/source/osm_lugares.json: OSM way 473611576 (leisure=stadium, name=Estadio Hidalgo)
  - public/data/city.pmtiles: Overture Maps building polygons (bowl placement/opening + hide_ids)

Frame: local ground metres (MapLibre conformal Mercator at footprint centroid latitude),
x east, y up, z south, base y=0, origin at footprint centroid, heading_deg = 0.
OSM way 473611576 delimits the stadium grounds parcel, not only the bowl. The outer
perimeter facade/wall ring follows that polygon (0.5 m inward setback on min/max so all
projection conventions agree within < 0.7 m), while the seating bowl, facade ring, roof
and pitch sit at the measured Overture bowl position and orientation inside it.

Run:
  python3 -B geometry/generate_stadium.py
"""
from __future__ import annotations

import gzip
import io
import json
import math
import random
import struct
from pathlib import Path

import mapbox_vector_tile
from PIL import Image, ImageDraw
from pmtiles.reader import MmapSource, Reader
from shapely.geometry import Polygon
from shapely.ops import triangulate, unary_union

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT_DIR = ROOT / "public" / "landmarks" / "estadio-hidalgo"
FOUNDATION_M = 9.0
QA_PNG = ROOT.parent / ".qa" / "estadio.png"

OSM_WAY_ID = 473611576
R_EARTH = 6378137.0
HEIGHT_M = 26.0  # estimated roof outer-top height (no height tag on OSM way)

PANELS = {
    "0": "concreto",
    "1": "fachada",
    "2": "asientos_azul",
    "3": "asientos_blanco",
    "4": "techo",
    "5": "acero",
    "6": "cesped",
    "7": "piso",
}
PANEL_ID = {name: int(k) for k, name in PANELS.items()}
PBR = {
    0: (0.0, 0.88),
    1: (0.0, 0.85),
    2: (0.0, 0.70),
    3: (0.0, 0.70),
    4: (0.25, 0.55),
    5: (0.35, 0.42),
    6: (0.0, 0.92),
    7: (0.0, 0.90),
}


def vsub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def vadd(a, b):
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def vscale(a, s):
    return (a[0] * s, a[1] * s, a[2] * s)


def vdot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def vcross(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def vunit(a):
    l = math.sqrt(vdot(a, a))
    if l < 1e-12:
        return (0.0, 1.0, 0.0)
    return (a[0] / l, a[1] / l, a[2] / l)


def lonlat_to_local_xz(lon, lat, lon0, lat0):
    """Local [east, south] ground metres (MapLibre conformal Mercator scale at lat0)."""
    s = R_EARTH * math.cos(math.radians(lat0))
    mx, my = math.radians(lon), math.log(math.tan(math.pi / 4.0 + math.radians(lat) / 2.0))
    mx0 = math.radians(lon0)
    my0 = math.log(math.tan(math.pi / 4.0 + math.radians(lat0) / 2.0))
    return s * (mx - mx0), -s * (my - my0)


def deg2num(lon, lat, z):
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    lr = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lr) + 1.0 / math.cos(lr)) / math.pi) / 2.0 * n)
    return x, y


def read_city_buildings(pmtiles_path, poly_ll, lon0, lat0):
    """Return (hide_ids, features_by_id in local model x,z metres) for buildings inside footprint."""
    hide_ids = set()
    local_polys = {}
    seen = set()
    with open(pmtiles_path, "rb") as fp:
        reader = Reader(MmapSource(fp))
        z = int(reader.metadata()["maxzoom"])
        minlon, minlat, maxlon, maxlat = poly_ll.bounds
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
                    if fid is None:
                        continue
                    geom = feat.get("geometry")
                    if not geom:
                        continue

                    def conv(ring):
                        pts = []
                        for px, py in ring:
                            lon = (tx + px / ext) / n * 360.0 - 180.0
                            lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (ty + py / ext) / n))))
                            pts.append((lon, lat))
                        return pts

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
                    key = (fid, round(g.centroid.x, 7), round(g.centroid.y, 7))
                    if key in seen:
                        continue
                    seen.add(key)
                    if poly_ll.contains(g.centroid):
                        hide_ids.add(int(fid))
                        parts = list(g.geoms) if g.geom_type == "MultiPolygon" else [g]
                        for part in parts:
                            lp = Polygon([lonlat_to_local_xz(x, y, lon0, lat0) for x, y in part.exterior.coords])
                            local_polys.setdefault(int(fid), []).append(lp)
    return sorted(hide_ids), local_polys


def mrr_info(geom):
    """(cx, cz, long_m, short_m, north_azimuth_deg) of minimum rotated rectangle in local x,z."""
    mrr = geom.minimum_rotated_rectangle
    rc = list(mrr.exterior.coords)[:-1]
    lens = [math.hypot(rc[(i + 1) % 4][0] - rc[i][0], rc[(i + 1) % 4][1] - rc[i][1]) for i in range(4)]
    i_long = max(range(4), key=lambda i: lens[i])
    i_short = (i_long + 1) % 4
    dx = rc[(i_long + 1) % 4][0] - rc[i_long][0]
    dz = rc[(i_long + 1) % 4][1] - rc[i_long][1]
    # Northward direction has dz < 0 (-z is north)
    if dz > 0:
        dx, dz = -dx, -dz
    h_deg = math.degrees(math.atan2(dx, -dz))
    c = mrr.centroid
    return c.x, c.y, lens[i_long], lens[i_short], h_deg


# ---------------------------------------------------------------------------
# Textures (procedural, deterministic, embedded PNGs, power-of-two sizes)
# ---------------------------------------------------------------------------

def png_bytes(img):
    if img.mode == "RGB":
        img = img.quantize(colors=16, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def make_textures():
    rng = random.Random(20261225)
    tex = {}

    # 0 concreto
    im = Image.new("RGB", (64, 64))
    px = im.load()
    for y in range(64):
        for x in range(64):
            v = rng.randint(-6, 6)
            px[x, y] = (198 + v, 193 + v, 184 + v)
    tex[0] = ("concreto", png_bytes(im))

    # 1 fachada: 4 seamless bays (64 px each), concrete piers + recessed dark vertical bands
    im = Image.new("RGB", (256, 128), (198, 193, 184))
    dr = ImageDraw.Draw(im)
    for b in range(4):
        x0 = b * 64
        dr.rectangle([x0, 0, x0 + 63, 127], fill=(204, 199, 190))
        # recessed panel window bay
        dr.rectangle([x0 + 14, 16, x0 + 53, 112], fill=(58, 70, 86))
        # inner vertical mullion highlight
        for mx in (x0 + 27, x0 + 40):
            dr.line([(mx, 16), (mx, 112)], fill=(82, 96, 114), width=2)
        # sill and lintel
        dr.rectangle([x0 + 12, 112, x0 + 55, 118], fill=(176, 171, 162))
        dr.rectangle([x0 + 12, 10, x0 + 55, 16], fill=(222, 217, 208))
        # base plinth band
    dr.rectangle([0, 120, 255, 127], fill=(176, 171, 162))
    tex[1] = ("fachada", png_bytes(im))

    # 2 / 3 seats: one row of spectators per tread (v = 0..1), 16 seats across u (8 px each).
    # Representative/decorative crowd, deterministic seed, tileable horizontally (columns
    # x=0 and x=127 stay pure seat colour), indexed PNG with <= 32 colours, 128x64 px.
    skin_tones = [
        (244, 206, 176), (226, 180, 140), (198, 148, 106), (158, 108, 72), (112, 74, 50),
    ]
    hair_tones = [
        (26, 24, 24), (58, 40, 28), (102, 66, 38), (168, 134, 76), (150, 152, 156),
    ]
    shirt_pairs = [
        ((26, 92, 196), (18, 68, 148)),      # club blue
        ((240, 242, 246), (180, 188, 204)),  # white
        ((198, 40, 44), (152, 28, 32)),      # red
        ((234, 198, 38), (188, 156, 24)),    # yellow
        ((144, 148, 154), (110, 114, 120)),  # grey
        ((18, 50, 116), (12, 36, 88)),       # dark club blue
    ]
    palette = [
        (36, 92, 182), (24, 64, 134), (62, 122, 210),
        (238, 240, 244), (206, 211, 220), (250, 251, 253),
    ] + skin_tones + hair_tones + [c for pair in shirt_pairs for c in pair]
    pal_bytes = []
    for r, g, b in palette:
        pal_bytes.extend((r, g, b))
    pal_bytes.extend([0, 0, 0] * (32 - len(palette)))

    crowd_rng = random.Random(20261225)
    # 80% blue + white club shirts (blue 45%, white 35%), 20% red / yellow / grey
    shirt_choices = [0] * 30 + [5] * 15 + [1] * 35 + [2] * 7 + [3] * 6 + [4] * 7

    for pid, sb, sk, se in ((2, 0, 1, 2), (3, 3, 4, 5)):
        im = Image.new("P", (128, 64), sb)
        im.putpalette(pal_bytes)
        dr = ImageDraw.Draw(im)
        # Clear horizontal seat-colour bands per step so tiers still read
        dr.rectangle([0, 0, 127, 1], fill=se)    # front nosing highlight
        dr.rectangle([0, 2, 127, 6], fill=sb)    # front tread strip
        dr.line([(0, 7), (127, 7)], fill=sk)     # tread shadow line
        dr.rectangle([0, 56, 127, 62], fill=sb)  # rear tread strip
        dr.line([(0, 63), (127, 63)], fill=sk)   # backrest shadow line

        occupied = [True] * 13 + [False] * 3  # 13/16 = 81.25% (~80% occupied)
        crowd_rng.shuffle(occupied)
        for s in range(16):
            sx = s * 8
            if not occupied[s]:
                # Empty seat keeps the seat colour (backrest + pan in seat shades)
                dr.rectangle([sx + 1, 14, sx + 6, 24], fill=sk)
                dr.line([(sx + 1, 14), (sx + 6, 14)], fill=se)
                dr.rectangle([sx + 1, 25, sx + 6, 42], fill=sb)
                dr.line([(sx + 1, 41), (sx + 6, 41)], fill=se)
                continue
            hx = sx + 2
            skin = 6 + crowd_rng.randrange(len(skin_tones))
            hair = 11 + crowd_rng.randrange(len(hair_tones))
            # Head (hair cap + skin face) over shirt
            dr.rectangle([hx, 10, hx + 3, 13], fill=hair)
            dr.rectangle([hx, 14, hx + 3, 20], fill=skin)
            hstyle = crowd_rng.randrange(3)
            if hstyle == 1:
                dr.line([(hx, 14), (hx, 16)], fill=hair)
                dr.line([(hx + 3, 14), (hx + 3, 16)], fill=hair)
            elif hstyle == 2:
                dr.line([(hx, 14), (hx, 19)], fill=hair)
                dr.line([(hx + 3, 14), (hx + 3, 19)], fill=hair)
            dr.line([(hx + 1, 21), (hx + 2, 21)], fill=skin)
            # Shirt (shoulders + torso over lower shade)
            sh = shirt_choices[crowd_rng.randrange(len(shirt_choices))]
            sc = 16 + 2 * sh
            x0s, x1s = sx + 1, sx + 6
            dr.rectangle([x0s, 22, x1s, 43], fill=sc)
            dr.rectangle([x0s, 44, x1s, 50], fill=sc + 1)
        tex[pid] = (PANELS[str(pid)], png_bytes(im))

    # 4 techo: standing seam metal panels
    im = Image.new("RGB", (64, 64), (214, 219, 224))
    dr = ImageDraw.Draw(im)
    for sx in (0, 16, 32, 48):
        dr.line([(sx, 0), (sx, 63)], fill=(184, 190, 197), width=1)
        dr.line([((sx + 1) % 64, 0), ((sx + 1) % 64, 63)], fill=(230, 234, 238), width=1)
    tex[4] = ("techo", png_bytes(im))

    # 5 acero: white/light painted steel
    im = Image.new("RGB", (32, 32), (234, 237, 240))
    dr = ImageDraw.Draw(im)
    for x in range(0, 32, 4):
        dr.line([(x, 0), (x, 31)], fill=(226, 229, 233))
    tex[5] = ("acero", png_bytes(im))

    # 6 cesped: 1024x1024 covering S_TEX = 110 x 110 m in bowl local (xm = x_b, zm = z_b)
    s_tex = 110.0
    n_px = 1024
    scale = n_px / s_tex

    def to_px(xm, zm):
        return ((xm / s_tex + 0.5) * n_px, (zm / s_tex + 0.5) * n_px)

    im = Image.new("RGB", (n_px, n_px), (62, 132, 56))
    dr = ImageDraw.Draw(im)
    # 14 mowing stripes across the 105 m pitch length (7.5 m each), plus matching surround bands
    g_dark = (66, 140, 60)
    g_light = (80, 158, 70)
    # stripe bands running across full width of texture along zm so outside touchlines also mowed
    band = 7.5
    k = -8
    while k * band < s_tex / 2:
        z0, z1 = k * band, (k + 1) * band
        col = g_dark if (k % 2 == 0) else g_light
        pa, pb = to_px(-s_tex / 2, z0), to_px(s_tex / 2, z1)
        dr.rectangle([pa[0], pa[1], pb[0], pb[1]], fill=col)
        k += 1
    white = (246, 248, 242)
    lw = 3  # px (~0.32 m rendered, legible after mipmapping)
    # touchlines & goal lines: 68 m wide (x = +-34), 105 m long (z = +-52.5)
    tl, tr = to_px(-34, -52.5), to_px(34, 52.5)
    dr.rectangle([tl[0], tl[1], tr[0], tr[1]], outline=white, width=lw)
    # halfway line
    hl0, hl1 = to_px(-34, 0), to_px(34, 0)
    dr.line([hl0, hl1], fill=white, width=lw)
    # center circle r = 9.15 m + center spot
    c0 = to_px(-9.15, -9.15)
    c1 = to_px(9.15, 9.15)
    dr.ellipse([c0[0], c0[1], c1[0], c1[1]], outline=white, width=lw)
    cs = to_px(0, 0)
    rspot = 0.35 * scale
    dr.ellipse([cs[0] - rspot, cs[1] - rspot, cs[0] + rspot, cs[1] + rspot], fill=white)
    for sign in (-1, 1):
        gz = sign * 52.5
        # penalty box 16.5 m deep, 40.32 m wide
        bx0, bz0 = to_px(-20.16, gz)
        bx1, bz1 = to_px(20.16, sign * (52.5 - 16.5))
        dr.rectangle([min(bx0, bx1), min(bz0, bz1), max(bx0, bx1), max(bz0, bz1)], outline=white, width=lw)
        # goal area 5.5 m deep, 18.32 m wide
        gx0, gz0 = to_px(-9.16, gz)
        gx1, gz1 = to_px(9.16, sign * (52.5 - 5.5))
        dr.rectangle([min(gx0, gx1), min(gz0, gz1), max(gx0, gx1), max(gz0, gz1)], outline=white, width=lw)
        # penalty spot at 11 m
        ps = to_px(0, sign * 41.5)
        dr.ellipse([ps[0] - rspot, ps[1] - rspot, ps[0] + rspot, ps[1] + rspot], fill=white)
        # penalty arc outside box (radius 9.15 from penalty spot)
        box_edge_z = 52.5 - 16.5
        dz = box_edge_z - 41.5  # 3.5 m from penalty spot to box line
        ang0 = math.asin(dz / 9.15)
        pts = []
        for i in range(33):
            t = ang0 + (math.pi - 2 * ang0) * i / 32.0
            xm = 9.15 * math.cos(t)
            zm = sign * (41.5 - 9.15 * math.sin(t))
            pts.append(to_px(xm, zm))
        dr.line(pts, fill=white, width=lw)
    # corner arcs r = 1 m
    for sx in (-1, 1):
        for sz in (-1, 1):
            cxp, czp = to_px(sx * 34, sz * 52.5)
            r = 1.0 * scale
            start = 0
            bbox = [cxp - r, czp - r, cxp + r, czp + r]
            if sx == 1 and sz == -1:
                start, end = 90, 180
            elif sx == 1 and sz == 1:
                start, end = 180, 270
            elif sx == -1 and sz == 1:
                start, end = 270, 360
            else:
                start, end = 0, 90
            dr.arc(bbox, start=start, end=end, fill=white, width=lw)
    tex[6] = ("cesped", png_bytes(im))

    # 7 piso: warm neutral concourse paving (seamless 64 px tile with 2x2 pavers)
    im = Image.new("RGB", (64, 64), (184, 179, 170))
    dr = ImageDraw.Draw(im)
    for py in range(2):
        for px_i in range(2):
            x0, y0 = px_i * 32, py * 32
            v = rng.randint(-4, 4)
            dr.rectangle([x0 + 1, y0 + 1, x0 + 31, y0 + 31], fill=(196 + v, 191 + v, 182 + v))
    tex[7] = ("piso", png_bytes(im))
    return tex


# ---------------------------------------------------------------------------
# Geometry builders
# ---------------------------------------------------------------------------

class Builder:
    def __init__(self):
        self.tris = {p: [] for p in range(len(PANELS))}

    def tri(self, v0, v1, v2, panel, hint):
        # v = (pos, nrm, uv)
        n = vcross(vsub(v1[0], v0[0]), vsub(v2[0], v0[0]))
        if vdot(n, n) < 1e-14:
            return
        if vdot(n, hint) < 0:
            v1, v2 = v2, v1
        self.tris[panel].append((v0, v1, v2))

    def quad(self, q0, q1, q2, q3, panel, hint):
        self.tri(q0, q1, q2, panel, hint)
        self.tri(q0, q2, q3, panel, hint)

    def beam(self, p0, p1, w, panel, caps=False):
        d = vunit(vsub(p1, p0))
        ref = (0.0, 1.0, 0.0) if abs(d[1]) < 0.9 else (1.0, 0.0, 0.0)
        u = vunit(vcross(d, ref))
        v = vunit(vcross(d, u))
        hu, hv = vscale(u, w * 0.5), vscale(v, w * 0.5)
        offs = [
            vadd(vscale(hu, -1), vscale(hv, -1)),
            vadd(hu, vscale(hv, -1)),
            vadd(hu, hv),
            vadd(vscale(hu, -1), hv),
        ]
        nrm = [vscale(u, -1), vscale(v, -1), u, v]
        # side normals for 4 sides between off[k], off[k+1]
        side_n = [
            vunit(vscale(hv, -2)),
            vunit(vscale(hu, 2)),
            vunit(vscale(hv, 2)),
            vunit(vscale(hu, -2)),
        ]
        uvs = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
        for k in range(4):
            kn = (k + 1) % 4
            q0 = (vadd(p0, offs[k]), side_n[k], (0.0, 0.0))
            q1 = (vadd(p0, offs[kn]), side_n[k], (1.0, 0.0))
            q2 = (vadd(p1, offs[kn]), side_n[k], (1.0, 1.0))
            q3 = (vadd(p1, offs[k]), side_n[k], (0.0, 1.0))
            self.quad(q0, q1, q2, q3, panel, side_n[k])
        if caps:
            for base, nn in ((p0, vscale(d, -1)), (p1, d)):
                pts = [vadd(base, o) for o in offs]
                qq = [(p, nn, uvs[i]) for i, p in enumerate(pts)]
                self.quad(qq[0], qq[1], qq[2], qq[3], panel, nn)
        _ = nrm


def rounded_loop(hw, hl, r, s_quads, c_quads):
    """Rounded rectangle loop in local (xb, zb), returns [(xb, zb, nx, nz)] of length M."""
    r = max(0.1, min(r, hw - 0.1, hl - 0.1))
    pts = []

    def add_side(x0, z0, x1, z1, nx, nz):
        for i in range(s_quads):
            t = i / s_quads
            pts.append((x0 + (x1 - x0) * t, z0 + (z1 - z0) * t, nx, nz))

    def add_arc(cx, cz, a0, a1):
        for i in range(c_quads):
            a = a0 + (a1 - a0) * (i / c_quads)
            ca, sa = math.cos(a), math.sin(a)
            pts.append((cx + r * ca, cz + r * sa, ca, sa))

    # North side (z = -hl), outward normal (0, -1)
    add_side(-hw + r, -hl, hw - r, -hl, 0.0, -1.0)
    add_arc(hw - r, -hl + r, -math.pi / 2, 0.0)
    add_side(hw, -hl + r, hw, hl - r, 1.0, 0.0)
    add_arc(hw - r, hl - r, 0.0, math.pi / 2)
    add_side(hw - r, hl, -hw + r, hl, 0.0, 1.0)
    add_arc(-hw + r, hl - r, math.pi / 2, math.pi)
    add_side(-hw, hl - r, -hw, -hl + r, -1.0, 0.0)
    add_arc(-hw + r, -hl + r, math.pi, 1.5 * math.pi)
    return pts


def to_world_pt(xb, zb, y, cx, cz, h):
    ch, sh = math.cos(h), math.sin(h)
    return (cx + xb * ch - zb * sh, y, cz + xb * sh + zb * ch)


def to_world_nx(nxb, ny, nzb, h):
    ch, sh = math.cos(h), math.sin(h)
    return (nxb * ch - nzb * sh, ny, nxb * sh + nzb * ch)


def ring_wall(b, loop0, loop1, y0, y1, cx, cz, h, panel, outward=True, u_group=8, v_range=(0.0, 1.0)):
    """Wall between loop0 (at y0) and loop1 (at y1); loop0 & loop1 same length."""
    m = len(loop0)
    for j in range(m):
        jn = (j + 1) % m
        u0 = (j % u_group) / u_group
        u1 = u0 + 1.0 / u_group
        p0 = loop0[j]
        p1 = loop0[jn]
        q0 = loop1[j]
        q1 = loop1[jn]
        n0 = (p0[2], 0.0, p0[3]) if outward else (-p0[2], 0.0, -p0[3])
        n1 = (p1[2], 0.0, p1[3]) if outward else (-p1[2], 0.0, -p1[3])
        wn0 = to_world_nx(n0[0], n0[1], n0[2], h)
        wn1 = to_world_nx(n1[0], n1[1], n1[2], h)
        hint = to_world_nx(p0[2] + p1[2], 0.0, p0[3] + p1[3], h)
        if not outward:
            hint = (-hint[0], -hint[1], -hint[2])
        va = (to_world_pt(p0[0], p0[1], y0, cx, cz, h), wn0, (u0, v_range[0]))
        vb = (to_world_pt(p1[0], p1[1], y0, cx, cz, h), wn1, (u1, v_range[0]))
        vc = (to_world_pt(q1[0], q1[1], y1, cx, cz, h), wn1, (u1, v_range[1]))
        vd = (to_world_pt(q0[0], q0[1], y1, cx, cz, h), wn0, (u0, v_range[1]))
        b.quad(va, vb, vc, vd, panel, hint)


def ring_flat(b, loop_in, loop_out, y_in, y_out, cx, cz, h, panel, up=True, u_group=8):
    m = len(loop_in)
    ny = 1.0 if up else -1.0
    hint = (0.0, ny, 0.0)
    for j in range(m):
        jn = (j + 1) % m
        u0 = (j % u_group) / u_group
        u1 = u0 + 1.0 / u_group
        pi0, pi1 = loop_in[j], loop_in[jn]
        po0, po1 = loop_out[j], loop_out[jn]
        qa = (to_world_pt(pi0[0], pi0[1], y_in, cx, cz, h), hint, (u0, 0.0))
        qb = (to_world_pt(po0[0], po0[1], y_out, cx, cz, h), hint, (u0, 1.0))
        qc = (to_world_pt(po1[0], po1[1], y_out, cx, cz, h), hint, (u1, 1.0))
        qd = (to_world_pt(pi1[0], pi1[1], y_in, cx, cz, h), hint, (u1, 0.0))
        b.quad(qa, qb, qc, qd, panel, hint)


def build_geometry(lod, fp_xz, bowl):
    """fp_xz: 22 footprint local (x,z) relative to exact origin (cx0, cz0).
    bowl: dict(cx, cz, h_rad, hw_in, hl_in, hw_out, hl_out)."""
    b = Builder()
    cx_b, cz_b, h = bowl["cx"], bowl["cz"], bowl["h_rad"]
    hw_in, hl_in = bowl["hw_in"], bowl["hl_in"]
    hw_out, hl_out = bowl["hw_out"], bowl["hl_out"]

    if lod == 0:
        s_q, c_q = 6, 2          # M = 32
        n_steps = 12
        n_col = 24
        g_col = 4
    else:
        s_q, c_q = 14, 4         # M = 72
        n_steps = 22
        n_col = 36
        g_col = 5
    m = 4 * (s_q + c_q)

    # --- Stadium outer facade ring + top concourse ---
    fac_off = 1.5
    r_in_c = 16.0
    r_out_c = 28.0
    r_fac = r_out_c + fac_off
    fac_loop = rounded_loop(hw_out + fac_off, hl_out + fac_off, r_fac, s_q, c_q)
    y_fac_top = 19.5
    # Outer facade wall (textured fachada bays)
    ring_wall(b, fac_loop, fac_loop, 0.0, y_fac_top, cx_b, cz_b, h, 1, outward=True, u_group=g_col * 2)
    # Cimentación: baja bajo la cota 0 para que no flote en el lado bajo de la ladera
    ring_wall(b, fac_loop, fac_loop, -FOUNDATION_M, 0.0, cx_b, cz_b, h, 0, outward=True, u_group=g_col * 2)
    # Inner facade wall above top concourse (concrete)
    ring_wall(b, fac_loop, fac_loop, 13.2, y_fac_top, cx_b, cz_b, h, 0, outward=False, u_group=g_col * 2)
    # Facade top cap
    fac_inner_top = rounded_loop(hw_out + 0.2, hl_out + 0.2, r_out_c + 0.2, s_q, c_q)
    ring_flat(b, fac_inner_top, fac_loop, y_fac_top, y_fac_top, cx_b, cz_b, h, 7, up=True, u_group=g_col * 2)

    # --- Stepped seating bowl (blue & white sections) ---
    y_first = 0.6  # front wall / curb height at pitch side (riser 0 from y=0 to y_first)
    y_top_tiers = 13.2
    rise = (y_top_tiers - y_first) / n_steps
    prev_loop = rounded_loop(hw_in, hl_in, r_in_c, s_q, c_q)
    # First riser from pitch ground y=0 up to y_first (front wall facing pitch)
    ring_wall(b, prev_loop, prev_loop, 0.0, y_first, cx_b, cz_b, h, 0, outward=False, u_group=g_col * 2)
    for k in range(n_steps):
        t0 = k / n_steps
        t1 = (k + 1) / n_steps
        loop_k = rounded_loop(
            hw_in + (hw_out - hw_in) * t0,
            hl_in + (hl_out - hl_in) * t0,
            r_in_c + (r_out_c - r_in_c) * t0,
            s_q, c_q,
        )
        loop_k1 = rounded_loop(
            hw_in + (hw_out - hw_in) * t1,
            hl_in + (hl_out - hl_in) * t1,
            r_in_c + (r_out_c - r_in_c) * t1,
            s_q, c_q,
        )
        y0 = y_first + k * rise
        y1 = y_first + (k + 1) * rise
        # Riser facing pitch
        ring_wall(b, loop_k, loop_k, y0, y1, cx_b, cz_b, h, 0, outward=False, u_group=g_col * 2)
        # Tread seats split into blue and white sectors per quad
        for j in range(m):
            jn = (j + 1) % m
            # quad midpoint angle/parameter around bowl in bowl-local coords
            mx = (loop_k[j][0] + loop_k[jn][0]) * 0.5
            mz = (loop_k[j][1] + loop_k[jn][1]) * 0.5
            ang = (math.atan2(mz / hl_in, mx / hw_in) + 2 * math.pi) % (2 * math.pi)
            sector = int((ang / (2 * math.pi)) * 16.0 + 0.5) % 16
            panel_seat = 3 if sector in (0, 4, 8, 12) else 2  # 4 white sections centered on N/E/S/W, blue elsewhere
            u0, u1 = 0.0, 1.0
            qa = (to_world_pt(loop_k[j][0], loop_k[j][1], y1, cx_b, cz_b, h), (0.0, 1.0, 0.0), (u0, 0.0))
            qb = (to_world_pt(loop_k1[j][0], loop_k1[j][1], y1, cx_b, cz_b, h), (0.0, 1.0, 0.0), (u0, 1.0))
            qc = (to_world_pt(loop_k1[jn][0], loop_k1[jn][1], y1, cx_b, cz_b, h), (0.0, 1.0, 0.0), (u1, 1.0))
            qd = (to_world_pt(loop_k[jn][0], loop_k[jn][1], y1, cx_b, cz_b, h), (0.0, 1.0, 0.0), (u1, 0.0))
            b.quad(qa, qb, qc, qd, panel_seat, (0.0, 1.0, 0.0))
        prev_loop = loop_k1

    # Top concourse flat ring from top of seating to inner facade cap (y_top_tiers)
    ring_flat(b, prev_loop, fac_inner_top, y_top_tiers, y_top_tiers, cx_b, cz_b, h, 7, up=True, u_group=g_col * 2)

    # --- Pitch surface (rounded fan filling inner opening) with grass/lines texture ---
    pitch_loop = rounded_loop(hw_in - 0.05, hl_in - 0.05, r_in_c, s_q, c_q)
    pitch_world = []
    for p in pitch_loop:
        wp = to_world_pt(p[0], p[1], 0.0, cx_b, cz_b, h)
        pitch_world.append(wp)
    # Fan in bowl-local coords for clean UV mapping (u = xb/110 + 0.5)
    n_pw = len(pitch_loop)
    c_pos = to_world_pt(0.0, 0.0, 0.0, cx_b, cz_b, h)
    c_v = (c_pos, (0.0, 1.0, 0.0), (0.5, 0.5))

    def pitch_v(i):
        xb, zb = pitch_loop[i][0], pitch_loop[i][1]
        wp = to_world_pt(xb, zb, 0.0, cx_b, cz_b, h)
        return (wp, (0.0, 1.0, 0.0), (xb / 110.0 + 0.5, zb / 110.0 + 0.5))

    for i in range(n_pw):
        b.tri(c_v, pitch_v(i), pitch_v((i + 1) % n_pw), 6, (0.0, 1.0, 0.0))
    _ = pitch_world

    # --- Goals (7.32 m x 2.44 m standard goal mouth) ---
    bar = 0.16
    for sign in (-1, 1):
        gz = sign * 52.5
        back_z = gz + sign * 2.0
        for sx in (-3.66, 3.66):
            # front post
            b.beam(to_world_pt(sx, gz, 0.0, cx_b, cz_b, h), to_world_pt(sx, gz, 2.44, cx_b, cz_b, h), bar, 5, caps=True)
            # back ground bar
            b.beam(to_world_pt(sx, gz, 0.07, cx_b, cz_b, h), to_world_pt(sx, back_z, 0.07, cx_b, cz_b, h), bar * 0.8, 5, caps=False)
            # back upright + top sloping strut
            b.beam(to_world_pt(sx, back_z, 0.07, cx_b, cz_b, h), to_world_pt(sx, back_z, 2.1, cx_b, cz_b, h), bar * 0.8, 5, caps=False)
            b.beam(to_world_pt(sx, gz, 2.44, cx_b, cz_b, h), to_world_pt(sx, back_z, 2.1, cx_b, cz_b, h), bar * 0.8, 5, caps=False)
        # crossbar
        b.beam(to_world_pt(-3.73, gz, 2.44, cx_b, cz_b, h), to_world_pt(3.73, gz, 2.44, cx_b, cz_b, h), bar, 5, caps=False)
        # back bottom crossbar
        b.beam(to_world_pt(-3.66, back_z, 0.07, cx_b, cz_b, h), to_world_pt(3.66, back_z, 0.07, cx_b, cz_b, h), bar * 0.8, 5, caps=False)

    # --- Roof over stands with open center over pitch ---
    hw_ri, hl_ri = hw_in + 9.0, hl_in + 11.0
    hw_ro, hl_ro = hw_out + 4.0, hl_out + 4.0
    y_top_in, y_top_out = 21.0, HEIGHT_M  # 26.0 m highest point
    thick = 0.55
    y_bot_in, y_bot_out = y_top_in - thick, y_top_out - thick
    roof_in_top = rounded_loop(hw_ri, hl_ri, 20.0, s_q, c_q)
    roof_out_top = rounded_loop(hw_ro, hl_ro, 31.0, s_q, c_q)
    ring_flat(b, roof_in_top, roof_out_top, y_top_in, y_top_out, cx_b, cz_b, h, 4, up=True, u_group=g_col)
    ring_flat(b, roof_in_top, roof_out_top, y_bot_in, y_bot_out, cx_b, cz_b, h, 4, up=False, u_group=g_col)
    ring_wall(b, roof_in_top, roof_in_top, y_bot_in, y_top_in, cx_b, cz_b, h, 4, outward=False, u_group=g_col)
    ring_wall(b, roof_out_top, roof_out_top, y_bot_out, y_top_out, cx_b, cz_b, h, 4, outward=True, u_group=g_col)

    # --- Thin supports: outer columns to roof edge + raking struts under canopy ---
    # Sample n_col evenly spaced positions along roof outer loop by perimeter index
    for i in range(n_col):
        idx = int(round(i * m / n_col)) % m
        p = roof_out_top[idx]
        # column at inset position toward inner roof edge by ~1.1 m
        in_p = roof_in_top[idx]
        px_b = p[0] + (in_p[0] - p[0]) * (1.1 / max(1.0, math.hypot(in_p[0] - p[0], in_p[1] - p[1])))
        pz_b = p[1] + (in_p[1] - p[1]) * (1.1 / max(1.0, math.hypot(in_p[0] - p[0], in_p[1] - p[1])))
        # bottom at ground just outside facade
        b.beam(to_world_pt(px_b, pz_b, 0.0, cx_b, cz_b, h), to_world_pt(px_b, pz_b, y_bot_out, cx_b, cz_b, h), 0.55, 5, caps=False)
        # raking strut from top concourse outer edge up to roof soffit at 35% span
        soffit_top = rounded_loop(
            hw_ri + (hw_ro - hw_ri) * 0.35,
            hl_ri + (hl_ro - hl_ri) * 0.35,
            20.0 + (31.0 - 20.0) * 0.35,
            s_q, c_q,
        )
        st = soffit_top[idx]
        y_soffit = y_bot_in + (y_bot_out - y_bot_in) * 0.35
        base_loop = rounded_loop(hw_out + 0.3, hl_out + 0.3, r_out_c + 0.3, s_q, c_q)
        bp = base_loop[idx]
        b.beam(to_world_pt(bp[0], bp[1], y_top_tiers, cx_b, cz_b, h), to_world_pt(st[0], st[1], y_soffit, cx_b, cz_b, h), 0.48, 5, caps=False)

    return b


# ---------------------------------------------------------------------------
# GLB writer with KHR_mesh_quantization (indexed, per-panel primitives)
# ---------------------------------------------------------------------------

def write_glb(path, b, textures):
    # Global bounds across all emitted positions
    all_pos = []
    panel_verts = {}
    panel_indices = {}
    for p in range(len(PANELS)):
        tlist = b.tris[p]
        if not tlist:
            raise SystemExit(f"panel {p} has no triangles")
        vmap = {}
        verts = []
        inds = []
        for tri in tlist:
            for pos, nrm, uv in tri:
                all_pos.append(pos)
                key = (
                    (round(pos[0], 4), round(pos[1], 4), round(pos[2], 4)),
                    (round(nrm[0], 4), round(nrm[1], 4), round(nrm[2], 4)),
                    (round(uv[0], 5), round(uv[1], 5)),
                )
                vid = vmap.get(key)
                if vid is None:
                    vid = len(verts)
                    vmap[key] = vid
                    verts.append((pos, vunit(nrm), uv))
                inds.append(vid)
        if len(verts) > 65535:
            raise SystemExit(f"panel {p} too many vertices {len(verts)}")
        panel_verts[p] = verts
        panel_indices[p] = inds

    mins = [min(p[k] for p in all_pos) for k in range(3)]
    maxs = [max(p[k] for p in all_pos) for k in range(3)]
    center = [(mins[k] + maxs[k]) * 0.5 for k in range(3)]
    half = [(maxs[k] - mins[k]) * 0.5 for k in range(3)]
    scale = [h if h > 1e-12 else 1.0 for h in half]

    raw = bytearray()
    views = []
    accessors = []

    def add_view(data, target=None):
        pad = (-len(raw)) % 4
        if pad:
            raw.extend(b"\x00" * pad)
        off = len(raw)
        raw.extend(data)
        item = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target:
            item["target"] = target
        views.append(item)
        return len(views) - 1

    primitives = []
    tri_total = 0
    for p in range(len(PANELS)):
        verts = panel_verts[p]
        inds = panel_indices[p]
        nv = len(verts)
        pos_blob = bytearray()
        nrm_blob = bytearray()
        uv_blob = bytearray()
        pan_blob = bytearray()
        for pos, nrm, uv in verts:
            for k in range(3):
                q = int(round((pos[k] - center[k]) / scale[k] * 32767.0))
                q = max(-32767, min(32767, q))
                pos_blob.extend(struct.pack("<h", q))
            for c in nrm:
                q = max(-127, min(127, int(round(max(-1.0, min(1.0, c)) * 127.0))))
                nrm_blob.extend(struct.pack("<b", q))
            u, v = min(1.0, max(0.0, uv[0])), min(1.0, max(0.0, uv[1]))
            uv_blob.extend(struct.pack("<2H", int(round(u * 65535)), int(round(v * 65535))))
            pan_blob.append(p)

        pos_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(pos_blob, 34962),
            "componentType": 5122, "normalized": True, "count": nv, "type": "VEC3",
            "min": [-32767 if half[k] > 1e-12 else 0 for k in range(3)],
            "max": [32767 if half[k] > 1e-12 else 0 for k in range(3)],
        })
        nrm_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(nrm_blob, 34962),
            "componentType": 5120, "normalized": True, "count": nv, "type": "VEC3",
        })
        uv_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(uv_blob, 34962),
            "componentType": 5123, "normalized": True, "count": nv, "type": "VEC2",
        })
        pan_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(pan_blob, 34962),
            "componentType": 5121, "normalized": False, "count": nv, "type": "SCALAR",
        })
        idx_blob = struct.pack("<" + "H" * len(inds), *inds)
        idx_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(idx_blob, 34963),
            "componentType": 5123, "count": len(inds), "type": "SCALAR",
        })
        primitives.append({
            "attributes": {
                "POSITION": pos_acc,
                "NORMAL": nrm_acc,
                "TEXCOORD_0": uv_acc,
                "_PANEL": pan_acc,
            },
            "indices": idx_acc,
            "material": p,
            "mode": 4,
        })
        tri_total += len(inds) // 3

    materials = []
    images = []
    textures_j = []
    for p in range(len(PANELS)):
        name, png = textures[p]
        metal, rough = PBR[p]
        materials.append({
            "name": name,
            "pbrMetallicRoughness": {
                "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                "baseColorTexture": {"index": p},
                "metallicFactor": 0.0,
                "roughnessFactor": 1.0,
            },
        })
        bv = add_view(png)
        images.append({"name": name, "mimeType": "image/png", "bufferView": bv})
        textures_j.append({"sampler": 0, "source": p})

    if len(raw) % 4:
        raw.extend(b"\x00" * (4 - len(raw) % 4))
    gltf = {
        "asset": {
            "version": "2.0",
            "generator": "pachuca-estadio/geometry/generate_stadium.py",
            "copyright": "CC-BY-4.0 model; footprint (c) OpenStreetMap contributors ODbL; building layout Overture Maps ODbL",
        },
        "extensionsUsed": ["KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{
            "mesh": 0,
            "name": "estadio-hidalgo",
            "translation": center,
            "scale": scale,
        }],
        "meshes": [{"name": "estadio-hidalgo", "primitives": primitives}],
        "materials": materials,
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}],
        "textures": textures_j,
        "images": images,
        "buffers": [{"byteLength": len(raw)}],
        "bufferViews": views,
        "accessors": accessors,
    }
    js = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    js += b" " * ((-len(js)) % 4)
    total = 12 + 8 + len(js) + 8 + len(raw)
    out = b"".join((
        b"glTF", struct.pack("<II", 2, total),
        struct.pack("<I4s", len(js), b"JSON"), js,
        struct.pack("<I4s", len(raw), b"BIN\x00"), bytes(raw),
    ))
    assert len(out) == total
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out)
    return len(out), tri_total, (mins, maxs)


# ---------------------------------------------------------------------------
# Preview render (software numpy z-buffer rasterizer reading back lod1.glb)
# ---------------------------------------------------------------------------

def read_glb(path):
    data = path.read_bytes()
    clen, ctype = struct.unpack_from("<I4s", data, 12)
    gltf = json.loads(data[20:20 + clen].decode("utf-8"))
    off = 20 + clen
    blen, btype = struct.unpack_from("<I4s", data, off)
    blob = data[off + 8:off + 8 + blen]
    return gltf, blob


def decode_acc(gltf, blob, idx):
    acc = gltf["accessors"][idx]
    view = gltf["bufferViews"][acc["bufferView"]]
    comp = acc["componentType"]
    width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    size = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}[comp]
    fmt = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}[comp]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", size * width)
    out = []
    for i in range(acc["count"]):
        vals = struct.unpack_from("<" + fmt * width, blob, start + i * stride)
        if acc.get("normalized"):
            div = {5120: 127.0, 5122: 32767.0, 5121: 255.0, 5123: 65535.0}[comp]
            vals = tuple(max(c / div, -1.0) if comp in (5120, 5122) else c / div for c in vals)
        out.append(vals if width > 1 else vals[0])
    return out


def render_preview(glb_path, fp_xz, center_ll, out_png):
    import numpy as np

    gltf, blob = read_glb(glb_path)
    node = gltf["nodes"][0]
    tr = node.get("translation", [0, 0, 0])
    sc = node.get("scale", [1, 1, 1])
    tex_imgs = {}
    for i, im in enumerate(gltf["images"]):
        view = gltf["bufferViews"][im["bufferView"]]
        raw = blob[view["byteOffset"]:view["byteOffset"] + view["byteLength"]]
        pil = Image.open(io.BytesIO(raw)).convert("RGB")
        tex_imgs[i] = np.asarray(pil, dtype=np.float32) / 255.0

    tris = []  # (3x3 screen-independent world pts, 3x2 uvs, tex_idx, face_normal)
    for prim in gltf["meshes"][0]["primitives"]:
        pos = decode_acc(gltf, blob, prim["attributes"]["POSITION"])
        uv = decode_acc(gltf, blob, prim["attributes"]["TEXCOORD_0"])
        ind = decode_acc(gltf, blob, prim["indices"])
        wp = [(p[0] * sc[0] + tr[0], p[1] * sc[1] + tr[1], p[2] * sc[2] + tr[2]) for p in pos]
        mat = prim["material"]
        ti = gltf["materials"][mat]["pbrMetallicRoughness"]["baseColorTexture"]["index"]
        for k in range(0, len(ind), 3):
            i0, i1, i2 = ind[k], ind[k + 1], ind[k + 2]
            p0, p1, p2 = wp[i0], wp[i1], wp[i2]
            fn = vcross(vsub(p1, p0), vsub(p2, p0))
            l = math.sqrt(vdot(fn, fn))
            if l < 1e-12:
                continue
            fn = (fn[0] / l, fn[1] / l, fn[2] / l)
            tris.append(((p0, p1, p2), (uv[i0], uv[i1], uv[i2]), ti, fn))

    def render_view(width, height, view_dir, up_ref):
        vd = vunit(view_dir)  # direction from target toward camera
        right = vunit(vcross(up_ref, vd))
        up = vcross(vd, right)
        # project all corners to find bounds
        us, vs = [], []
        for tri in tris:
            for p in tri[0]:
                us.append(vdot(p, right))
                vs.append(vdot(p, up))
        umin, umax = min(us), max(us)
        vmin, vmax = min(vs), max(vs)
        span_u, span_v = umax - umin, vmax - vmin
        scale_px = min((width - 40) / max(1e-6, span_u), (height - 40) / max(1e-6, span_v))
        cu, cv = (umin + umax) * 0.5, (vmin + vmax) * 0.5
        zbuf = np.full((height, width), -1e9, dtype=np.float32)
        img = np.full((height, width, 3), (232, 235, 239), dtype=np.float32)
        light = vunit((-0.45, 1.0, -0.55))
        for (p0, p1, p2), (uv0, uv1, uv2), ti, fn in tris:
            pts = []
            for p in (p0, p1, p2):
                sx = (vdot(p, right) - cu) * scale_px + width * 0.5
                sy = height * 0.5 - (vdot(p, up) - cv) * scale_px
                sz = vdot(p, vd)
                pts.append((sx, sy, sz))
            (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = pts
            den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
            if abs(den) < 1e-6:
                continue
            xmin = max(0, int(math.floor(min(x0, x1, x2))))
            xmax = min(width - 1, int(math.ceil(max(x0, x1, x2))))
            ymin = max(0, int(math.floor(min(y0, y1, y2))))
            ymax = min(height - 1, int(math.ceil(max(y0, y1, y2))))
            if xmin > xmax or ymin > ymax:
                continue
            gx, gy = np.meshgrid(np.arange(xmin, xmax + 1) + 0.5, np.arange(ymin, ymax + 1) + 0.5)
            w0 = ((y1 - y2) * (gx - x2) + (x2 - x1) * (gy - y2)) / den
            w1 = ((y2 - y0) * (gx - x2) + (x0 - x2) * (gy - y2)) / den
            w2 = 1.0 - w0 - w1
            inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
            if not inside.any():
                continue
            zz = w0 * z0 + w1 * z1 + w2 * z2
            zb_sub = zbuf[ymin:ymax + 1, xmin:xmax + 1]
            hit = inside & (zz > zb_sub)
            if not hit.any():
                continue
            zb_sub[hit] = zz[hit]
            uu = w0 * uv0[0] + w1 * uv1[0] + w2 * uv2[0]
            vv = w0 * uv0[1] + w1 * uv1[1] + w2 * uv2[1]
            tex = tex_imgs[ti]
            th, tw = tex.shape[0], tex.shape[1]
            # glTF UV v=0 is top of image
            tx = np.clip((uu * tw).astype(np.int32), 0, tw - 1)
            ty = np.clip((vv * th).astype(np.int32), 0, th - 1)
            cols = tex[ty, tx] * 255.0
            # two-sided lambert so roof soffit lit nicely
            ndotl = abs(fn[0] * light[0] + fn[1] * light[1] + fn[2] * light[2])
            shade = 0.56 + 0.52 * ndotl
            sub = img[ymin:ymax + 1, xmin:xmax + 1]
            sub[hit] = np.clip(cols[hit] * shade, 0, 255)
        return Image.fromarray(img.astype(np.uint8))

    oblique = render_view(1120, 940, (0.38, 1.02, 0.95), (0.0, 1.0, 0.0))
    top = render_view(640, 600, (0.0, 1.0, 0.0), (0.0, 0.0, -1.0))
    detail = render_view(640, 300, (-0.25, 0.42, 1.0), (0.0, 1.0, 0.0))
    canvas = Image.new("RGB", (1800, 1030), (24, 30, 40))
    canvas.paste(oblique, (16, 58))
    canvas.paste(top, (1148, 58))
    canvas.paste(detail, (1148, 702))
    dr = ImageDraw.Draw(canvas)
    dr.text((22, 18), "Estadio Hidalgo - lod1 oblique textured preview (local ENU, heading 0)", fill=(240, 244, 250))
    dr.text((1154, 18), "Top view (-Z north up, +X east right)", fill=(240, 244, 250))
    dr.text((1154, 668), f"center [{center_ll[0]:.7f}, {center_ll[1]:.7f}] | h=26 m (estimated) | base y=0", fill=(220, 228, 238))
    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png, format="PNG")
    _ = fp_xz


def main():
    osm = json.loads((ROOT / "pipeline" / "source" / "osm_lugares.json").read_text(encoding="utf-8"))
    way = next(e for e in osm["elements"] if e.get("type") == "way" and e.get("id") == OSM_WAY_ID)
    coords = [(p["lon"], p["lat"]) for p in way["geometry"]]
    poly_ll = Polygon(coords)
    if not poly_ll.is_valid:
        poly_ll = poly_ll.buffer(0)
    cent = poly_ll.centroid
    lon0, lat0 = cent.x, cent.y

    fp_xz = []
    for lon, lat in coords[:-1]:
        x, z = lonlat_to_local_xz(lon, lat, lon0, lat0)
        fp_xz.append((x, z))

    hide_ids, local_polys = read_city_buildings(ROOT / "public" / "data" / "city.pmtiles", poly_ll, lon0, lat0)
    # Bowl geometry from Overture building 15850 (main two-stand ring with inner pitch opening)
    bowl_polys = local_polys.get(15850)
    if not bowl_polys:
        raise SystemExit("bowl building 15850 not found inside footprint")
    u_bowl = unary_union(bowl_polys)
    if u_bowl.geom_type != "Polygon" or not u_bowl.interiors:
        raise SystemExit(f"unexpected bowl geometry {u_bowl.geom_type}")
    hole = Polygon(u_bowl.interiors[0])
    cx_h, cz_h, long_in, short_in, h_hole = mrr_info(hole)
    _cxo, _czo, long_out, short_out, _ho = mrr_info(u_bowl)
    bowl = {
        "cx": cx_h,
        "cz": cz_h,
        "h_rad": math.radians(h_hole),
        "hw_in": short_in * 0.5,
        "hl_in": long_in * 0.5,
        "hw_out": short_out * 0.5,
        "hl_out": long_out * 0.5,
    }
    print("bowl measured:", {k: round(v, 3) for k, v in bowl.items()})
    print("hide_ids:", hide_ids)

    textures = make_textures()
    for pid in sorted(textures):
        print(f"texture {pid} {textures[pid][0]} png bytes={len(textures[pid][1])}")

    b0 = build_geometry(0, fp_xz, bowl)
    b1 = build_geometry(1, fp_xz, bowl)
    s0, t0, bounds0 = write_glb(OUT_DIR / "lod0.glb", b0, textures)
    s1, t1, bounds1 = write_glb(OUT_DIR / "lod1.glb", b1, textures)
    print(f"lod0 bytes={s0} tris={t0} bounds={bounds0}")
    print(f"lod1 bytes={s1} tris={t1} bounds={bounds1}")

    meta = {
        "version": 1,
        "id": "estadio-hidalgo",
        "name": way.get("tags", {}).get("name", "Estadio Hidalgo"),
        "city_id": "pachuca",
        "center": [round(lon0, 7), round(lat0, 7)],
        "heading_deg": 0,
        "height_m": HEIGHT_M,
        "height_source": "estimated",
        "author": "Pachuca 3D (proyecto local)",
        "license": "CC-BY-4.0",
        "units": "m",
        "up": "Y",
        "base_y": 0,
        "lod0": "lod0.glb",
        "lod1": "lod1.glb",
        "attributes": ["NORMAL", "_PANEL"],
        "panels": PANELS,
        "hide_ids": hide_ids,
        "osm_way_id": OSM_WAY_ID,
        "source": "OpenStreetMap contributors (ODbL 1.0) via Overpass (base 2026-12-25T02:54:49Z), way 473611576; Overture Maps Foundation (ODbL) building footprints in public/data/city.pmtiles",
        "attribution": "(c) OpenStreetMap contributors (ODbL); Overture Maps Foundation (ODbL)",
    }
    (OUT_DIR / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    render_preview(OUT_DIR / "lod1.glb", fp_xz, meta["center"], QA_PNG)
    print("preview written:", QA_PNG)


if __name__ == "__main__":
    main()
