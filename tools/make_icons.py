#!/usr/bin/env python3
"""Generate the launcher icons (adaptive foreground + legacy PNGs) into src/android/res.

    python -I tools/make_icons.py

Motif: the site's 2026 circular emblem (trails-game.com gallery, logo-2026-03), kept inside
the adaptive-icon safe zone so no launcher mask crops the ring. The legacy pre-8.0 icons sit
the same emblem on a black plate, which blends with the emblem's own night-sky interior.
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / "src" / "android" / "res"
LOGO = ROOT / "src" / "android" / "logo-2026-03.webp"
PLATE = (0, 0, 0, 255)            # black, matches the emblem's own night sky
FIT_ADAPTIVE = 0.84               # emblem bbox as a fraction of the 108dp layer
FIT_LEGACY = 0.90                 # legacy icons have no safe-zone margin to respect
DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}


def emblem():
    """The logo with transparent padding trimmed away."""
    img = Image.open(LOGO).convert("RGBA")
    return img.crop(img.getbbox())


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
    """Pre-API-26 style icon: emblem on a black plate inside a rounded/circle mask."""
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    mask = Image.new("L", (size * 4, size * 4), 0)
    box = [0, 0, size * 4, size * 4]
    if round_shape:
        ImageDraw.Draw(mask).ellipse(box, fill=255)
    else:
        ImageDraw.Draw(mask).rounded_rectangle(box, radius=round(size * 4 * 0.22), fill=255)
    mask = mask.resize((size, size), Image.LANCZOS)
    icon.paste(Image.new("RGBA", (size, size), PLATE), (0, 0), mask)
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
