#!/usr/bin/env python3
"""Reduce las texturas de suelo a PNG de paleta (sin cambiar nombre ni tamaño). Se ejecuta al final del pipeline."""

from __future__ import annotations

import io
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

TEXTURES = Path(__file__).resolve().parent.parent / "public" / "textures"
MAX_MEAN_ERROR = 3.0  # Diferencia media por canal (0 a 255) que no se percibe en el mapa.


def main() -> None:
    before = after = 0
    for path in sorted(TEXTURES.glob("*.png")):
        raw = path.read_bytes()
        before += len(raw)
        img = Image.open(io.BytesIO(raw))
        best = raw
        if img.mode == "RGB" or (img.mode == "RGBA" and img.getextrema()[3] == (255, 255)):
            rgb = img.convert("RGB")
            for colors in (16, 32, 48, 64, 96, 128):
                small = rgb.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
                error = max(ImageStat.Stat(ImageChops.difference(rgb, small.convert("RGB"))).mean)
                if error <= MAX_MEAN_ERROR:
                    buf = io.BytesIO()
                    small.save(buf, format="PNG", optimize=True)
                    if len(buf.getvalue()) < len(raw):
                        best = buf.getvalue()
                        path.write_bytes(best)
                        print(f"{path.name}: {len(raw)} -> {len(best)} ({colors} colores, error {error:.2f})")
                    break
        after += len(best)
    print(f"total: {before} -> {after}")


if __name__ == "__main__":
    main()
