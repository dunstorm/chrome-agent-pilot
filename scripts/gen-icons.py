#!/usr/bin/env python3
"""Generate crisp antialiased Chrome extension PNG icons using Python stdlib only."""

import math
import os
import struct
import zlib

SIZES = (16, 32, 48, 128)
OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "extension", "icons")


def clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else hi if v > hi else v


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def blend(dst: tuple[float, float, float, float], src: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    r = (sr * sa + dr * da * (1.0 - sa)) / out_a
    g = (sg * sa + dg * da * (1.0 - sa)) / out_a
    b = (sb * sa + db * da * (1.0 - sa)) / out_a
    return (r, g, b, out_a)


def sd_rounded_rect(x: float, y: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    qx = abs(x - cx) - hw + r
    qy = abs(y - cy) - hh + r
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def point_in_triangle(px: float, py: float, a: tuple[float, float], b: tuple[float, float], c: tuple[float, float]) -> bool:
    def sign(p1, p2, p3):
        return (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1])

    d1 = sign((px, py), a, b)
    d2 = sign((px, py), b, c)
    d3 = sign((px, py), c, a)
    has_neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    has_pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (has_neg and has_pos)


def dist_point_to_seg(px: float, py: float, a: tuple[float, float], b: tuple[float, float]) -> float:
    vx = b[0] - a[0]
    vy = b[1] - a[1]
    wx = px - a[0]
    wy = py - a[1]
    c1 = vx * wx + vy * wy
    if c1 <= 0.0:
        return math.hypot(px - a[0], py - a[1])
    c2 = vx * vx + vy * vy
    if c2 <= c1:
        return math.hypot(px - b[0], py - b[1])
    t = c1 / c2
    proj_x = a[0] + t * vx
    proj_y = a[1] + t * vy
    return math.hypot(px - proj_x, py - proj_y)


def sd_polygon(px: float, py: float, pts: list[tuple[float, float]]) -> float:
    inside = False
    n = len(pts)
    j = n - 1
    min_d = float("inf")
    for i in range(n):
        xi, yi = pts[i]
        xj, yj = pts[j]
        min_d = min(min_d, dist_point_to_seg(px, py, (xi, yi), (xj, yj)))
        if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return -min_d if inside else min_d


def sample_pixel(nx: float, ny: float, px_scale: float) -> tuple[float, float, float, float]:
    # Coordinate space is [0, 128] x [0, 128]
    x = nx * 128.0
    y = ny * 128.0
    aa = max(1.0, px_scale)

    col = (0.0, 0.0, 0.0, 0.0)

    # Background rounded squircle (margin ~10% => 13..115)
    d_bg = sd_rounded_rect(x, y, 64.0, 64.0, 51.0, 51.0, 24.0)
    bg_a = clamp(0.5 - d_bg / aa)
    if bg_a > 0.0:
        t = clamp(((x - 16.0) + (y - 14.0)) / 196.0)
        br = lerp(15.0, 30.0, t) / 255.0
        bg = lerp(23.0, 41.0, t) / 255.0
        bb = lerp(42.0, 59.0, t) / 255.0
        col = blend(col, (br, bg, bb, bg_a))

    # Subtle cyan border ring
    d_border = abs(sd_rounded_rect(x, y, 64.0, 64.0, 49.5, 49.5, 22.5)) - 1.2
    border_a = clamp(0.5 - d_border / aa) * 0.45
    if border_a > 0.0:
        col = blend(col, (56 / 255.0, 189 / 255.0, 248 / 255.0, border_a))

    # Pilot chevron arrow: (92, 36) -> (36, 59.5) -> (59, 69) -> (68.5, 92)
    poly = [(92.0, 36.0), (36.0, 59.5), (59.0, 69.0), (68.5, 92.0)]
    d_poly = sd_polygon(x, y, poly)

    # Fill
    poly_a = clamp(0.5 - d_poly / aa)
    if poly_a > 0.0:
        gt = clamp(((x - 34.0) + (y - 30.0)) / 128.0)
        ar = lerp(34.0, 99.0, gt) / 255.0
        ag = lerp(211.0, 102.0, gt) / 255.0
        ab = lerp(238.0, 241.0, gt) / 255.0
        col = blend(col, (ar, ag, ab, poly_a))

    # Crisp light stroke around chevron
    stroke_w = max(1.6, 2.8)
    d_stroke = abs(d_poly) - stroke_w * 0.5
    stroke_a = clamp(0.5 - d_stroke / aa)
    if stroke_a > 0.0:
        col = blend(col, (248 / 255.0, 250 / 255.0, 252 / 255.0, stroke_a))

    # Center dot
    d_dot = math.hypot(x - 64.0, y - 64.0) - 5.2
    dot_a = clamp(0.5 - d_dot / aa)
    if dot_a > 0.0:
        col = blend(col, (15 / 255.0, 23 / 255.0, 42 / 255.0, dot_a))
    d_dot_ring = abs(math.hypot(x - 64.0, y - 64.0) - 5.0) - 1.3
    dot_ring_a = clamp(0.5 - d_dot_ring / aa)
    if dot_ring_a > 0.0:
        col = blend(col, (248 / 255.0, 250 / 255.0, 252 / 255.0, dot_ring_a))

    return col


def encode_png(width: int, height: int, rgba: bytearray) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0
        raw.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def render_icon(size: int) -> bytes:
    rgba = bytearray(size * size * 4)
    # 2x2 supersampling per pixel for clean antialiasing at small sizes
    offsets = (0.25, 0.75)
    px_scale = 128.0 / size
    idx = 0
    for y in range(size):
        for x in range(size):
            ar = ag = ab = aa = 0.0
            for oy in offsets:
                for ox in offsets:
                    r, g, b, a = sample_pixel((x + ox) / size, (y + oy) / size, px_scale)
                    ar += r * a
                    ag += g * a
                    ab += b * a
                    aa += a
            aa /= 4.0
            if aa > 1e-6:
                r = clamp(ar / 4.0 / aa)
                g = clamp(ag / 4.0 / aa)
                b = clamp(ab / 4.0 / aa)
            else:
                r = g = b = 0.0
            rgba[idx] = int(round(r * 255))
            rgba[idx + 1] = int(round(g * 255))
            rgba[idx + 2] = int(round(b * 255))
            rgba[idx + 3] = int(round(clamp(aa) * 255))
            idx += 4
    return encode_png(size, size, rgba)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in SIZES:
        path = os.path.join(OUT_DIR, f"icon-{size}.png")
        with open(path, "wb") as f:
            f.write(render_icon(size))
        print(f"Generated {path}")


if __name__ == "__main__":
    main()
