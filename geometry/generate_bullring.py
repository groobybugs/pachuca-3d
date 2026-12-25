#!/usr/bin/env python3
"""Build Plaza de Toros Vicente Segura lod0.glb, lod1.glb and meta.json from local data only.

Inputs (no network):
  - pipeline/source/osm_lugares.json: OSM way 279586772 (leisure=stadium, name='Plaza de toros - Vicente Segura')
  - public/data/city.pmtiles: layer 'buildings' (hide_ids = feature ids whose centroid is inside the outline)

Frame: local ground metres (MapLibre conformal Mercator at area centroid latitude),
x east, y up, z south, base y=0, origin at area centroid, heading_deg = 0.
Outer arched facade, foundation and cornice follow the real OSM polygon radial outline
with a 0.6 m inward setback so all vertices stay strictly inside the OSM outline.
Height is NOT present in OSM tags nor in city.pmtiles: height_source = 'estimated'.

Run:
  python3 -B geometry/generate_bullring.py
"""
from __future__ import annotations

import gzip
import io
import json
import math
import random
import struct
import sys
from pathlib import Path

import mapbox_vector_tile
from PIL import Image, ImageDraw
from pmtiles.reader import MmapSource, Reader
from shapely.geometry import Point, Polygon
from shapely.ops import unary_union

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT_DIR = ROOT / "public" / "landmarks" / "plaza-toros-vicente-segura"
FOUNDATION_M = 9.0
QA_PNG = ROOT.parent / ".qa" / "toros.png"

OSM_WAY_ID = 279586772
R_EARTH = 6378137.0
HEIGHT_M = 16.5  # estimated roof outer-top height (no height tag on OSM way 279586772)
FACADE_SETBACK_M = 0.6

PANELS = {
    "0": "concreto",
    "1": "piedra",
    "2": "asientos_rojo",
    "3": "asientos_crema",
    "4": "techo",
    "5": "barrera_roja",
    "6": "arena",
    "7": "piso",
}
PANEL_ID = {name: int(k) for k, name in PANELS.items()}
PBR = {
    0: (0.0, 0.88),
    1: (0.0, 0.85),
    2: (0.0, 0.72),
    3: (0.0, 0.72),
    4: (0.0, 0.80),
    5: (0.0, 0.68),
    6: (0.0, 0.95),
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


def read_city_hide_ids(pmtiles_path, poly_ll):
    """Building feature ids in city.pmtiles layer 'buildings' whose centroid is inside poly_ll.

    Scans every zoom level actually present in the archive (minzoom..maxzoom) so tiles
    outside the archive's pilot bbox are handled honestly without assuming zoom-16 tiles.
    """
    hide_ids = set()
    seen = set()
    with open(pmtiles_path, "rb") as fp:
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
                            hide_ids.add(int(fid))
    return sorted(hide_ids)


def ray_radius(theta, poly_xz):
    """Exact distance from (0,0) along (cos theta, sin theta) to polygon boundary poly_xz."""
    dx, dz = math.cos(theta), math.sin(theta)
    best = None
    n = len(poly_xz)
    for i in range(n):
        ax, az = poly_xz[i]
        bx, bz = poly_xz[(i + 1) % n]
        sx, sz = bx - ax, bz - az
        den = dx * sz - dz * sx
        if abs(den) < 1e-12:
            continue
        t = (ax * sz - az * sx) / den
        u = (ax * dz - az * dx) / den
        # solve t*d = a + u*s: cross(a, s)/cross(d, s) and cross(a, d)/cross(s, d) forms
        if t > 1e-6 and -1e-9 <= u <= 1.0 + 1e-9:
            if best is None or t < best:
                best = t
    if best is None:
        raise ValueError(f"ray at {theta} missed polygon {poly_xz}")
    return best


# ---------------------------------------------------------------------------
# Textures: small palette-indexed PNGs (mode 'P'), deterministic, no text/logos
# ---------------------------------------------------------------------------

def png_bytes(img):
    q = img.quantize(colors=32, dither=Image.Dither.NONE)
    buf = io.BytesIO()
    q.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def make_textures():
    rng = random.Random(20261224)
    tex = {}

    # 0 concreto: warm concrete fine grain (64x64)
    im = Image.new("RGB", (64, 64), (202, 196, 185))
    px = im.load()
    for y in range(64):
        for x in range(64):
            v = rng.randint(-5, 5)
            px[x, y] = (202 + v, 196 + v, 185 + v)
    tex[0] = ("concreto", png_bytes(im))

    # 1 piedra: warm cream-ochre cantera stone with soft mottled patches (64x64 seamless-ish)
    im = Image.new("RGB", (64, 64), (220, 194, 152))
    dr = ImageDraw.Draw(im)
    for _ in range(90):
        cx, cy = rng.randint(0, 63), rng.randint(0, 63)
        r = rng.randint(2, 6)
        v = rng.randint(-6, 6)
        col = (220 + v, 194 + v, 152 + v)
        for ox in (-64, 0, 64):
            for oy in (-64, 0, 64):
                dr.ellipse([cx + ox - r, cy + oy - r, cx + ox + r, cy + oy + r], fill=col)
    tex[1] = ("piedra", png_bytes(im))

    # 2 / 3 asientos: seat row on tread (v=0 front nosing at y=0, v=1 backrest at y=63)
    # with decorative fan heads/shoulders on some seats ("fan textures as in seats").
    shirt_cols = [(240, 240, 236), (188, 44, 40), (48, 86, 158), (228, 188, 58), (56, 128, 78), (232, 168, 122)]
    skin_cols = [(224, 178, 138), (198, 148, 108), (168, 118, 84)]
    for pid, base, back, nosing in (
        (2, (168, 38, 36), (118, 24, 24), (202, 66, 56)),
        (3, (226, 214, 188), (186, 172, 146), (244, 236, 216)),
    ):
        im = Image.new("RGB", (64, 64), base)
        dr = ImageDraw.Draw(im)
        dr.rectangle([0, 0, 63, 5], fill=nosing)
        dr.rectangle([0, 55, 63, 63], fill=back)
        for s in range(8):
            x0 = s * 8
            dr.line([(x0, 5), (x0, 55)], fill=back, width=1)
            if rng.random() < 0.68:
                shirt = shirt_cols[rng.randrange(len(shirt_cols))]
                skin = skin_cols[rng.randrange(len(skin_cols))]
                # shoulders around y=28..42, head above toward backrest y=20..27
                dr.rectangle([x0 + 2, 30, x0 + 6, 44], fill=shirt)
                dr.ellipse([x0 + 2, 22, x0 + 6, 27], fill=(42, 32, 28))
                dr.rectangle([x0 + 2, 25, x0 + 6, 28], fill=skin)
        tex[pid] = (PANELS[str(pid)], png_bytes(im))

    # 4 techo: terracotta barrel-tile ribs (64x64)
    im = Image.new("RGB", (64, 64), (176, 92, 54))
    dr = ImageDraw.Draw(im)
    for x0 in range(0, 64, 8):
        dr.rectangle([x0, 0, x0 + 5, 63], fill=(192, 106, 64))
        dr.line([(x0 + 6, 0), (x0 + 6, 63)], fill=(136, 68, 40), width=2)
        for y0 in range(0, 64, 16):
            dr.line([(x0, y0), (x0 + 5, y0)], fill=(160, 82, 48), width=1)
    tex[4] = ("techo", png_bytes(im))

    # 5 barrera_roja: red painted vertical wooden planks (64x64)
    im = Image.new("RGB", (64, 64), (178, 30, 32))
    dr = ImageDraw.Draw(im)
    for x0 in range(0, 64, 8):
        v = (x0 // 8) % 3 - 1
        dr.rectangle([x0, 0, x0 + 6, 63], fill=(178 + 4 * v, 30 + 2 * v, 32 + 2 * v))
        dr.line([(x0 + 7, 0), (x0 + 7, 63)], fill=(118, 18, 22), width=1)
    dr.rectangle([0, 0, 63, 4], fill=(204, 48, 44))
    tex[5] = ("barrera_roja", png_bytes(im))

    # 6 arena: golden sand with TWO painted white circles (256x256 covering [-R_arena, +R_arena])
    n_px = 256
    c = (n_px - 1) * 0.5
    im = Image.new("RGB", (n_px, n_px), (216, 186, 128))
    dr = ImageDraw.Draw(im)
    for _ in range(1600):
        sx, sy = rng.randint(0, n_px - 1), rng.randint(0, n_px - 1)
        v = rng.choice((-8, -5, 5, 8))
        dr.point((sx, sy), fill=(216 + v, 186 + v, 128 + v))
    # Two concentric painted white circles: radii 0.36 and 0.68 of arena radius
    for frac, wpx in ((0.36, 4), (0.68, 4)):
        rp = frac * (n_px * 0.5)
        dr.ellipse([c - rp, c - rp, c + rp, c + rp], outline=(246, 244, 236), width=wpx)
    tex[6] = ("arena", png_bytes(im))

    # 7 piso: warm neutral paving (64x64, 2x2 pavers)
    im = Image.new("RGB", (64, 64), (182, 175, 163))
    dr = ImageDraw.Draw(im)
    for py in range(2):
        for px_i in range(2):
            x0, y0 = px_i * 32, py * 32
            v = rng.randint(-3, 3)
            dr.rectangle([x0 + 1, y0 + 1, x0 + 31, y0 + 31], fill=(194 + v, 187 + v, 175 + v))
    tex[7] = ("piso", png_bytes(im))
    return tex


# ---------------------------------------------------------------------------
# Geometry builders (same tri/quad/beam + quantization pipeline as stadium)
# ---------------------------------------------------------------------------

class Builder:
    def __init__(self):
        self.tris = {p: [] for p in range(len(PANELS))}

    def tri(self, v0, v1, v2, panel, hint):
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


def box_at(b, cx, cz, length, width, y0, height, angle, panel):
    """Axis-aligned-in-local-frame box rotated by `angle` (rad) in (x,z), with top cap, no bottom."""
    ca, sa = math.cos(angle), math.sin(angle)
    hl, hw = length * 0.5, width * 0.5

    def pt(lx, lz, y):
        # local x along (ca, sa), local z along (-sa, ca)
        return (cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca)

    corners = [pt(-hl, -hw, y0), pt(hl, -hw, y0), pt(hl, hw, y0), pt(-hl, hw, y0)]
    tops = [pt(-hl, -hw, y0 + height), pt(hl, -hw, y0 + height), pt(hl, hw, y0 + height), pt(-hl, hw, y0 + height)]
    for k in range(4):
        kn = (k + 1) % 4
        mx = (corners[k][0] + corners[kn][0]) * 0.5 - cx
        mz = (corners[k][2] + corners[kn][2]) * 0.5 - cz
        hint = (mx, 0.0, mz)
        b.quad(
            (corners[k], (mx, 0, mz), (0.0, 1.0)),
            (corners[kn], (mx, 0, mz), (1.0, 1.0)),
            (tops[kn], (mx, 0, mz), (1.0, 0.0)),
            (tops[k], (mx, 0, mz), (0.0, 0.0)),
            panel,
            hint,
        )
    up = (0.0, 1.0, 0.0)
    b.quad(
        (tops[0], up, (0.0, 0.0)),
        (tops[1], up, (1.0, 0.0)),
        (tops[2], up, (1.0, 1.0)),
        (tops[3], up, (0.0, 1.0)),
        panel,
        up,
    )


def poly_circle_loop(m, radius_fn):
    """Loop [(x, z, nx, nz)] at uniform angles theta_j = 2*pi*j/m, radius_fn(theta)."""
    pts = []
    for j in range(m):
        th = 2.0 * math.pi * j / m
        r = radius_fn(th) if callable(radius_fn) else radius_fn
        pts.append((r * math.cos(th), r * math.sin(th), math.cos(th), math.sin(th)))
    return pts


def ring_wall(b, loop0, loop1, y0, y1, cx, cz, h, panel, outward=True, u_group=8, v_range=(0.0, 1.0), skip=None):
    """Wall between loop0 (at y0) and loop1 (at y1); same signature/behaviour as stadium."""
    m = len(loop0)
    for j in range(m):
        if skip is not None and skip(j):
            continue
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


def to_world_pt(xb, zb, y, cx, cz, h):
    ch, sh = math.cos(h), math.sin(h)
    return (cx + xb * ch - zb * sh, y, cz + xb * sh + zb * ch)


def to_world_nx(nxb, ny, nzb, h):
    ch, sh = math.cos(h), math.sin(h)
    return (nxb * ch - nzb * sh, ny, nxb * sh + nzb * ch)


def arched_facade(b, m, n_bays, poly_xz, k_arch, y_fac_top, open_frac=0.52, y_spring=7.3, d_screen=0.85):
    """Real 3D arched screen wall following the polygon outline (inset FACADE_SETBACK_M).

    Bay centers sit at angles b * 2*pi/n_bays (n_bays multiple of 4 -> cardinals included).
    """
    for bay in range(n_bays):
        th_m = 2.0 * math.pi * bay / n_bays
        dth = 2.0 * math.pi / n_bays
        th_a = th_m - 0.5 * dth
        th_b = th_m + 0.5 * dth
        open_half = 0.5 * dth * open_frac
        th_j0 = th_m - open_half
        th_j1 = th_m + open_half

        def rout(th):
            return ray_radius(th, poly_xz) - FACADE_SETBACK_M

        def outer_pt(th, y):
            r = rout(th)
            return (r * math.cos(th), y, r * math.sin(th))

        a0 = outer_pt(th_a, 0.0)
        a1 = outer_pt(th_j0, 0.0)
        a2 = outer_pt(th_j1, 0.0)
        a3 = outer_pt(th_b, 0.0)
        t1 = outer_pt(th_a, y_spring)
        t2 = outer_pt(th_j0, y_spring)
        t3 = outer_pt(th_j1, y_spring)
        t4 = outer_pt(th_b, y_spring)

        nx, nz = math.cos(th_m), math.sin(th_m)
        nrm = (nx, 0.0, nz)
        hint_out = nrm
        u0 = 0.0
        u1 = 1.0 / n_bays
        um = 0.5 * (u0 + u1)

        # Front piers (bay edges to arch jambs, y=0..y_spring)
        for (p_lo, p_hi, t_lo, t_hi) in ((a0, a1, t1, t2), (a2, a3, t3, t4)):
            b.quad(
                (p_lo, nrm, (u0, 1.0)),
                (p_hi, nrm, (um, 1.0)),
                (t_hi, nrm, (um, 0.55)),
                (t_lo, nrm, (u0, 0.55)),
                1,
                hint_out,
            )

        # Arch semicircle points in vertical plane containing chord (P_L -> P_R) and +Y
        pl, pr = t2, t3
        mx, my, mz = 0.5 * (pl[0] + pr[0]), y_spring, 0.5 * (pl[2] + pr[2])
        cx_w, cz_w = mx, mz
        chord_x, chord_z = pr[0] - pl[0], pr[2] - pl[2]
        l2 = math.hypot(chord_x, chord_z) * 0.5
        uc_x, uc_z = chord_x / (2.0 * l2), chord_z / (2.0 * l2)
        rl = math.hypot(cx_w, cz_w)
        d_in = (-cx_w / rl, 0.0, -cz_w / rl)  # horizontal inward toward model centre

        p_out = []
        for i in range(k_arch + 1):
            phi = math.pi * i / k_arch
            xt = -math.cos(phi)
            ys = math.sin(phi)
            px = mx + uc_x * (xt * l2)
            pz = mz + uc_z * (xt * l2)
            py = y_spring + l2 * ys
            p_out.append((px, py, pz))
        # exact endpoints to avoid float drift at jambs
        p_out[0] = pl
        p_out[k_arch] = pr
        p_in = [vadd(p, vscale(d_in, d_screen)) for p in p_out]

        # Spandrel front + arch soffit
        for i in range(k_arch):
            q0, q1 = p_out[i], p_out[i + 1]
            t0 = (q0[0], y_fac_top, q0[2])
            t1p = (q1[0], y_fac_top, q1[2])
            b.quad(
                (q0, nrm, (u0, 0.45)),
                (q1, nrm, (um, 0.45)),
                (t1p, nrm, (um, 0.0)),
                (t0, nrm, (u0, 0.0)),
                1,
                hint_out,
            )
            s0, s1 = p_out[i], p_out[i + 1]
            s2, s3 = p_in[i + 1], p_in[i]
            smid = vscale(vadd(s0, s1), 0.5)
            hint_s = vsub((mx, y_spring, mz), smid)
            b.quad(
                (s0, hint_s, (0.0, 0.0)),
                (s1, hint_s, (1.0, 0.0)),
                (s2, hint_s, (1.0, 1.0)),
                (s3, hint_s, (0.0, 1.0)),
                1,
                hint_s,
            )

        # Jamb reveals (depth d_screen, facing into opening)
        j0_out_b = a1
        j0_out_t = t2
        j0_in_b = (p_in[0][0], 0.0, p_in[0][2])
        j0_in_t = p_in[0]
        hint_j0 = (-math.sin(th_j0), 0.0, math.cos(th_j0))
        b.quad(
            (j0_out_b, hint_j0, (0.0, 1.0)),
            (j0_in_b, hint_j0, (1.0, 1.0)),
            (j0_in_t, hint_j0, (1.0, 0.0)),
            (j0_out_t, hint_j0, (0.0, 0.0)),
            1,
            hint_j0,
        )
        j1_in_b = (p_in[k_arch][0], 0.0, p_in[k_arch][2])
        j1_in_t = p_in[k_arch]
        hint_j1 = (math.sin(th_j1), 0.0, -math.cos(th_j1))
        b.quad(
            (j1_in_b, hint_j1, (0.0, 1.0)),
            (a2, hint_j1, (1.0, 1.0)),
            (t3, hint_j1, (1.0, 0.0)),
            (j1_in_t, hint_j1, (0.0, 0.0)),
            1,
            hint_j1,
        )


def build_geometry(lod, poly_xz, dims):
    b = Builder()
    m = 28 if lod == 0 else 56
    n_bays = 20 if lod == 0 else 28
    k_arch = 3 if lod == 0 else 4
    n_steps = 8 if lod == 0 else 20
    n_col = 12 if lod == 0 else 16
    g_col = 4

    r_fac_out_fn = lambda th: ray_radius(th, poly_xz) - FACADE_SETBACK_M
    r_fac_in_fn = lambda th: r_fac_out_fn(th) - 1.6
    r_corn_out_fn = lambda th: r_fac_out_fn(th) + 0.55

    R_fac_mean = sum(r_fac_out_fn(2.0 * math.pi * j / 256) for j in range(256)) / 256.0
    R_arena = dims["r_arena"]
    R_grad_in = dims["r_grad_in"]
    R_grad_top = dims["r_grad_top"]
    y_first = dims["y_first"]
    y_top_gradas = dims["y_top_gradas"]
    y_fac_top = 13.4
    y_corn_top = 14.0
    y_roof_in_top = 15.0
    y_roof_out_top = HEIGHT_M  # 16.5 m exact global max y
    thick = 0.35
    r_roof_in = dims["r_roof_in"]
    r_roof_out_fn = lambda th: r_fac_out_fn(th) + 0.45  # inside cornice lip (+0.55)

    # --- Outer arched facade, foundation (-9 m), cornice, inner concourse wall ---
    loop_fac_out = poly_circle_loop(m, r_fac_out_fn)
    loop_corn_out = poly_circle_loop(m, r_corn_out_fn)
    loop_fac_in = poly_circle_loop(m, r_fac_in_fn)

    # Foundation wall from -9 to 0 at facade outer line (concrete), strictly inside outline
    ring_wall(b, loop_fac_out, loop_fac_out, -FOUNDATION_M, 0.0, 0.0, 0.0, 0.0, 0, outward=True, u_group=g_col * 2)
    # Real 3D arched openings (0..y_fac_top) in warm stone
    arched_facade(b, m, n_bays, poly_xz, k_arch, y_fac_top)
    # Cornice: outward fascia (y_fac_top..y_corn_top) + down-facing lip + flat top cap ring
    ring_wall(b, loop_corn_out, loop_corn_out, y_fac_top, y_corn_top, 0.0, 0.0, 0.0, 1, outward=True, u_group=g_col * 2)
    ring_flat(b, loop_fac_out, loop_corn_out, y_fac_top, y_fac_top, 0.0, 0.0, 0.0, 1, up=False, u_group=g_col * 2)
    ring_flat(b, loop_fac_in, loop_corn_out, y_corn_top, y_corn_top, 0.0, 0.0, 0.0, 7, up=True, u_group=g_col * 2)
    # Inner wall of upper walkway (inward-facing) from top concourse to cornice top
    ring_wall(b, loop_fac_in, loop_fac_in, y_top_gradas, y_corn_top, 0.0, 0.0, 0.0, 0, outward=False, u_group=g_col * 2)

    # --- Stepped circular stands (concentric circles, red & cream seat/fan rows) ---
    loop_grad_in = poly_circle_loop(m, R_grad_in)
    ring_wall(b, loop_grad_in, loop_grad_in, 0.0, y_first, 0.0, 0.0, 0.0, 0, outward=False, u_group=g_col * 2)
    rise = (y_top_gradas - y_first) / n_steps
    m_quads = m
    for k in range(n_steps):
        t0 = k / n_steps
        t1 = (k + 1) / n_steps
        rk = R_grad_in + (R_grad_top - R_grad_in) * t0
        rk1 = R_grad_in + (R_grad_top - R_grad_in) * t1
        loop_k = poly_circle_loop(m, rk)
        loop_k1 = poly_circle_loop(m, rk1)
        y0 = y_first + k * rise
        y1 = y_first + (k + 1) * rise
        # Riser facing arena
        ring_wall(b, loop_k, loop_k, y0, y1, 0.0, 0.0, 0.0, 0, outward=False, u_group=g_col * 2)
        # Tread with seat + fan texture
        for j in range(m_quads):
            jn = (j + 1) % m_quads
            mx = (loop_k[j][0] + loop_k[jn][0]) * 0.5
            mz = (loop_k[j][1] + loop_k[jn][1]) * 0.5
            ang = (math.atan2(mz, mx) + 2 * math.pi) % (2 * math.pi)
            sector = int((ang / (2 * math.pi)) * 16.0 + 0.5) % 16
            panel_seat = 3 if sector in (0, 4, 8, 12) else 2
            qa = (to_world_pt(loop_k[j][0], loop_k[j][1], y1, 0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0))
            qb = (to_world_pt(loop_k1[j][0], loop_k1[j][1], y1, 0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 1.0))
            qc = (to_world_pt(loop_k1[jn][0], loop_k1[jn][1], y1, 0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (1.0, 1.0))
            qd = (to_world_pt(loop_k[jn][0], loop_k[jn][1], y1, 0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (1.0, 0.0))
            b.quad(qa, qb, qc, qd, panel_seat, (0.0, 1.0, 0.0))

    # Top concourse walkway from top row to inner facade wall
    loop_grad_top = poly_circle_loop(m, R_grad_top)
    ring_flat(b, loop_grad_top, loop_fac_in, y_top_gradas, y_top_gradas, 0.0, 0.0, 0.0, 7, up=True, u_group=g_col * 2)

    # --- Callejón paving ring between barrera and stands ---
    loop_cal_in = poly_circle_loop(m, R_arena + 0.22)
    ring_flat(b, loop_cal_in, loop_grad_in, 0.0, 0.0, 0.0, 0.0, 0.0, 7, up=True, u_group=g_col * 2)

    # --- Sand arena disc (radius R_arena, y=0) with two painted white circles ---
    loop_arena = poly_circle_loop(m, R_arena)
    c_v = ((0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.5, 0.5))

    def arena_v(i):
        xb, zb = loop_arena[i][0], loop_arena[i][1]
        return ((xb, 0.0, zb), (0.0, 1.0, 0.0), (0.5 + xb / (2.0 * R_arena), 0.5 + zb / (2.0 * R_arena)))

    for i in range(m):
        b.tri(c_v, arena_v(i), arena_v((i + 1) % m), 6, (0.0, 1.0, 0.0))

    # --- Red wooden barrera (barrera_roja) with bull gate opening at north (-Z) ---
    y_barrera = 1.65
    gate_theta = -math.pi * 0.5
    gate_half_w_m = 1.7
    gate_half_ang = math.asin(gate_half_w_m / R_arena)

    def in_gate(j):
        # quad spans theta_j .. theta_{j+1}
        th0 = 2.0 * math.pi * j / m
        th1 = 2.0 * math.pi * (j + 1) / m
        for t in (th0, 0.5 * (th0 + th1), th1):
            d = math.atan2(math.sin(t - gate_theta), math.cos(t - gate_theta))
            if abs(d) < gate_half_ang:
                return True
        return False

    loop_barr_in = poly_circle_loop(m, R_arena)
    loop_barr_out = poly_circle_loop(m, R_arena + 0.22)
    ring_wall(b, loop_barr_in, loop_barr_in, 0.0, y_barrera, 0.0, 0.0, 0.0, 5, outward=False, u_group=4, skip=in_gate)
    ring_wall(b, loop_barr_out, loop_barr_out, 0.0, y_barrera, 0.0, 0.0, 0.0, 5, outward=True, u_group=4, skip=in_gate)
    ring_flat(b, loop_barr_in, loop_barr_out, y_barrera, y_barrera, 0.0, 0.0, 0.0, 5, up=True, u_group=4)
    # Close barrera top-cap ends next to gate jambs implicitly via gate pilasters (below)

    # Bull gate: two concrete pilasters, red wooden double gate doors, red lintel header
    gx = (R_arena + 0.05) * math.cos(gate_theta)
    gz = (R_arena + 0.05) * math.sin(gate_theta)
    tx, tz = -math.sin(gate_theta), math.cos(gate_theta)
    half_chord = R_arena * math.sin(gate_half_ang)
    for sgn in (-1.0, 1.0):
        px = gx + tx * (half_chord + 0.2) * sgn
        pz = gz + tz * (half_chord + 0.2) * sgn
        box_at(b, px, pz, 0.46, 0.46, 0.0, 2.95, gate_theta, 0)
    box_at(b, gx, gz, 2.0 * half_chord + 0.05, 0.22, 0.0, 2.42, gate_theta + math.pi * 0.5, 5)
    box_at(b, gx, gz, 2.0 * half_chord + 0.85, 0.5, 2.42, 0.48, gate_theta + math.pi * 0.5, 5)

    # Four burladeros: L-shaped red wooden protective fences inside arena at 45/135/225/315 deg
    r_burl = R_arena - 2.5
    for q in range(4):
        th_b = math.pi * 0.25 + q * (math.pi * 0.5)
        bx = r_burl * math.cos(th_b)
        bz = r_burl * math.sin(th_b)
        # main fence tangent to barrera (length 3.6 m)
        box_at(b, bx, bz, 3.6, 0.18, 0.0, 1.58, th_b + math.pi * 0.5, 5)
        # return wing at one end pointing radially outward toward barrera (1.5 m)
        tx_b, tz_b = -math.sin(th_b), math.cos(th_b)
        rx, rz = math.cos(th_b), math.sin(th_b)
        wx = bx + tx_b * (1.8 - 0.09) + rx * 0.7
        wz = bz + tz_b * (1.8 - 0.09) + rz * 0.7
        box_at(b, wx, wz, 1.5, 0.18, 0.0, 1.58, th_b, 5)

    # --- Thin roof ring ONLY over the upper rows (r_roof_in .. r_roof_out), open center ---
    roof_in_top = poly_circle_loop(m, r_roof_in)
    roof_out_top = poly_circle_loop(m, r_roof_out_fn)
    y_top_in, y_top_out = y_roof_in_top, y_roof_out_top
    y_bot_in, y_bot_out = y_top_in - thick, y_top_out - thick
    ring_flat(b, roof_in_top, roof_out_top, y_top_in, y_top_out, 0.0, 0.0, 0.0, 4, up=True, u_group=g_col)
    ring_flat(b, roof_in_top, roof_out_top, y_bot_in, y_bot_out, 0.0, 0.0, 0.0, 4, up=False, u_group=g_col)
    ring_wall(b, roof_in_top, roof_in_top, y_bot_in, y_top_in, 0.0, 0.0, 0.0, 4, outward=False, u_group=g_col)
    ring_wall(b, roof_out_top, roof_out_top, y_bot_out, y_top_out, 0.0, 0.0, 0.0, 4, outward=True, u_group=g_col)

    # Slender outer posts on cornice up to roof soffit + raking struts from upper concourse
    loop_post_out = poly_circle_loop(m, lambda th: r_fac_out_fn(th) - 0.35)
    loop_strut_base = poly_circle_loop(m, R_grad_top - 0.3)
    loop_strut_top = poly_circle_loop(m, r_roof_in + 1.2)
    for i in range(n_col):
        idx = int(round(i * m / n_col)) % m
        po = loop_post_out[idx]
        ro_p = math.hypot(po[0], po[2])
        r_ro_out_m = sum(r_roof_out_fn(2.0 * math.pi * j / 64) for j in range(64)) / 64.0
        t_ro = min(1.0, max(0.0, (ro_p - r_roof_in) / (r_ro_out_m - r_roof_in)))
        y_soff_at_po = y_bot_in + (y_bot_out - y_bot_in) * t_ro
        b.beam((po[0], y_corn_top, po[2]), (po[0], y_soff_at_po, po[2]), 0.34, 0, caps=False)
        sb = loop_strut_base[idx]
        st = loop_strut_top[idx]
        b.beam((sb[0], y_top_gradas, sb[2]), (st[0], y_bot_in, st[2]), 0.26, 0, caps=False)

    _ = R_fac_mean
    return b


# ---------------------------------------------------------------------------
# GLB writer with KHR_mesh_quantization (indexed, per-panel primitives)
# ---------------------------------------------------------------------------

def write_glb(path, b, textures):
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
                "metallicFactor": metal,
                "roughnessFactor": rough,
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
            "generator": "pachuca-toros/geometry/generate_bullring.py",
            "copyright": "CC-BY-4.0 model; outline (c) OpenStreetMap contributors ODbL; building layer Overture Maps ODbL",
        },
        "extensionsUsed": ["KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{
            "mesh": 0,
            "name": "plaza-toros-vicente-segura",
            "translation": center,
            "scale": scale,
        }],
        "meshes": [{"name": "plaza-toros-vicente-segura", "primitives": primitives}],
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


def render_preview(glb_path, center_ll, out_png):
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

    tris = []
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
        vd = vunit(view_dir)
        right = vunit(vcross(up_ref, vd))
        up = vcross(vd, right)
        us, vs = [], []
        for tri in tris:
            for p in tri[0]:
                us.append(vdot(p, right))
                vs.append(vdot(p, up))
        umin, umax = min(us), max(us)
        vmin, vmax = min(vs), max(vs)
        span_u, span_v = umax - umin, vmax - vmin
        scale_px = min((width - 32) / max(1e-6, span_u), (height - 32) / max(1e-6, span_v))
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
            tx = np.clip((uu * tw).astype(np.int32), 0, tw - 1)
            ty = np.clip((vv * th).astype(np.int32), 0, th - 1)
            cols = tex[ty, tx] * 255.0
            ndotl = abs(fn[0] * light[0] + fn[1] * light[1] + fn[2] * light[2])
            shade = 0.56 + 0.52 * ndotl
            sub = img[ymin:ymax + 1, xmin:xmax + 1]
            sub[hit] = np.clip(cols[hit] * shade, 0, 255)
        return Image.fromarray(img.astype(np.uint8))

    oblique = render_view(1120, 940, (0.34, 1.18, 0.86), (0.0, 1.0, 0.0))
    top = render_view(640, 600, (0.0, 1.0, 0.0), (0.0, 0.0, -1.0))
    detail = render_view(640, 320, (-0.30, 1.25, 0.68), (0.0, 1.0, 0.0))
    canvas = Image.new("RGB", (1800, 1060), (24, 30, 40))
    canvas.paste(oblique, (16, 58))
    canvas.paste(top, (1148, 58))
    canvas.paste(detail, (1148, 686))
    dr = ImageDraw.Draw(canvas)
    dr.text((22, 18), "Plaza de Toros Vicente Segura - lod1 oblique textured preview (local ENU, heading 0)", fill=(240, 244, 250))
    dr.text((1154, 18), "Top view (-Z north up, +X east right)", fill=(240, 244, 250))
    dr.text((1154, 668), f"center [{center_ll[0]:.7f}, {center_ll[1]:.7f}] | h={HEIGHT_M:.1f} m (estimated) | base y=0", fill=(220, 228, 238))
    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png, format="PNG")


def main():
    osm = json.loads((ROOT / "pipeline" / "source" / "osm_lugares.json").read_text(encoding="utf-8"))
    way = next(e for e in osm["elements"] if e.get("type") == "way" and e.get("id") == OSM_WAY_ID)
    coords = [(p["lon"], p["lat"]) for p in way["geometry"]]
    poly_ll = Polygon(coords)
    if not poly_ll.is_valid:
        poly_ll = poly_ll.buffer(0)
    cent = poly_ll.centroid
    lon0, lat0 = cent.x, cent.y

    fp_xz = [lonlat_to_local_xz(lon, lat, lon0, lat0) for lon, lat in coords[:-1]]
    poly_local = Polygon(fp_xz)
    if not poly_local.contains(Point(0.0, 0.0)):
        raise SystemExit("area centroid is not inside OSM outline polygon")

    # Outer facade mean radius measured directly from real OSM polygon outline
    r_samples = [ray_radius(2.0 * math.pi * j / 256.0, fp_xz) - FACADE_SETBACK_M for j in range(256)]
    r_fac_mean = sum(r_samples) / len(r_samples)

    # Representative interior proportions derived from the measured outline radius
    # (no interior survey in OSM way 279586772 or city.pmtiles; documented in TOROS.md).
    r_arena = round(r_fac_mean * 0.475, 3)
    r_grad_in = round(r_arena + 1.07, 3)   # 0.22 m barrera thickness + 0.85 m callejon
    r_grad_top = round(r_fac_mean - 3.1, 3)  # 1.6 m facade wall zone + 1.5 m top walkway
    r_roof_in = round(r_grad_in + 0.70 * (r_grad_top - r_grad_in), 3)  # only upper ~30% rows
    dims = {
        "r_arena": r_arena,
        "r_grad_in": r_grad_in,
        "r_grad_top": r_grad_top,
        "r_roof_in": r_roof_in,
        "y_first": 1.2,
        "y_top_gradas": 10.8,
    }
    print("outline measured r_fac_mean:", round(r_fac_mean, 3), "dims:", dims)

    hide_ids = read_city_hide_ids(ROOT / "public" / "data" / "city.pmtiles", poly_ll)
    print("hide_ids:", hide_ids)

    textures = make_textures()
    for pid in sorted(textures):
        print(f"texture {pid} {textures[pid][0]} indexed PNG bytes={len(textures[pid][1])}")

    b0 = build_geometry(0, fp_xz, dims)
    b1 = build_geometry(1, fp_xz, dims)
    s0, t0, bounds0 = write_glb(OUT_DIR / "lod0.glb", b0, textures)
    s1, t1, bounds1 = write_glb(OUT_DIR / "lod1.glb", b1, textures)
    print(f"lod0 bytes={s0} tris={t0} bounds={bounds0}")
    print(f"lod1 bytes={s1} tris={t1} bounds={bounds1}")

    meta = {
        "version": 1,
        "id": "plaza-toros-vicente-segura",
        "name": way.get("tags", {}).get("name", "Plaza de toros - Vicente Segura"),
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
        "source": "OpenStreetMap contributors (ODbL 1.0) via Overpass, way 279586772 (pipeline/source/osm_lugares.json); layer buildings (Overture Maps Foundation ODbL) in public/data/city.pmtiles",
        "attribution": "(c) OpenStreetMap contributors (ODbL); Overture Maps Foundation (ODbL)",
    }
    (OUT_DIR / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    render_preview(OUT_DIR / "lod1.glb", meta["center"], QA_PNG)
    print("preview written:", QA_PNG)

    ok = (
        s0 < 100_000
        and s1 < 250_000
        and t0 < 12_000
        and t1 < 12_000
        and abs(bounds0[0][1] + FOUNDATION_M) < 1e-6
        and abs(bounds1[0][1] + FOUNDATION_M) < 1e-6
        and abs(bounds0[1][1] - HEIGHT_M) < 1e-6
        and abs(bounds1[1][1] - HEIGHT_M) < 1e-6
    )
    if not ok:
        print("RESULT FAIL")
        return 1
    print("RESULT PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
