#!/usr/bin/env python3
"""Reproducible Pachuca landmark meshes.

Cited measurements only (do not treat SCHEMATIC values as surveys):
  Reloj Monumental
    height 40 m, plan 12.94 m x 12.94 m, four cardinal faces, four levels,
    four Carrara marble statues of 3 m, copper cupola.
    https://es.wikipedia.org/wiki/Reloj_Monumental_de_Pachuca
    https://www.mexicoescultura.com/recinto/65425/reloj-monumental.html
    https://www.turisticahidalgo.com/index.php/el-reloj-monumental-de-pachuca
    OSM way 207202263 (center about 17 m from the Wikipedia pin; ele=40 is
    not used: ele is elevation, and Pachuca sits near 2400 m).
  Cristo Rey
    statue 23 m, base 10 m, total 33 m, cantera, cerro de Santa Apolonia.
    https://es.wikipedia.org/wiki/Cristo_Rey_de_Pachuca
    Plan, pose and arm span are schematic. Wikidata coordinate precision is
    coarse; OSM only has a viewpoint node about 100 m away.

Run from the repository root:
  python3 pachuca/geometry/generate_landmarks.py
  python3 pachuca/geometry/validate_landmarks.py
"""

from __future__ import annotations

import json
import math
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(__file__).resolve().parents[1] / "public" / "landmarks"
QA = ROOT / ".qa"

PLAN = 12.94
HALF = 6.47
HEIGHT = 40.0
STATUE_H = 3.0
PIER = 2.80
INNER = HALF - PIER  # 3.67, arch radius

# Schematic vertical splits. Only HEIGHT, PLAN and STATUE_H are cited.
Y_ARCH = 12.20
ARCH_SPRING = 4.70
Y_C1 = 12.58
SHAFT2 = 6.22
Y_S2 = 21.30
Y_C2 = 21.72
SHAFT3 = 6.12
Y_S3 = 31.15
Y_C3 = 31.55
C1 = 6.90
C2 = 6.78
C3 = 6.90
CLOCK_Y = 28.15
CLOCK_R = 1.58
STATUE_Y = 22.15
COL_Y0 = 12.90
COL_Y1 = 21.05
COL_R = 0.32
COL_XS = (-3.35, -1.12, 1.12, 3.35)

SIZE_LIMITS = {
    ("reloj-monumental", 0): 133650,
    ("reloj-monumental", 1): 219893,
    ("cristo-rey", 0): 81181,
    ("cristo-rey", 1): 187538,
}


def check_size(site_id, lod, size):
    limit = SIZE_LIMITS[(site_id, lod)]
    if size >= limit:
        raise SystemExit(f"{site_id} lod{lod} too large: {size} >= {limit} (45% budget)")


AUTHOR = "Pachuca 3D (proyecto local)"
LICENSE = "CC-BY-4.0"
CITY = "pachuca"

RELOJ_PANELS = {
    "0": "piedra",
    "1": "vidrio",
    "2": "cobre",
    "3": "marmol",
    "4": "metal",
}
CRISTO_PANELS = {"0": "cantera"}

MAT = {
    0: ([0.78, 0.73, 0.64, 1.0], 0.0, 0.84),
    1: ([0.78, 0.88, 0.93, 1.0], 0.04, 0.14),
    2: ([0.27, 0.45, 0.36, 1.0], 0.72, 0.42),
    3: ([0.93, 0.92, 0.89, 1.0], 0.0, 0.36),
    4: ([0.09, 0.09, 0.10, 1.0], 0.88, 0.30),
}


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def add(a, b):
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def cross(a, b):
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def unit(v):
    length = math.sqrt(dot(v, v))
    if length < 1e-12:
        raise ValueError("zero vector")
    return (v[0] / length, v[1] / length, v[2] / length)


FACE_ROT = {
    "south": lambda x, y, z: (x, y, z),
    "east": lambda x, y, z: (z, y, -x),
    "north": lambda x, y, z: (-x, y, -z),
    "west": lambda x, y, z: (-z, y, x),
}
FACE_OUT = {
    "south": (0.0, 0.0, 1.0),
    "east": (1.0, 0.0, 0.0),
    "north": (0.0, 0.0, -1.0),
    "west": (-1.0, 0.0, 0.0),
}


def to_world(face, x, y, z, face_half):
    ox, oy, oz = FACE_OUT[face]
    rx, ry, rz = FACE_ROT[face](x, y, z)
    return (rx + ox * face_half, ry + oy * face_half, rz + oz * face_half)


def to_normal(face, x, y, z):
    return FACE_ROT[face](x, y, z)


class Mesh:
    def __init__(self):
        self.pos = []
        self.nrm = []
        self.panel = []
        self.dressed = []
        self.surface = False
        self.tris = []
        self.uvs = None
        self.colors = None

    def add_tri(self, a, b, c, panel, hint):
        n = cross(sub(b, a), sub(c, a))
        if dot(n, n) < 1e-16:
            return
        if dot(n, hint) < 0:
            b, c = c, b
        base = len(self.pos)
        for p in (a, b, c):
            self.pos.append(p)
            self.nrm.append(unit(cross(sub(b, a), sub(c, a))))
            self.panel.append(panel)
            self.dressed.append(self.surface)
        self.tris.append((base, base + 1, base + 2, panel))

    def add_smooth(self, a, b, c, na, nb, nc, panel, hint):
        n = cross(sub(b, a), sub(c, a))
        if dot(n, n) < 1e-16:
            return
        if dot(n, hint) < 0:
            b, c = c, b
            nb, nc = nc, nb
        base = len(self.pos)
        for p, nv in ((a, na), (b, nb), (c, nc)):
            self.pos.append(p)
            self.nrm.append(unit(nv))
            self.panel.append(panel)
            self.dressed.append(self.surface)
        self.tris.append((base, base + 1, base + 2, panel))

    def quad(self, a, b, c, d, panel, hint):
        self.add_tri(a, b, c, panel, hint)
        self.add_tri(a, c, d, panel, hint)

    def bounds(self):
        xs = [p[0] for p in self.pos]
        ys = [p[1] for p in self.pos]
        zs = [p[2] for p in self.pos]
        return min(xs), max(xs), min(ys), max(ys), min(zs), max(zs)


def add_box(mesh, x0, y0, z0, x1, y1, z1, panel):
    if x0 > x1:
        x0, x1 = x1, x0
    if y0 > y1:
        y0, y1 = y1, y0
    if z0 > z1:
        z0, z1 = z1, z0
    mesh.quad((x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), panel, (0, 0, -1))
    mesh.quad((x1, y0, z1), (x0, y0, z1), (x0, y1, z1), (x1, y1, z1), panel, (0, 0, 1))
    mesh.quad((x0, y0, z1), (x0, y0, z0), (x0, y1, z0), (x0, y1, z1), panel, (-1, 0, 0))
    mesh.quad((x1, y0, z0), (x1, y0, z1), (x1, y1, z1), (x1, y1, z0), panel, (1, 0, 0))
    mesh.quad((x0, y0, z1), (x1, y0, z1), (x1, y0, z0), (x0, y0, z0), panel, (0, -1, 0))
    mesh.quad((x0, y1, z0), (x1, y1, z0), (x1, y1, z1), (x0, y1, z1), panel, (0, 1, 0))


def add_box_local(mesh, face, face_half, x0, y0, z0, x1, y1, z1, panel):
    corners = []
    for x, y, z in (
        (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
        (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1),
    ):
        corners.append(to_world(face, x, y, z, face_half))
    hints = {
        (0, 1, 2, 3): to_normal(face, 0, 0, -1),
        (4, 7, 6, 5): to_normal(face, 0, 0, 1),
        (0, 3, 7, 4): to_normal(face, -1, 0, 0),
        (1, 5, 6, 2): to_normal(face, 1, 0, 0),
        (0, 4, 5, 1): to_normal(face, 0, -1, 0),
        (3, 2, 6, 7): to_normal(face, 0, 1, 0),
    }
    for idxs, hint in hints.items():
        mesh.quad(*(corners[i] for i in idxs), panel, hint)


def add_cylinder_local(mesh, face, face_half, cx, cz, y0, y1, radius, seg, panel, caps=True):
    ring = []
    for i in range(seg):
        ang = 2 * math.pi * i / seg
        ring.append((math.cos(ang), math.sin(ang)))
    for i in range(seg):
        c0, s0 = ring[i]
        c1, s1 = ring[(i + 1) % seg]
        p0 = to_world(face, cx + radius * c0, y0, cz + radius * s0, face_half)
        p1 = to_world(face, cx + radius * c1, y0, cz + radius * s1, face_half)
        p2 = to_world(face, cx + radius * c1, y1, cz + radius * s1, face_half)
        p3 = to_world(face, cx + radius * c0, y1, cz + radius * s0, face_half)
        n0 = to_normal(face, c0, 0, s0)
        n1 = to_normal(face, c1, 0, s1)
        mesh.add_smooth(p0, p1, p2, n0, n1, n1, panel, n0)
        mesh.add_smooth(p0, p2, p3, n0, n1, n0, panel, n0)
        if caps:
            cbot = to_world(face, cx, y0, cz, face_half)
            ctop = to_world(face, cx, y1, cz, face_half)
            mesh.add_tri(p1, p0, cbot, panel, to_normal(face, 0, -1, 0))
            mesh.add_tri(p3, p2, ctop, panel, to_normal(face, 0, 1, 0))


def add_disk_local(mesh, face, face_half, cx, cy, cz, radius, seg, panel, nz=1.0):
    center = to_world(face, cx, cy, cz, face_half)
    hint = to_normal(face, 0, 0, nz)
    prev = None
    first = None
    for i in range(seg + 1):
        ang = 2 * math.pi * i / seg
        p = to_world(face, cx + radius * math.cos(ang), cy + radius * math.sin(ang), cz, face_half)
        if first is None:
            first = p
        if prev is not None:
            mesh.add_tri(center, prev, p, panel, hint)
        prev = p


def add_ring_local(mesh, face, face_half, cx, cy, z0, z1, r0, r1, seg, panel):
    for i in range(seg):
        a0 = 2 * math.pi * i / seg
        a1 = 2 * math.pi * (i + 1) / seg
        c0, s0 = math.cos(a0), math.sin(a0)
        c1, s1 = math.cos(a1), math.sin(a1)
        pts = []
        for rad, zz in ((r0, z0), (r1, z0), (r1, z1), (r0, z1)):
            # rebuilt below in corner order
            pass
        b0 = to_world(face, cx + r0 * c0, cy + r0 * s0, z0, face_half)
        b1 = to_world(face, cx + r1 * c0, cy + r1 * s0, z0, face_half)
        b2 = to_world(face, cx + r1 * c1, cy + r1 * s1, z0, face_half)
        b3 = to_world(face, cx + r0 * c1, cy + r0 * s1, z0, face_half)
        t0 = to_world(face, cx + r0 * c0, cy + r0 * s0, z1, face_half)
        t1 = to_world(face, cx + r1 * c0, cy + r1 * s0, z1, face_half)
        t2 = to_world(face, cx + r1 * c1, cy + r1 * s1, z1, face_half)
        t3 = to_world(face, cx + r0 * c1, cy + r0 * s1, z1, face_half)
        out = to_normal(face, c0, 0, 0.15)
        inn = to_normal(face, -c0, 0, -0.05)
        mesh.quad(b1, b2, t2, t1, panel, out)
        mesh.quad(b3, b0, t0, t3, panel, inn)
        mesh.quad(t0, t1, t2, t3, panel, to_normal(face, 0, 0, 1))
        mesh.quad(b2, b1, b0, b3, panel, to_normal(face, 0, 0, -1))


def add_arch(mesh, face, seg):
    """Stilted semicircular opening. Spandrel only; piers form the jambs."""
    r = INNER
    top = Y_ARCH
    spring = ARCH_SPRING
    z_outer = 0.0
    z_inner = -PIER
    for i in range(seg):
        a0 = math.pi * (1 - i / seg)
        a1 = math.pi * (1 - (i + 1) / seg)
        x0, y0 = r * math.cos(a0), spring + r * math.sin(a0)
        x1, y1 = r * math.cos(a1), spring + r * math.sin(a1)
        o0 = to_world(face, x0, y0, z_outer, HALF)
        o1 = to_world(face, x1, y1, z_outer, HALF)
        o2 = to_world(face, x1, top, z_outer, HALF)
        o3 = to_world(face, x0, top, z_outer, HALF)
        i0 = to_world(face, x0, y0, z_inner, HALF)
        i1 = to_world(face, x1, y1, z_inner, HALF)
        i2 = to_world(face, x1, top, z_inner, HALF)
        i3 = to_world(face, x0, top, z_inner, HALF)
        mesh.quad(o0, o3, o2, o1, 0, FACE_OUT[face])
        mesh.quad(i1, i2, i3, i0, 0, tuple(-c for c in FACE_OUT[face]))
        mx = (x0 + x1) * 0.5
        my = (y0 + y1) * 0.5
        hint = to_normal(face, -mx, spring - my, 0)
        mesh.quad(o0, o1, i1, i0, 0, hint)


def add_arch_band(mesh, face, seg):
    """Projecting voussoir band and keystone around the stilted arch."""
    old_surface = mesh.surface
    mesh.surface = True
    r0, r1 = INNER, INNER + 0.34
    z0, z1 = 0.0, 0.17
    for i in range(seg):
        a0 = math.pi * (1 - i / seg)
        a1 = math.pi * (1 - (i + 1) / seg)
        def pt(r, a, z):
            return to_world(face, r * math.cos(a), ARCH_SPRING + r * math.sin(a), z, HALF)
        f00, f10 = pt(r0, a0, z1), pt(r1, a0, z1)
        f11, f01 = pt(r1, a1, z1), pt(r0, a1, z1)
        b10, b11 = pt(r1, a0, z0), pt(r1, a1, z0)
        mesh.quad(f00, f10, f11, f01, 0, FACE_OUT[face])
        mesh.quad(b10, b11, f11, f10, 0, to_normal(face, math.cos(a0), math.sin(a0), 0))
        mesh.quad(f00, f01, pt(r0, a1, z0), pt(r0, a0, z0), 0,
                  to_normal(face, -math.cos(a0), -math.sin(a0), 0))
    add_box_local(mesh, face, HALF, -0.28, ARCH_SPRING + INNER + 0.10,
                  0.0, 0.28, ARCH_SPRING + INNER + 0.72, 0.30, 0)
    mesh.surface = old_surface


def add_flat_ring_local(mesh, face, face_half, cx, cy, z, r0, r1, seg, panel):
    hint = to_normal(face, 0, 0, 1)
    for i in range(seg):
        a0 = 2 * math.pi * i / seg
        a1 = 2 * math.pi * (i + 1) / seg
        p0 = to_world(face, cx + r0 * math.cos(a0), cy + r0 * math.sin(a0), z, face_half)
        p1 = to_world(face, cx + r1 * math.cos(a0), cy + r1 * math.sin(a0), z, face_half)
        p2 = to_world(face, cx + r1 * math.cos(a1), cy + r1 * math.sin(a1), z, face_half)
        p3 = to_world(face, cx + r0 * math.cos(a1), cy + r0 * math.sin(a1), z, face_half)
        mesh.quad(p0, p1, p2, p3, panel, hint)


def add_cornice(mesh, half, y):
    """Two-step neoclassical cornice with a thin shadow gap."""
    old_surface = mesh.surface
    mesh.surface = True
    add_box(mesh, -half - 0.18, y - 0.30, -half - 0.18,
            half + 0.18, y - 0.17, half + 0.18, 0)
    add_box(mesh, -half - 0.08, y - 0.17, -half - 0.08,
            half + 0.08, y - 0.06, half + 0.08, 0)
    add_box(mesh, -half - 0.14, y - 0.06, -half - 0.14,
            half + 0.14, y, half + 0.14, 0)
    mesh.surface = old_surface


def add_column_detail(mesh, face, x, col_seg):
    old_surface = mesh.surface
    mesh.surface = True
    z = COL_R + 0.04
    add_cylinder_local(mesh, face, SHAFT2, x, z, COL_Y0, COL_Y0 + 0.24,
                       COL_R * 1.45, col_seg, 0, caps=False)
    add_cylinder_local(mesh, face, SHAFT2, x, z, COL_Y1 - 0.22, COL_Y1 + 0.10,
                       COL_R * 1.50, col_seg, 0, caps=False)
    mesh.surface = old_surface


def add_frustum(mesh, y0, y1, r0, r1, seg, panel, phase):
    def ring(y, r, i):
        ang = phase + 2 * math.pi * i / seg
        return (r * math.cos(ang), y, r * math.sin(ang))

    for i in range(seg):
        a = ring(y0, r0, i)
        b = ring(y0, r0, i + 1)
        c = ring(y1, r1, i + 1)
        d = ring(y1, r1, i)
        hint = ((a[0] + b[0]) * 0.5, 0.25, (a[2] + b[2]) * 0.5)
        mesh.quad(a, b, c, d, panel, hint)


def add_cone(mesh, y0, y1, r0, seg, panel, phase):
    apex = (0.0, y1, 0.0)
    for i in range(seg):
        ang0 = phase + 2 * math.pi * i / seg
        ang1 = phase + 2 * math.pi * (i + 1) / seg
        a = (r0 * math.cos(ang0), y0, r0 * math.sin(ang0))
        b = (r0 * math.cos(ang1), y0, r0 * math.sin(ang1))
        hint = (a[0] + b[0], 0.4, a[2] + b[2])
        mesh.add_tri(a, b, apex, panel, hint)


def add_clock(mesh, face, seg, ticks):
    old_surface = mesh.surface
    mesh.surface = True
    add_flat_ring_local(mesh, face, SHAFT3, 0, CLOCK_Y, 0.09,
                        CLOCK_R, CLOCK_R + 0.28, 16 if seg >= 24 else 12, 0)
    mesh.surface = old_surface
    add_disk_local(mesh, face, SHAFT3, 0, CLOCK_Y, 0.18, CLOCK_R - 0.04, seg, 1)
    add_disk_local(mesh, face, SHAFT3, 0, CLOCK_Y, 0.20, 0.12, 8, 4)
    add_hand(mesh, face, 1.15, 0.09, 0.03, 60, 0.21, 4)   # minute at 2
    add_hand(mesh, face, 0.72, 0.10, 0.03, 300, 0.22, 4)  # hour at 10
    # Tick marks live in the high-resolution face texture, not over the numerals.


def add_hand(mesh, face, length, width, thick, clock_deg, z0, panel):
    rad = math.radians(clock_deg)
    dx, dy = math.sin(rad), math.cos(rad)
    px, py = -dy, dx
    hw = width * 0.5
    s0, s1 = 0.12, length
    corners_local = []
    for s, t, z in (
        (s0, -hw, z0), (s1, -hw, z0), (s1, hw, z0), (s0, hw, z0),
        (s0, -hw, z0 + thick), (s1, -hw, z0 + thick), (s1, hw, z0 + thick), (s0, hw, z0 + thick),
    ):
        corners_local.append((dx * s + px * t, CLOCK_Y + dy * s + py * t, z))
    world = [to_world(face, *p, SHAFT3) for p in corners_local]
    center = (
        sum(p[0] for p in world) / 8,
        sum(p[1] for p in world) / 8,
        sum(p[2] for p in world) / 8,
    )
    faces = (
        (0, 1, 2, 3), (4, 7, 6, 5), (0, 3, 7, 4),
        (1, 5, 6, 2), (0, 4, 5, 1), (3, 2, 6, 7),
    )
    for idxs in faces:
        pts = [world[i] for i in idxs]
        mid = (
            sum(p[0] for p in pts) / 4,
            sum(p[1] for p in pts) / 4,
            sum(p[2] for p in pts) / 4,
        )
        mesh.quad(*pts, panel, sub(mid, center))


def add_lathe_local(mesh, face, face_half, cx, cz, levels, seg, panel):
    """Smooth elliptical lathe in face-local metres (statue silhouette)."""
    rings = []
    for y, rx, rz in levels:
        ring = []
        for i in range(seg):
            ang = 2 * math.pi * i / seg
            ca, sa = math.cos(ang), math.sin(ang)
            p = to_world(face, cx + rx * ca, y, cz + rz * sa, face_half)
            n = to_normal(face, ca, 0, sa)
            ring.append((p, n))
        rings.append(ring)
    for j in range(len(levels) - 1):
        for i in range(seg):
            k = (i + 1) % seg
            p0, n0 = rings[j][i]
            p1, n1 = rings[j][k]
            p2, n2 = rings[j + 1][k]
            p3, n3 = rings[j + 1][i]
            mesh.add_smooth(p0, p1, p2, n0, n1, n2, panel, n0)
            mesh.add_smooth(p0, p2, p3, n0, n2, n3, panel, n0)
    top = levels[-1][0]
    center = to_world(face, cx, top, cz, face_half)
    up = to_normal(face, 0, 1, 0)
    for i in range(seg):
        k = (i + 1) % seg
        mesh.add_tri(center, rings[-1][k][0], rings[-1][i][0], panel, up)


def add_statue(mesh, face, lod):
    """Schematic 3 m standing draped figure on a small plinth, no cross pose."""
    y0 = STATUE_Y
    old_surface = mesh.surface
    mesh.surface = True
    add_box_local(mesh, face, SHAFT3, -0.46, y0 - 0.18, 0.02,
                  0.46, y0 + 0.12, 0.64, 0)
    mesh.surface = old_surface
    seg = 5 if lod == 0 else 10
    levels = (
        (y0 + 0.10, 0.29, 0.20),
        (y0 + 0.72, 0.36, 0.23),
        (y0 + 1.40, 0.40, 0.24),
        (y0 + 1.92, 0.47, 0.25),
        (y0 + 2.18, 0.38, 0.22),
        (y0 + 2.30, 0.17, 0.16),
        (y0 + 2.46, 0.22, 0.19),
        (y0 + 2.72, 0.20, 0.18),
        (y0 + 2.97, 0.07, 0.07),
    )
    add_lathe_local(mesh, face, SHAFT3, 0, 0.28, levels, seg, 3)


def add_piers(mesh):
    h = Y_ARCH
    p = PIER
    spans = ((-HALF, -HALF + p), (HALF - p, HALF))
    for x0, x1 in spans:
        for z0, z1 in spans:
            add_box(mesh, x0, 0.0, z0, x1, h, z1, 0)


def build_reloj(lod):
    mesh = Mesh()
    seg = 8 if lod == 0 else 16
    col_seg = 6 if lod == 0 else 12
    clock_seg = 24 if lod == 0 else 48
    dome_seg = 10 if lod == 0 else 20
    old_surface = mesh.surface
    mesh.surface = True
    add_box(mesh, -6.60, 0.0, -6.60, 6.60, 0.30, 6.60, 0)
    add_box(mesh, -6.50, 0.30, -6.50, 6.50, 0.58, 6.50, 0)
    mesh.surface = old_surface
    add_piers(mesh)
    for face in FACE_OUT:
        add_arch(mesh, face, seg)
        add_arch_band(mesh, face, seg)
    add_box(mesh, -C1, Y_ARCH, -C1, C1, Y_C1, C1, 0)
    add_box(mesh, -SHAFT2, Y_C1, -SHAFT2, SHAFT2, Y_S2, SHAFT2, 0)
    old_surface = mesh.surface
    mesh.surface = True
    for face in FACE_OUT:
        for x in COL_XS:
            add_cylinder_local(mesh, face, SHAFT2, x, COL_R + 0.04, COL_Y0, COL_Y1, COL_R, col_seg, 0)
            add_column_detail(mesh, face, x, col_seg)
    mesh.surface = old_surface
    add_box(mesh, -C2, Y_S2, -C2, C2, Y_C2, C2, 0)
    add_box(mesh, -SHAFT3, Y_C2, -SHAFT3, SHAFT3, Y_S3, SHAFT3, 0)
    add_cornice(mesh, C1, Y_ARCH)
    add_cornice(mesh, C2, Y_C2)
    add_cornice(mesh, C3, Y_S3)
    for face in FACE_OUT:
        add_clock(mesh, face, clock_seg, ticks=(lod == 1))
        add_statue(mesh, face, lod)
    add_box(mesh, -C3, Y_S3, -C3, C3, Y_C3, C3, 0)
    phase = -math.pi / dome_seg
    r_base = 6.10 / math.cos(math.pi / dome_seg)
    add_frustum(mesh, Y_C3, 36.90, r_base, 1.55, dome_seg, 2, phase)
    add_frustum(mesh, 36.90, 38.70, 1.25, 0.95, dome_seg, 2, phase)
    add_cone(mesh, 38.70, HEIGHT, 0.42, dome_seg, 2, phase)
    return mesh


CRISTO_PEDESTAL = (
    (0.0, 0.9, 4.80),
    (0.9, 1.7, 4.15),
    (1.7, 2.4, 3.65),
    (2.4, 7.4, 3.10),
    (7.4, 7.9, 3.55),
    (7.9, 8.5, 3.85),
    (8.5, 9.35, 2.95),
    (9.35, 10.0, 3.35),
)

CRISTO_ROBE_PROFILE = (
    (10.0, 2.20, 1.55, 0.060),
    (10.9, 2.13, 1.51, 0.058),
    (12.4, 2.03, 1.47, 0.054),
    (14.2, 1.89, 1.41, 0.050),
    (16.2, 1.76, 1.35, 0.045),
    (18.0, 1.66, 1.31, 0.040),
    (19.5, 1.58, 1.27, 0.036),
    (21.0, 1.62, 1.29, 0.038),
    (22.7, 1.75, 1.34, 0.042),
    (24.3, 1.92, 1.39, 0.046),
    (25.8, 2.10, 1.43, 0.048),
    (26.7, 2.20, 1.42, 0.046),
    (27.35, 2.06, 1.30, 0.040),
    (27.85, 1.60, 1.05, 0.030),
    (28.30, 1.02, 0.78, 0.020),
    (28.75, 0.72, 0.62, 0.010),
)


def _orient_normal(n, hint):
    if dot(n, n) < 1e-20:
        n = hint
    if dot(n, hint) < 0:
        n = (-n[0], -n[1], -n[2])
    return unit(n)


def add_loft(mesh, rings, centers, panel, cap_start=None, cap_end=None):
    """Closed grid loft with finite-difference smooth normals and pole caps."""
    j_count = len(rings)
    n_count = len(rings[0])
    normals = []
    for j in range(j_count):
        jm = max(0, j - 1)
        jp = min(j_count - 1, j + 1)
        row = []
        for i in range(n_count):
            im = (i - 1) % n_count
            ip = (i + 1) % n_count
            du = sub(rings[j][ip], rings[j][im])
            dv = sub(rings[jp][i], rings[jm][i])
            hint = sub(rings[j][i], centers[j])
            row.append(_orient_normal(cross(dv, du), hint))
        normals.append(row)
    for j in range(j_count - 1):
        for i in range(n_count):
            k = (i + 1) % n_count
            p0, p1 = rings[j][i], rings[j][k]
            p2, p3 = rings[j + 1][k], rings[j + 1][i]
            n0, n1 = normals[j][i], normals[j][k]
            n2, n3 = normals[j + 1][k], normals[j + 1][i]
            mesh.add_smooth(p0, p1, p2, n0, n1, n2, panel, n0)
            mesh.add_smooth(p0, p2, p3, n0, n2, n3, panel, n0)
    if cap_start is not None:
        center, hint = cap_start
        for i in range(n_count):
            k = (i + 1) % n_count
            mesh.add_tri(center, rings[0][i], rings[0][k], panel, hint)
    if cap_end is not None:
        center, hint = cap_end
        for i in range(n_count):
            k = (i + 1) % n_count
            mesh.add_tri(center, rings[-1][i], rings[-1][k], panel, hint)


def add_ellipsoid(mesh, center, radii, seg, rings_count, panel, folds=0, fold_amp=0.0):
    cx, cy, cz = center
    rx, ry, rz = radii
    rings = []
    centers = []
    for j in range(rings_count):
        lat = -0.5 * math.pi + math.pi * (j + 1) / (rings_count + 1)
        scale = math.cos(lat)
        y = cy + ry * math.sin(lat)
        row = []
        for i in range(seg):
            ang = 2 * math.pi * i / seg
            mod = 1.0 + fold_amp * math.cos(folds * ang + lat * 1.4) if folds else 1.0
            row.append((
                cx + rx * scale * mod * math.cos(ang),
                y,
                cz + rz * scale * mod * math.sin(ang),
            ))
        rings.append(row)
        centers.append((cx, y, cz))
    add_loft(
        mesh, rings, centers, panel,
        cap_start=((cx, cy - ry, cz), (0.0, -1.0, 0.0)),
        cap_end=((cx, cy + ry, cz), (0.0, 1.0, 0.0)),
    )


def add_tube_x(mesh, sign, stations, seg, panel, folds=0, fold_amp=0.0, tip=None):
    rings = []
    centers = []
    for x, yc, zc, ry, rz in stations:
        row = []
        phase = 0.35 * math.sin(x * 0.9) + sign * 0.25
        for i in range(seg):
            ang = 2 * math.pi * i / seg
            mod = 1.0 + fold_amp * math.cos(folds * ang + phase) if folds else 1.0
            row.append((
                sign * x,
                yc + ry * mod * math.cos(ang),
                zc + rz * mod * math.sin(ang),
            ))
        rings.append(row)
        centers.append((sign * x, yc, zc))
    x0, y0, z0 = stations[0][:3]
    x1, y1, z1 = stations[-1][:3]
    if tip is None:
        end_center = (sign * x1, y1, z1)
    else:
        end_center = (sign * tip, y1, z1)
    add_loft(
        mesh, rings, centers, panel,
        cap_start=((sign * x0, y0, z0), (-float(sign), 0.0, 0.0)),
        cap_end=(end_center, (float(sign), 0.0, 0.0)),
    )


def build_cristo(lod):
    """Pedestal 10 m + draped figure 23 m = 33 m, centered, y up.

    Original schematic interpretation: pedestal tiers, folds, pose and face
    are not survey measurements.
    """
    mesh = Mesh()
    for y0, y1, half in CRISTO_PEDESTAL:
        add_box(mesh, -half, y0, -half, half, y1, half, 0)

    seg = 20 if lod == 0 else 36
    folds = 5 if lod == 0 else 9
    if lod == 0:
        picks = (0, 2, 4, 6, 8, 10, 11, 12, 13, 14, 15)
    else:
        picks = tuple(range(len(CRISTO_ROBE_PROFILE)))
    rings = []
    centers = []
    for idx in picks:
        y, rx, rz, amp = CRISTO_ROBE_PROFILE[idx]
        phase = 0.30 * math.sin(y * 0.17)
        row = []
        for i in range(seg):
            ang = 2 * math.pi * i / seg
            mod = 1.0 + amp * math.cos(folds * ang + phase)
            row.append((rx * mod * math.cos(ang), y, rz * mod * math.sin(ang)))
        rings.append(row)
        centers.append((0.0, y, 0.0))
    add_loft(
        mesh, rings, centers, 0,
        cap_start=((0.0, 10.0, 0.0), (0.0, -1.0, 0.0)),
        cap_end=((0.0, 28.75, 0.0), (0.0, 1.0, 0.0)),
    )

    neck_seg = 10 if lod == 0 else 16
    neck_levels = (
        (28.35, 0.70), (29.30, 0.61), (30.18, 0.58),
    ) if lod == 0 else (
        (28.35, 0.70), (28.85, 0.65), (29.35, 0.61),
        (29.85, 0.59), (30.18, 0.58),
    )
    rings = []
    centers = []
    for y, rad in neck_levels:
        rings.append([
            (rad * math.cos(2 * math.pi * i / neck_seg), y,
             -0.04 + rad * math.sin(2 * math.pi * i / neck_seg))
            for i in range(neck_seg)
        ])
        centers.append((0.0, y, -0.04))
    add_loft(
        mesh, rings, centers, 0,
        cap_start=((0.0, neck_levels[0][0], -0.04), (0.0, -1.0, 0.0)),
        cap_end=((0.0, neck_levels[-1][0], -0.04), (0.0, 1.0, 0.0)),
    )

    head_seg = 12 if lod == 0 else 20
    head_levels = (
        (29.85, 0.58, 0.58), (30.35, 1.04, 1.00), (31.15, 1.32, 1.26),
        (31.95, 1.38, 1.30), (32.55, 1.12, 1.10), (32.82, 0.72, 0.72),
    ) if lod == 0 else (
        (29.82, 0.55, 0.55), (30.15, 0.88, 0.86), (30.55, 1.14, 1.08),
        (31.00, 1.30, 1.23), (31.50, 1.38, 1.30), (32.00, 1.36, 1.28),
        (32.45, 1.16, 1.10), (32.82, 0.72, 0.72),
    )
    rings = []
    centers = []
    for y, rx, rz in head_levels:
        rings.append([
            (rx * math.cos(2 * math.pi * i / head_seg), y,
             rz * math.sin(2 * math.pi * i / head_seg))
            for i in range(head_seg)
        ])
        centers.append((0.0, y, 0.0))
    add_loft(
        mesh, rings, centers, 0,
        cap_start=((0.0, 29.68, 0.0), (0.0, -1.0, 0.0)),
        cap_end=((0.0, 32.92, 0.0), (0.0, 1.0, 0.0)),
    )

    add_ellipsoid(
        mesh, (0.0, 31.75, -0.45), (1.55, 1.25, 1.45),
        12 if lod == 0 else 20, 4 if lod == 0 else 6, 0,
        folds=6, fold_amp=0.028 if lod == 0 else 0.035,
    )
    add_ellipsoid(
        mesh, (0.0, 30.05, 0.72), (0.98, 0.88, 0.82),
        10 if lod == 0 else 16, 4 if lod == 0 else 5, 0,
        folds=5, fold_amp=0.022 if lod == 0 else 0.028,
    )
    if lod == 1:
        for sign in (-1.0, 1.0):
            add_ellipsoid(
                mesh, (sign * 1.18, 30.85, -0.28), (0.42, 1.00, 0.68),
                10, 3, 0, folds=4, fold_amp=0.025,
            )
        add_ellipsoid(mesh, (0.0, 31.25, 1.38), (0.21, 0.38, 0.34), 8, 3, 0)

    if lod == 0:
        arm_stations = (
            (1.55, 27.78, -0.04, 0.94, 0.86),
            (2.80, 27.74, -0.03, 0.83, 0.75),
            (4.05, 27.68, -0.01, 0.72, 0.65),
            (5.35, 27.62, 0.01, 0.58, 0.55),
            (6.35, 27.60, 0.03, 0.45, 0.44),
        )
        arm_seg, arm_folds = 10, 4
        hand_stations = (
            (6.20, 27.60, 0.03, 0.28, 0.24),
            (6.65, 27.60, 0.03, 0.42, 0.34),
            (7.20, 27.60, 0.03, 0.47, 0.37),
            (7.75, 27.60, 0.03, 0.43, 0.34),
            (8.10, 27.60, 0.03, 0.24, 0.21),
        )
        hand_seg = 8
    else:
        arm_stations = (
            (1.55, 27.78, -0.04, 0.94, 0.86),
            (2.25, 27.76, -0.035, 0.88, 0.80),
            (3.00, 27.73, -0.03, 0.81, 0.73),
            (3.75, 27.70, -0.02, 0.74, 0.67),
            (4.50, 27.66, -0.01, 0.66, 0.61),
            (5.25, 27.63, 0.00, 0.58, 0.55),
            (5.85, 27.61, 0.015, 0.50, 0.49),
            (6.35, 27.60, 0.03, 0.45, 0.44),
        )
        arm_seg, arm_folds = 16, 6
        hand_stations = (
            (6.20, 27.60, 0.03, 0.27, 0.24),
            (6.55, 27.60, 0.03, 0.38, 0.31),
            (6.95, 27.60, 0.03, 0.45, 0.35),
            (7.40, 27.60, 0.03, 0.47, 0.36),
            (7.80, 27.60, 0.03, 0.42, 0.33),
            (8.08, 27.60, 0.03, 0.30, 0.25),
            (8.22, 27.60, 0.03, 0.16, 0.14),
        )
        hand_seg = 14
    for sign in (-1.0, 1.0):
        add_tube_x(
            mesh, sign, arm_stations, arm_seg, 0,
            folds=arm_folds, fold_amp=0.038 if lod == 0 else 0.042,
        )
        add_tube_x(
            mesh, sign, hand_stations, hand_seg, 0, tip=8.30,
        )
        if lod == 1:
            add_ellipsoid(
                mesh, (sign * 7.05, 27.88, 0.36), (0.22, 0.20, 0.42), 8, 3, 0,
            )

    mesh.uvs = [_cristo_uv(p, n) for p, n in zip(mesh.pos, mesh.nrm)]
    mesh.colors = _cristo_bake_ao(mesh)
    return mesh


def check_frames():
    for face, out in FACE_OUT.items():
        rot = FACE_ROT[face]
        ex, ey, ez = rot(1, 0, 0), rot(0, 1, 0), rot(0, 0, 1)
        handed = dot(cross(ex, ey), ez)
        if abs(handed - 1) > 1e-9 or abs(dot(ez, out) - 1) > 1e-9:
            raise SystemExit(f"bad frame {face}")
        origin = to_world(face, 0, 0, 0, HALF)
        expect = (out[0] * HALF, out[1] * HALF, out[2] * HALF)
        if max(abs(origin[i] - expect[i]) for i in range(3)) > 1e-9:
            raise SystemExit(f"bad origin {face}")


def check_reloj(mesh):
    xs0, xs1, ys0, ys1, zs0, zs1 = mesh.bounds()
    if abs(ys0) > 1e-6 or abs(ys1 - HEIGHT) > 1e-6:
        raise SystemExit(f"reloj height span {ys0}..{ys1}")
    if abs(xs0 + xs1) > 0.05 or abs(zs0 + zs1) > 0.05:
        raise SystemExit("reloj not centered")
    if ARCH_SPRING + INNER >= Y_ARCH:
        raise SystemExit("arch crown above level 1")
    if STATUE_Y + STATUE_H >= CLOCK_Y - CLOCK_R:
        raise SystemExit("statue intersects clock")
    panels = {p for *_, p in mesh.tris}
    if panels != {0, 1, 2, 3, 4}:
        raise SystemExit(f"reloj panels {panels}")
    for face, out in FACE_OUT.items():
        hit = False
        for p, panel in zip(mesh.pos, mesh.panel):
            if panel != 1:
                continue
            along = dot(p, out)
            if along > SHAFT3 and abs(p[1] - CLOCK_Y) < 0.4:
                hit = True
        if not hit:
            raise SystemExit(f"missing clock on {face}")
        right = FACE_ROT[face](1, 0, 0)
        statue = [(dot(p, right), p[1]) for p, panel in zip(mesh.pos, mesh.panel)
                  if panel == 3 and dot(p, out) > SHAFT3]
        if not statue:
            raise SystemExit(f"missing statue on {face}")
        half_width = max(abs(t) for t, _y in statue)
        y0 = min(y for _t, y in statue)
        y1 = max(y for _t, y in statue)
        if half_width > 0.60 or not 2.70 <= y1 - y0 <= 3.02:
            raise SystemExit(f"statue silhouette {face} width={half_width} height={y1-y0}")


def _clamp8(v):
    return max(0, min(255, int(round(v))))


def _png_bytes(width, height, rgb):
    """Encode top-down RGB bytes as an embedded PNG (stdlib only)."""
    raw = bytearray()
    stride = width * 3
    for y in range(height):
        raw.append(0)
        raw.extend(rgb[y * stride:(y + 1) * stride])
    def chunk(tag, payload):
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(
            ">I", zlib.crc32(tag + payload) & 0xFFFFFFFF
        )
    return b"".join((
        b"\x89PNG\r\n\x1a\n",
        chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)),
        chunk(b"IDAT", zlib.compress(bytes(raw), 9)),
        chunk(b"IEND", b""),
    ))


def _hash01(x, y, seed):
    n = (x * 374761393 + y * 668265263 + seed * 1442695041) & 0xFFFFFFFF
    n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((n ^ (n >> 16)) & 0xFFFF) / 65535.0


def _noise(x, y, seed):
    xi, yi = math.floor(x), math.floor(y)
    tx, ty = x - xi, y - yi
    tx = tx * tx * (3 - 2 * tx)
    ty = ty * ty * (3 - 2 * ty)
    a = _hash01(xi, yi, seed)
    b = _hash01(xi + 1, yi, seed)
    c = _hash01(xi, yi + 1, seed)
    d = _hash01(xi + 1, yi + 1, seed)
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty


def _mix(a, b, t):
    return tuple(a[i] * (1 - t) + b[i] * t for i in range(3))


STONE_PLAIN_V = 56.0 / 256.0


def _stone_texture():
    """Pale cantera: 1.10 m blocks, 0.64 m courses; plain dressed-stone band."""
    w = h = 256
    plain_rows = 56
    out = bytearray()
    for y in range(h):
        for x in range(w):
            grain = (_noise(x * 0.22, y * 0.22, 11) - 0.5) * 3.0
            grain += (_noise(x * 0.9, y * 0.9, 12) - 0.5) * 1.2
            if y < plain_rows:
                rgb = (234 + grain, 228 + grain, 215 + grain)
            else:
                ay = y - plain_rows
                row = ay // 40
                shifted = (x + (43 if row & 1 else 0)) % w
                col = (shifted * 3) // w
                lx = (shifted * 3) % w
                ly = ay % 40
                var = _hash01(col, row, 7)
                base = (223 + 8 * var, 217 + 8 * var, 200 + 8 * var)
                mortar = lx < 3 or lx >= 253 or ly < 2 or ly >= 38
                if mortar:
                    rgb = (base[0] - 27, base[1] - 26, base[2] - 24)
                else:
                    shade = 0.0
                    if ly == 2:
                        shade += 2.0
                    if ly == 37:
                        shade -= 2.0
                    rgb = tuple(c + shade + grain for c in base)
            out.extend(_clamp8(c) for c in rgb)
    return _png_bytes(w, h, out)


def _copper_texture():
    """Soft verdigris for an unlit-environment viewer; no red/black islands."""
    w = h = 64
    out = bytearray()
    for y in range(h):
        for x in range(w):
            broad = _noise(x / 10.0, y / 10.0, 21)
            fine = _noise(x / 3.0, y / 3.0, 22)
            streak = _noise(x / 2.0, y / 19.0, 23)
            rgb = (
                111 + (broad - 0.5) * 22 + (fine - 0.5) * 8,
                154 + (broad - 0.5) * 24 + (fine - 0.5) * 8,
                134 + (broad - 0.5) * 20 + (streak - 0.5) * 8,
            )
            out.extend(_clamp8(c) for c in rgb)
    return _png_bytes(w, h, out)


def _marble_texture():
    w = h = 32
    out = bytearray()
    for y in range(h):
        for x in range(w):
            warp = _noise(x / 5.0, y / 5.0, 31) * 3.0
            vein = abs(math.sin(x * 0.21 + y * 0.11 + warp))
            t = max(0.0, 1.0 - vein / 0.075)
            rgb = _mix((231, 228, 217), (142, 145, 143), t * 0.62)
            grain = (_noise(x * 1.6, y * 1.6, 32) - 0.5) * 4
            out.extend(_clamp8(c + grain) for c in rgb)
    return _png_bytes(w, h, out)


def _metal_texture():
    w = h = 32
    out = bytearray()
    for y in range(h):
        for x in range(w):
            n = _noise(x / 5.0, y / 5.0, 41)
            out.extend((
                _clamp8(64 + (n - 0.5) * 8),
                _clamp8(55 + (n - 0.5) * 7),
                _clamp8(39 + (n - 0.5) * 6),
            ))
    return _png_bytes(w, h, out)


class _Canvas:
    def __init__(self, size, bg):
        self.size = size
        self.data = bytearray(bg) * (size * size)

    def pixel(self, x, y, rgb):
        if 0 <= x < self.size and 0 <= y < self.size:
            i = (y * self.size + x) * 3
            self.data[i:i + 3] = bytes(rgb)

    def circle(self, cx, cy, r, rgb):
        s = self.size
        x0, x1 = max(0, int((cx - r) * s)), min(s - 1, int((cx + r) * s) + 1)
        y0, y1 = max(0, int((cy - r) * s)), min(s - 1, int((cy + r) * s) + 1)
        rr = r * r
        for y in range(y0, y1 + 1):
            py = (y + 0.5) / s
            for x in range(x0, x1 + 1):
                px = (x + 0.5) / s
                if (px - cx) ** 2 + (py - cy) ** 2 <= rr:
                    self.pixel(x, y, rgb)

    def line(self, x0, y0, x1, y1, width, rgb):
        s = self.size
        rad = width * 0.5
        xa, xb = max(0, int((min(x0, x1) - rad) * s)), min(s - 1, int((max(x0, x1) + rad) * s) + 1)
        ya, yb = max(0, int((min(y0, y1) - rad) * s)), min(s - 1, int((max(y0, y1) + rad) * s) + 1)
        dx, dy = x1 - x0, y1 - y0
        ll = dx * dx + dy * dy or 1e-12
        for y in range(ya, yb + 1):
            py = (y + 0.5) / s
            for x in range(xa, xb + 1):
                px = (x + 0.5) / s
                t = max(0.0, min(1.0, ((px - x0) * dx + (py - y0) * dy) / ll))
                qx, qy = x0 + t * dx, y0 + t * dy
                if (px - qx) ** 2 + (py - qy) ** 2 <= rad * rad:
                    self.pixel(x, y, rgb)

    def poly(self, points, rgb):
        s = self.size
        xs = [p[0] for p in points]
        ys = [p[1] for p in points]
        x0, x1 = max(0, int(min(xs) * s)), min(s - 1, int(max(xs) * s) + 1)
        y0, y1 = max(0, int(min(ys) * s)), min(s - 1, int(max(ys) * s) + 1)
        for y in range(y0, y1 + 1):
            py = (y + 0.5) / s
            for x in range(x0, x1 + 1):
                px = (x + 0.5) / s
                inside = False
                j = len(points) - 1
                for i in range(len(points)):
                    xi, yi = points[i]
                    xj, yj = points[j]
                    if (yi > py) != (yj > py) and px < (xj - xi) * (py - yi) / (yj - yi) + xi:
                        inside = not inside
                    j = i
                if inside:
                    self.pixel(x, y, rgb)

    def downsample(self, factor):
        s = self.size // factor
        out = bytearray(s * s * 3)
        for y in range(s):
            for x in range(s):
                total = [0, 0, 0]
                for yy in range(factor):
                    base = ((y * factor + yy) * self.size + x * factor) * 3
                    for xx in range(factor):
                        i = base + xx * 3
                        total[0] += self.data[i]
                        total[1] += self.data[i + 1]
                        total[2] += self.data[i + 2]
                n = factor * factor
                i = (y * s + x) * 3
                out[i:i + 3] = bytes(v // n for v in total)
        return s, out


ROMAN = {
    "I": ((0.10, 0.0, 0.90, 0.0), (0.5, 0.0, 0.5, 1.0), (0.10, 1.0, 0.90, 1.0)),
    "V": ((0.0, 0.0, 0.5, 1.0), (0.5, 1.0, 1.0, 0.0)),
    "X": ((0.0, 0.0, 1.0, 1.0), (1.0, 0.0, 0.0, 1.0)),
}


def _roman(canvas, text, cx, cy, height, rgb, stroke=0.016):
    widths = {"I": 0.62, "V": 1.0, "X": 1.0}
    gap = 0.16
    units = sum(widths[ch] for ch in text) + gap * (len(text) - 1)
    scale = height
    cursor = cx - units * scale * 0.5
    for ch in text:
        w = widths[ch]
        for x0, y0, x1, y1 in ROMAN[ch]:
            canvas.line(
                cursor + x0 * scale, cy + (y0 - 0.5) * scale,
                cursor + x1 * scale, cy + (y1 - 0.5) * scale,
                stroke, rgb,
            )
        cursor += (w + gap) * scale


def _clock_hand(canvas, degrees, length, width, rgb):
    rad = math.radians(degrees)
    dx, dy = math.sin(rad), -math.cos(rad)
    px, py = -dy, dx
    tail = 0.035
    tip = length
    points = [
        (0.5 - dx * tail + px * width * 0.5, 0.5 - dy * tail + py * width * 0.5),
        (0.5 + dx * tip + px * width * 0.16, 0.5 + dy * tip + py * width * 0.16),
        (0.5 + dx * (tip + 0.018), 0.5 + dy * (tip + 0.018)),
        (0.5 + dx * tip - px * width * 0.16, 0.5 + dy * tip - py * width * 0.16),
        (0.5 - dx * tail - px * width * 0.5, 0.5 - dy * tail - py * width * 0.5),
    ]
    canvas.poly(points, rgb)


def _clock_texture():
    """High-contrast cream dial, Roman hours, dark rings and hands at 10:10."""
    ss = 4
    size = 256 * ss
    ink = (18, 19, 18)
    dial = (250, 247, 235)
    canvas = _Canvas(size, ink)
    canvas.circle(0.5, 0.5, 0.487, ink)
    canvas.circle(0.5, 0.5, 0.453, dial)
    canvas.circle(0.5, 0.5, 0.447, ink)
    canvas.circle(0.5, 0.5, 0.443, dial)
    for n in range(60):
        ang = math.radians(n * 6)
        dx, dy = math.sin(ang), -math.cos(ang)
        major = n % 5 == 0
        r0, r1 = (0.398, 0.435) if major else (0.418, 0.435)
        canvas.line(
            0.5 + dx * r0, 0.5 + dy * r0,
            0.5 + dx * r1, 0.5 + dy * r1,
            0.007 if major else 0.004, ink,
        )
    canvas.circle(0.5, 0.5, 0.252, ink)
    canvas.circle(0.5, 0.5, 0.248, dial)
    numerals = ("XII", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI")
    for n, label in enumerate(numerals):
        ang = math.radians(n * 30)
        x = 0.5 + math.sin(ang) * 0.335
        y = 0.5 - math.cos(ang) * 0.335
        _roman(canvas, label, x, y, 0.078, ink, 0.017)
    _clock_hand(canvas, 300, 0.225, 0.030, ink)  # hour at 10
    _clock_hand(canvas, 60, 0.350, 0.020, ink)   # minute at 2: 10:10
    canvas.circle(0.5, 0.5, 0.024, ink)
    canvas.circle(0.5, 0.5, 0.008, (66, 55, 39))
    w, rgb = canvas.downsample(ss)
    return _png_bytes(w, height=w, rgb=rgb)


def _cristo_stone_texture():
    """Pale cantera, subtle 1.2 m x 1.2 m ashlar joints (4.8 m tile)."""
    w = h = 256
    block = 64
    out = bytearray()
    for y in range(h):
        row = y // block
        ly = y % block
        shift = (block // 2) if row & 1 else 0
        for x in range(w):
            sx = (x + shift) % w
            col = sx // block
            lx = sx % block
            var = _hash01(col, row, 73)
            pair = _hash01(col // 2, row, 74)
            grain = (_noise(x * 0.18, y * 0.18, 71) - 0.5) * 4.0
            grain += (_noise(x * 0.55, y * 0.55, 72) - 0.5) * 1.4
            r = 224 + 10 * var + 2 * pair + grain
            g = 218 + 9 * var + 2 * pair + grain * 0.95
            b = 202 + 9 * var + 2 * pair + grain * 0.85
            if lx < 2 or ly < 2:
                r -= 20
                g -= 19
                b -= 17
            out.extend((_clamp8(r), _clamp8(g), _clamp8(b)))
    return _png_bytes(w, h, out)


def _cristo_texture_set():
    return {0: ("cantera_cristo", _cristo_stone_texture(), 256)}


def _cristo_uv(p, n):
    if abs(n[1]) > 0.62:
        return (p[0] / 4.8, p[2] / 4.8)
    if abs(n[0]) > abs(n[2]):
        return (p[2] / 4.8, p[1] / 4.8)
    return (p[0] / 4.8, p[1] / 4.8)


def _cristo_bake_ao(mesh):
    """Bake vertex AO from concavity, sky exposure and contact crevices."""
    def key(p):
        return (round(p[0], 4), round(p[1], 4), round(p[2], 4))

    index = {}
    unique = []
    vertex_uid = []
    for p in mesh.pos:
        k = key(p)
        if k not in index:
            index[k] = len(unique)
            unique.append(p)
        vertex_uid.append(index[k])
    neighbors = [set() for _ in unique]
    for i0, i1, i2, _panel in mesh.tris:
        a, b, c = vertex_uid[i0], vertex_uid[i1], vertex_uid[i2]
        for u, v in ((a, b), (b, c), (c, a)):
            neighbors[u].add(v)
            neighbors[v].add(u)
    average = []
    edge_len = []
    for p, nbs in zip(unique, neighbors):
        if not nbs:
            average.append(p)
            edge_len.append(1.0)
            continue
        sx = sy = sz = 0.0
        total = 0.0
        for v in nbs:
            q = unique[v]
            sx += q[0]
            sy += q[1]
            sz += q[2]
            total += math.sqrt(dot(sub(q, p), sub(q, p)))
        n = float(len(nbs))
        average.append((sx / n, sy / n, sz / n))
        edge_len.append(total / n if total > 0 else 1.0)

    colors = []
    for p, n in zip(mesh.pos, mesh.nrm):
        u = index[key(p)]
        concavity = max(0.0, dot(sub(average[u], p), n) / max(edge_len[u], 1e-4))
        occl = 0.08 * (1.0 - 0.5 * (n[1] + 1.0))
        if p[1] < 1.2:
            occl += 0.16 * max(0.0, 1.0 - p[1] / 1.2)
        r = math.hypot(p[0], p[2])
        if 9.95 <= p[1] <= 11.0 and r < 3.6:
            occl += 0.20 * max(0.0, 1.0 - (p[1] - 9.95) / 1.05) * max(0.0, 1.0 - r / 3.8)
        if 28.2 <= p[1] <= 30.6 and math.hypot(p[0], p[2] + 0.04) < 1.2:
            occl += 0.12 * max(0.0, 1.0 - abs(p[1] - 29.35) / 1.25)
        if 26.4 <= p[1] <= 28.6 and 1.1 <= abs(p[0]) <= 2.9:
            occl += 0.12 * max(0.0, 1.0 - abs(p[1] - 27.5) / 1.1)
        occl += min(0.30, concavity * 2.5)
        shade = max(0.64, min(1.0, 1.0 - occl))
        value = _clamp8(255 * shade)
        colors.append((value, value, value, 255))
    return colors


def _texture_set():
    return {
        0: ("cantera_sillares", _stone_texture(), 256),
        1: ("reloj_caratula", _clock_texture(), 256),
        2: ("cobre_patina", _copper_texture(), 64),
        3: ("marmol_carrara", _marble_texture(), 32),
        4: ("metal_oscuro", _metal_texture(), 32),
    }


def _uv_for(panel, p, n, dressed=False):
    if panel == 1:
        best = max(FACE_OUT, key=lambda f: p[0] * FACE_OUT[f][0] + p[2] * FACE_OUT[f][2])
        out = FACE_OUT[best]
        qx, qy, qz = p[0] - out[0] * SHAFT3, p[1], p[2] - out[2] * SHAFT3
        if best == "south":
            lx, ly = qx, qy
        elif best == "north":
            lx, ly = -qx, qy
        elif best == "east":
            lx, ly = -qz, qy
        else:
            lx, ly = qz, qy
        return (0.5 + lx / (2 * CLOCK_R), 0.5 - (ly - CLOCK_Y) / (2 * CLOCK_R))
    if panel == 0:
        if abs(n[1]) > 0.70:
            u, v = p[0] / 3.3, p[2] / 3.2
        elif abs(n[0]) > abs(n[2]):
            u, v = p[2] / 3.3, p[1] / 3.2
        else:
            u, v = p[0] / 3.3, p[1] / 3.2
        if dressed:
            return (u, 0.10)
        return (u, STONE_PLAIN_V + (v % 1.0) * (1.0 - STONE_PLAIN_V))
    if panel == 2:
        if abs(n[1]) > 0.65:
            return (p[0] / 6.0, p[2] / 6.0)
        return (p[1] / 6.0, (p[0] if abs(n[2]) > abs(n[0]) else p[2]) / 6.0)
    if panel == 3:
        if abs(n[1]) > 0.70:
            return (p[0] / 1.5, p[2] / 1.5)
        if abs(n[0]) > abs(n[2]):
            return (p[2] / 1.5, p[1] / 1.5)
        return (p[0] / 1.5, p[1] / 1.5)
    if abs(n[1]) > 0.70:
        return (p[0] / 1.5, p[2] / 1.5)
    if abs(n[0]) > abs(n[2]):
        return (p[2] / 1.5, p[1] / 1.5)
    return (p[0] / 1.5, p[1] / 1.5)


def _vertex_color(panel, p, n):
    if panel in (1, 4):
        return (255, 255, 255, 255)
    shade = 1.0
    if n[1] < -0.25:
        shade -= 0.10
    elif n[1] < 0.25:
        shade -= 0.035
    if p[1] < 1.2:
        shade -= 0.10 * (1.0 - p[1] / 1.2)
    if panel == 0 and abs(n[1]) < 0.25 and p[1] < 0.6:
        shade -= 0.035
    value = _clamp8(255 * max(0.82, shade))
    return (value, value, value, 255)


def write_glb(path, mesh, panels):
    return _write_glb_quantized(path, mesh, panels, None)



def _pbr_for(panel):
    return {
        0: (0.0, 0.88),
        1: (0.0, 0.72),
        2: (0.05, 0.65),
        3: (0.0, 0.45),
        4: (0.15, 0.58),
    }.get(panel, (0.0, 0.8))


def write_glb_textured(path, mesh, panels, textures):
    """Textured GLB: procedural PNG textures, UVs and mostly-white COLOR_0."""
    return _write_glb_quantized(path, mesh, panels, textures)


def _write_glb_quantized(path, mesh, panels, textures):
    """Weld vertices into indexed geometry and quantize with KHR_mesh_quantization."""
    used = sorted({p for *_, p in mesh.tris})
    textured = textures is not None
    if textured and used != sorted(textures):
        raise SystemExit(f"texture/panel mismatch {used} {sorted(textures)}")
    n_orig = len(mesh.pos)
    uv_list = []
    col_list = []
    if textured:
        for idx, (p, n, panel, dressed) in enumerate(
            zip(mesh.pos, mesh.nrm, mesh.panel, mesh.dressed)
        ):
            if mesh.uvs is not None:
                uv_list.append(tuple(float(c) for c in mesh.uvs[idx]))
            else:
                uv_list.append(tuple(float(c) for c in _uv_for(panel, p, n, dressed)))
            if mesh.colors is not None:
                col_list.append(tuple(int(c) for c in mesh.colors[idx]))
            else:
                col_list.append(tuple(int(c) for c in _vertex_color(panel, p, n)))
        uv_quantized = all(
            math.isfinite(c) and 0.0 <= c <= 1.0 for uv in uv_list for c in uv
        )
    else:
        uv_quantized = False

    # Weld identical vertices (position, normal, panel, UV and color when present).
    index_map = {}
    verts = []
    remap = []
    for i in range(n_orig):
        key = (
            mesh.pos[i],
            mesh.nrm[i],
            int(mesh.panel[i]),
            uv_list[i] if textured else None,
            col_list[i] if textured else None,
        )
        vid = index_map.get(key)
        if vid is None:
            vid = len(verts)
            index_map[key] = vid
            verts.append((
                mesh.pos[i],
                mesh.nrm[i],
                int(mesh.panel[i]),
                uv_list[i] if textured else None,
                col_list[i] if textured else None,
            ))
        remap.append(vid)
    n_verts = len(verts)

    # POSITION: normalized int16 with a node translation/scale mapping the bounds exactly.
    mins = [min(v[0][k] for v in verts) for k in range(3)]
    maxs = [max(v[0][k] for v in verts) for k in range(3)]
    center = [(mins[k] + maxs[k]) * 0.5 for k in range(3)]
    half = [(maxs[k] - mins[k]) * 0.5 for k in range(3)]
    scale = [half[k] if half[k] > 1e-12 else 1.0 for k in range(3)]
    pos_raw = []
    pos_blob = bytearray()
    for v in verts:
        p = v[0]
        q = []
        for k in range(3):
            if half[k] > 1e-12:
                val = int(round((p[k] - center[k]) / half[k] * 32767.0))
                q.append(max(-32767, min(32767, val)))
            else:
                q.append(0)
        pos_raw.append(q)
        pos_blob.extend(struct.pack("<3h", *q))
    pos_mins = [min(q[k] for q in pos_raw) for k in range(3)]
    pos_maxs = [max(q[k] for q in pos_raw) for k in range(3)]

    # NORMAL: normalized int8.
    nrm_blob = bytearray()
    for v in verts:
        n = v[1]
        q = [max(-127, min(127, int(round(max(-1.0, min(1.0, c)) * 127.0)))) for c in n]
        nrm_blob.extend(struct.pack("<3b", *q))

    # TEXCOORD_0: normalized uint16 only when all values are in [0, 1]; else float32.
    uv_blob = bytearray()
    if textured:
        for v in verts:
            uv = v[3]
            if uv_quantized:
                uv_blob.extend(struct.pack(
                    "<2H",
                    max(0, min(65535, int(round(uv[0] * 65535.0)))),
                    max(0, min(65535, int(round(uv[1] * 65535.0)))),
                ))
            else:
                uv_blob.extend(struct.pack("<2f", uv[0], uv[1]))

    # COLOR_0: uint8 normalized, _PANEL: uint8 scalar.
    col_blob = bytearray()
    pan_blob = bytearray()
    if textured:
        for v in verts:
            col_blob.extend(max(0, min(255, int(c))) for c in v[4])
    for v in verts:
        pan_blob.append(max(0, min(255, v[2])))

    idx_comp = 5123 if n_verts <= 65535 else 5125
    idx_fmt = "H" if idx_comp == 5123 else "I"
    index_blobs = []
    for panel in used:
        inds = [remap[i] for tri in mesh.tris if tri[3] == panel for i in tri[:3]]
        index_blobs.append(struct.pack("<" + idx_fmt * len(inds), *inds))

    raw = bytearray()
    buffer_views = []
    accessors = []

    def add_view(data, target=None):
        pad = (-len(raw)) % 4
        if pad:
            raw.extend(b"\x00" * pad)
        offset = len(raw)
        raw.extend(data)
        item = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target:
            item["target"] = target
        buffer_views.append(item)
        return len(buffer_views) - 1

    pos_acc = len(accessors)
    accessors.append({
        "bufferView": add_view(pos_blob, 34962),
        "componentType": 5122, "normalized": True, "count": n_verts,
        "type": "VEC3", "min": pos_mins, "max": pos_maxs,
    })
    nrm_acc = len(accessors)
    accessors.append({
        "bufferView": add_view(nrm_blob, 34962),
        "componentType": 5120, "normalized": True, "count": n_verts,
        "type": "VEC3",
    })
    uv_acc = None
    if textured:
        uv_acc = len(accessors)
        if uv_quantized:
            accessors.append({
                "bufferView": add_view(uv_blob, 34962),
                "componentType": 5123, "normalized": True, "count": n_verts,
                "type": "VEC2",
            })
        else:
            accessors.append({
                "bufferView": add_view(uv_blob, 34962),
                "componentType": 5126, "normalized": False, "count": n_verts,
                "type": "VEC2",
            })
    col_acc = None
    if textured:
        col_acc = len(accessors)
        accessors.append({
            "bufferView": add_view(col_blob, 34962),
            "componentType": 5121, "normalized": True, "count": n_verts,
            "type": "VEC4",
        })
    pan_acc = len(accessors)
    accessors.append({
        "bufferView": add_view(pan_blob, 34962),
        "componentType": 5121, "normalized": False, "count": n_verts,
        "type": "SCALAR",
    })
    primitives = []
    for n, panel in enumerate(used):
        blob = index_blobs[n]
        v_idx = add_view(blob, 34963)
        acc_idx = len(accessors)
        accessors.append({
            "bufferView": v_idx, "componentType": idx_comp,
            "count": len(blob) // (2 if idx_comp == 5123 else 4),
            "type": "SCALAR",
        })
        attrs = {"POSITION": pos_acc, "NORMAL": nrm_acc, "_PANEL": pan_acc}
        if textured:
            attrs["TEXCOORD_0"] = uv_acc
            attrs["COLOR_0"] = col_acc
        primitives.append({
            "attributes": attrs,
            "indices": acc_idx,
            "material": panel,
            "mode": 4,
        })

    materials = []
    for panel in range(max(used) + 1):
        if textured:
            _color, metal, rough = MAT.get(panel, MAT[0])
            metal, rough = _pbr_for(panel)
            label = panels.get(str(panel), "material")
            materials.append({
                "name": label,
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                    "baseColorTexture": {"index": panel},
                    "metallicFactor": metal,
                    "roughnessFactor": rough,
                },
            })
        else:
            color, metal, rough = MAT.get(panel, MAT[0])
            label = panels.get(str(panel), "material")
            materials.append({
                "name": label,
                "pbrMetallicRoughness": {
                    "baseColorFactor": color,
                    "metallicFactor": metal,
                    "roughnessFactor": rough,
                },
            })
    images = []
    if textured:
        for panel in used:
            name, png, _size = textures[panel]
            images.append({
                "name": name, "mimeType": "image/png",
                "bufferView": add_view(png),
            })
    if len(raw) % 4:
        raw.extend(b"\x00" * (4 - len(raw) % 4))
    gltf = {
        "asset": {
            "version": "2.0",
            "generator": "pachuca/geometry/generate_landmarks.py",
            "copyright": (
                "Pachuca 3D. CC-BY-4.0. Original schematic geometry and procedural textures."
                if textured
                else "Pachuca 3D. CC-BY-4.0. Original schematic geometry."
            ),
        },
        "extensionsUsed": ["KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{
            "mesh": 0,
            "name": path.parent.name,
            "translation": center,
            "scale": scale,
        }],
        "meshes": [{"primitives": primitives}],
        "materials": materials,
        "buffers": [{"byteLength": len(raw)}],
        "bufferViews": buffer_views,
        "accessors": accessors,
    }
    if textured:
        gltf["textures"] = [{"sampler": 0, "source": n} for n in range(len(images))]
        gltf["samplers"] = [{
            "magFilter": 9729, "minFilter": 9987,
            "wrapS": 10497, "wrapT": 10497,
        }]
        gltf["images"] = images
    js = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    js += b" " * ((-len(js)) % 4)
    total = 12 + 8 + len(js) + 8 + len(raw)
    out = b"".join((
        b"glTF", struct.pack("<II", 2, total),
        struct.pack("<I4s", len(js), b"JSON"), js,
        struct.pack("<I4s", len(raw), b"BIN\x00"), bytes(raw),
    ))
    if len(out) != total:
        raise SystemExit("glb length mismatch")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out)
    return len(out)



def write_manifest(path, site, panels):
    doc = {
        "version": 1,
        "id": site["id"],
        "name": site["name"],
        "city_id": CITY,
        "center": site["center"],
        "height_m": site["height_m"],
        "height_source": site["height_source"],
        "author": AUTHOR,
        "license": LICENSE,
        "units": "m",
        "up": "Y",
        "base_y": 0,
        "lod0": "lod0.glb",
        "lod1": "lod1.glb",
        "attributes": ["NORMAL", "_PANEL"],
        "panels": panels,
    }
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_bmp(path, width, height, rgb):
    row_pad = (4 - (width * 3) % 4) % 4
    stride = width * 3 + row_pad
    pixels = bytearray()
    for y in range(height - 1, -1, -1):
        row = rgb[y * width * 3:(y + 1) * width * 3]
        pixels.extend(row)
        pixels.extend(b"\x00" * row_pad)
    header = struct.pack("<2sIHHI", b"BM", 54 + len(pixels), 0, 0, 54)
    info = struct.pack("<IiiHHIIiiII", 40, width, height, 1, 24, 0, len(pixels), 2835, 2835, 0, 0)
    path.write_bytes(header + info + pixels)


def render(mesh, path, mode):
    width, height = 280, 460
    xs0, xs1, ys0, ys1, zs0, zs1 = mesh.bounds()
    if mode == "south":
        project = lambda p: (p[0], p[1], p[2])
        span_a, span_b = xs1 - xs0, ys1 - ys0
        origin_a, origin_b = xs0, ys0
    else:
        project = lambda p: (p[2], p[1], -p[0])
        span_a, span_b = zs1 - zs0, ys1 - ys0
        origin_a, origin_b = zs0, ys0
    margin = 12
    scale = min((width - 2 * margin) / span_a, (height - 2 * margin) / span_b)
    colors = {
        0: (196, 184, 160),
        1: (186, 214, 224),
        2: (70, 122, 96),
        3: (236, 234, 228),
        4: (28, 28, 32),
    }
    buf = bytearray([244, 241, 234]) * (width * height)
    depth = [-1e9] * (width * height)
    tris = []
    for i0, i1, i2, panel in mesh.tris:
        tris.append((mesh.pos[i0], mesh.pos[i1], mesh.pos[i2], panel))
    for a, b, c, panel in tris:
        pts = []
        for p in (a, b, c):
            u, v, d = project(p)
            sx = margin + (u - origin_a) * scale
            sy = height - margin - (v - origin_b) * scale
            pts.append((sx, sy, d))
        minx = max(0, int(min(p[0] for p in pts)))
        maxx = min(width - 1, int(max(p[0] for p in pts)) + 1)
        miny = max(0, int(min(p[1] for p in pts)))
        maxy = min(height - 1, int(max(p[1] for p in pts)) + 1)
        ax, ay = pts[0][0], pts[0][1]
        bx, by = pts[1][0], pts[1][1]
        cx, cy = pts[2][0], pts[2][1]
        den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(den) < 1e-8:
            continue
        rgb = colors[panel]
        for y in range(miny, maxy + 1):
            for x in range(minx, maxx + 1):
                px, py = x + 0.5, y + 0.5
                w0 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den
                w1 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den
                w2 = 1 - w0 - w1
                if w0 < -0.001 or w1 < -0.001 or w2 < -0.001:
                    continue
                d = w0 * pts[0][2] + w1 * pts[1][2] + w2 * pts[2][2]
                idx = y * width + x
                if d > depth[idx]:
                    depth[idx] = d
                    buf[idx * 3:idx * 3 + 3] = bytes(rgb)
    write_bmp(path, width, height, buf)


SITES = [
    {
        "id": "reloj-monumental",
        "name": "Reloj Monumental de Pachuca",
        "center": [-98.7318009, 20.1275717],
        "description": (
            "Torre neoclásica de cantera blanca en la Plaza Independencia, "
            "inaugurada el 15 de septiembre de 1910. Cuatro caras de 12.94 m "
            "hacia los puntos cardinales, cuatro niveles y 40 m de altura publicada."
        ),
        "source": "https://es.wikipedia.org/wiki/Reloj_Monumental_de_Pachuca",
        "height_source": "https://www.mexicoescultura.com/recinto/65425/reloj-monumental.html",
        "model": True,
        "height_m": 40,
    },
    {
        "id": "cristo-rey",
        "name": "Cristo Rey de Pachuca",
        "center": [-98.7214, 20.1304],
        "description": (
            "Estatua colosal de cantera en el cerro de Santa Apolonia. "
            "La ficha de Wikipedia registra 23 m de estatua, 10 m de base y 33 m de altura total."
        ),
        "source": "https://es.wikipedia.org/wiki/Cristo_Rey_de_Pachuca",
        "height_source": "https://es.wikipedia.org/wiki/Cristo_Rey_de_Pachuca",
        "model": True,
        "height_m": 33,
    },
    {
        "id": "templo-san-francisco",
        "name": "Templo y exconvento de San Francisco",
        "center": [-98.7311, 20.1211],
        "description": (
            "Templo y exconvento barroco, monumento histórico del INAH. "
            "La ficha no publica altura de torre ni de nave; solo punto de interés."
        ),
        "source": "https://es.wikipedia.org/wiki/Templo_y_exconvento_de_San_Francisco_(Pachuca)",
        "model": False,
        "height_m": None,
    },
    {
        "id": "teatro-hidalgo",
        "name": "Teatro Hidalgo Bartolomé de Medina",
        "center": [-98.73557778, 20.12305278],
        "description": (
            "Teatro neoclásico abierto en 1957 en la Plaza Juárez. "
            "La ficha publica 453 localidades y deja la altura vacía."
        ),
        "source": "https://es.wikipedia.org/wiki/Teatro_Hidalgo_Bartolomé_de_Medina",
        "model": False,
        "height_m": None,
    },
    {
        "id": "palacio-municipal",
        "name": "Palacio Municipal de Pachuca",
        "center": [-98.73, 20.12694444],
        "description": (
            "Antigua Casa Rule, sede del Ayuntamiento. "
            "La ficha publica 1307 m2 de superficie y no una altura."
        ),
        "source": "https://es.wikipedia.org/wiki/Palacio_Municipal_de_Pachuca",
        "model": False,
        "height_m": None,
    },
]


def main():
    args = sys.argv[1:]
    clock_only = "--clock-only" in args
    cristo_only = "--cristo-only" in args
    check_frames()
    if ARCH_SPRING + INNER >= Y_ARCH:
        raise SystemExit("arch does not fit")
    if clock_only:
        textures = _texture_set()
        for lod in (0, 1):
            mesh = build_reloj(lod)
            ys0 = min(p[1] for p in mesh.pos)
            ys1 = max(p[1] for p in mesh.pos)
            if abs(ys0) > 1e-6 or abs(ys1 - HEIGHT) > 1e-4:
                raise SystemExit(f"reloj lod{lod} y {ys0}..{ys1}")
            check_reloj(mesh)
            size = write_glb_textured(OUT / "reloj-monumental" / f"lod{lod}.glb", mesh, RELOJ_PANELS, textures)
            print(f"wrote reloj-monumental lod{lod} bytes={size} tris={len(mesh.tris)} y={ys0:.4f}..{ys1:.4f}")
            check_size("reloj-monumental", lod, size)
        return
    if cristo_only:
        textures = _cristo_texture_set()
        for lod in (0, 1):
            mesh = build_cristo(lod)
            ys0 = min(p[1] for p in mesh.pos)
            ys1 = max(p[1] for p in mesh.pos)
            if abs(ys0) > 1e-6 or abs(ys1 - 33.0) > 1e-4:
                raise SystemExit(f"cristo-rey lod{lod} y {ys0}..{ys1}")
            size = write_glb_textured(OUT / "cristo-rey" / f"lod{lod}.glb", mesh, CRISTO_PANELS, textures)
            print(f"wrote cristo-rey lod{lod} bytes={size} tris={len(mesh.tris)} y={ys0:.4f}..{ys1:.4f}")
            check_size("cristo-rey", lod, size)
        return
    OUT.mkdir(parents=True, exist_ok=True)
    QA.mkdir(parents=True, exist_ok=True)
    textures = _texture_set()
    builders = {
        "reloj-monumental": (build_reloj, RELOJ_PANELS, HEIGHT),
        "cristo-rey": (build_cristo, CRISTO_PANELS, 33.0),
    }
    index = []
    for site in SITES:
        row = {
            "id": site["id"],
            "name": site["name"],
            "center": site["center"],
            "description": site["description"],
            "source": site["source"],
            "model": site["model"],
            "height_m": site["height_m"],
        }
        index.append(row)
        if not site["model"]:
            continue
        build, panels, expect_h = builders[site["id"]]
        folder = OUT / site["id"]
        folder.mkdir(parents=True, exist_ok=True)
        for lod in (0, 1):
            mesh = build(lod)
            ys0 = min(p[1] for p in mesh.pos)
            ys1 = max(p[1] for p in mesh.pos)
            if abs(ys0) > 1e-6 or abs(ys1 - expect_h) > 1e-4:
                raise SystemExit(f"{site['id']} lod{lod} y {ys0}..{ys1}")
            if site["id"] == "reloj-monumental":
                check_reloj(mesh)
            if site["id"] == "reloj-monumental":
                size = write_glb_textured(folder / f"lod{lod}.glb", mesh, panels, textures)
            elif site["id"] == "cristo-rey":
                size = write_glb_textured(
                    folder / f"lod{lod}.glb", mesh, panels, _cristo_texture_set()
                )
            else:
                size = write_glb(folder / f"lod{lod}.glb", mesh, panels)
            print(f"wrote {site['id']} lod{lod} bytes={size} tris={len(mesh.tris)} y={ys0:.4f}..{ys1:.4f}")
            check_size(site["id"], lod, size)
            if site["id"] == "reloj-monumental" and lod == 1:
                render(mesh, QA / "preview-reloj-south.bmp", "south")
                render(mesh, QA / "preview-reloj-east.bmp", "east")
            if site["id"] == "cristo-rey" and lod == 1:
                render(mesh, QA / "preview-cristo-south.bmp", "south")
        write_manifest(folder / "manifest.json", site, panels)
    (OUT / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"wrote {OUT / 'index.json'} sites={len(index)}")


if __name__ == "__main__":
    main()
