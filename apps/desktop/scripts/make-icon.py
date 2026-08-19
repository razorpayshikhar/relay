#!/usr/bin/env python3
"""Generates the Relay app-icon source PNG (1024x1024 RGBA), dependency-free.

Why hand-rolled: this machine has no PIL/Pillow, no ImageMagick and no
rsvg-convert, and `sips` can't rasterize SVG — so there is no way to turn a
vector source into the 1024px PNG that `tauri icon` needs. This script is the
vector source: signed-distance-field shapes rasterized with 1px analytic
antialiasing, encoded straight to PNG with `zlib` + `struct`.

The mark: a macOS-style squircle tile in the product's near-black canvas with a
faint indigo glow, carrying two right-pointing chevrons in the Relay accent
(#5e6ad2) — a leading bright chevron and a smaller dimmer one trailing it, i.e.
a hand-off / relay.

Two variants, because a 4-stroke mark turns to mush once the Dock asks for 16px:
`--mark double` (default) is the real mark for >=64px, `--mark single` drops the
trailing chevron and boldens the leading one for the 16/32px representations.
`build-icons.sh` renders both and stitches them into one size-tuned `icon.icns`.

    python3 apps/desktop/scripts/make-icon.py out.png [--mark single|double]
"""

from __future__ import annotations

import os
import struct
import sys
import zlib

SIZE = 1024

# --- palette (matches apps/web/src/styles/tokens.css) -----------------------
ACCENT = (0x5E, 0x6A, 0xD2)  # --accent
ACCENT_LIT = (0x9A, 0xA4, 0xFF)  # brighter top of the chevron gradient
TILE_TOP = (0x1C, 0x1F, 0x2E)  # indigo-tinted lift so the tile is visible on a dark Dock
TILE_BOTTOM = (0x08, 0x09, 0x0A)  # --bg-app
RIM = (0xFF, 0xFF, 0xFF)  # hairline inner rim, low alpha


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def mix(c0, c1, t: float):
    return tuple(lerp(c0[i], c1[i], t) for i in range(3))


def over(dst, src, alpha: float):
    """Straight-alpha source-over onto an opaque-ish destination triple."""
    return tuple(lerp(dst[i], src[i], alpha) for i in range(3))


def clamp01(v: float) -> float:
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def coverage(dist: float) -> float:
    """1px analytic AA: inside (dist<=-0.5) -> 1, outside (dist>=0.5) -> 0."""
    return clamp01(0.5 - dist)


def squircle_dist(x: float, y: float, cx: float, cy: float, half: float, n: float) -> float:
    """Signed distance (approx, in px) to a superellipse |u|^n+|v|^n = 1.

    n=5 is the ratio Apple's rounded-rect "squircle" sits closest to; it reads
    as a native macOS app tile rather than a CSS border-radius rectangle.
    """
    u = abs(x - cx) / half
    v = abs(y - cy) / half
    if u == 0.0 and v == 0.0:
        return -half
    r = (u**n + v**n) ** (1.0 / n)
    return (r - 1.0) * half


def seg_dist(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    """Unsigned distance from a point to the segment a->b."""
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    denom = vx * vx + vy * vy
    t = 0.0 if denom == 0.0 else clamp01((wx * vx + wy * vy) / denom)
    dx = wx - t * vx
    dy = wy - t * vy
    return (dx * dx + dy * dy) ** 0.5


class Chevron:
    """A round-capped ">" stroke: two segments meeting at the apex."""

    def __init__(self, apex_x: float, cy: float, back_x: float, half_h: float, width: float):
        self.args = (apex_x, cy, back_x, half_h, width)
        self.ax, self.ay = back_x, cy - half_h
        self.bx, self.by = apex_x, cy
        self.cx, self.cy = back_x, cy + half_h
        self.r = width / 2.0
        # conservative bounding box for the cheap reject test below
        self.x0 = min(back_x, apex_x) - self.r - 2
        self.x1 = max(back_x, apex_x) + self.r + 2
        self.y0 = cy - half_h - self.r - 2
        self.y1 = cy + half_h + self.r + 2

    def shifted(self, dx: float) -> "Chevron":
        apex_x, cy, back_x, half_h, width = self.args
        return Chevron(apex_x + dx, cy, back_x + dx, half_h, width)

    def dist(self, x: float, y: float) -> float:
        if x < self.x0 or x > self.x1 or y < self.y0 or y > self.y1:
            return 1e9
        d = min(
            seg_dist(x, y, self.ax, self.ay, self.bx, self.by),
            seg_dist(x, y, self.bx, self.by, self.cx, self.cy),
        )
        return d - self.r


def render(single: bool = False) -> bytearray:
    half_tile = (SIZE - 2 * 88) / 2.0  # 88px breathing room -> 848px tile
    cx = cy = SIZE / 2.0

    # Strokes are deliberately heavy (>100px at 1024, i.e. ~1.7px at 16px) —
    # anything thinner turns to mush in the Dock's 16px representation, which is
    # the size this mark has to survive.
    # Leading chevron: apex right of centre, tall and heavy.
    lead = Chevron(apex_x=cx + 150, cy=cy, back_x=cx - 26, half_h=172, width=112)
    # Trailing chevron: ~20% smaller, set back, dimmer -> reads as a hand-off
    # rather than a media fast-forward button.
    trail = Chevron(apex_x=cx - 104, cy=cy, back_x=cx - 246, half_h=139, width=92)
    if single:
        # 16/32px representation: one chevron, bolder and taller. Two chevrons
        # at 16px are ~1.8px strokes separated by ~2px gaps — they merge into an
        # illegible blob, so the small sizes get a simplified mark instead.
        lead = Chevron(apex_x=cx + 170, cy=cy, back_x=cx - 60, half_h=214, width=136)
        trail = None
    # Optically centre the *ink* (stroke caps extend past the bare geometry).
    xs = [lead.x0, lead.x1] + ([trail.x0, trail.x1] if trail else [])
    bias = SIZE / 2.0 - (min(xs) + max(xs) + 4) / 2.0
    lead = lead.shifted(bias)
    trail = trail.shifted(bias) if trail else None

    raw = bytearray()
    for y in range(SIZE):
        raw.append(0)  # PNG filter type 0 (None) per scanline
        fy = y + 0.5
        # vertical tile gradient, biased so the top-left carries the glow
        for x in range(SIZE):
            fx = x + 0.5
            tile_a = coverage(squircle_dist(fx, fy, cx, cy, half_tile, 5.0))
            if tile_a <= 0.0:
                raw.extend(b"\x00\x00\x00\x00")
                continue

            # base tile colour: diagonal ramp + a soft radial glow up-left
            diag = clamp01((fx + fy) / (2.0 * SIZE))
            base = mix(TILE_TOP, TILE_BOTTOM, diag**0.85)
            gx, gy = (fx - SIZE * 0.28) / (SIZE * 0.62), (fy - SIZE * 0.24) / (SIZE * 0.62)
            glow = clamp01(1.0 - (gx * gx + gy * gy))
            rgb = over(base, ACCENT, 0.10 * glow * glow)

            # hairline inner rim for edge definition on dark backgrounds
            rim_d = abs(squircle_dist(fx, fy, cx, cy, half_tile - 3.0, 5.0)) - 1.6
            rgb = over(rgb, RIM, 0.085 * coverage(rim_d))

            # chevrons (trailing first so the leading one wins any overlap)
            ta = coverage(trail.dist(fx, fy)) if trail else 0.0
            if ta > 0.0:
                shade = mix(ACCENT_LIT, ACCENT, clamp01((fy - (cy - 180)) / 360.0))
                rgb = over(rgb, shade, 0.50 * ta)
            la = coverage(lead.dist(fx, fy))
            if la > 0.0:
                shade = mix(ACCENT_LIT, ACCENT, clamp01((fy - (cy - 200)) / 400.0))
                rgb = over(rgb, shade, la)

            raw.extend(
                bytes(
                    (
                        int(rgb[0] + 0.5),
                        int(rgb[1] + 0.5),
                        int(rgb[2] + 0.5),
                        int(tile_a * 255 + 0.5),
                    )
                )
            )
    return raw


def chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png(path: str, raw: bytearray) -> None:
    ihdr = struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0)  # 8-bit RGBA
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(png)


if __name__ == "__main__":
    args = sys.argv[1:]
    single = False
    if "--mark" in args:
        i = args.index("--mark")
        single = args[i + 1] == "single"
        del args[i : i + 2]
    out = args[0] if args else "relay-1024.png"
    write_png(out, render(single=single))
    variant = "single" if single else "double"
    print(f"wrote {out} ({os.path.getsize(out)} bytes, {SIZE}x{SIZE} RGBA, mark={variant})")
