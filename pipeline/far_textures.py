#!/usr/bin/env python3
"""Generate small seamless far-building wall and roof patterns (64x64 PNG)."""

from __future__ import annotations

import math
import os
import random

from PIL import Image, ImageDraw

SIZE = 64
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "textures")

WALLS = [
    ("far_wall_ivory.png", (235, 229, 214), 1),
    ("far_wall_sand.png", (222, 205, 174), 2),
    ("far_wall_terracotta.png", (206, 148, 118), 1),
    ("far_wall_pink.png", (231, 205, 200), 2),
    ("far_wall_yellow.png", (232, 216, 160), 1),
    ("far_wall_blue.png", (195, 213, 223), 2),
    ("far_wall_sage.png", (194, 208, 186), 1),
    ("far_wall_block.png", (178, 178, 174), 2),
]

ROOFS = [
    ("far_roof_concrete.png", "concrete"),
    ("far_roof_waterproofing.png", "waterproofing"),
    ("far_roof_zinc.png", "zinc"),
    ("far_roof_membrane.png", "membrane"),
]


def clamp(v: int) -> int:
    return 0 if v < 0 else 255 if v > 255 else v


def textured_base(color: tuple[int, int, int], rng: random.Random, amount: int = 3) -> Image.Image:
    img = Image.new("RGB", (SIZE, SIZE), color)
    px = img.load()
    for y in range(SIZE):
        for x in range(SIZE):
            d = rng.randint(-amount, amount)
            px[x, y] = (clamp(color[0] + d), clamp(color[1] + d), clamp(color[2] + d))
    return img


def mix(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(int(round(a[i] * (1 - t) + b[i] * t)) for i in range(3))


def draw_opening(
    img: Image.Image,
    wall: tuple[int, int, int],
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    door: bool,
) -> None:
    draw = ImageDraw.Draw(img)
    backing = mix(wall, (250, 248, 242), 0.22)
    frame = mix(wall, (92, 92, 88), 0.26)
    glass = mix(wall, (96, 112, 122), 0.42 if not door else 0.50)
    # Clean plaster surround so masonry joints never cut across frames.
    draw.rectangle([x0 - 1, y0 - 1, x1 + 1, y1 + 1], fill=backing)
    draw.rectangle([x0, y0, x1, y1], fill=frame)
    draw.rectangle([x0 + 1, y0 + 1, x1 - 1, y1 - 1], fill=glass)
    if not door:
        mid_x = (x0 + x1) // 2
        draw.line([(mid_x, y0 + 1), (mid_x, y1 - 1)], fill=mix(frame, glass, 0.45), width=1)
        draw.line([(x0 - 1, y1 + 1), (x1 + 1, y1 + 1)], fill=mix(wall, (110, 108, 102), 0.18), width=1)
    else:
        draw.point((x1 - 2, (y0 + y1) // 2), fill=mix(wall, (90, 86, 78), 0.35))


def make_wall(path: str, color: tuple[int, int, int], doors: int, seed: int) -> None:
    rng = random.Random(seed)
    img = textured_base(color, rng, amount=3)
    if seed == 8:
        draw = ImageDraw.Draw(img)
        mortar = mix(color, (110, 110, 108), 0.24)
        block_hi = mix(color, (245, 245, 240), 0.16)
        for y in range(0, SIZE, 16):
            draw.line([(0, y), (SIZE - 1, y)], fill=mortar, width=1)
            draw.line([(0, y + 1), (SIZE - 1, y + 1)], fill=block_hi, width=1)
            offset = 0 if (y // 16) % 2 == 0 else 16
            for x in range(offset, SIZE, 32):
                draw.line([(x, y), (x, y + 15)], fill=mortar, width=1)

    for y0 in (7, 23):
        for x0 in (10, 42):
            draw_opening(img, color, x0, y0, x0 + 11, y0 + 10, door=False)

    if doors == 1:
        draw_opening(img, color, 26, 47, 37, 61, door=True)
    else:
        draw_opening(img, color, 10, 47, 21, 61, door=True)
        draw_opening(img, color, 42, 47, 53, 61, door=True)

    img = img.quantize(colors=64, method=Image.Quantize.MEDIANCUT)
    img.save(os.path.join(OUT_DIR, path), format="PNG", optimize=True)


def make_roof(path: str, kind: str, seed: int) -> None:
    rng = random.Random(seed)
    if kind == "concrete":
        base = (176, 175, 170)
        img = textured_base(base, rng, amount=6)
        draw = ImageDraw.Draw(img)
        for _ in range(90):
            x, y = rng.randrange(SIZE), rng.randrange(SIZE)
            v = rng.choice((-12, -8, 8, 11))
            draw.point((x, y), fill=tuple(clamp(c + v) for c in base))
        seam = mix(base, (120, 120, 116), 0.20)
        draw.line([(0, 0), (SIZE - 1, 0)], fill=seam, width=1)
        draw.line([(0, 0), (0, SIZE - 1)], fill=seam, width=1)
    elif kind == "waterproofing":
        base = (162, 78, 60)
        img = textured_base(base, rng, amount=5)
        draw = ImageDraw.Draw(img)
        band_hi = mix(base, (236, 170, 145), 0.16)
        band_lo = mix(base, (80, 34, 26), 0.16)
        for y in (0, 32):
            draw.line([(0, y), (SIZE - 1, y)], fill=band_hi, width=1)
            draw.line([(0, (y + 1) % SIZE), (SIZE - 1, (y + 1) % SIZE)], fill=band_lo, width=1)
    elif kind == "zinc":
        base = (166, 171, 174)
        img = Image.new("RGB", (SIZE, SIZE))
        px = img.load()
        for y in range(SIZE):
            for x in range(SIZE):
                wave = math.sin(2.0 * math.pi * x / 8.0)
                d = int(round(wave * 13)) + rng.randint(-2, 2)
                px[x, y] = tuple(clamp(c + d) for c in base)
        draw = ImageDraw.Draw(img)
        seam = mix(base, (96, 100, 104), 0.25)
        draw.line([(0, 0), (SIZE - 1, 0)], fill=seam, width=1)
    else:
        base = (223, 219, 209)
        img = textured_base(base, rng, amount=3)
        draw = ImageDraw.Draw(img)
        seam = mix(base, (160, 156, 148), 0.18)
        for pos in (0, 32):
            draw.line([(pos, 0), (pos, SIZE - 1)], fill=seam, width=1)
            draw.line([(0, pos), (SIZE - 1, pos)], fill=seam, width=1)

    img = img.quantize(colors=64, method=Image.Quantize.MEDIANCUT)
    img.save(os.path.join(OUT_DIR, path), format="PNG", optimize=True)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for i, (name, color, doors) in enumerate(WALLS, start=1):
        make_wall(name, color, doors, i)
    for i, (name, kind) in enumerate(ROOFS, start=20):
        make_roof(name, kind, i)
    files = [n for n, *_ in WALLS] + [n for n, _ in ROOFS]
    total = sum(os.path.getsize(os.path.join(OUT_DIR, f)) for f in files)
    print(f"wrote {len(files)} textures, total {total} bytes -> {OUT_DIR}")


if __name__ == "__main__":
    main()
