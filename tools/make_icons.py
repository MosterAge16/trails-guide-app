#!/usr/bin/env python3
"""Generate the launcher icons (adaptive foreground + legacy PNGs) into src/android/res.

    python -I tools/make_icons.py

Motif: the site's 2026 circular emblem (trails-game.com gallery, logo-2026-03).
The emblem's own night-sky interior reads as a black hole on the home screen, so the
connected dark area inside the ring is flooded with a daylight-sky gradient (KeA and
her decorations stay untouched), and the launcher-mask background becomes a deeper
sky-blue gradient. The legacy pre-8.0 icons use the same gradient plate.
"""
import io
import re
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "src" / "android" / "res"
LOGO = ROOT / "src" / "android" / "logo-2026-03.webp"
SEED = (600, 500)          # a point inside the ring's black interior, clear of KeA
DARK = 70                  # pixel counts as "dark interior" when max(r,g,b) is below this
SKY_TOP = (232, 242, 250)  # interior gradient: daylight sky behind KeA
SKY_BOTTOM = (187, 214, 236)
PLATE_TOP = (166, 200, 228)   # mask background: one step deeper so the pale ring stands out
PLATE_BOTTOM = (126, 166, 206)
FIT_ADAPTIVE = 0.84
FIT_LEGACY = 0.90
DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}


def emblem():
    """The logo with the ring's black interior recoloured to a sky gradient."""
    img = Image.open(LOGO).convert("RGBA")
    w, h = img.size
    # flood the connected dark interior with a marker colour (KeA's outline stays dark and
    # is restored afterwards via her bounding box)
    work = img.copy()
    ImageDraw.floodfill(work, SEED, (255, 0, 255, 255), thresh=DARK)
    replaced = {
        (x, y)
        for y in range(h) for x in range(w)
        if work.getpixel((x, y)) == (255, 0, 255, 255)
    }
    if not replaced:
        print("warning: no dark interior found — logo unchanged", file=__import__("sys").stderr)
        return img
    # everything KeA-related inside the ring: bright pixels within her cluster's bbox
    xs = [x for (x, y) in replaced]
    ys = [y for (x, y) in replaced]
    cx0, cx1, cy0, cy1 = min(xs), max(xs), min(ys), max(ys)
    kea_box = [0, 0, w, h]
    for y in range(cy0, cy1):
        for x in range(cx0, cx1):
            r, g, b, a = img.getpixel((x, y))
            if max(r, g, b) >= DARK:
                kea_box[0] = min(kea_box[0], x); kea_box[1] = min(kea_box[1], y)
                kea_box[2] = max(kea_box[2], x); kea_box[3] = max(kea_box[3], y)
    # recolour the flooded pixels with a vertical sky gradient
    top, bottom = min(ys), max(ys)
    out = img.copy()
    for (x, y) in replaced:
        if kea_box[0] <= x <= kea_box[2] and kea_box[1] <= y <= kea_box[3]:
            continue  # inside KeA's bbox: keep her and her outline
        t = (y - top) / max(1, bottom - top)
        sky = tuple(round(SKY_TOP[i] + (SKY_BOTTOM[i] - SKY_TOP[i]) * t) for i in range(3))
        out.putpixel((x, y), sky + (255,))
    return out


def vertical_plate(size, top, bottom):
    """A vertical-gradient RGBA image."""
    plate = Image.new("RGB", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        plate.putpixel((0, y), tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return plate.resize((size, size))


def fit(img, size, frac):
    scaled = img.resize(
        (max(1, round(img.width * size * frac / img.width)),
         max(1, round(img.height * size * frac / img.height))),
        Image.LANCZOS,
    )
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(scaled, ((size - scaled.width) // 2, (size - scaled.height) // 2))
    return canvas


def foreground(size):
    """The adaptive-icon layer at `size` px."""
    return fit(emblem(), size, FIT_ADAPTIVE)


def legacy(size, round_shape):
    """Pre-API-26 style icon: emblem on the sky-gradient plate inside a rounded/circle mask."""
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    mask = Image.new("L", (size * 4, size * 4), 0)
    box = [0, 0, size * 4, size * 4]
    if round_shape:
        ImageDraw.Draw(mask).ellipse(box, fill=255)
    else:
        ImageDraw.Draw(mask).rounded_rectangle(box, radius=round(size * 4 * 0.22), fill=255)
    mask = mask.resize((size, size), Image.LANCZOS)
    plate = vertical_plate(size, PLATE_TOP, PLATE_BOTTOM).convert("RGBA")
    icon.paste(plate, (0, 0), mask)
    icon.alpha_composite(fit(emblem(), size, FIT_LEGACY))
    return icon


def write(img, rel):
    path = RES / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, optimize=True)
    return path


def main():
    written = []
    for name, scale in DENSITIES.items():
        written.append(write(foreground(round(108 * scale)), f"drawable-{name}/ic_launcher_foreground.png"))
        size = round(48 * scale)
        written.append(write(legacy(size, False), f"mipmap-{name}/ic_launcher.png"))
        written.append(write(legacy(size, True), f"mipmap-{name}/ic_launcher_round.png"))
    print(f"wrote {len(written)} icon files under {RES.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
