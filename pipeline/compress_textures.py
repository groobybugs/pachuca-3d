#!/usr/bin/env python3
"""Convierte las texturas originales (pipeline/textures/*.png) al WebP que baja el mapa (public/textures/)."""

from __future__ import annotations

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "textures"
TARGET = ROOT.parent / "public" / "textures"
QUALITY = 90


def main() -> None:
    TARGET.mkdir(parents=True, exist_ok=True)
    before = after = 0
    for path in sorted(SOURCE.glob("*.png")):
        img = Image.open(path).convert("RGBA")
        if img.getextrema()[3][0] == 255:
            img = img.convert("RGB")
        out = TARGET / f"{path.stem}.webp"
        img.save(out, format="WEBP", quality=QUALITY, method=6)
        before += path.stat().st_size
        after += out.stat().st_size
        print(f"{path.name}: {path.stat().st_size} -> {out.stat().st_size}")
    print(f"total: {before} -> {after}")


if __name__ == "__main__":
    main()
