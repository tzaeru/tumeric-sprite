"""Tests for spritelib.images: palette snapping and thumbnails. Opening PNGs as sprites is tested
through the server in test_server.py."""
import random
import unittest

from spritelib import gpl, images, project, tqsprite as tq

PAL = gpl.load_gpl(project.BUNDLED_PALETTE)


class SnapperTest(unittest.TestCase):
    def test_nearest_is_exactly_palette_nearest(self):
        # The lookup cells are a shortcut: the answer must be the same, ties included (first index).
        snapper = images.Snapper(PAL)
        rnd = random.Random(7)
        colors = [tuple(rnd.randrange(256) for _ in range(3)) for _ in range(3000)]
        colors += [(0, 0, 0), (255, 255, 255), (128, 128, 128), (15, 16, 17), (240, 255, 0)] + PAL.colors[:20]
        for c in colors:
            self.assertEqual(snapper.nearest(*c), PAL.nearest(*c), c)
        pal = gpl.Palette("t", [(0, 0, 0), (10, 10, 10), (10, 10, 10), (20, 20, 20), (16, 0, 0)], list("abcde"))
        snapper = images.Snapper(pal)
        for c in [(5, 5, 5), (15, 15, 15), (10, 10, 10), (255, 255, 255), (8, 0, 0), (16, 1, 1)]:
            self.assertEqual(snapper.nearest(*c), pal.nearest(*c), c)


class ThumbnailTest(unittest.TestCase):
    def test_whole_factor_and_centre_samples(self):
        sizes = {(96, 96): (96, 96), (70, 70): (70, 70), (97, 10): (49, 5), (480, 270): (96, 54),
                 (960, 270): (96, 27), (200, 50): (67, 17), (1, 500): (1, 84), (4096, 1): (96, 1)}
        for (w, h), want in sizes.items():
            with self.subTest(size=(w, h)):
                tw, th, out = images.thumbnail(w, h, bytes(w * h * 4))
                self.assertEqual((tw, th, len(out)), want + (tw * th * 4,))
        # Factor 4 on 9x300: each block's centre pixel; the last, partial column block takes its last column.
        w, h = 9, 300
        rgba = bytes(range(256)) * (w * h * 4 // 256) + bytes(range(w * h * 4 % 256))
        tw, th, out = images.thumbnail(w, h, rgba)
        self.assertEqual((tw, th), (3, 75))
        values, got = tq.u32(rgba), tq.u32(out)
        for ty in range(75):
            for tx, sx in enumerate((2, 6, 8)):
                self.assertEqual(got[ty * 3 + tx], values[(ty * 4 + 2) * w + sx])


if __name__ == "__main__":
    unittest.main()
