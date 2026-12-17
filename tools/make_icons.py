"""Генерирует PNG-иконки PWA без внешних библиотек.

Запуск: python tools/make_icons.py
"""
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets")

C1 = (16, 168, 117)    # #10a875
C2 = (10, 102, 72)     # #0a6648
BG = (11, 13, 18)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def inside_round_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size, maskable):
    s = size
    pad = 0 if maskable else int(s * 0.04)
    radius = 0 if maskable else int(s * 0.22)
    # Бары графика (доля от размера); для maskable — в безопасной зоне 80%
    scale = 0.62 if maskable else 0.78
    off = (1 - scale) / 2
    bars = [(0.18, 0.58, 0.34, 0.80), (0.42, 0.40, 0.58, 0.80), (0.66, 0.20, 0.82, 0.80)]
    bars = [tuple(int((off + v * scale) * s) for v in b) for b in bars]
    br = int(s * 0.035)
    rows = []
    for y in range(s):
        row = bytearray([0])
        for x in range(s):
            if maskable or inside_round_rect(x, y, pad, pad, s - pad - 1, s - pad - 1, radius):
                t = (x + y) / (2 * s)
                col = lerp(C1, C2, t)
                a = 255
                for (x0, y0, x1, y1) in bars:
                    if inside_round_rect(x, y, x0, y0, x1, y1, br):
                        col = (255, 255, 255)
                        break
            else:
                col, a = (0, 0, 0), 0
            row += bytes(col) + bytes([a])
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", s, s, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    return png


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for name, size, mask in [("icon-192.png", 192, False), ("icon-512.png", 512, False), ("icon-maskable-512.png", 512, True)]:
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(render(size, mask))
        print("written", name)
