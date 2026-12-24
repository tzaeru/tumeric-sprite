"""Tests for spritelib.png. PNGs with every filter type are built here by hand; other color types and
bit depths come from Pillow when it is installed (that test is skipped otherwise). The encoder's
output is also read by Godot in test_godot.py."""
import io
import random
import struct
import unittest
import zlib

from spritelib import png

try:
    from PIL import Image
except ImportError:  # Pillow is optional, for tests only
    Image = None


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def ihdr(width, height, depth=8, ctype=6, interlace=0):
    return chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, depth, ctype, 0, 0, interlace))


def paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)


def filtered_png(width, height, ctype, depth, raw_rows, filters):
    """A PNG whose row y is stored with filter type filters[y % len(filters)]. raw_rows are unfiltered."""
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = max(1, depth * channels // 8)
    out, prev = bytearray(), bytes(len(raw_rows[0]))
    for y, row in enumerate(raw_rows):
        ftype = filters[y % len(filters)]
        enc = bytearray()
        for i, x in enumerate(row):
            a = row[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][ftype]
            enc.append((x - pred) & 0xFF)
        out.append(ftype)
        out += enc
        prev = row
    return (png.SIGNATURE + ihdr(width, height, depth, ctype) + chunk(b"IDAT", zlib.compress(bytes(out)))
            + chunk(b"IEND", b""))


class DecodeTest(unittest.TestCase):
    def test_every_filter_and_pixel_size(self):
        # The fast paths work on whole rows (Up as one big-int addition, Sub as running sums per
        # channel), so check them on long random rows and 1, 2, 3, 4 and 8 bytes per pixel.
        rnd = random.Random(5)
        for ctype, depth, bpp in ((0, 8, 1), (4, 8, 2), (2, 8, 3), (6, 8, 4), (6, 16, 8)):
            w, h = 333, 6
            rows = [bytes(rnd.randrange(256) for _ in range(w * bpp)) for _ in range(h)]
            with self.subTest(ctype=ctype, depth=depth):
                for filters in ([1], [2], [3], [4], [4, 2, 1, 3, 0, 2]):
                    _, _, out = png.decode(filtered_png(w, h, ctype, depth, rows, filters))
                    flat = b"".join(rows)[0::2] if depth == 16 else b"".join(rows)  # high bytes
                    # The samples as stored: gray, gray + alpha, RGB or RGBA per pixel.
                    keep = {0: (0,), 4: (0, 3), 2: (0, 1, 2), 6: (0, 1, 2, 3)}[ctype]
                    got = bytes(out[i + c] for i in range(0, len(out), 4) for c in keep)
                    self.assertEqual(got, flat, filters)

    def test_damaged_and_hostile_files(self):
        def with_data(idat, header=ihdr(3, 2)):
            return png.SIGNATURE + header + chunk(b"IDAT", idat) + chunk(b"IEND", b"")

        # Far more data than the header asks for (a decompression bomb) is not inflated beyond it.
        self.assertEqual(png.decode(with_data(zlib.compress(bytes(50_000_000)))), (3, 2, bytes(24)))
        bad = {
            "not a PNG": b"GIF89a....",
            "damaged IHDR": png.SIGNATURE + chunk(b"IHDR", b"\0" * 5),
            "color type 5": png.SIGNATURE + ihdr(3, 2, ctype=5),
            "RGBA of 4 bits": filtered_png(1, 1, 6, 4, [bytes(2)], [0]),
            "zero width": png.SIGNATURE + ihdr(0, 2),
            "interlaced": with_data(zlib.compress(bytes(5)), ihdr(1, 1, interlace=1)),
            "truncated": with_data(zlib.compress(b"\0" + bytes(12))),
            "not zlib": with_data(b"not zlib"),
            "filter type 7": with_data(zlib.compress(b"\x07" + bytes(4)), ihdr(1, 1)),
            "indexed without PLTE": filtered_png(1, 1, 3, 8, [b"\0"], [0]),
        }
        for name, data in bad.items():
            with self.subTest(name), self.assertRaises(ValueError):
                png.decode(data)


@unittest.skipIf(Image is None, "Pillow is not installed")
class PillowTest(unittest.TestCase):
    """Pillow as an independent implementation: it reads our PNGs and we read every kind it writes."""

    def sample(self, mode, size=(11, 7)):
        im = Image.new("RGBA", size)
        im.putdata([((x * 23) % 256, (y * 41) % 256, (x * y * 7) % 256, 255 if (x + y) % 4 else 0)
                    for y in range(size[1]) for x in range(size[0])])
        return im if mode == "RGBA" else im.convert(mode)

    def test_round_trips_with_pillow(self):
        rgba = self.sample("RGBA").tobytes()
        im = Image.open(io.BytesIO(png.encode_rgba(11, 7, rgba, {"Software": "x"})))
        self.assertEqual((im.mode, im.size, im.tobytes(), im.info.get("Software")), ("RGBA", (11, 7), rgba, "x"))

        rgb_key = Image.new("RGB", (3, 1))
        rgb_key.putdata([(1, 2, 3), (9, 9, 9), (1, 2, 3)])
        gray_key = Image.new("L", (3, 1))
        gray_key.putdata([5, 200, 5])
        cases = [  # (name, image, save options, (bit depth, color type))
            ("RGBA", self.sample("RGBA"), {}, (8, 6)),
            ("RGB", self.sample("RGB"), {}, (8, 2)),
            ("RGB with tRNS", rgb_key, {"transparency": (1, 2, 3)}, (8, 2)),
            ("gray", self.sample("L"), {}, (8, 0)),
            ("gray + alpha", self.sample("LA"), {}, (8, 4)),
            ("gray with tRNS", gray_key, {"transparency": 5}, (8, 0)),
            ("1-bit gray", self.sample("1"), {}, (1, 0)),
            ("indexed", self.sample("RGB").quantize(colors=200), {}, (8, 3)),
            ("indexed with tRNS", self.sample("RGBA").quantize(colors=20, method=Image.Quantize.FASTOCTREE), {},
             (8, 3)),
        ] + [(f"{bits}-bit indexed", self.sample("RGB", (13, 5)).quantize(colors=2 ** bits), {"bits": bits},
              (bits, 3)) for bits in (1, 2, 4)]
        for name, im, options, depth_and_type in cases:
            with self.subTest(name):
                buf = io.BytesIO()
                im.save(buf, "PNG", **options)
                data = buf.getvalue()
                self.assertEqual(struct.unpack_from(">BB", data, 24), depth_and_type)  # the kind meant
                self.assertEqual("tRNS" in name, b"tRNS" in data)
                expected = Image.open(io.BytesIO(data)).convert("RGBA")
                self.assertEqual(png.decode(data), expected.size + (expected.tobytes(),))
        # 16-bit gray: the high byte of each sample.
        im = Image.new("I;16", (4, 1))
        im.putdata([0, 256, 32768, 65535])
        buf = io.BytesIO()
        im.save(buf, "PNG")
        self.assertEqual(struct.unpack_from(">BB", buf.getvalue(), 24), (16, 0))
        self.assertEqual(list(png.decode(buf.getvalue())[2][0::4]), [0, 1, 128, 255])
        # A 16-bit color key is the whole sample: only the pixel that equals it turns transparent.
        for ctype, pixels, key in ((0, [0x0000, 0x00FF, 0xFFFF], [0xFFFF]),
                                   (2, [0x1234, 0x5678, 0x9ABC, 0x3400, 0x7800, 0xBC00], [0x1234, 0x5678, 0x9ABC])):
            words = lambda values: b"".join(struct.pack(">H", v) for v in values)  # noqa: E731
            n = len(pixels) // len(key)
            data = (png.SIGNATURE + ihdr(n, 1, 16, ctype) + chunk(b"tRNS", words(key))
                    + chunk(b"IDAT", zlib.compress(b"\0" + words(pixels))) + chunk(b"IEND", b""))
            keyed = pixels.index(key[0]) // len(key)
            self.assertEqual(list(png.decode(data)[2][3::4]), [0 if i == keyed else 255 for i in range(n)])


if __name__ == "__main__":
    unittest.main()
